'use strict';

const crypto = require('node:crypto');
const codec = require('./restaurant-codec');
const model = require('./restaurant-model');
const policyTools = require('./restaurant-policy');
const strategy = require('./restaurant-strategy');
const waitModel = require('./restaurant-wait');
const mapConfig = require('./restaurant-map-config.generated.json');
const layoutSchemesConfig = require('./restaurant-layout-schemes.generated.json');
const restaurantTasks = require('./restaurant-tasks');
const { createRestaurantStore } = require('./restaurant-store');

const ORDER_SUBMIT_TTL_MS = 5 * 60 * 1000;
const CHECKOUT_TTL_MS = 60 * 1000;
const HISTORY_LIMIT = 1440;
const HISTORY_INTERVAL_MS = 60 * 1000;
const LAYOUT_MODEL_VERSION = 3;
const AUX_ROUTES = new Set(['recipeProgress', 'employment', 'staffCandidates', 'studyDispatches', 'restaurantTasks', 'layoutSet', 'furnitureLimits', 'buildInventory', 'decorLevelRewards']);
function countCapacityRejections(rejectedOrders) {
    return (Array.isArray(rejectedOrders) ? rejectedOrders : [])
        .filter(row => Number(row?.reason) === 4).length;
}

function nextOrderBatchCapacity({ previousCap, policyCap, generatedCount, capacityRejected }) {
    const previous = Math.max(1, Number(previousCap) || Number(policyCap) || 5);
    const generated = Math.max(0, Number(generatedCount) || 0);
    const rejected = Math.max(0, Number(capacityRejected) || 0);
    if (rejected > 0) return Math.max(1, Math.min(previous, generated - rejected));
    return Math.min(Math.max(1, Number(policyCap) || 5), previous + 1);
}

function layoutReservedPointSet(pickups) {
    const points = new Set((Array.isArray(pickups) ? pickups : [])
        .map(point => `${Number(point?.x)},${Number(point?.y)}`));
    for (const row of Array.isArray(mapConfig.points) ? mapConfig.points : []) {
        if (Array.isArray(row) && row.length >= 3) points.add(`${Number(row[1])},${Number(row[2])}`);
    }
    return points;
}

function employeeSummary(employee) {
    const active = Array.isArray(employee?.active) ? employee.active : [];
    const history = Array.isArray(employee?.history) ? employee.history : [];
    function summarize(row) {
        const trustChecks = Array.isArray(row?.trust_checks) ? row.trust_checks : [];
        return {
            employmentId: String(row?.employment_id || ''),
            status: Number(row?.status) || 0,
            job: Number(row?.job) || 0,
            expectWage: Math.max(0, Number(row?.expect_wage) || 0),
            settledWage: Math.max(0, Number(row?.settled_wage) || 0),
            workSec: Math.max(0, Number(row?.work_sec) || 0),
            startAt: String(row?.start_at || ''),
            endAt: String(row?.end_at || ''),
            trustChecks: trustChecks.map(check => ({
                checkId: String(check?.check_id || ''),
                nextAction: Number(check?.next_action) || 0,
                costItem: check?.cost_item
                    ? { id: String(check.cost_item.id || ''), count: String(check.cost_item.count || '') }
                    : null,
            })),
            claimableRewards: Array.isArray(row?.claimable_rewards) ? row.claimable_rewards.length : 0,
        };
    }
    return {
        active: active.map(summarize),
        history: history.map(summarize),
        claimableWageIds: history
            .filter(row => Number(row?.status) === 2 && Number(row?.settled_wage) > 0)
            .map(row => String(row?.employment_id || '')).filter(Boolean),
        pendingTrustChecks: [...active, ...history]
            .flatMap(row => Array.isArray(row?.trust_checks) ? row.trust_checks : [])
            .filter(check => Number(check?.next_action) > 0 && Number(check?.next_action) !== 3).length,
    };
}

const STAFF_SOURCE_NPC = 1;
const STAFF_SOURCE_FRIEND = 2;
const STAFF_JOB_COOK = 1;
const STAFF_JOB_WAITER = 2;
const STAFF_AVAILABLE = 1;
const VISIT_SERVICE = 'gamepb.visitpb.VisitService';
const VISIT_SCENE_RESTAURANT = 3;
const VISIT_REASON_FRIEND = 2;

function visitVarint(value) {
    let current = BigInt(value);
    const bytes = [];
    while (current > 127n) {
        bytes.push(Number(current & 127n) | 128);
        current >>= 7n;
    }
    bytes.push(Number(current));
    return Buffer.from(bytes);
}

function visitField(number, value) {
    return Buffer.concat([visitVarint((number << 3) | 0), visitVarint(value)]);
}

function encodeVisitSceneRequest(hostGid, hostType) {
    // gamepb.visitpb.VisitService/EnterScene: host_gid=1, global_scene_id=2,
    // reason=3, host_type=5. Empty ark field is omitted.
    return Buffer.concat([
        visitField(1, hostGid), visitField(2, VISIT_SCENE_RESTAURANT),
        visitField(3, VISIT_REASON_FRIEND), visitField(5, hostType),
    ]);
}

function encodeVisitLeaveRequest(hostGid, hostType) {
    // gamepb.visitpb.VisitService/LeaveScene: host_gid=1,
    // global_scene_id=2, host_type=4.
    return Buffer.concat([
        visitField(1, hostGid), visitField(2, VISIT_SCENE_RESTAURANT), visitField(4, hostType),
    ]);
}

function staffNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function studyDishLevel(dishId) {
    const dish = strategy.CONFIG?.dishes?.[String(dishId)];
    const level = Number(dish?.condLevel);
    return Number.isFinite(level) && level > 0 ? level : 0;
}

/**
 * Pick exactly one dish: the highest official unlock level among all candidates.
 * Ties are resolved deterministically (shorter plan, higher expected proficiency,
 * then lower dish id); unknown-level candidates are not guessed at.
 */
function chooseHighestStudyCandidate(entries) {
    return (Array.isArray(entries) ? entries : [])
        .map(row => ({
            ...row,
            level: Number(row.level ?? studyDishLevel(row.dishId ?? row.dish_id)) || 0,
            planStudySec: Number(row.planStudySec ?? row.preview?.plan_study_sec) || Number.MAX_SAFE_INTEGER,
            expectedProficiency: Number(row.expectedProficiency ?? row.preview?.expected_proficiency) || 0,
            dishId: String(row.dishId ?? row.dish_id ?? ''),
        }))
        .filter(row => row.level > 0 && /^\d+$/.test(row.dishId))
        .sort((a, b) => b.level - a.level
            || a.planStudySec - b.planStudySec
            || b.expectedProficiency - a.expectedProficiency
            || a.dishId.localeCompare(b.dishId, 'en', { numeric: true }))[0] || null;
}

/**
 * Pick available NPC/friend staff up to the configured cook/waiter targets.
 * Pure selection: the caller still performs the confirmed HireStaff RPC.
 */
function selectStaffHires(policy, employer, candidates, balance) {
    const staffs = Array.isArray(employer?.staffs) ? employer.staffs : [];
    const current = {
        cook: staffs.filter(row => staffNumber(row.job) === STAFF_JOB_COOK).length,
        waiter: staffs.filter(row => staffNumber(row.job) === STAFF_JOB_WAITER).length,
    };
    const targetCook = Math.max(0, Math.floor(staffNumber(policy?.staffCookTarget)));
    const targetWaiter = Math.max(0, Math.floor(staffNumber(policy?.staffWaiterTarget)));
    const maxStaffs = staffNumber(employer?.max_staffs ?? employer?.maxStaffs);
    const tierId = Math.min(3, Math.max(1, Math.floor(staffNumber(policy?.staffHireTier, 3))));
    const reserve = Math.max(0, staffNumber(policy?.coinReserve));
    const result = {
        targets: [], cost: 0, currentCount: staffs.length, maxStaffs, current,
        needed: { cook: Math.max(0, targetCook - current.cook), waiter: Math.max(0, targetWaiter - current.waiter) },
        selected: { cook: 0, waiter: 0 }, reason: null,
    };
    if (!result.needed.cook && !result.needed.waiter) return { ...result, reason: 'target-met' };
    const targetTotal = targetCook + targetWaiter;
    const room = Math.max(0, Math.min(
        maxStaffs > 0 ? maxStaffs - staffs.length : 0,
        targetTotal - staffs.length,
    ));
    if (room <= 0) return { ...result, reason: 'staff-cap' };
    let slots = room;
    let remainingBudget = Math.max(0, staffNumber(balance) - reserve);
    const used = new Set();
    const pool = (Array.isArray(candidates) ? candidates : []).map((candidate, index) => {
        const target = candidate?.target || {};
        const source = staffNumber(target.source);
        const targetId = source === STAFF_SOURCE_FRIEND ? String(target.gid ?? '') : '0';
        const cfgId = source === STAFF_SOURCE_NPC ? String(candidate?.cfg_id ?? candidate?.cfgId ?? '') : '0';
        const costRow = (Array.isArray(candidate?.hire_costs) ? candidate.hire_costs : Array.isArray(candidate?.hireCosts) ? candidate.hireCosts : [])
            .find(row => staffNumber(row?.tier_id ?? row?.tierId) === tierId);
        const wage = staffNumber(costRow?.wage);
        const workingJob = staffNumber(candidate?.working_job ?? candidate?.workingJob);
        const buffs = Array.isArray(candidate?.buffs) ? candidate.buffs : [];
        return {
            source, targetId, cfgId, wage, workingJob, index,
            state: staffNumber(candidate?.state),
            key: `${source}|${source === STAFF_SOURCE_FRIEND ? targetId : cfgId}`,
            buffScore: buffs.reduce((total, buff) => total + staffNumber(buff?.effect_value ?? buff?.effectValue), 0),
        };
    }).filter(row => row.state === STAFF_AVAILABLE
        && [STAFF_SOURCE_NPC, STAFF_SOURCE_FRIEND].includes(row.source)
        && row.wage > 0 && (row.source === STAFF_SOURCE_FRIEND ? Boolean(row.targetId) : Boolean(row.cfgId)));

    let budgetBlocked = false;
    // Fill waiter slots first: available cooks in the game are NPC cooks, while
    // flexible friend candidates are the scarce source for waiter slots.
    for (const job of [STAFF_JOB_WAITER, STAFF_JOB_COOK]) {
        let remaining = Math.min(job === STAFF_JOB_WAITER ? result.needed.waiter : result.needed.cook, slots);
        while (remaining > 0) {
            const eligible = pool.filter(row => !used.has(row.key)
                && (row.workingJob === 0 || row.workingJob === job)
                && (row.source === STAFF_SOURCE_NPC ? row.workingJob === job : true));
            if (!eligible.length) break;
            const options = eligible
                .filter(row => row.wage <= remainingBudget)
                .sort((a, b) => b.buffScore - a.buffScore || a.wage - b.wage || a.index - b.index);
            const picked = options[0];
            if (!picked) { budgetBlocked = true; break; }
            used.add(picked.key);
            remainingBudget -= picked.wage;
            result.targets.push({
                source: picked.source, target_id: picked.targetId, tier_id: tierId,
                job, ark_token: '', cfg_id: picked.cfgId,
            });
            result.cost += picked.wage;
            result.selected[job === STAFF_JOB_WAITER ? 'waiter' : 'cook'] += 1;
            remaining -= 1;
            slots -= 1;
        }
    }
    if (!result.targets.length) {
        result.reason = budgetBlocked ? 'budget' : 'no-candidate';
    } else if (result.selected.cook < result.needed.cook || result.selected.waiter < result.needed.waiter) {
        result.reason = 'partial';
    }
    return result;
}

function error(code, message) {
    return Object.assign(new Error(message), { code });
}

function defaultLog(level, message, meta = {}) {
    try {
        const utils = require('../utils/utils');
        const payload = { module: 'restaurant', ...meta };
        if (level === 'warn') utils.logWarn('餐厅', message, payload);
        else utils.log('餐厅', message, payload);
    } catch { /* Logging cannot interrupt restaurant work. */ }
}

