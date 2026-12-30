'use strict';

// Timing values extracted from the official restaurant config bundle:
// RSTRestaurantWaiter.json: move_step_ms=500, pickup_time_ms=0,
// serve_time_ms=0, collect_time_ms=1000.
// RSTRestaurantCook.json: cook_interval_ms=800, move_step_ms=500.
// RSTRestaurantCustomer.json: walk_step_ms=500, seat_patience_time_ms=30000.
// These are the same for every waiter/cook/customer row in 1.19.0.8.
const WAITER = Object.freeze({
    moveStepMs: 500,
    pickupTimeMs: 0,
    serveTimeMs: 0,
    collectTimeMs: 1000,
});
const CUSTOMER = Object.freeze({
    walkStepMs: 500,
    seatPatienceMs: 30000,
});
const DEFAULTS = Object.freeze({
    waiterCount: 2,
    batchSize: 5,
    batchIntervalMs: 30000,
    diningTimeMs: 25000,
    seatPatienceMs: 31000,
    batches: 32,
    warmupBatches: 4,
});

function positive(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function manhattan(a, b) {
    return Math.abs(Number(a.x) - Number(b.x)) + Math.abs(Number(a.y) - Number(b.y));
}

/**
 * Convert table anchor positions into per-table waiter task durations.
 * This intentionally excludes customer seating walks and kitchen time: those
 * are not tied to table coordinates in the available official data.
 */
function tableServiceTimes(positions, pickups, exit = { x: 9, y: 2 }) {
    const points = (Array.isArray(pickups) ? pickups : []).map(point => ({ x: Number(point.x), y: Number(point.y) }));
    if (!points.length) points.push({ x: 7, y: 4 }, { x: 8, y: 4 });
    return (positions || []).map(position => {
        const serveSteps = Math.min(...points.map(point => manhattan(position, point)));
        const checkoutSteps = manhattan(position, exit);
        return {
            x: Number(position.x), y: Number(position.y),
            serveSteps, checkoutSteps,
            serveMs: serveSteps * WAITER.moveStepMs + WAITER.pickupTimeMs + WAITER.serveTimeMs,
            checkoutMs: checkoutSteps * WAITER.moveStepMs + WAITER.collectTimeMs,
        };
    });
}

function percentile(sorted, ratio) {
    if (!sorted.length) return 0;
    return sorted[Math.floor((sorted.length - 1) * ratio)];
}

/**
 * Deterministic FIFO waiter simulation for batch arrivals.
 *
 * Every order occupies one table and needs two waiter tasks: serve (serveMs)
 * and, after diningTimeMs, checkout (checkoutMs). Tasks share the configured
 * waiter pool. The reported customer wait is:
 *   (serveStart - arrival) + serveMs + (checkoutEnd - (serveEnd + diningMs))
 * i.e. time spent waiting for/being served plus waiting for/being checked out;
 * dining time itself is excluded. This is a proxy model, not server telemetry.
 */
function simulateWait(options = {}) {
    const config = { ...DEFAULTS, ...options };
    const waiterCount = Math.max(1, Math.floor(positive(config.waiterCount, DEFAULTS.waiterCount)));
    const batchSize = Math.max(1, Math.floor(positive(config.batchSize, DEFAULTS.batchSize)));
    const batchIntervalMs = positive(config.batchIntervalMs, DEFAULTS.batchIntervalMs);
    const diningTimeMs = positive(config.diningTimeMs, DEFAULTS.diningTimeMs);
    const seatPatienceMs = positive(config.seatPatienceMs, DEFAULTS.seatPatienceMs);
    const batches = Math.max(1, Math.floor(positive(config.batches, DEFAULTS.batches)));
    const warmupBatches = Math.max(0, Math.floor(Number(config.warmupBatches) || 0));
    const tables = Array.isArray(config.tables) && config.tables.length
        ? config.tables
        : [{ serveMs: 1000, checkoutMs: 2500 }];
    const orders = [];
    for (let batch = 0; batch < batches; batch++) {
        for (let index = 0; index < batchSize; index++) {
            orders.push({
                id: orders.length, batch, arrival: batch * batchIntervalMs,
                table: (batch * batchSize + index) % tables.length,
            });
        }
    }
    const tasks = orders.map(order => ({
        order, kind: 'serve', ready: order.arrival, duration: tables[order.table].serveMs,
    }));
    const freeAt = Array.from({ length: waiterCount }, () => 0);
    const waits = [];
    let busyMs = 0;
    let overPatience = 0;
    while (tasks.length) {
        let next = 0;
        for (let index = 1; index < tasks.length; index++) {
            if (tasks[index].ready < tasks[next].ready) next = index;
        }
        const [task] = tasks.splice(next, 1);
        const order = task.order;
        let waiter = 0;
        for (let index = 1; index < freeAt.length; index++) {
            if (freeAt[index] < freeAt[waiter]) waiter = index;
        }
        const start = Math.max(task.ready, freeAt[waiter]);
        const end = start + Math.max(0, Number(task.duration) || 0);
        freeAt[waiter] = end;
        busyMs += end - start;
        if (task.kind === 'serve') {
            order.serveStart = start;
            order.serveEnd = end;
            tasks.push({
                order, kind: 'checkout', ready: end + diningTimeMs,
                duration: tables[order.table].checkoutMs,
            });
        } else {
            order.checkoutEnd = end;
            if (order.batch < warmupBatches) continue;
            const wait = (order.serveStart - order.arrival)
                + Math.max(0, Number(tables[order.table].serveMs) || 0)
                + (order.checkoutEnd - (order.serveEnd + diningTimeMs));
            waits.push(Math.max(0, Math.round(wait)));
            if (wait > seatPatienceMs) overPatience++;
        }
    }
    const sorted = waits.slice().sort((a, b) => a - b);
    const avgWaitMs = sorted.length ? Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length) : 0;
    const spanMs = Math.max(1, batches * batchIntervalMs);
    return {
        tableCount: tables.length,
        waiterCount,
        batchSize,
        batchIntervalMs,
        diningTimeMs,
        seatPatienceMs,
        simulatedOrders: sorted.length,
        overPatienceOrders: overPatience,
        avgWaitMs,
        p95WaitMs: percentile(sorted, 0.95),
        maxWaitMs: sorted.length ? sorted[sorted.length - 1] : 0,
        utilizationPermyriad: Math.round(Math.min(1, busyMs / (waiterCount * spanMs)) * 10000),
    };
}

