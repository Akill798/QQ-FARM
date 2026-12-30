'use strict';

const DEFAULTS = Object.freeze({
    enabled: false,
    cleanTrash: true,
    checkoutDue: true,
    submitOrders: false,
    autoOrders: false,
    autoRestock: false,
    autoReplace: false,
    autoResearch: false,
    autoLayout: false,
    autoHire: false,
    autoStaffOptimize: false,
    autoStudy: false,
    autoRestaurantTasks: false,
    staffCookTarget: 4,
    staffWaiterTarget: 2,
    staffHireTier: 3,
    coinReserve: 300000,
    maxOrdersPerRun: 5,
    pollIntervalMs: 120000,
});

function normalizePolicy(value, { previous } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('餐厅自动化设置无效');
    const result = { ...DEFAULTS, ...(previous || {}) };
    for (const key of ['enabled', 'cleanTrash', 'checkoutDue', 'submitOrders', 'autoOrders', 'autoRestock', 'autoReplace', 'autoResearch', 'autoLayout', 'autoHire', 'autoStaffOptimize', 'autoStudy', 'autoRestaurantTasks']) {
        if (value[key] !== undefined) {
            if (typeof value[key] !== 'boolean') throw new Error(`餐厅自动化设置 ${key} 必须是布尔值`);
            result[key] = value[key];
        }
    }
    if (value.staffCookTarget !== undefined || value.staffWaiterTarget !== undefined) {
        for (const key of ['staffCookTarget', 'staffWaiterTarget']) {
            if (value[key] === undefined) continue;
            const target = Number(value[key]);
            if (!Number.isSafeInteger(target) || target < 0 || target > 9)
                throw new Error(`餐厅员工目标 ${key} 必须是 0 到 9 的整数`);
            result[key] = target;
        }
        if (result.staffCookTarget + result.staffWaiterTarget > 9)
            throw new Error('餐厅自动补员工的厨师与服务员目标之和不能超过 9');
    }
    if (value.staffHireTier !== undefined) {
        const tier = Number(value.staffHireTier);
        if (!Number.isSafeInteger(tier) || tier < 1 || tier > 3)
            throw new Error('餐厅自动补员工合同档位必须是 1 到 3（6/12/24 小时）');
        result.staffHireTier = tier;
    }
    if (value.coinReserve !== undefined) {
        const reserve = Number(value.coinReserve);
        if (!Number.isSafeInteger(reserve) || reserve < 0 || reserve > 1000000000)
            throw new Error('餐厅金币保留量必须是 0 到 10 亿之间的整数');
        result.coinReserve = reserve;
    }
    if (value.maxOrdersPerRun !== undefined) {
        const max = Number(value.maxOrdersPerRun);
        if (!Number.isSafeInteger(max) || max < 1 || max > 10)
            throw new Error('每轮最多新订单数必须在 1 到 10 之间');
        result.maxOrdersPerRun = max;
    }
    if (value.pollIntervalMs !== undefined) {
        const interval = Number(value.pollIntervalMs);
        if (!Number.isFinite(interval) || interval < 30000 || interval > 1800000)
            throw new Error('餐厅巡视频率必须在 30 秒到 30 分钟之间');
        result.pollIntervalMs = Math.round(interval);
    }
    // These switches are intentionally independent: checkout-only is safe to
    // enable first, while submitting open orders stays opt-in until verified.
    result.pollIntervalMs = Math.round(result.pollIntervalMs);
    return result;
}

module.exports = { DEFAULTS, normalizePolicy };
