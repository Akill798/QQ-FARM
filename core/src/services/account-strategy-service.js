'use strict';

const {
    evaluateAccountStrategy,
    FARM_BOOLEAN_FLAGS,
    RANCH_BOOLEAN_FLAGS,
    RESTAURANT_BOOLEAN_FLAGS,
} = require('./account-strategy-optimizer');

const FARM_SETTINGS_KEYS = new Set(['requestPolicy', 'intervals']);
const RANCH_POLICY_KEYS = new Set(['growGrass', 'smartFeedThreshold']);

const strategyLocks = new Map();

/** Serialize manual and automatic apply paths per account. */
function withStrategyLock(accountId, task) {
    const id = String(accountId);
    const previous = strategyLocks.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    const guard = current.catch(() => {});
    strategyLocks.set(id, guard);
    return current.finally(() => {
        if (strategyLocks.get(id) === guard) strategyLocks.delete(id);
    });
}

function assertSafeStrategyPatch(patch) {
    patch = patch || {};
    for (const key of Object.keys(patch.farmAutomation || {})) {
        if (!FARM_BOOLEAN_FLAGS.includes(key)) throw new Error(`策略补丁包含未授权的农场字段: ${key}`);
    }
    for (const key of Object.keys(patch.farmSettings || {})) {
        if (!FARM_SETTINGS_KEYS.has(key)) throw new Error(`策略补丁包含未授权的农场设置: ${key}`);
    }
    if (patch.farmSettings?.requestPolicy && patch.farmSettings.requestPolicy.enabled !== true)
        throw new Error('自动策略不得关闭请求治理器');
    for (const key of Object.keys(patch.ranchPolicy || {})) {
        if (!RANCH_BOOLEAN_FLAGS.includes(key) && !RANCH_POLICY_KEYS.has(key))
            throw new Error(`策略补丁包含未授权的牧场字段: ${key}`);
    }
    for (const key of Object.keys(patch.restaurantPolicy || {})) {
        if (!RESTAURANT_BOOLEAN_FLAGS.includes(key)
            && !['staffCookTarget', 'staffWaiterTarget', 'maxOrdersPerRun', 'pollIntervalMs', 'coinReserve'].includes(key))
            throw new Error(`策略补丁包含未授权的餐厅字段: ${key}`);
    }
    if (Object.hasOwn(patch.restaurantPolicy || {}, 'submitOrders'))
        throw new Error('自动策略不得修改 submitOrders');
    if (patch.restaurantPolicy?.coinReserve !== undefined && Number(patch.restaurantPolicy.coinReserve) < 300000)
        throw new Error('自动策略不得将餐厅保留金币降到 300000 以下');
}

/**
 * Collect the exact live inputs used by both the manual strategy API and the
 * automatic login-triggered path. Evaluation/scene calls are read-only.
 */