function menuTiming(state, dishes) {
    const slots = Array.isArray(state?.slots) ? state.slots : [];
    const dining = [];
    let cookSeconds = 0;
    let cookSamples = 0;
    for (const slot of slots) {
        if (!slot || !slot.unlocked || !slot.dishId) continue;
        const dish = dishes?.[String(slot.dishId)];
        if (!dish || (dish.type !== 'main' && Number(slot.slotType) !== 1)) continue;
        const diningTime = Number(dish.diningTime) || 0;
        if (diningTime > 0) dining.push(diningTime);
        const cookTime = Number(dish.cookTime) || 0;
        if (cookTime > 0) { cookSeconds += cookTime / 1000; cookSamples++; }
    }
    return {
        diningTimeMs: dining.length ? Math.max(...dining) : 25000,
        avgCookTimeSec: cookSamples ? cookSeconds / cookSamples : 0,
    };
}

/**
 * Choose a reasonable cook/waiter target inside the current level's employee
 * limit. Cooks are sized from the current main-dish cook time and forecast
 * throughput with a 25% buffer; waiters are capped at one per batch order so
 * every serving/checkout wave can run in parallel. The guard slot is preserved
 * when a guard is already employed.
 */
function recommendStaffTargets(options = {}) {
    const level = options.level || {};
    const maxStaff = Math.max(0, Math.floor(Number(level.employee_limit) || 0));
    if (!maxStaff) return null;
    const currentGuard = Math.max(0, Math.floor(Number(options.currentStaff?.guard) || 0));
    const serviceSlots = Math.max(0, maxStaff - currentGuard);
    if (serviceSlots <= 0) return null;
    const batchSize = Math.max(1, Math.min(10, Math.floor(Number(options.maxOrdersPerRun) || DEFAULTS.batchSize)));
    const batchIntervalMs = positive(options.pollIntervalMs, DEFAULTS.batchIntervalMs);
    const botCapacity = batchSize * 3600 * 1000 / batchIntervalMs;
    const forecast = positive(options.forecastOrdersPerHour, botCapacity);
    const demand = Math.min(forecast, botCapacity);
    const timing = menuTiming(options.state, options.dishes);
    if (!timing.avgCookTimeSec) return null;
    const cookDemand = demand / 3600 * timing.avgCookTimeSec * 1.25;
    const cookTarget = Math.min(Math.max(1, Math.ceil(cookDemand)), Math.max(1, serviceSlots - 1));
    const waiterTarget = Math.max(0, Math.min(batchSize, serviceSlots - cookTarget));
    return {
        cookTarget, waiterTarget,
        maxStaff, serviceSlots, currentGuard,
        batchSize, batchIntervalMs,
        forecastOrdersPerHour: Math.round(forecast),
        demandOrdersPerHour: Math.round(demand),
        avgCookTimeSec: Number(timing.avgCookTimeSec.toFixed(2)),
        cookDemand: Number(cookDemand.toFixed(2)),
        diningTimeMs: timing.diningTimeMs,
        totalTarget: cookTarget + waiterTarget,
        unusedServiceSlots: Math.max(0, serviceSlots - cookTarget - waiterTarget),
        basis: ' cooks=ceil(demand/3600*avgCookTime*1.25); waiters=min(batchSize, employee_limit-guard-cooks)',
    };
}

module.exports = {
    WAITER,
    CUSTOMER,
    DEFAULTS,
    tableServiceTimes,
    simulateWait,
    menuTiming,
    recommendStaffTargets,
};