function count(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

/**
 * @param {object} options
 * @param {object} options.network  utils/network (needs sendMsgAsync/withRestaurantScene)
 * @param {() => string} options.file per-account JSON data file
 * @param {() => number} [options.now] server clock in ms
 * @param {() => number} [options.wallNow] local clock for review windows
 * @param {(level: string, message: string, meta?: object) => void} [options.log]
 */
function createRestaurantService({ network, file, now = () => {
    const value = require('../utils/utils').getServerTimeMs?.();
    return value || Date.now();
}, wallNow = Date.now, log = defaultLog }) {
    const store = createRestaurantStore({ file, now: wallNow });
    let inFlight = null;
    let layoutSetUnsupported = false;

    function ownerGid() {
        const gid = network.getUserState?.()?.gid;
        return gid === null || gid === undefined ? '' : String(gid);
    }

    function getPolicy() {
        const data = store.read();
        const policy = policyTools.normalizePolicy(data.policy || {}, { previous: policyTools.DEFAULTS });
        return { data, policy };
    }

    function staffPlanFor(state, policy) {
        if (policy?.autoStaffOptimize !== true || !state) return null;
        return waitModel.recommendStaffTargets({
            level: strategy.levelParams(state.level) || {},
            state,
            dishes: strategy.CONFIG.dishes,
            forecastOrdersPerHour: state.businessForecast?.ordersPerHour,
            maxOrdersPerRun: policy.maxOrdersPerRun,
            pollIntervalMs: policy.pollIntervalMs,
            currentStaff: state.staffByJob || {},
        });
    }

    function layoutWaitContext(state, policy) {
        const level = strategy.levelParams(state?.level) || {};
        const plan = staffPlanFor(state, policy);
        const actualWaiters = Number(state?.staffByJob?.waiter) || 0;
        const waiterCount = Math.max(1, Number(plan?.waiterTarget)
            || Math.max(actualWaiters, Number(policy?.staffWaiterTarget) || 0) || 2);
        const timing = waitModel.menuTiming(state, strategy.CONFIG.dishes);
        return {
            waiterCount,
            batchSize: Math.max(1, Math.min(10, Number(policy?.maxOrdersPerRun) || waitModel.DEFAULTS.batchSize)),
            batchIntervalMs: Math.max(1000, Number(policy?.pollIntervalMs) || waitModel.DEFAULTS.batchIntervalMs),
            diningTimeMs: Math.max(timing.diningTimeMs, Number(level.level_dining_time_ms) || 0),
            seatPatienceMs: Number(level.level_seat_patience_time_ms) || waitModel.DEFAULTS.seatPatienceMs,
        };
    }

    function waitMetricFor(positions, pickups, waitContext) {
        return waitModel.simulateWait({
            tables: waitModel.tableServiceTimes(positions, pickups, LAYOUT_EXIT),
            ...waitContext,
        });
    }

    function metricWithWait(metric, positions, pickups, waitContext) {
        return { ...metric, wait: waitMetricFor(positions, pickups, waitContext) };
    }

    function layoutMetricRank(metric) {
        const wait = metric?.wait || {};
        return [Number(wait.p95WaitMs) || 0, Number(wait.avgWaitMs) || 0,
            Number(metric?.totalSteps) || 0, Number(metric?.serveSteps) || 0];
    }

    function compareLayoutMetrics(left, right) {
        const a = layoutMetricRank(left);
        const b = layoutMetricRank(right);
        for (let index = 0; index < a.length; index++) {
            if (a[index] !== b[index]) return a[index] - b[index];
        }
        return 0;
    }

    function logInfo(message, meta) { log('info', message, meta); }
    function logWarn(message, meta) { log('warn', message, meta); }

    function shanghaiDay(at) {
        try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(at)); }
        catch { return new Date(at).toISOString().slice(0, 10); }
    }

    function emptyMetricTotals() {
        return {
            runs: 0, generatedOrders: 0, acceptedOrders: 0, rejectedOrders: 0, checkouts: 0,
            receipts: 0, coinIncome: 0, expIncome: 0, restockCost: 0, restockCount: 0,
            trashCleaned: 0, errors: 0, layoutOptimizations: 0,
        };
    }

    function normalizeMetrics(value, at) {
        const day = shanghaiDay(at);
        const base = value && typeof value === 'object' ? value : {};
        const totals = { ...emptyMetricTotals(), ...(base.totals && typeof base.totals === 'object' ? base.totals : {}) };
        const daily = base.day === day && base.daily && typeof base.daily === 'object'
            ? { ...emptyMetricTotals(), ...base.daily } : emptyMetricTotals();
        return { startedAt: Number(base.startedAt) || at, day, totals, daily };
    }

    function actionTotals(actions) {
        const add = emptyMetricTotals();
        for (const action of actions || []) {
            if (action?.type === 'processOrders') {
                add.generatedOrders += Number(action.generatedOrders) || 0;
                add.acceptedOrders += Number(action.accepted) || 0;
                add.rejectedOrders += Number(action.rejected) || 0;
                add.checkouts += Number(action.submittedCheckouts) || 0;
                add.receipts += Number(action.receipts) || 0;
                add.coinIncome += Number(action.coinIncome) || 0;
                add.expIncome += Number(action.expIncome) || 0;
            } else if (action?.type === 'restockDish') {
                add.restockCount += Number(action.restocked) || 0;
                add.restockCost += Number(action.spent) || 0;
            } else if (action?.type === 'cleanTrash') {
                add.trashCleaned += Number(action.cleaned) || 0;
            }
        }
        return add;
    }

    function recordRunMetrics(data, state, actions, errors, at) {
        const metrics = normalizeMetrics(data.metrics, at);
        const add = actionTotals(actions);
        add.runs = 1;
        add.errors = Array.isArray(errors) ? errors.length : 0;
        for (const key of Object.keys(emptyMetricTotals())) {
            const delta = Number(add[key]) || 0;
            metrics.totals[key] = (Number(metrics.totals[key]) || 0) + delta;
            metrics.daily[key] = (Number(metrics.daily[key]) || 0) + delta;
        }
        data.metrics = metrics;
        const last = Array.isArray(data.history) && data.history.length ? data.history[data.history.length - 1] : null;
        if (last && at - Number(last.at) < HISTORY_INTERVAL_MS) {
            // Keep the 60-second bucket complete: a 30-second automation cadence
            // must not drop every other run from the history charts.
            for (const key of ['generatedOrders', 'acceptedOrders', 'rejectedOrders', 'checkouts', 'receipts',
                'coinIncome', 'expIncome', 'restockCost', 'restockCount', 'trashCleaned', 'errors', 'runs']) {
                last[key] = (Number(last[key]) || 0) + (Number(add[key]) || 0);
            }
            last.level = Number(state?.level) || last.level || 0;
            last.exp = Number(state?.exp) || last.exp || 0;
            last.scoreTotal = Number(state?.score?.total) || last.scoreTotal || 0;
            last.decorLevel = Number(state?.score?.decorLevel) || last.decorLevel || 0;
            last.ordersOpen = Array.isArray(state?.openOrders) ? state.openOrders.length : last.ordersOpen || 0;
            last.dueOrders = Array.isArray(state?.dueOrderIds) ? state.dueOrderIds.length : last.dueOrders || 0;
            last.trashes = Array.isArray(state?.trashes) ? state.trashes.length : last.trashes || 0;
            last.staff = Number(state?.staffCount) || last.staff || 0;
            last.learners = Number(state?.learnerCount) || last.learners || 0;
            last.forecastOrders = Number(state?.businessForecast?.ordersPerHour) || last.forecastOrders || 0;
            last.forecastCoin = Number(state?.businessForecast?.coinPerHour) || last.forecastCoin || 0;
            last.forecastExp = Number(state?.businessForecast?.expPerHour) || last.forecastExp || 0;
            const slotsNow = Array.isArray(state?.slots) ? state.slots.filter(slot => slot.unlocked && Number(slot.capacity) > 0) : [];
            if (slotsNow.length) last.stockRatioPermyriad = Math.round(slotsNow.reduce((sum, slot) => sum + (Number(slot.remaining) || 0) / Number(slot.capacity), 0) / slotsNow.length * 10000);
            return;
        }
        const slots = Array.isArray(state?.slots) ? state.slots.filter(slot => slot.unlocked && Number(slot.capacity) > 0) : [];
        const stockRatio = slots.length
            ? Math.round(slots.reduce((sum, slot) => sum + (Number(slot.remaining) || 0) / Number(slot.capacity), 0) / slots.length * 10000)
            : 0;
        const sample = {
            at,
            level: Number(state?.level) || 0,
            exp: Number(state?.exp) || 0,
            scoreTotal: Number(state?.score?.total) || 0,
            decorLevel: Number(state?.score?.decorLevel) || 0,
            ordersOpen: Array.isArray(state?.openOrders) ? state.openOrders.length : 0,
            dueOrders: Array.isArray(state?.dueOrderIds) ? state.dueOrderIds.length : 0,
            trashes: Array.isArray(state?.trashes) ? state.trashes.length : 0,
            staff: Number(state?.staffCount) || 0,
            learners: Number(state?.learnerCount) || 0,
            forecastOrders: Number(state?.businessForecast?.ordersPerHour) || 0,
            forecastCoin: Number(state?.businessForecast?.coinPerHour) || 0,
            forecastExp: Number(state?.businessForecast?.expPerHour) || 0,
            stockRatioPermyriad: stockRatio,
            generatedOrders: add.generatedOrders,
            acceptedOrders: add.acceptedOrders,
            rejectedOrders: add.rejectedOrders,
            checkouts: add.checkouts,
            receipts: add.receipts,
            coinIncome: add.coinIncome,
            expIncome: add.expIncome,
            restockCost: add.restockCost,
            restockCount: add.restockCount,
            trashCleaned: add.trashCleaned,
            errors: add.errors,
            runs: add.runs,
        };
        data.history = [...(Array.isArray(data.history) ? data.history : []), sample].slice(-HISTORY_LIMIT);
    }

    async function rpc(routeName, payload = {}) {
        const route = codec.ROUTES[routeName];
        if (!route) throw error('RESTAURANT_INVALID_ARGUMENT', `不支持的餐厅请求: ${routeName}`);
        const wire = codec.encode(route.request, payload);
        const response = await network.sendMsgAsync(route.service, route.method, wire, 4000);
        return codec.decode(route.reply, response.body);
    }

    async function withScene(callback, maxCalls = 7) {
        if (typeof network.withRestaurantScene !== 'function')
            throw error('RESTAURANT_CONNECTION_UPDATE_REQUIRED', '当前连接尚未支持餐厅，请更新程序后重试');
        return network.withRestaurantScene(callback, { maxCalls });
    }

    function decodeInitial(initial) {
        const extension = codec.decodeSceneExtension(initial);
        if (!extension || !extension.restaurant)
            throw error('RESTAURANT_STATE_UNAVAILABLE', '餐厅场景回包缺少餐厅状态');
        return { extension, state: model.normalizeState(extension, now()) };
    }

    function persistSnapshot(state) {
        try {
            const data = store.read();
            if (!data.owner) data.owner = ownerGid();
            data.snapshot = state;
            data.snapshotAt = wallNow();
            store.save(data);
        } catch (failure) {
            logWarn(`保存餐厅快照失败：${failure.message}`, { event: 'restaurant_snapshot_save', result: 'error' });
        }
    }

    async function getState({ refresh = false } = {}) {
        let lastFailure;
        for (let attempt = 0; attempt < 5; attempt++) {
            try {
                return await withScene(async ({ initial, assertCurrent }) => {
                    let { state } = decodeInitial(initial);
                    if (refresh) {
                        const reply = await rpc('getRestaurant', {});
                        assertCurrent();
                        if (reply?.restaurant) state = model.normalizeState({ restaurant: reply.restaurant }, now());
                    }
                    persistSnapshot(state);
                    return state;
                }, refresh ? 5 : 4);
            } catch (failure) {
                lastFailure = failure;
                if (failure?.code !== 'RESTAURANT_BUSY' || attempt === 4) throw failure;
                const delay = [500, 1000, 1800, 2800][attempt] + Math.floor(Math.random() * 200);
                await new Promise(resolve => setTimeout(resolve, delay));
            }
        }
        throw lastFailure;
    }

    function snapshot() {
        const data = store.read();
        return { snapshot: data.snapshot, snapshotAt: data.snapshotAt, policy: data.policy, lastRun: data.lastRun, lastError: data.lastError };
    }

    function getAutomation() {
        const { data, policy } = getPolicy();
        return {
            policy,
            lastRun: data.lastRun || null,
            lastError: data.lastError || null,
            snapshotAt: data.snapshotAt || 0,
            orderBatchCap: Number(data.orderBatchCap) || 0,
            flowControl: data.orderFlowControl || null,
            layoutAuto: data.layoutAuto || null,
            staffAuto: data.staffAuto || null,
            staffPlan: data.snapshot ? staffPlanFor(data.snapshot, policy) : null,
            studyAuto: data.studyAuto || null,
            taskAuto: data.taskAuto || null,
            strategy: data.snapshot ? strategy.forecast(data.snapshot, data.snapshot.level) : null,
            dashboard: data.snapshot ? strategy.profitDashboard(data.snapshot) : null,
        };
    }

    function getMetrics(limit = 240) {
        const data = store.read();
        const max = Math.max(1, Math.min(HISTORY_LIMIT, Number(limit) || 240));
        return {
            metrics: data.metrics || null,
            history: Array.isArray(data.history) ? data.history.slice(-max) : [],
            layoutAuto: data.layoutAuto || null,
            staffAuto: data.staffAuto || null,
            studyAuto: data.studyAuto || null,
            snapshotAt: data.snapshotAt || 0,
            dashboard: data.snapshot ? strategy.profitDashboard(data.snapshot) : null,
        };
    }

    function setAutomation(value) {
        if (inFlight) throw error('RESTAURANT_BUSY', '餐厅自动化正在执行，请稍后再改设置');
        const data = store.read();
        data.policy = policyTools.normalizePolicy(value, { previous: data.policy || policyTools.DEFAULTS });
        if (!data.owner) data.owner = ownerGid();
        store.save(data);
        logInfo(`餐厅自动化设置已更新：${data.policy.enabled ? '开启' : '关闭'}，自动下单=${data.policy.autoOrders}，自动补菜=${data.policy.autoRestock}，菜单优化=${data.policy.autoReplace}，自动研究=${data.policy.autoResearch}，自动布局=${data.policy.autoLayout}，结账=${data.policy.checkoutDue}，清理=${data.policy.cleanTrash}，自动补员工=${data.policy.autoHire}`, {
            event: 'restaurant_automation_setting', result: 'saved',
        });
        return data.policy;
    }

    function pruneSubmitted(data, state, at) {
        const openClientIds = new Set((state.openOrders || []).map(order => order.clientOrderId).filter(Boolean));
        const openOrderIds = new Set((state.openOrders || []).map(order => order.orderId).filter(Boolean));
        for (const [id, timestamp] of Object.entries(data.submittedOrders || {})) {
            if (!openClientIds.has(id) || !Number.isFinite(Number(timestamp)) || at - Number(timestamp) > ORDER_SUBMIT_TTL_MS)
                delete data.submittedOrders[id];
        }
        for (const [id, timestamp] of Object.entries(data.submittedCheckouts || {})) {
            if (!openOrderIds.has(id) || !Number.isFinite(Number(timestamp)) || at - Number(timestamp) > CHECKOUT_TTL_MS)
                delete data.submittedCheckouts[id];
        }
    }

    function buildGeneratedOrders(state, data, policy, atServer) {
        if (policy.autoOrders !== true) return { orders: [], nextLastOrderAt: Number(data.lastOrderAt) || 0 };
        const level = strategy.levelParams(state.level);
        const interval = Math.max(1000, Number(level?.enter_interval_ms) || 6000);
        const totalLimit = Math.max(1, Number(level?.total_limit) || 19);
        const last = Number(data.lastOrderAt) || 0;
        // Preserve the fractional natural arrival remainder so the long-run
        // rate matches enter_interval_ms instead of losing a few seconds a run.
        const base = last > 0 && atServer - last <= Math.max(120000, interval * 20)
            ? last
            : atServer - interval;
        const elapsed = Math.max(0, atServer - base);
        const policyCap = Math.max(1, Math.min(10, Number(policy.maxOrdersPerRun) || 5));
        const cap = Math.max(1, Math.min(policyCap, Number(data.orderBatchCap) || policyCap));
        const capacity = Math.max(0, totalLimit - (state.openOrders?.length || 0));
        const count = Math.min(cap, Math.floor(elapsed / interval), capacity);
        if (count <= 0) return { orders: [], nextLastOrderAt: last };
        const used = new Set((state.openOrders || []).map(order => String(order.placeId)));
        const places = [];
        for (let place = 1; place <= totalLimit && places.length < count; place++) {
            if (!used.has(String(place))) places.push(String(place));
        }
        const seq = Number(data.orderSequence) || 0;
        const orders = places.map((placeId, index) => ({
            place_id: placeId,
            client_order_id: `${Math.floor(atServer)}${String((seq + index + 1) % 1000).padStart(3, '0')}`,
        }));
        return { orders, nextLastOrderAt: base + orders.length * interval };
    }

    async function recipeProgressInScene(data, assertCurrent) {
        if (data.recipeProgress && wallNow() - Number(data.recipeCheckedAt || 0) < 30 * 60 * 1000) {
            return data.recipeProgress;
        }
        const reply = await rpc('recipeProgress', {});
        assertCurrent();
        const progress = { ...reply, recipes: model.normalizeLongMapKeys(reply.recipes) };
        data.recipeProgress = progress;
        data.recipeCheckedAt = wallNow();
        return progress;
    }

    async function readRestaurantCoinBalance() {
        const warehouse = require('../services/warehouse');
        const bag = await warehouse.getBag();
        const items = warehouse.getBagItems(bag);
        const row = (items || []).find(item => Number(item.id ?? item.item_id) === strategy.COIN_ITEM_ID);
        return Number(row?.count ?? row?.amount ?? 0) || 0;
    }

    async function processOrdersInScene(state, data, assertCurrent) {
        const at = wallNow();
        const atServer = now();
        const policy = data.policy || {};
        pruneSubmitted(data, state, at);
        const legacy = model.buildOrderPayload(state, {
            now: atServer,
            submitOrders: policy.submitOrders === true,
            checkoutDue: policy.checkoutDue !== false,
            skipOrders: new Set(Object.keys(data.submittedOrders || {})),
            skipCheckouts: new Set(Object.keys(data.submittedCheckouts || {})),
        });
        const generatedResult = buildGeneratedOrders(state, data, policy, atServer);
        const generated = generatedResult.orders;
        const orders = [...(legacy?.orders || []), ...generated];
        const checkouts = legacy?.checkout_order_ids || [];
        if (!orders.length && !checkouts.length) return null;
        const payload = { orders, checkout_order_ids: checkouts, timestamp: String(atServer) };
        for (const order of orders) data.submittedOrders[order.client_order_id] = at;
        for (const orderId of checkouts) data.submittedCheckouts[orderId] = at;
        store.save(data);
        assertCurrent();
        const reply = await rpc('processOrders', payload);
        assertCurrent();
        if (generated.length) {
            const capacityRejected = countCapacityRejections(reply.rejected_orders);
            data.orderBatchCap = nextOrderBatchCapacity({
                previousCap: Number(data.orderBatchCap) || Number(policy.maxOrdersPerRun) || 5,
                policyCap: policy.maxOrdersPerRun,
                generatedCount: generated.length,
                capacityRejected,
            });
            data.orderSequence = ((Number(data.orderSequence) || 0) + generated.length) % 1000;
            data.lastOrderAt = generatedResult.nextLastOrderAt || atServer;
            const flow = reply.flow_control || null;
            data.orderFlowControl = flow ? { at: atServer, ...flow } : null;
            store.save(data);
        }
        const receiptRows = Array.isArray(reply.receipts) ? reply.receipts : [];
        const result = {
            type: 'processOrders',
            submittedOrders: orders.length,
            generatedOrders: generated.length,
            submittedCheckouts: checkouts.length,
            accepted: Array.isArray(reply.accepted_orders) ? reply.accepted_orders.length : 0,
            rejected: Array.isArray(reply.rejected_orders) ? reply.rejected_orders.length : 0,
            receipts: receiptRows.length,
            coinIncome: receiptRows.reduce((sum, row) => sum + Number(row?.coin || 0), 0),
            expIncome: receiptRows.reduce((sum, row) => sum + Number(row?.exp || 0), 0),
            rejectedCheckouts: Array.isArray(reply.rejected_checkouts) ? reply.rejected_checkouts.length : 0,
            flowControl: reply.flow_control || null,
            rejectedOrders: Array.isArray(reply.rejected_orders) ? reply.rejected_orders.map(row => ({
                placeId: String(row.place_id || ''), reason: row.reason, clientOrderId: String(row.client_order_id || ''),
            })) : [],
        };
        logInfo(`餐厅订单处理：新订单 ${result.generatedOrders} 单（共提交 ${result.submittedOrders} 单）/ 结账 ${result.submittedCheckouts} 单，接受 ${result.accepted}，拒绝 ${result.rejected}，结账回执 ${result.receipts}`, {
            event: 'restaurant_process_orders', result: 'ok', accepted: result.accepted, rejected: result.rejected,
            generated: result.generatedOrders, receipts: result.receipts, coinIncome: result.coinIncome, expIncome: result.expIncome, flowControl: result.flowControl,
        });
        return result;
    }

    async function cleanTrashInScene(state, assertCurrent) {
        const payload = model.buildCleanPayload(state, ownerGid());
        if (!payload) return null;
        assertCurrent();
        const reply = await rpc('cleanTrash', payload);
        assertCurrent();
        const result = {
            type: 'cleanTrash',
            submitted: payload.trash_ids.length,
            cleaned: count(reply.cleaned_count),
            rewards: Array.isArray(reply.rewards) ? reply.rewards.length : 0,
        };
        logInfo(`餐厅清理垃圾：提交 ${result.submitted} 处，确认清理 ${result.cleaned} 处，奖励 ${result.rewards} 项`, {
            event: 'restaurant_clean_trash', result: 'ok', cleaned: result.cleaned, rewards: result.rewards,
        });
        return result;
    }

    async function refreshInScene(assertCurrent) {
        const reply = await rpc('getRestaurant', {});
        assertCurrent();
        if (!reply?.restaurant) throw error('RESTAURANT_STATE_UNAVAILABLE', '刷新餐厅状态失败');
        return model.normalizeState({ restaurant: reply.restaurant }, now());
    }

    async function runAutomation() {
        if (inFlight) return { ok: true, skipped: 'busy' };
        const restoration = await restoreAutoLayoutIfNeeded();
        if (restoration.attempted && restoration.restored === false) {
            return { ok: false, error: `餐厅布局自动回滚失败：${restoration.error || '未知错误'}`, code: 'RESTAURANT_LAYOUT_ROLLBACK_FAILED' };
        }
        if (restoration.cooldown) {
            return { ok: false, error: '餐厅布局自动回滚正在冷却重试，本周期不提交订单', code: 'RESTAURANT_LAYOUT_ROLLBACK_COOLDOWN' };
        }
        const { data, policy } = getPolicy();
        if (!policy.enabled) return { ok: true, skipped: 'disabled' };
        const task = (async () => {
            const currentData = { ...data, policy };
            if (!currentData.owner) currentData.owner = ownerGid();
            try {
                const pauseRemainMs = require('../models/store').getPauseRemainMs?.(String(process.env.FARM_ACCOUNT_ID || '')) || 0;
                if (pauseRemainMs > 0) {
                    currentData.lastRun = { at: wallNow(), skipped: 'paused', remainingMs: pauseRemainMs };
                    store.save(currentData);
                    return { ok: true, skipped: 'paused' };
                }
            } catch { /* Pause lookup is optional; the send gate still has final authority. */ }
            const actions = [];
            const errors = [];
            try {
                const result = await withScene(async ({ initial, assertCurrent }) => {
                    let { state } = decodeInitial(initial);
                    if (!state.isCreated) return { state, skipped: 'not-created' };
                    const drainSlots = new Set();
                    if (policy.autoReplace || policy.autoResearch) {
                        try {
                            const progress = await recipeProgressInScene(currentData, assertCurrent);
                            if (policy.autoReplace) {
                                const lowRatio = Math.min(0.5, Math.max(0.01, Number(strategy.CONFIG.cfg.lowStockThresholdPermyriad) / 10000));
                                const allPlans = strategy.planReplacement(state, state.level, progress);
                                const plans = [];
                                for (const plan of allPlans) {
                                    const slot = (state.slots || []).find(row => String(row.slotId) === String(plan.slotId));
                                    if (slot && Number(slot.capacity) > 0 && Number(slot.remaining) > Number(slot.capacity) * lowRatio) {
                                        // Let the old dish sell down first instead of replacing
                                        // mostly-full stock and losing its prepaid value.
                                        drainSlots.add(String(slot.slotId));
                                    } else {
                                        plans.push(plan);
                                    }
                                }
                                if (plans.length) {
                                    const replaced = [];
                                    for (const plan of plans) {
                                        assertCurrent();
                                        const reply = await rpc('replaceDish', { slot_id: plan.slotId, dish_id: plan.toDishId });
                                        assertCurrent();
                                        replaced.push({ ...plan, slot: reply.slot || null });
                                    }
                                    actions.push({ type: 'replaceDish', replaced });
                                    logInfo(`餐厅菜品优化：更换 ${replaced.length} 个档口`, {
                                        event: 'restaurant_replace_dish', result: 'submitted', replaced,
                                    });
                                    state = await refreshInScene(assertCurrent);
                                }
                            }
                            if (policy.autoResearch && Number(currentData.researchTrialWaitUntil || 0) <= wallNow()) {
                                const candidate = strategy.planResearch(state, state.level, progress, Number.MAX_SAFE_INTEGER, 0);
                                if (candidate) {
                                    let balance = await readRestaurantCoinBalance();
                                    const reserve = Math.max(0, Number(policy.coinReserve) || 0);
                                    if (balance - reserve >= candidate.cost) {
                                        const recipe = progress?.recipes?.[String(candidate.dishId)]
                                            || Object.values(progress?.recipes || {}).find(row => String(row?.dish_id) === String(candidate.dishId));
                                        const trialState = recipe?.trial_progress || {};
                                        let ingredientIds = (currentData.researchTrialIngredients?.[String(candidate.dishId)]
                                            || trialState.ingredient_ids || [])
                                            .map(String).filter(Boolean);
                                        const expectedIngredients = Number(strategy.CONFIG.dishes?.[String(candidate.dishId)]?.ingredientCount) || 0;
                                        if (!ingredientIds.length && trialState.can_reveal === true
                                            && ingredientIds.length < expectedIngredients) {
                                            assertCurrent();
                                            const reveal = await rpc('revealRecipe', { dish_id: candidate.dishId });
                                            assertCurrent();
                                            ingredientIds = (Array.isArray(reveal.ingredient_ids) ? reveal.ingredient_ids : [])
                                                .map(String).filter(Boolean);
                                            currentData.researchTrialIngredients = {
                                                ...(currentData.researchTrialIngredients || {}),
                                                [String(candidate.dishId)]: ingredientIds,
                                            };
                                            logInfo(`餐厅菜谱试配提示：${candidate.dishId} 已揭示 ${ingredientIds.length} 种食材`, {
                                                event: 'restaurant_reveal_recipe', result: 'submitted', dishId: candidate.dishId,
                                                count: ingredientIds.length, costs: reveal.costs || [],
                                            });
                                            balance = await readRestaurantCoinBalance();
                                        }
                                        if (!ingredientIds.length) {
                                            currentData.researchTrialWaitUntil = wallNow() + 30 * 60 * 1000;
                                            throw error('RESTAURANT_TRIAL_UNAVAILABLE', '菜谱试配缺少可用食材/揭示结果，未发起研究');
                                        }
                                        if (balance - reserve < candidate.cost) {
                                            throw error('RESTAURANT_STUDY_BUDGET', '提供试配提示后金币不足以保留研究预算');
                                        }
                                        assertCurrent();
                                        const trial = await rpc('trialRecipe', { dish_id: candidate.dishId, ingredient_ids: ingredientIds });
                                        assertCurrent();
                                        if (trial.matched !== true) {
                                            currentData.researchTrialWaitUntil = wallNow() + 30 * 60 * 1000;
                                            throw error('RESTAURANT_TRIAL_NOT_MATCHED', '菜谱试配未匹配，未发起研究');
                                        }
                                        assertCurrent();
                                        const reply = await rpc('researchRecipe', { dish_id: candidate.dishId });
                                        assertCurrent();
                                        actions.push({ type: 'researchRecipe', candidate, costs: reply.costs || [], recipe: reply.recipe || null });
                                        logInfo(`餐厅菜谱研究：${candidate.dishId}，预计每份提升 ${candidate.gainPerServing}`, {
                                            event: 'restaurant_research_recipe', result: 'submitted', dishId: candidate.dishId, cost: candidate.cost,
                                        });
                                        delete currentData.researchTrialIngredients?.[String(candidate.dishId)];
                                        currentData.recipeCheckedAt = 0;
                                    }
                                }
                            }
                        } catch (failure) {
                            errors.push({ action: 'recipeStrategy', code: failure.code || '', message: failure.message });
                            logWarn(`餐厅菜谱策略失败：${failure.message}`, { event: 'restaurant_recipe_strategy', result: 'error' });
                        }
                    }
                    if (policy.cleanTrash) {
                        try {
                            const action = await cleanTrashInScene(state, assertCurrent);
                            if (action) actions.push(action);
                        } catch (failure) {
                            errors.push({ action: 'cleanTrash', code: failure.code || '', message: failure.message });
                            logWarn(`餐厅清理失败：${failure.message}`, { event: 'restaurant_clean_trash', result: 'error' });
                        }
                    }
                    if (policy.checkoutDue || policy.submitOrders || policy.autoOrders) {
                        try {
                            const action = await processOrdersInScene(state, currentData, assertCurrent);
                            if (action) actions.push(action);
                        } catch (failure) {
                            errors.push({ action: 'processOrders', code: failure.code || '', message: failure.message });
                            logWarn(`餐厅订单处理失败：${failure.message}`, { event: 'restaurant_process_orders', result: 'error' });
                        }
                    }
                    if (policy.autoRestock) {
                        try {
                            const balance = await readRestaurantCoinBalance();
                            const plan = strategy.planRestock(state, balance, policy.coinReserve, drainSlots);
                            if (plan.plans.length) {
                                const reserve = Math.max(0, Number(plan.reserve ?? policy.coinReserve) || 0);
                                const items = [];
                                let remainingBalance = balance;
                                let stoppedForReserve = false;
                                for (const item of plan.plans) {
                                    assertCurrent();
                                    // The plan is based on the configured price; a server
                                    // price change can make the next item cross the coin
                                    // reserve. Re-check before every spend, not only once.
                                    const estimate = Math.max(0, Number(item.cost) || 0);
                                    if (remainingBalance - estimate < reserve) {
                                        stoppedForReserve = true;
                                        break;
                                    }
                                    const reply = await rpc('restockDish', {
                                        slot: { slot_id: item.slotId, dish_id: item.dishId, count: String(item.count) },
                                    });
                                    assertCurrent();
                                    const costs = Array.isArray(reply.costs) ? reply.costs : [];
                                    const spent = costs.find(row => Number(row.id) === strategy.COIN_ITEM_ID);
                                    remainingBalance -= Number(spent?.count) || item.cost;
                                    items.push({ ...item, costs });
                                    if (remainingBalance < reserve) {
                                        stoppedForReserve = true;
                                        break;
                                    }
                                }
                                if (items.length) {
                                    const action = {
                                        type: 'restockDish', restocked: items.length, items,
                                        coinBalanceBefore: balance, estimatedCoinBalanceAfter: remainingBalance,
                                        spent: Math.max(0, balance - remainingBalance), reserve, stoppedForReserve,
                                    };
                                    actions.push(action);
                                    logInfo(`餐厅自动补菜：${items.length} 个低于阈值的档口已补满，金币 ${balance.toFixed(0)} → ${remainingBalance.toFixed(0)}${stoppedForReserve ? '；因保留金币线提前停止' : ''}`, {
                                        event: 'restaurant_restock_dish', result: 'submitted', slots: items.length,
                                        coinBalanceBefore: balance, coinBalanceAfter: remainingBalance,
                                        reserve, stoppedForReserve,
                                    });
                                } else if (stoppedForReserve) {
                                    logWarn('餐厅自动补菜已取消：当前余额不足以跨过保留金币线', {
                                        event: 'restaurant_restock_dish', result: 'skipped', reason: 'reserve',
                                        coinBalance: remainingBalance, reserve,
                                    });
                                }
                            }
                        } catch (failure) {
                            errors.push({ action: 'restockDish', code: failure.code || '', message: failure.message });
                            logWarn(`餐厅自动补菜失败：${failure.message}`, { event: 'restaurant_restock_dish', result: 'error' });
                        }
                    }
                    if (actions.length) {
                        try { state = await refreshInScene(assertCurrent); }
                        catch (failure) {
                            errors.push({ action: 'refresh', code: failure.code || '', message: failure.message });
                            logWarn(`餐厅状态刷新失败：${failure.message}`, {
                                event: 'restaurant_refresh', result: 'error', code: failure.code || '',
                            });
                        }
                    }
                    return { state };
                }, 10);
                const state = result.state;
                const noTableAction = actions.find(action => action.type === 'processOrders'
                    && Number(action.generatedOrders) > 0
                    && Array.isArray(action.rejectedOrders)
                    && action.rejectedOrders.length === Number(action.generatedOrders)
                    && action.rejectedOrders.every(row => Number(row.reason) === 7));
                if (noTableAction && currentData.layoutAuto?.pendingValidation) {
                    const pending = currentData.layoutAuto.pendingValidation;
                    const failures = Number(pending.failures || 0) + 1;
                    currentData.layoutAuto = {
                        ...currentData.layoutAuto,
                        lastError: 'PLACE_REJECT_NO_TABLE',
                        pendingValidation: {
                            ...pending, failures, lastFailureAt: wallNow(), lastFailure: 'PLACE_REJECT_NO_TABLE',
                        },
                    };
                    if (failures >= 2) {
                        currentData.layoutAuto.needsRestore = true;
                        currentData.policy = { ...currentData.policy, autoLayout: false };
                        logWarn('餐厅自动布局连续被 NO_TABLE 拒绝，已标记恢复上一版布局并关闭 autoLayout', {
                            event: 'restaurant_layout_validation', result: 'rollback_pending',
                            failures, tableCount: (state?.layout?.coverCount ?? null),
                        });
                    } else {
                        logWarn('餐厅自动布局后出现 NO_TABLE 拒单，继续观察下一周期再决定是否回滚', {
                            event: 'restaurant_layout_validation', result: 'retry', failures,
                        });
                    }
                }
                currentData.lastRun = {
                    at: wallNow(), serverNow: now(), actions, errors,
                    skipped: result.skipped || null,
                };
                currentData.lastError = errors[0]?.message || null;
                currentData.snapshot = state;
                currentData.snapshotAt = wallNow();
                currentData.owner = ownerGid() || currentData.owner;
                recordRunMetrics(currentData, state, actions, errors, currentData.snapshotAt);
                store.save(currentData);
                try { await maybeAutoHire(currentData.policy, state); }
                catch (failure) { logWarn(`餐厅自动补员工调度失败：${failure.message}`, { event: 'restaurant_hire_staff', result: 'error' }); }
                try { await maybeAutoLayout(currentData.policy, state); }
                catch (failure) { logWarn(`餐厅自动布局调度失败：${failure.message}`, { event: 'restaurant_layout_optimize', result: 'error' }); }
                try { await maybeAutoStudy(policy); }
                catch (failure) { logWarn(`餐厅自动偷学调度失败：${failure.message}`, { event: 'restaurant_study_dispatch', result: 'error' }); }
                try { await maybeAutoRestaurantTasks(currentData.policy); }
                catch (failure) { logWarn(`餐厅自动任务调度失败：${failure.message}`, { event: 'restaurant_task_claim', result: 'error' }); }
                return {
                    ok: errors.length === 0, skipped: result.skipped || null, actions, errors, state,
                    error: errors[0]?.message || null, code: errors[0]?.code || '',
                };
            } catch (failure) {
                currentData.lastRun = { at: wallNow(), actions, errors: [...errors, { action: 'run', code: failure.code || '', message: failure.message }] };
                currentData.lastError = failure.message;
                try {
                    recordRunMetrics(currentData, currentData.snapshot || {}, actions, currentData.lastRun.errors, currentData.lastRun.at);
                    store.save(currentData);
                } catch { /* Preserve the original failure. */ }
                logWarn(`餐厅自动化失败：${failure.message}`, { event: 'restaurant_automation', result: 'error', code: failure.code || '' });
                return { ok: false, actions, errors: currentData.lastRun.errors, code: failure.code || '', error: failure.message };
            }
        })();
        inFlight = task;
        try { return await task; }
        finally { if (inFlight === task) inFlight = null; }
    }

    function isTransientReadFailure(failure) {
        return /网络繁忙|server is busy/i.test(String(failure?.message || ''));
    }

    async function readTaskInfoInScene(assertCurrent) {
        const proto = require('../utils/proto');
        if (!proto.types.TaskInfoRequest) await proto.loadProto();
        const types = proto.types;
        const request = types.TaskInfoRequest.encode(
            types.TaskInfoRequest.create({ global_scene_id: 3 }),
        ).finish();
        const response = await network.sendMsgAsync('gamepb.taskpb.TaskService', 'TaskInfo', request, 4000);
        assertCurrent();
        return types.TaskInfoReply.decode(response.body);
    }

    async function claimTaskRewardInScene(taskId, assertCurrent) {
        const proto = require('../utils/proto');
        if (!proto.types.ClaimTaskRewardRequest) await proto.loadProto();
        const types = proto.types;
        const request = types.ClaimTaskRewardRequest.encode(
            types.ClaimTaskRewardRequest.create({ id: String(taskId), do_shared: false }),
        ).finish();
        const response = await network.sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimTaskReward', request, 4000);
        assertCurrent();
        return types.ClaimTaskRewardReply.decode(response.body);
    }

    async function claimDailyRewardInScene(type, pointIds, assertCurrent) {
        const proto = require('../utils/proto');
        if (!proto.types.ClaimDailyRewardRequest) await proto.loadProto();
        const types = proto.types;
        const request = types.ClaimDailyRewardRequest.encode(
            types.ClaimDailyRewardRequest.create({ type: Number(type), point_ids: pointIds.map(String) }),
        ).finish();
        const response = await network.sendMsgAsync('gamepb.taskpb.TaskService', 'ClaimDailyReward', request, 4000);
        assertCurrent();
        return types.ClaimDailyRewardReply.decode(response.body);
    }

    async function maybeAutoRestaurantTasks(policy) {
        if (policy?.autoRestaurantTasks !== true) return null;
        const previous = store.read().taskAuto || {};
        const nowAt = wallNow();
        if (Number(previous.nextCheckAt) > nowAt) return null;
        try {
            return await withScene(async ({ assertCurrent }) => {
                const before = await readTaskInfoInScene(assertCurrent);
                const summary = restaurantTasks.summarizeRestaurantTasks(before.task_info);
                const ids = summary.claimableIds.slice(0, 3);
                const claimed = [];
                for (const id of ids) {
                    const reply = await claimTaskRewardInScene(id, assertCurrent);
                    claimed.push({ id, items: Array.isArray(reply.items) ? reply.items : [] });
                }
                let after = ids.length ? await readTaskInfoInScene(assertCurrent) : before;
                let result = restaurantTasks.summarizeRestaurantTasks(after.task_info);
                const activeClaimed = [];
                const activeGroup = result.claimableActiveRewards[0];
                if (activeGroup) {
                    const reply = await claimDailyRewardInScene(activeGroup.type, activeGroup.pointIds, assertCurrent);
                    activeClaimed.push({
                        type: activeGroup.type, pointIds: activeGroup.pointIds,
                        items: Array.isArray(reply.items) ? reply.items : [],
                    });
                    after = await readTaskInfoInScene(assertCurrent);
                    result = restaurantTasks.summarizeRestaurantTasks(after.task_info);
                }
                try {
                    const current = store.read();
                    current.taskAuto = {
                        lastCheckAt: nowAt,
                        nextCheckAt: nowAt + ((result.claimableIds.length || result.claimableActiveRewards.length) ? 2 * 60 * 1000 : 5 * 60 * 1000),
                        claimedIds: claimed.map(row => row.id), claimableIds: result.claimableIds,
                        activeClaimed, claimableActiveRewards: result.claimableActiveRewards,
                        counts: result.counts, activeCounts: result.activeCounts, lastError: null,
                    };
                    store.save(current);
                } catch { /* Preserve the task result. */ }
                if (claimed.length || activeClaimed.length) {
                    logInfo(`餐厅自动任务：已领取 ${claimed.length} 个任务 / ${activeClaimed.length} 组活跃奖励`, {
                        event: 'restaurant_task_claim', result: 'ok', taskIds: claimed.map(row => row.id),
                        activeTypes: activeClaimed.map(row => row.type),
                    });
                }
                return {
                    claimed: claimed.length, claimedIds: claimed.map(row => row.id),
                    activeClaimed, claimableIds: result.claimableIds,
                    claimableActiveRewards: result.claimableActiveRewards, counts: result.counts,
                };
            }, 10);
        } catch (failure) {
            try {
                const current = store.read();
                current.taskAuto = { ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 5 * 60 * 1000, lastError: failure.message };
                store.save(current);
            } catch { /* Preserve the task failure. */ }
            logWarn(`餐厅自动任务失败：${failure.message}`, { event: 'restaurant_task_claim', result: 'error' });
            return { ok: false, error: failure.message };
        }
    }

    async function readAux(routeName) {
        if (!AUX_ROUTES.has(routeName)) throw error('RESTAURANT_INVALID_ARGUMENT', '不支持的餐厅只读页面');
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                return await withScene(async ({ initial, assertCurrent }) => {
                    let route = routeName;
                    let payload = {};
                    if (routeName === 'restaurantTasks') {
                        const taskReply = await readTaskInfoInScene(assertCurrent);
                        return {
                            ...restaurantTasks.summarizeRestaurantTasks(taskReply.task_info),
                            globalSceneId: 3,
                            taskInfo: taskReply.task_info || null,
                        };
                    }
                    if (routeName === 'layoutSet') {
                        const { state } = decodeInitial(initial);
                        route = 'layout';
                        payload = { layout_id: state.layout?.layoutId || '0' };
                    }
                    const reply = await rpc(route, payload);
                    assertCurrent();
                    if (routeName === 'layoutSet') {
                        const currentLayout = reply.layout || {};
                        const activeId = String(currentLayout.layout_id || '0');
                        const attempts = [];
                        let setReply = null;
                        let layoutSetError = null;
                        if (!layoutSetUnsupported) {
                            try {
                                setReply = await rpc('getLayoutSet', {});
                                assertCurrent();
                                attempts.push({ method: 'rpc', ok: true });
                            } catch (failure) {
                                layoutSetError = failure.message;
                                attempts.push({ method: 'rpc', ok: false, error: layoutSetError });
                                if (/\b1020002\b/.test(String(layoutSetError))) layoutSetUnsupported = true;
                            }
                        } else {
                            layoutSetError = 'GetLayoutSet 未注册（1020002）';
                            attempts.push({ method: 'rpc', ok: false, skipped: true, error: layoutSetError });
                        }
                        if (Array.isArray(setReply?.layout_set?.briefs) && setReply.layout_set.briefs.length) {
                            return {
                                ...reply,
                                layout_set: setReply.layout_set,
                                products: setReply.products || [],
                                expansion: setReply.expansion || reply.expansion || null,
                                layoutSetSource: 'rpc',
                                layoutSetKnown: true,
                                layoutSetAttempts: attempts,
                            };
                        }

                        // Secondary: the server may expose each saved layout through
                        // GetLayout even though the list RPC is not registered.
                        const probed = new Map();
                        for (const scheme of layoutSchemesConfig.schemes || []) {
                            const id = String(scheme.id);
                            try {
                                const probe = await rpc('layout', { layout_id: id });
                                assertCurrent();
                                const probeLayout = probe.layout || {};
                                const probeId = String(probeLayout.layout_id || id);
                                if (!probeId) throw new Error('GetLayout 未返回 layout_id');
                                probed.set(probeId, {
                                    layout_id: probeId,
                                    name: String(probeLayout.name || scheme.name || ''),
                                    active: probeId === activeId,
                                    has_saved_layout: true,
                                    last_save_at: String(probeLayout.last_save_at || ''),
                                    version: String(probeLayout.version || ''),
                                });
                                attempts.push({ method: 'getLayout', layoutId: id, ok: true });
                            } catch (failure) {
                                attempts.push({ method: 'getLayout', layoutId: id, ok: false, error: failure.message });
                            }
                        }
                        if (probed.size > 1) {
                            return {
                                ...reply,
                                layout_set: { active_layout_id: activeId, briefs: [...probed.values()] },
                                products: setReply?.products || [],
                                expansion: setReply?.expansion || reply.expansion || null,
                                layoutSetSource: 'getLayout-probe',
                                layoutSetKnown: true,
                                layoutSetAttempts: attempts,
                                ...(layoutSetError ? { layoutSetError } : {}),
                                ...(layoutSetUnsupported ? { layoutSetUnsupported: true } : {}),
                            };
                        }

                        // Tertiary: never fabricate ownership/active state; use the
                        // official static scheme names and mark the result unknown.
                        const staticBriefs = (layoutSchemesConfig.schemes || []).map(scheme => ({
                            layout_id: String(scheme.id),
                            name: String(scheme.name || ''),
                            active: String(scheme.id) === activeId,
                            has_saved_layout: String(scheme.id) === activeId ? true : null,
                            last_save_at: '',
                            version: '',
                            ownership_unknown: true,
                        }));
                        return {
                            ...reply,
                            layout_set: { active_layout_id: activeId, briefs: staticBriefs },
                            products: setReply?.products || [],
                            expansion: setReply?.expansion || reply.expansion || null,
                            layoutSetSource: 'static-config',
                            layoutSetKnown: false,
                            layoutSetAttempts: attempts,
                            ...(layoutSetError ? { layoutSetError } : {}),
                            ...(layoutSetUnsupported ? { layoutSetUnsupported: true } : {}),
                        };
                    }
                    if (routeName === 'recipeProgress') {
                        return { ...reply, recipes: model.normalizeLongMapKeys(reply.recipes) };
                    }
                    if (routeName === 'employment') {
                        return { ...reply, employeeSummary: employeeSummary(reply.employee_state || reply.employeeState || {}) };
                    }
                    return reply;
                }, 10);
            } catch (failure) {
                if (attempt < 3 && (isTransientReadFailure(failure) || failure?.code === 'RESTAURANT_BUSY')) {
                    await new Promise(resolve => setTimeout(resolve, [400, 900, 1600][attempt]));
                    continue;
                }
                throw failure;
            }
        }
        throw error('RESTAURANT_READ_FAILED', '餐厅只读页面读取失败');
    }

    async function placeOrder({ placeId, clientOrderId }) {
        const place = String(placeId ?? '');
        const clientId = String(clientOrderId || `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`);
        if (!/^\d+$/.test(place) || !/^\d+$/.test(clientId))
            throw error('RESTAURANT_INVALID_ARGUMENT', '下单参数必须是整数');
        return withScene(async ({ assertCurrent }) => {
            const reply = await rpc('processOrders', {
                orders: [{ place_id: place, client_order_id: clientId }],
                timestamp: String(now()),
            });
            assertCurrent();
            return { ok: true, placeId: place, clientOrderId: clientId, reply };
        }, 4);
    }

    async function restockDish(slotId, amount) {
        const slot = String(slotId || '');
        const quantity = Number(amount);
        if (!slot) throw error('RESTAURANT_INVALID_ARGUMENT', '请指定要补菜的档口');
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999)
            throw error('RESTAURANT_INVALID_ARGUMENT', '补菜数量必须是 1 到 999 的整数');
        return withScene(async ({ initial, assertCurrent }) => {
            const { state } = decodeInitial(initial);
            const row = state.slots.find(item => item.slotId === slot);
            if (!row || !row.unlocked) throw error('RESTAURANT_SLOT_UNAVAILABLE', '餐厅档口不存在或尚未解锁');
            if (!row.dishId) throw error('RESTAURANT_DISH_UNAVAILABLE', '该档口尚未配置菜品，不能补菜');
            assertCurrent();
            const reply = await rpc('restockDish', { slot: { slot_id: row.slotId, dish_id: row.dishId, count: String(quantity) } });
            assertCurrent();
            const result = {
                type: 'restockDish', slotId: row.slotId, dishId: row.dishId, count: quantity,
                slots: reply.slots || [], costs: reply.costs || [],
            };
            logInfo(`餐厅补菜：档口 ${row.slotId}，数量 ${quantity}，成本项 ${result.costs.length}`, {
                event: 'restaurant_restock_dish', result: 'submitted',
            });
            return result;
        }, 5);
    }

    function buildTableMoveChange(layout, updates) {
        if (!Array.isArray(updates) || updates.length < 1 || updates.length > 30)
            throw error('RESTAURANT_INVALID_ARGUMENT', '桌位调整必须提供 1 到 30 张桌椅的实例与位置');
        const byId = new Map((layout?.furnitures || []).map(item => [String(item.instance_id), item]));
        const seen = new Set();
        const targets = new Set();
        const updated = [];
        for (const raw of updates) {
            const id = String(raw?.instanceId ?? raw?.instance_id ?? '');
            const current = byId.get(id);
            if (!current) throw error('RESTAURANT_LAYOUT_ITEM_NOT_FOUND', `桌位实例不存在：${id}`);
            if (String(current.item_id) !== '18010001')
                throw error('RESTAURANT_LAYOUT_TABLE_ONLY', '当前仅支持移动桌椅，不支持其他家具');
            if (seen.has(id)) throw error('RESTAURANT_INVALID_ARGUMENT', `桌位实例重复：${id}`);
            seen.add(id);
            const x = Number(raw?.x ?? raw?.position_x);
            const y = Number(raw?.y ?? raw?.position_y);
            const direction = Number(raw?.direction);
            if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x > 100 || y > 100)
                throw error('RESTAURANT_INVALID_ARGUMENT', '桌位坐标必须是 0 到 100 的整数');
            if (![1, 2, 3, 4].includes(direction))
                throw error('RESTAURANT_INVALID_ARGUMENT', '桌位朝向必须是 1 到 4');
            const zoneId = String(raw?.zoneId ?? raw?.zone_id ?? '102');
            if (zoneId !== '102')
                throw error('RESTAURANT_INVALID_ARGUMENT', '桌椅只能放在大厅区域（zone 102）');
            const target = `${x},${y}`;
            if (targets.has(target)) throw error('RESTAURANT_INVALID_ARGUMENT', `多个桌位目标位置重复：${target}`);
            targets.add(target);
            const placement = { zone_id: zoneId, position_x: String(x), position_y: String(y), direction };
            const row = { instance_id: id, item_id: String(current.item_id), placement };
            if (current.skin?.skin_id) row.skin = { skin_id: String(current.skin.skin_id) };
            updated.push(row);
        }
        return updated;
    }

    async function layoutOperation(mode, { updates, confirm = false, acceptCosts = false } = {}) {
        if (mode === 'move' && confirm !== true)
            throw error('RESTAURANT_CONFIRM_REQUIRED', '移动桌位必须确认后才能保存');
        return withScene(async ({ initial, assertCurrent }) => {
            const { state } = decodeInitial(initial);
            const layoutId = String(state.layout?.layoutId || '0');
            assertCurrent();
            const current = await rpc('layout', { layout_id: layoutId });
            assertCurrent();
            const change = { updated: buildTableMoveChange(current.layout, updates) };
            const preview = await rpc('previewLayout', { layout_id: layoutId, change });
            assertCurrent();
            if (mode === 'preview') return { ok: true, layoutId, tableCount: change.updated.length, preview };
            const costs = Array.isArray(preview.costs) ? preview.costs : [];
            if (costs.length && acceptCosts !== true)
                throw error('RESTAURANT_LAYOUT_COSTS_UNCONFIRMED', '布局预览产生了费用，需传入 acceptCosts=true 后再保存');
            const saved = await rpc('saveLayout', { layout_id: layoutId, change, name: String(current.layout?.name || '') });
            assertCurrent();
            logInfo(`餐厅桌位已保存：移动 ${change.updated.length} 张桌椅`, {
                event: 'restaurant_layout_move', result: 'saved', tableCount: change.updated.length,
            });
            return {
                ok: true, layoutId, tableCount: change.updated.length, preview,
                layout: saved.layout || null, costs: Array.isArray(saved.costs) ? saved.costs : [],
            };
        }, 8);
    }

    async function previewLayout(value) {
        return layoutOperation('preview', value || {});
    }

    async function withStudyHost(hostGid, hostType, callback) {
        return withScene(async ({ assertCurrent }) => {
            // Study RPCs require the session to be inside the host's restaurant.
            // VisitService switches the server-side visit context; the scene
            // coordinator still owns and restores the physical scene lease.
            await network.sendMsgAsync(VISIT_SERVICE, 'EnterScene',
                encodeVisitSceneRequest(hostGid, hostType), 4000);
            assertCurrent();
            try {
                await rpc('restaurantVisitorView', { host_gid: hostGid, host_type: hostType });
                assertCurrent();
                return await callback(assertCurrent);
            } finally {
                try {
                    await network.sendMsgAsync(VISIT_SERVICE, 'LeaveScene',
                        encodeVisitLeaveRequest(hostGid, hostType), 4000);
                } catch (failure) {
                    logWarn(`离开偷学餐厅失败：${failure.message}`, { event: 'restaurant_study_leave', result: 'error' });
                }
            }
        }, 8);
    }

    async function getStudyCandidates(value = {}) {
        const hostGid = String(value.hostGid ?? value.host_gid ?? '');
        const hostType = Number(value.hostType ?? value.host_type ?? 0);
        if (!/^\d+$/.test(hostGid) || !Number.isSafeInteger(hostType) || hostType < 0)
            throw error('RESTAURANT_INVALID_ARGUMENT', '偷学候选的主机 gid 和 host_type 必须为有效整数');
        return withStudyHost(hostGid, hostType, async assertCurrent => {
            const reply = await rpc('studyCandidates', { host_gid: hostGid, host_type: hostType });
            assertCurrent();
            return reply;
        });
    }

    async function payStudyTuition(value = {}) {
        const dispatchId = String(value.dispatchId ?? value.dispatch_id ?? '');
        if (!/^\d+$/.test(dispatchId)) throw error('RESTAURANT_INVALID_ARGUMENT', '学习派遣 ID 必须为整数');
        return withScene(async ({ assertCurrent }) => {
            const reply = await rpc('payStudyTuition', { dispatch_id: dispatchId });
            assertCurrent();
            return reply;
        }, 4);
    }

    async function getRestaurantVisitorView(value = {}) {
        const hostGid = String(value.hostGid ?? value.host_gid ?? '');
        const hostType = Number(value.hostType ?? value.host_type ?? 0);
        if (!/^\d+$/.test(hostGid) || !Number.isSafeInteger(hostType) || hostType < 0)
            throw error('RESTAURANT_INVALID_ARGUMENT', '访客餐厅的 host_gid 和 host_type 必须为有效整数');
        return withScene(async ({ assertCurrent }) => {
            const reply = await rpc('restaurantVisitorView', { host_gid: hostGid, host_type: hostType });
            assertCurrent();
            return reply;
        }, 4);
    }

    async function hireStaff(value = {}) {
        if (value.confirm !== true) throw error('RESTAURANT_CONFIRM_REQUIRED', '雇佣员工会产生费用，必须确认后才能执行');
        const targets = Array.isArray(value.targets) ? value.targets : [];
        if (targets.length < 1 || targets.length > 9)
            throw error('RESTAURANT_INVALID_ARGUMENT', '每次雇佣需要提供 1 到 9 个目标');
        const payload = targets.map(target => {
            const source = Number(target.source);
            const targetId = String(target.targetId ?? target.target_id ?? '0');
            const tierId = Number(target.tierId ?? target.tier_id);
            const job = Number(target.job);
            const cfgId = String(target.cfgId ?? target.cfg_id ?? '0');
            if (![1, 2, 3, 4].includes(source) || !/^\d+$/.test(targetId)
                || !Number.isSafeInteger(tierId) || tierId < 1 || tierId > 3
                || ![1, 2, 3].includes(job) || !/^\d+$/.test(cfgId))
                throw error('RESTAURANT_INVALID_ARGUMENT', '雇佣目标参数无效');
            const row = { source, target_id: targetId, tier_id: String(tierId), job, ark_token: String(target.arkToken || target.ark_token || ''), cfg_id: cfgId };
            return row;
        });
        return withScene(async ({ assertCurrent }) => {
            assertCurrent();
            const reply = await rpc('hireStaff', { targets: payload });
            assertCurrent();
            logInfo(`餐厅雇佣员工：提交 ${payload.length} 个目标，结果 ${(reply.results || []).length} 条`, {
                event: 'restaurant_hire_staff', result: 'submitted', targets: payload.length,
            });
            return { ok: true, targets: payload.length, results: reply.results || [], totalCost: reply.total_cost || null };
        }, 6);
    }

    async function moveLayout(value) {
        return layoutOperation('move', value || {});
    }

    const LAYOUT_EXIT = { x: 9, y: 2 };
    const OFFICIAL_FACING_POSITIONS = (() => {
        const rows = [];
        for (const [x, direction] of [[8, 2], [10, 4], [13, 2], [15, 4], [18, 2], [20, 4]]) {
            for (let y = 7; y <= 15; y += 2) rows.push({ x, y, direction });
        }
        return rows;
    })();

    function manhattanLayout(a, b) {
        return Math.abs(Number(a.x) - Number(b.x)) + Math.abs(Number(a.y) - Number(b.y));
    }

    function layoutPickupPoints(layout) {
        const points = new Set(['7,4', '8,4']);
        for (const item of layout?.furnitures || []) {
            if (String(item.item_id) !== '18030001') continue;
            const x = Number(item.placement?.position_x);
            const y = Number(item.placement?.position_y);
            if (Number.isFinite(x) && Number.isFinite(y)) points.add(`${x + 1},${y}`);
        }
        return [...points].map(value => {
            const [x, y] = value.split(',').map(Number);
            return { x, y };
        });
    }

    function layoutMetric(positions, pickups) {
        let serveSteps = 0;
        let exitSteps = 0;
        for (const position of positions) {
            let best = Infinity;
            for (const pickup of pickups) best = Math.min(best, manhattanLayout(position, pickup));
            serveSteps += Number.isFinite(best) ? best : 0;
            exitSteps += manhattanLayout(position, LAYOUT_EXIT);
        }
        return { serveSteps, exitSteps, totalSteps: serveSteps + exitSteps };
    }

    function compactColumnsCandidate(count, n8, pickups) {
        const n10 = count - n8;
        if (n8 < 0 || n10 < 0 || n8 > 16 || n10 > 16) return null;
        const positions = [
            // x8 must start at y=5. Starting at y=3/4 passes PreviewSaveLayout
            // but live ProcessOrders rejects every order with reason 7
            // (PLACE_REJECT_NO_TABLE); that layout was rolled back on 2026-12-30.
            ...Array.from({ length: n8 }, (_, index) => ({ x: 8, y: 5 + index, direction: 2 })),
            ...Array.from({ length: n10 }, (_, index) => ({ x: 10, y: 3 + index, direction: 4 })),
        ];
        return { positions, metric: layoutMetric(positions, pickups) };
    }

    function compactLayoutCandidates(count, pickups) {
        const rows = [];
        const reserved = layoutReservedPointSet(pickups);
        for (let n8 = Math.max(0, count - 16); n8 <= Math.min(count, 16); n8++) {
            const candidate = compactColumnsCandidate(count, n8, pickups);
            if (candidate && !candidate.positions.some(position => reserved.has(`${position.x},${position.y}`))) {
                rows.push(candidate);
            }
        }
        rows.sort((a, b) => a.metric.totalSteps - b.metric.totalSteps
            || a.metric.serveSteps - b.metric.serveSteps || a.metric.exitSteps - b.metric.exitSteps);
        return rows;
    }

    function officialFacingCandidate(count, pickups) {
        const reserved = layoutReservedPointSet(pickups);
        const positions = [...OFFICIAL_FACING_POSITIONS]
            .filter(position => !reserved.has(`${position.x},${position.y}`))
            .sort((a, b) => layoutMetric([a], pickups).totalSteps - layoutMetric([b], pickups).totalSteps)
            .slice(0, count);
        if (positions.length < count) return null;
        return { positions, metric: layoutMetric(positions, pickups) };
    }

    function buildCompactChange(layout, inventory, limit, targets) {
        const placed = (layout?.furnitures || [])
            .filter(item => String(item.item_id) === '18010001')
            .sort((a, b) => Number(a.placement.position_x) - Number(b.placement.position_x)
                || Number(a.placement.position_y) - Number(b.placement.position_y));
        const placedIds = new Set(placed.map(item => String(item.instance_id)));
        const available = (inventory?.furnitures || [])
            .filter(item => String(item.item_id) === '18010001' && !placedIds.has(String(item.instance_id)))
            .sort((a, b) => String(a.instance_id).localeCompare(String(b.instance_id)));
        const extraCount = Math.max(0, Math.min(limit - placed.length, available.length));
        const total = placed.length + extraCount;
        if (targets.length !== total) throw error('RESTAURANT_LAYOUT_PLAN_MISMATCH', '候选桌位数量与当前可用桌椅不一致');
        const updated = [];
        const added = [];
        for (let index = 0; index < placed.length; index++) {
            const item = placed[index];
            const target = targets[index];
            const placement = { zone_id: '102', position_x: String(target.x), position_y: String(target.y), direction: target.direction };
            const row = { instance_id: String(item.instance_id), item_id: String(item.item_id), placement };
            if (item.skin?.skin_id) row.skin = { skin_id: String(item.skin.skin_id) };
            updated.push(row);
        }
        for (let index = 0; index < extraCount; index++) {
            const item = available[index];
            const target = targets[placed.length + index];
            const placement = { zone_id: '102', position_x: String(target.x), position_y: String(target.y), direction: target.direction };
            added.push({ instance_id: String(item.instance_id), item_id: String(item.item_id), placement });
        }
        return { change: { updated, added }, placedCount: placed.length, extraCount, totalCount: total };
    }

    function layoutAutoSignature(state, waitContext = {}) {
        return `${Number(state?.level) || 0}:${Number(state?.score?.total) || 0}:${Number(state?.score?.decorLevel) || 0}`
            + `:${Number(waitContext.waiterCount) || 0}:${Number(waitContext.batchSize) || 0}`
            + `:${Number(waitContext.batchIntervalMs) || 0}:${Number(waitContext.diningTimeMs) || 0}`
            + `:v${LAYOUT_MODEL_VERSION}`;
    }

    async function optimizeLayout({ apply = false, confirm = false, reason = 'manual' } = {}) {
        if (apply && confirm !== true) throw error('RESTAURANT_CONFIRM_REQUIRED', '自动保存桌位优化前必须确认');
        return withScene(async ({ initial, assertCurrent }) => {
            const { state } = decodeInitial(initial);
            const { policy: currentPolicy } = getPolicy();
            const waitContext = layoutWaitContext(state, currentPolicy);
            const layoutId = String(state.layout?.layoutId || '0');
            const layoutReply = await rpc('layout', { layout_id: layoutId });
            const inventoryReply = await rpc('buildInventory', {});
            const limitsReply = await rpc('furnitureLimits', {});
            assertCurrent();
            const layout = layoutReply.layout || {};
            const pickups = layoutPickupPoints(layout);
            const placed = (layout.furnitures || []).filter(item => String(item.item_id) === '18010001');
            const currentPositions = placed.map(item => ({
                x: Number(item.placement?.position_x), y: Number(item.placement?.position_y),
            }));
            const previousLayout = placed.map(item => ({
                instance_id: String(item.instance_id),
                item_id: String(item.item_id),
                placement: {
                    zone_id: String(item.placement?.zone_id || '102'),
                    position_x: String(item.placement?.position_x),
                    position_y: String(item.placement?.position_y),
                    direction: Number(item.placement?.direction),
                },
                ...(item.skin?.skin_id ? { skin: { skin_id: String(item.skin.skin_id) } } : {}),
            }));
            const currentMetric = metricWithWait(layoutMetric(currentPositions, pickups), currentPositions, pickups, waitContext);
            const levelRows = (limitsReply.limits || []).filter(row => Number(row.level) <= Number(state.level));
            const levelLimit = levelRows.length ? levelRows[levelRows.length - 1] : null;
            const tableLimit = Number((levelLimit?.limit || []).find(row => Number(row.type) === 1)?.count) || 30;
            const available = (inventoryReply.furnitures || []).filter(item => String(item.item_id) === '18010001');
            const placedIds = new Set(placed.map(item => String(item.instance_id)));
            const extraCount = Math.max(0, Math.min(tableLimit - placed.length,
                available.filter(item => !placedIds.has(String(item.instance_id))).length));
            const targetCount = placed.length + extraCount;
            const candidates = compactLayoutCandidates(targetCount, pickups)
                .map(row => ({ ...row, metric: metricWithWait(row.metric, row.positions, pickups, waitContext) }));
            const official = officialFacingCandidate(targetCount, pickups);
            if (official) candidates.push({ ...official, metric: metricWithWait(official.metric, official.positions, pickups, waitContext) });
            candidates.sort((a, b) => compareLayoutMetrics(a.metric, b.metric));
            const sameCount = extraCount === 0;
            const viable = (sameCount
                ? candidates.filter(row => compareLayoutMetrics(row.metric, currentMetric) < 0)
                : candidates
            ).slice(0, 3);
            let best = null;
            for (const candidate of viable) {
                const built = buildCompactChange(layout, inventoryReply, tableLimit, candidate.positions);
                const change = built.change;
                let preview;
                try {
                    preview = await rpc('previewLayout', { layout_id: layoutId, change });
                    assertCurrent();
                } catch {
                    continue;
                }
                const costs = Array.isArray(preview.costs) ? preview.costs : [];
                // SaveLayout only accepts the most recent preview (live error
                // 1054410). Viable is sorted best-first, so stop at the first
                // legal candidate and keep its preview token live. Previewing
                // more candidates here invalidates the one we would save.
                best = { candidate, change, preview, costs, built };
                break;
            }
            if (!best) {
                return {
                    ok: true, applied: false, reason, currentMetric, targetCount, currentCount: placed.length,
                    extraCount, bestMetric: null, candidates: candidates.slice(0, 3).map(row => row.metric),
                };
            }
            if (!apply) {
                return {
                    ok: true, applied: false, reason, currentMetric, targetCount, currentCount: placed.length,
                    extraCount, bestMetric: best.candidate.metric, preview: best.preview,
                    change: { updated: best.change.updated.length, added: best.change.added.length },
                    candidates: candidates.slice(0, 3).map(row => row.metric),
                };
            }
            if (best.costs.length) {
                return {
                    ok: true, applied: false, reason, currentMetric, targetCount, currentCount: placed.length,
                    extraCount, bestMetric: best.candidate.metric, preview: best.preview, costs: best.costs,
                    skipped: 'preview_costs', candidates: candidates.slice(0, 3).map(row => row.metric),
                };
            }
            const saved = await rpc('saveLayout', {
                layout_id: layoutId, change: best.change, name: String(layout.name || ''),
            });
            assertCurrent();
            const afterCount = placed.length + extraCount;
            const countChanged = afterCount !== placed.length;
            logInfo(`餐厅布局已自动优化：${afterCount} 桌${countChanged ? `（${placed.length} → ${afterCount}）` : ''}，步数 ${currentMetric.totalSteps} → ${best.candidate.metric.totalSteps}（${reason}${countChanged ? '；桌数变化时总步数不可直接比较' : ''}）`, {
                event: 'restaurant_layout_optimize', result: 'saved', reason, tableCount: afterCount,
                beforeCount: placed.length, afterCount, countChanged,
                before: currentMetric, after: best.candidate.metric,
            });
            return {
                ok: true, applied: true, reason, currentMetric, targetCount, currentCount: placed.length,
                extraCount, bestMetric: best.candidate.metric, preview: best.preview,
                layout: saved.layout || null, costs: Array.isArray(saved.costs) ? saved.costs : [],
                previousLayout,
                candidates: candidates.slice(0, 3).map(row => row.metric),
            };
        }, 10);
    }

    async function restoreAutoLayout(record) {
        const previous = Array.isArray(record?.pendingValidation?.previous)
            ? record.pendingValidation.previous : [];
        if (!previous.length) throw error('RESTAURANT_LAYOUT_ROLLBACK_SNAPSHOT_MISSING', '缺少可回滚的上一版布局快照');
        return withScene(async ({ initial, assertCurrent }) => {
            const { state } = decodeInitial(initial);
            const layoutId = String(state.layout?.layoutId || '0');
            const currentReply = await rpc('layout', { layout_id: layoutId });
            assertCurrent();
            const layout = currentReply.layout || {};
            const currentTables = (layout.furnitures || []).filter(item => String(item.item_id) === '18010001');
            const currentById = new Map(currentTables.map(item => [String(item.instance_id), item]));
            const previousById = new Map(previous.map(item => [String(item.instance_id), item]));
            const updated = [];
            const added = [];
            const removed = [];
            for (const row of previous) {
                const id = String(row.instance_id);
                const placement = {
                    zone_id: String(row.placement?.zone_id || '102'),
                    position_x: String(row.placement?.position_x),
                    position_y: String(row.placement?.position_y),
                    direction: Number(row.placement?.direction),
                };
                const current = currentById.get(id);
                if (current) {
                    const next = { instance_id: id, item_id: String(current.item_id), placement };
                    if (current.skin?.skin_id) next.skin = { skin_id: String(current.skin.skin_id) };
                    updated.push(next);
                } else {
                    const next = { instance_id: id, item_id: String(row.item_id || '18010001'), placement };
                    if (row.skin?.skin_id) next.skin = { skin_id: String(row.skin.skin_id) };
                    added.push(next);
                }
            }
            for (const current of currentTables) {
                if (!previousById.has(String(current.instance_id))) removed.push(String(current.instance_id));
            }
            if (!updated.length && !added.length && !removed.length) return { alreadyRestored: true };
            const change = { updated, added, removed_instance_ids: removed };
            const preview = await rpc('previewLayout', { layout_id: layoutId, change });
            assertCurrent();
            const costs = Array.isArray(preview.costs) ? preview.costs : [];
            if (costs.length) throw error('RESTAURANT_LAYOUT_ROLLBACK_COSTS', '回滚布局预览产生费用，未保存');
            const saved = await rpc('saveLayout', { layout_id: layoutId, change, name: String(layout.name || '') });
            assertCurrent();
            return { alreadyRestored: false, saved, change };
        }, 8);
    }

    async function maybeAutoLayout(policy, state) {
        if (policy?.autoLayout !== true) return null;
        const signature = layoutAutoSignature(state, layoutWaitContext(state, policy));
        const data = store.read();
        const previous = data.layoutAuto || {};
        const nowAt = wallNow();
        const failureRetryDue = previous.failedAt && nowAt - Number(previous.failedAt) >= 10 * 60 * 1000;
        if (previous.failedAt && !failureRetryDue) return null;
        if (!previous.failedAt && previous.signature === signature && nowAt - Number(previous.checkedAt || 0) < 6 * 60 * 60 * 1000) return null;
        let result;
        try {
            result = await optimizeLayout({ apply: true, confirm: true, reason: 'auto' });
        } catch (failure) {
            try {
                const current = store.read();
                // Keep an older pending validation alive; only clear the
                // previous result fields that describe a different attempt.
                const keep = previous.pendingValidation ? { pendingValidation: previous.pendingValidation } : {};
                current.layoutAuto = {
                    ok: false, reason: 'auto', signature, checkedAt: nowAt, failedAt: nowAt, at: nowAt,
                    lastError: failure.message, error: failure.message, ...keep,
                };
                store.save(current);
            } catch { /* Do not disturb the main automation result. */ }
            logWarn(`餐厅自动布局失败：${failure.message}`, { event: 'restaurant_layout_optimize', result: 'error' });
            return { ok: false, error: failure.message };
        }
        try {
            const current = store.read();
            const record = { ...result, signature, checkedAt: nowAt, at: nowAt };
            if (result.applied && result.previousLayout) {
                record.pendingValidation = { at: nowAt, failures: 0, previous: result.previousLayout };
            } else if (previous.pendingValidation) {
                record.pendingValidation = previous.pendingValidation;
            }
            current.layoutAuto = record;
            store.save(current);
        } catch { /* Preserve the optimization result. */ }
        return result;
    }

    async function claimEmployee(value = {}) {
        if (value.wage !== true && value.rewards !== true)
            throw error('RESTAURANT_INVALID_ARGUMENT', '必须明确选择领取工资或雇佣奖励');
        const requested = [...new Set((Array.isArray(value.employmentIds) ? value.employmentIds : [])
            .map(id => String(id)).filter(id => /^\d+$/.test(id)))].slice(0, 20);
        if (!requested.length) throw error('RESTAURANT_INVALID_ARGUMENT', 'employmentIds 必须包含数字雇佣 ID');
        return withScene(async ({ assertCurrent }) => {
            const overview = await rpc('employment', {});
            assertCurrent();
            const history = Array.isArray(overview.employee_state?.history) ? overview.employee_state.history : [];
            const byId = new Map(history.map(row => [String(row.employment_id), row]));
            const eligible = requested.filter(id => byId.has(id) && Number(byId.get(id).status) === 2);
            if (!eligible.length)
                throw error('RESTAURANT_EMPLOYMENT_NOT_CLAIMABLE', '只有已结束且待结算的历史雇佣可领取');
            const result = { employmentIds: eligible, wage: null, rewards: null };
            if (value.wage === true) {
                const wageIds = eligible.filter(id => Number(byId.get(id).settled_wage) > 0);
                if (wageIds.length) {
                    const reply = await rpc('claimWage', { employment_ids: wageIds });
                    assertCurrent();
                    result.wage = reply;
                    result.wageIds = wageIds;
                }
            }
            if (value.rewards === true) {
                const reply = await rpc('claimEmploymentReward', { employment_ids: eligible });
                assertCurrent();
                result.rewards = reply;
            }
            if (!result.wage && !result.rewards)
                throw error('RESTAURANT_EMPLOYMENT_NOT_CLAIMABLE', '所选历史雇佣没有可领取工资');
            logInfo('餐厅员工侧领取：已提交工资/奖励请求', {
                event: 'restaurant_employee_claim', result: 'submitted',
                employmentIds: eligible, wage: Boolean(result.wage), rewards: Boolean(result.rewards),
            });
            return result;
        }, 6);
    }

    async function claimRestaurantTask(value) {
        const id = restaurantTasks.taskIdOf(value);
        if (!id) throw error('RESTAURANT_INVALID_ARGUMENT', '任务 ID 必须为正整数');
        return withScene(async ({ assertCurrent }) => claimTaskRewardInScene(id, assertCurrent), 4);
    }

    async function restoreAutoLayoutIfNeeded() {
        const initial = store.read();
        const record = initial.layoutAuto || {};
        if (record.needsRestore !== true) return { attempted: false };
        const nowAt = wallNow();
        if (Number(record.restoreRetryAt) > nowAt) return { attempted: false, cooldown: true };
        try {
            const outcome = await restoreAutoLayout(record);
            const current = store.read();
            const previousPolicy = current.policy || policyTools.DEFAULTS;
            const nextPolicy = policyTools.normalizePolicy({ ...previousPolicy, autoLayout: false }, { previous: previousPolicy });
            current.policy = nextPolicy;
            current.layoutAuto = {
                ...current.layoutAuto, status: 'rolled_back', rolledBackAt: nowAt,
                needsRestore: false, restoreRetryAt: 0, pendingValidation: null,
                lastError: record.lastError || 'PLACE_REJECT_NO_TABLE',
                rollbackResult: outcome?.alreadyRestored ? 'already' : 'restored',
            };
            store.save(current);
            logInfo('餐厅布局运行期验收失败，已恢复上一版布局并关闭 autoLayout', {
                event: 'restaurant_layout_rollback', result: 'ok',
                reason: record.lastError || 'PLACE_REJECT_NO_TABLE',
            });
            return { attempted: true, restored: true };
        } catch (failure) {
            try {
                const current = store.read();
                const previousPolicy = current.policy || policyTools.DEFAULTS;
                current.policy = policyTools.normalizePolicy({ ...previousPolicy, autoLayout: false }, { previous: previousPolicy });
                current.layoutAuto = {
                    ...current.layoutAuto, needsRestore: true,
                    restoreRetryAt: nowAt + 10 * 60 * 1000, lastError: failure.message,
                };
                store.save(current);
            } catch { /* Preserve the original rollback failure. */ }
            logWarn(`餐厅布局自动回滚失败：${failure.message}`, {
                event: 'restaurant_layout_rollback', result: 'error', code: failure.code || '',
            });
            return { attempted: true, restored: false, error: failure.message };
        }
    }

    async function autoHireMissing(policy) {
        return withScene(async ({ assertCurrent }) => {
            const overview = await rpc('employment', {});
            assertCurrent();
            const employer = overview.employer_state || overview.employerState || {};
            const candidateReply = await rpc('staffCandidates', {});
            assertCurrent();
            const candidates = Array.isArray(candidateReply.candidates) ? candidateReply.candidates : [];
            const balance = await readRestaurantCoinBalance();
            assertCurrent();
            const plan = selectStaffHires(policy, employer, candidates, balance);
            if (!plan.targets.length) return { ...plan, hired: 0, totalCost: null, results: [] };
            const reply = await rpc('hireStaff', { targets: plan.targets });
            assertCurrent();
            const results = Array.isArray(reply.results) ? reply.results : [];
            const hired = results.filter(row => row.staff).length;
            return {
                ...plan, hired, totalCost: reply.total_cost || reply.totalCost || null,
                results: results.map(row => ({
                    source: Number(row.source) || 0,
                    code: Number(row.code) || 0,
                    name: row.staff?.profile?.name || '',
                    job: Number(row.staff?.job) || 0,
                })),
            };
        }, 8);
    }

    async function maybeAutoHire(policy, state) {
        if (policy?.autoHire !== true) return null;
        const staffPlan = staffPlanFor(state, policy);
        const targetCook = Math.max(0, staffNumber(staffPlan?.cookTarget ?? policy.staffCookTarget));
        const targetWaiter = Math.max(0, staffNumber(staffPlan?.waiterTarget ?? policy.staffWaiterTarget));
        const targetTotal = targetCook + targetWaiter;
        if (targetTotal <= 0) return null;
        const staffCount = Number(state?.staffCount);
        if (!Number.isFinite(staffCount) || staffCount >= targetTotal) return null;
        const previous = store.read().staffAuto || {};
        const nowAt = wallNow();
        if (Number(previous.retryAt) > nowAt) return null;
        const hiringPolicy = staffPlan
            ? { ...policy, staffCookTarget: targetCook, staffWaiterTarget: targetWaiter }
            : policy;
        let outcome;
        try {
            outcome = await autoHireMissing(hiringPolicy);
        } catch (failure) {
            try {
                const current = store.read();
                current.staffAuto = {
                    ...previous, plan: staffPlan, lastAttemptAt: nowAt,
                    retryAt: nowAt + 10 * 60 * 1000, lastError: failure.message,
                };
                store.save(current);
            } catch { /* Do not disturb the main automation result. */ }
            logWarn(`餐厅自动补员工失败：${failure.message}`, { event: 'restaurant_hire_staff', result: 'error', code: failure.code || '' });
            return { ok: false, error: failure.message };
        }
        try {
            const current = store.read();
            current.staffAuto = {
                ...previous, plan: staffPlan, lastAttemptAt: nowAt,
                lastSuccessAt: outcome.hired ? nowAt : (previous.lastSuccessAt || 0),
                retryAt: outcome.hired ? 0 : nowAt + 30 * 60 * 1000, lastError: null,
                lastResult: {
                    hired: outcome.hired, requested: outcome.targets.length, cost: outcome.cost,
                    totalCost: outcome.totalCost, reason: outcome.reason,
                    current: outcome.current, needed: outcome.needed,
                },
            };
            store.save(current);
        } catch { /* Preserve the hiring result. */ }
        if (outcome.hired) {
            logInfo(`餐厅自动补员工：已雇佣 ${outcome.hired} 人，工资 ${outcome.cost ?? outcome.totalCost?.count ?? 0} 美食金币`, {
                event: 'restaurant_hire_staff', result: 'submitted', hired: outcome.hired,
                requested: outcome.targets.length, cost: outcome.cost, reason: outcome.reason,
            });
        } else {
            logInfo(`餐厅自动补员工暂缓 · 原因：${outcome.reason || 'unknown'}`, {
                event: 'restaurant_hire_staff', result: 'skipped', reason: outcome.reason,
            });
        }
        return outcome;
    }

    async function readStudyDispatches() {
        return withScene(async ({ assertCurrent }) => {
            const reply = await rpc('studyDispatches', {});
            assertCurrent();
            return reply;
        }, 4);
    }

    function hostFromDispatch(row) {
        const hostGid = String(row?.host_gid ?? '');
        const hostType = Number(row?.host_type);
        if (!/^\d+$/.test(hostGid) || !Number.isSafeInteger(hostType) || hostType < 0) return null;
        return { hostGid, hostType };
    }

    async function maybeAutoStudy(policy) {
        if (policy?.autoStudy !== true) return null;
        const previous = store.read().studyAuto || {};
        const nowAt = wallNow();
        if (Number(previous.nextCheckAt) > nowAt) return null;
        let records;
        try {
            const reply = await readStudyDispatches();
            records = Array.isArray(reply.records) ? reply.records : [];
        } catch (failure) {
            try {
                const current = store.read();
                current.studyAuto = { ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 10 * 60 * 1000, lastError: failure.message };
                store.save(current);
            } catch { /* Preserve the original failure. */ }
            logWarn(`餐厅自动偷学读取派遣失败：${failure.message}`, { event: 'restaurant_study_dispatch', result: 'error' });
            return { ok: false, error: failure.message };
        }
        const active = records.find(row => [1, 2].includes(Number(row.state)));
        if (active) {
            const activeView = {
                dispatchId: String(active.dispatch_id ?? ''),
                state: Number(active.state) || 0,
                hostGid: String(active.host_gid ?? ''),
                hostType: Number(active.host_type) || 0,
                dishId: String(active.dish_id ?? ''),
                level: studyDishLevel(active.dish_id),
                learnedSec: Number(active.learned_sec) || 0,
                planStudySec: Number(active.plan_study_sec) || 0,
            };
            if (activeView.state === 2) {
                if (activeView.planStudySec > 0 && activeView.learnedSec >= activeView.planStudySec) {
                    // Full proficiency is the observed zero-cost settlement path:
                    // state DONE only became SETTLED after PayStudyTuition on
                    // dispatch 20 (gained 8/8, no coin balance change).
                    try {
                        const paid = await payStudyTuition({ dispatchId: activeView.dispatchId });
                        const gain = paid?.gain_result || paid?.gainResult || {};
                        try {
                            const current = store.read();
                            current.studyAuto = {
                                ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 2 * 60 * 1000,
                                lastError: null, active: null,
                                lastSettlement: {
                                    ...activeView, at: nowAt,
                                    gainedProficiency: Number(gain.gained_proficiency ?? gain.gainedProficiency) || 0,
                                    totalProficiency: Number(gain.total_proficiency ?? gain.totalProficiency) || 0,
                                    cost: paid?.cost || null,
                                },
                            };
                            store.save(current);
                        } catch { /* Preserve the settlement result. */ }
                        logInfo(`餐厅自动偷学结算：派遣 ${activeView.dispatchId} 完成，熟练度 ${gain.gained_proficiency ?? gain.gainedProficiency ?? 0}`, {
                            event: 'restaurant_study_settle', result: 'submitted', dispatchId: activeView.dispatchId,
                        });
                        return { ok: true, settled: activeView.dispatchId };
                    } catch (failure) {
                        try {
                            const current = store.read();
                            current.studyAuto = {
                                ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 10 * 60 * 1000,
                                lastError: failure.message, active: activeView,
                            };
                            store.save(current);
                        } catch { /* Preserve the original failure. */ }
                        logWarn(`餐厅自动偷学结算失败：${failure.message}`, { event: 'restaurant_study_settle', result: 'error' });
                        return { ok: false, error: failure.message };
                    }
                }
                try {
                    const current = store.read();
                    current.studyAuto = {
                        ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 30 * 60 * 1000,
                        lastError: '学习已结束但熟练度未满，未自动支付学费，需人工处理', active: activeView,
                    };
                    store.save(current);
                } catch { /* Ignore cache write failure. */ }
                logWarn('餐厅自动偷学暂缓 · 学习已结束但熟练度未满，未自动支付学费', {
                    event: 'restaurant_study_settle', result: 'skipped', dispatchId: activeView.dispatchId, reason: 'manual-tuition',
                });
                return { ok: true, skipped: 'manual-tuition', dispatchId: activeView.dispatchId };
            }
            const remainingSec = Math.max(0, activeView.planStudySec - activeView.learnedSec);
            const nextCheckAt = nowAt + Math.min(10 * 60 * 1000, Math.max(2 * 60 * 1000, remainingSec * 1000 + 60 * 1000));
            try {
                const current = store.read();
                current.studyAuto = {
                    ...previous, lastCheckAt: nowAt, nextCheckAt, lastError: null, active: activeView,
                };
                store.save(current);
            } catch { /* Do not disturb the main automation result. */ }
            return { ok: true, skipped: 'active', dispatchId: activeView.dispatchId };
        }

        const hosts = [];
        const seenHosts = new Set();
        for (const row of records) {
            const host = hostFromDispatch(row);
            if (!host) continue;
            const key = `${host.hostGid}:${host.hostType}`;
            if (seenHosts.has(key)) continue;
            seenHosts.add(key);
            hosts.push(host);
        }
        if (!hosts.length) {
            try {
                const current = store.read();
                current.studyAuto = {
                    ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 6 * 60 * 60 * 1000,
                    lastError: '没有历史学习派遣可供发现偷学主机', active: null,
                };
                store.save(current);
            } catch { /* Ignore cache write failure. */ }
            logWarn('餐厅自动偷学暂缓 · 没有历史学习派遣可供发现偷学主机', { event: 'restaurant_study_dispatch', result: 'skipped', reason: 'no-host' });
            return { ok: false, reason: 'no-host' };
        }

        const entries = [];
        const errors = [];
        for (const host of hosts) {
            try {
                const reply = await getStudyCandidates(host);
                for (const candidate of (Array.isArray(reply.candidates) ? reply.candidates : [])) {
                    const dishId = String(candidate.dish_id ?? '');
                    const level = studyDishLevel(dishId);
                    if (!level) continue;
                    const preview = candidate.preview || {};
                    entries.push({
                        hostGid: host.hostGid, hostType: host.hostType, dishId, level,
                        name: strategy.CONFIG?.dishes?.[dishId]?.name || '',
                        planStudySec: Number(preview.plan_study_sec) || 0,
                        expectedProficiency: Number(preview.expected_proficiency) || 0,
                        maxTuition: Number(preview.max_tuition?.count) || 0,
                    });
                }
            } catch (failure) {
                errors.push(`${host.hostGid}/${host.hostType}: ${failure.message}`);
                logWarn(`餐厅自动偷学读取主机 ${host.hostGid}/${host.hostType} 失败：${failure.message}`, {
                    event: 'restaurant_study_dispatch', result: 'error', hostGid: host.hostGid, hostType: host.hostType,
                });
            }
        }
        const best = chooseHighestStudyCandidate(entries);
        if (!best) {
            try {
                const current = store.read();
                current.studyAuto = {
                    ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 60 * 60 * 1000,
                    hostsScanned: hosts.length, candidatesScanned: entries.length,
                    lastError: errors.length ? errors[0] : '没有可比较等级的偷学候选', active: null,
                };
                store.save(current);
            } catch { /* Ignore cache write failure. */ }
            logWarn(`餐厅自动偷学暂缓 · ${errors.length ? errors[0] : '没有可比较等级的偷学候选'}`, {
                event: 'restaurant_study_dispatch', result: 'skipped', reason: 'no-candidate',
            });
            return { ok: false, reason: 'no-candidate' };
        }

        try {
            const dispatch = await withStudyHost(best.hostGid, best.hostType, async assertCurrent => {
                const balance = await readRestaurantCoinBalance();
                assertCurrent();
                if (balance - Number(policy.coinReserve || 0) < best.maxTuition)
                    throw error('RESTAURANT_STUDY_BUDGET', '自动偷学学费不足，已保留美食金币');
                const reply = await rpc('dispatchStudy', {
                    host_gid: best.hostGid, dish_id: best.dishId, host_type: best.hostType,
                });
                assertCurrent();
                return reply;
            });
            const planStudySec = Number(dispatch?.preview?.plan_study_sec) || best.planStudySec;
            const nextCheckAt = nowAt + Math.min(10 * 60 * 1000, Math.max(2 * 60 * 1000, planStudySec * 1000 + 60 * 1000));
            const lastDispatch = {
                dispatchId: String(dispatch?.dispatch_id ?? ''),
                hostGid: best.hostGid, hostType: best.hostType,
                dishId: best.dishId, level: best.level, name: best.name,
                planStudySec, expectedProficiency: best.expectedProficiency,
                maxTuition: best.maxTuition, at: nowAt,
            };
            try {
                const current = store.read();
                current.studyAuto = {
                    ...previous, lastCheckAt: nowAt, nextCheckAt, lastError: null,
                    active: lastDispatch, lastDispatch,
                    hostsScanned: hosts.length, candidatesScanned: entries.length,
                    lastSelection: entries.map(row => ({ dishId: row.dishId, level: row.level, hostGid: row.hostGid }))
                        .sort((a, b) => b.level - a.level || a.dishId.localeCompare(b.dishId, 'en', { numeric: true })),
                };
                store.save(current);
            } catch { /* Do not disturb the main automation result. */ }
            logInfo(`餐厅自动偷学：只选择最高等级菜品 Lv${best.level} ${best.name || best.dishId}（${best.dishId}，主机 ${best.hostGid}/${best.hostType}）`, {
                event: 'restaurant_study_dispatch', result: 'submitted', hostGid: best.hostGid, hostType: best.hostType,
                dishId: best.dishId, level: best.level, planStudySec, expectedProficiency: best.expectedProficiency,
                maxTuition: best.maxTuition, dispatchId: lastDispatch.dispatchId,
            });
            return { ok: true, dispatch: lastDispatch };
        } catch (failure) {
            try {
                const current = store.read();
                current.studyAuto = {
                    ...previous, lastCheckAt: nowAt, nextCheckAt: nowAt + 30 * 60 * 1000,
                    lastError: failure.message, active: null, hostsScanned: hosts.length, candidatesScanned: entries.length,
                };
                store.save(current);
            } catch { /* Preserve the original failure. */ }
            logWarn(`餐厅自动偷学失败：${failure.message}`, { event: 'restaurant_study_dispatch', result: 'error' });
            return { ok: false, error: failure.message };
        }
    }

    return {
        getState, snapshot, getAutomation, getMetrics, setAutomation, runAutomation, readAux, restockDish, placeOrder,
        previewLayout, moveLayout, optimizeLayout, hireStaff, getStudyCandidates, payStudyTuition, getRestaurantVisitorView, getPolicy, rpc, withScene,
        claimEmployee, claimRestaurantTask, maybeAutoStudy, maybeAutoRestaurantTasks,
    };
}