async function collectAccountStrategy({ provider, store, accountId }) {
    const errors = [];
    const status = provider.getStatus(accountId) || {};
    const automation = store.getAutomation ? (store.getAutomation(accountId) || {}) : {};
    const requestPolicy = store.getConfigSnapshot ? (store.getConfigSnapshot(accountId)?.requestPolicy || {}) : {};
    const intervals = store.getIntervals ? (store.getIntervals(accountId) || {}) : {};

    const ranch = { available: false, policy: null };
    try {
        const result = await provider.getRanchAutomation(accountId);
        const data = result?.data || result;
        if (data?.policy && typeof data.policy === 'object') {
            ranch.available = true;
            ranch.policy = data.policy;
        } else errors.push('牧场自动化策略返回为空');
    } catch (error) { errors.push(`牧场策略读取失败：${error.message}`); }

    const restaurant = {
        available: false, policy: null, level: 0, staffCount: null, flowControl: null,
        studyAuto: null, forecast: null, staffPlan: null, staffAuto: null,
        orderBatchCap: 0, recent: null,
    };
    try {
        const meta = await provider.getRestaurantAutomation(accountId);
        if (meta?.policy && typeof meta.policy === 'object') {
            restaurant.available = true;
            restaurant.policy = meta.policy;
            restaurant.flowControl = meta.flowControl || null;
            restaurant.studyAuto = meta.studyAuto || null;
            restaurant.staffPlan = meta.staffPlan || null;
            restaurant.staffAuto = meta.staffAuto || null;
            restaurant.orderBatchCap = Number(meta.orderBatchCap) || 0;
            restaurant.forecast = meta.dashboard?.forecast || null;
            restaurant.level = Number(meta.dashboard?.level?.level) || 0;
        } else errors.push('餐厅自动化策略返回为空');
    } catch (error) { errors.push(`餐厅策略读取失败：${error.message}`); }
    try {
        const result = await provider.getRestaurantMetrics(accountId, 60);
        const metrics = result?.data || result;
        const history = Array.isArray(metrics?.history) ? metrics.history : [];
        const latest = history.length ? history[history.length - 1] : null;
        const recentHistory = history.slice(-60);
        const total = key => recentHistory.reduce((sum, row) => sum + (Number(row?.[key]) || 0), 0);
        if (latest && latest.staff !== undefined) restaurant.staffCount = Number(latest.staff);
        if (!restaurant.level && metrics?.dashboard?.level?.level) restaurant.level = Number(metrics.dashboard.level.level);
        restaurant.recent = {
            n: recentHistory.length,
            generated: total('generatedOrders'),
            accepted: total('acceptedOrders'),
            rejected: total('rejectedOrders'),
            errors: total('errors'),
            staff: latest && latest.staff !== undefined ? Number(latest.staff) : null,
            forecast: latest && latest.forecastOrders !== undefined ? Number(latest.forecastOrders) : null,
            at: latest?.at || null,
        };
    } catch (error) { errors.push(`餐厅监测读取失败：${error.message}`); }

    const evaluation = evaluateAccountStrategy({
        account: { id: accountId, name: status.accountName || status.name || '' },
        status,
        farm: { available: true, automation, requestPolicy, intervals },
        ranch,
        restaurant,
        at: Date.now(),
    });
    if (errors.length) evaluation.warnings.push(...errors);
    return {
        evaluation,
        raw: {
            farmAutomation: automation,
            farmSettings: { requestPolicy, intervals },
            ranchPolicy: ranch.policy, restaurantPolicy: restaurant.policy,
            restaurantAvailable: restaurant.available, ranchAvailable: ranch.available,
        },
    };
}

/**
 * Apply only whitelisted, evaluator-generated patches. Never accepts arbitrary
 * client patches. On error the thrown error carries already-applied fields so
 * callers can audit partial failure without claiming success.
 */
async function applyStrategyPatch({ provider, accountId, patch, raw }) {
    assertSafeStrategyPatch(patch);
    const applied = [];
    const append = (scene, kind, items) => {
        for (const [key, value] of Object.entries(items || {})) applied.push({ scene, kind, key, before: undefined, after: value });
    };
    try {
        for (const [key, value] of Object.entries(patch.farmAutomation || {})) {
            await provider.setAutomation(accountId, key, value);
            applied.push({ scene: 'farm', kind: 'automation', key, after: value });
        }
        if (Object.keys(patch.farmSettings || {}).length) {
            await provider.saveSettings(accountId, patch.farmSettings);
            append('farm', 'settings', patch.farmSettings);
        }
        if (Object.keys(patch.ranchPolicy || {}).length) {
            if (!raw?.ranchAvailable || !raw?.ranchPolicy) throw new Error('牧场策略当前不可用，未应用牧场变更');
            await provider.setRanchAutomation(accountId, { ...raw.ranchPolicy, ...patch.ranchPolicy });
            append('ranch', 'policy', patch.ranchPolicy);
        }
        if (Object.keys(patch.restaurantPolicy || {}).length) {
            if (!raw?.restaurantAvailable || !raw?.restaurantPolicy) throw new Error('餐厅策略当前不可用，未应用餐厅变更');
            await provider.setRestaurantAutomation(accountId, { ...raw.restaurantPolicy, ...patch.restaurantPolicy });
            append('restaurant', 'policy', patch.restaurantPolicy);
        }
    } catch (error) {
        error.applied = applied;
        throw error;
    }
    return applied;
}

module.exports = {
    withStrategyLock,
    assertSafeStrategyPatch,
    collectAccountStrategy,
    applyStrategyPatch,
};