let instance;

function service() {
    if (!instance) {
        const account = String(process.env.FARM_ACCOUNT_ID || '');
        if (!account) throw error('RESTAURANT_ACCOUNT_REQUIRED', '餐厅请求未绑定账号');
        const suffix = crypto.createHash('sha256').update(account).digest('hex').slice(0, 24);
        instance = createRestaurantService({
            network: require('../utils/network'),
            file: () => require('../config/runtime-paths').getDataFile(`restaurant-${suffix}.json`),
            log: (level, message, meta) => defaultLog(level, message, meta),
        });
    }
    return instance;
}

module.exports = {
    createRestaurantService,
    selectStaffHires,
    chooseHighestStudyCandidate,
    employeeSummary,
    layoutReservedPointSet,
    countCapacityRejections,
    nextOrderBatchCapacity,
    getRestaurantState: options => service().getState(options),
    getRestaurantSnapshot: () => service().snapshot(),
    getRestaurantAutomation: () => service().getAutomation(),
    getRestaurantMetrics: (limit) => service().getMetrics(limit),
    setRestaurantAutomation: value => service().setAutomation(value),
    runRestaurantAutomation: () => service().runAutomation(),
    getRestaurantAux: routeName => service().readAux(routeName),
    restockRestaurantDish: (slotId, count) => service().restockDish(slotId, count),
    placeRestaurantOrder: value => service().placeOrder(value),
    previewRestaurantLayout: value => service().previewLayout(value),
    moveRestaurantLayout: value => service().moveLayout(value),
    optimizeRestaurantLayout: value => service().optimizeLayout(value),
    hireRestaurantStaff: value => service().hireStaff(value),
    getRestaurantStudyCandidates: value => service().getStudyCandidates(value),
    payRestaurantStudyTuition: value => service().payStudyTuition(value),
    getRestaurantVisitorView: value => service().getRestaurantVisitorView(value),
    claimRestaurantEmployee: value => service().claimEmployee(value),
    claimRestaurantTask: value => service().claimRestaurantTask(value),
};
