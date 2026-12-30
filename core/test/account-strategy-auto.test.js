'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAccountStrategyAuto } = require('../src/services/account-strategy-auto');
const {
    FARM_BOOLEAN_FLAGS, RANCH_BOOLEAN_FLAGS, RESTAURANT_BOOLEAN_FLAGS,
    FARM_REQUEST_BASELINE, FARM_INTERVAL_BASELINE,
} = require('../src/services/account-strategy-optimizer');

function createHarness({ autoLayout = false } = {}) {
    const state = {
        connected: true,
        farmAutomation: Object.fromEntries(FARM_BOOLEAN_FLAGS.map(key => [key, true])),
        requestPolicy: { ...FARM_REQUEST_BASELINE },
        intervals: { ...FARM_INTERVAL_BASELINE },
        ranchPolicy: Object.fromEntries(RANCH_BOOLEAN_FLAGS.map(key => [key, true])),
        restaurantPolicy: Object.fromEntries(RESTAURANT_BOOLEAN_FLAGS.map(key => [key, true])),
        failSetAutomationOn: null,
    };
    Object.assign(state.ranchPolicy, {
        growGrass: false, grassSeedDailyGold: 0, smartFeed: true, smartFeedThreshold: 200, upgradeEnabled: false,
    });
    Object.assign(state.restaurantPolicy, {
        autoLayout, submitOrders: false, staffCookTarget: 4, staffWaiterTarget: 2, staffHireTier: 3,
        maxOrdersPerRun: 5, pollIntervalMs: 30000, coinReserve: 300000,
    });
    const calls = [];
    const provider = {
        getStatus: () => ({ connection: { connected: state.connected }, accountName: 'fixture' }),
        getRanchAutomation: async () => ({ data: { policy: { ...state.ranchPolicy } } }),
        getRestaurantAutomation: async () => ({
            policy: { ...state.restaurantPolicy },
            dashboard: { level: { level: 35 }, forecast: { ordersPerHour: 603 } },
            flowControl: { token_window: '5' }, studyAuto: null,
        }),
        getRestaurantMetrics: async () => ({ history: [{ staff: 6 }] }),
        setAutomation: async (accountId, key, value) => {
            calls.push(['automation', key, value]);
            if (state.failSetAutomationOn === key) throw new Error(`setAutomation failed: ${key}`);
            state.farmAutomation[key] = value;
        },
        saveSettings: async (accountId, patch) => {
            calls.push(['settings', patch]);
            if (patch.requestPolicy) state.requestPolicy = patch.requestPolicy;
            if (patch.intervals) state.intervals = patch.intervals;
        },
        setRanchAutomation: async (accountId, policy) => {
            calls.push(['ranch', policy]);
            state.ranchPolicy = policy;
        },
        setRestaurantAutomation: async (accountId, policy) => {
            calls.push(['restaurant', policy]);
            state.restaurantPolicy = policy;
        },
    };
    const store = {
        getAutomation: () => ({ ...state.farmAutomation }),
        getConfigSnapshot: () => ({ requestPolicy: { ...state.requestPolicy } }),
        getIntervals: () => ({ ...state.intervals }),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'account-strategy-auto-'));
    const file = path.join(dir, 'strategy-auto.json');
    const logs = [];
    const svc = createAccountStrategyAuto({
        provider, store, file, log: (...args) => logs.push(args), now: () => 1700000000000,
    });
    return { state, calls, provider, store, file, dir, logs, svc, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const connected = { connection: { connected: true } };
const disconnected = { connection: { connected: false } };

test('auto mode defaults off and does not apply on login', async () => {
    const h = createHarness();
    try {
        const result = await h.svc.onStatus('1', connected);
        assert.equal(result.triggered, false);
        assert.equal(result.reason, 'disabled');
        assert.equal(h.state.restaurantPolicy.autoLayout, false);
        assert.equal(h.svc.getSettings('1').autoApply, false);
    } finally { h.cleanup(); }
});

test('enabled auto mode applies once per connection cycle and is idempotent', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        const first = await h.svc.onStatus('1', connected);
        assert.equal(first.triggered, true);
        assert.equal(first.result.ok, true);
        assert.equal(h.state.restaurantPolicy.autoLayout, true);
        assert.equal(first.result.audit.status, 'applied');
        assert.equal(h.svc.getSettings('1').lastAutoApply.status, 'applied');
        const callsAfterFirst = h.calls.length;
        const second = await h.svc.onStatus('1', connected);
        assert.equal(second.triggered, false);
        assert.equal(second.reason, 'already-seen');
        assert.equal(h.calls.length, callsAfterFirst);
    } finally { h.cleanup(); }
});

test('disconnected account does not receive automatic changes', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        h.state.connected = false;
        const result = await h.svc.onStatus('1', disconnected);
        assert.equal(result.triggered, false);
        assert.equal(h.state.restaurantPolicy.autoLayout, false);
        assert.equal(h.calls.length, 0);
    } finally { h.cleanup(); }
});

test('a partial field failure is audited as partial, not success', async () => {
    const h = createHarness();
    try {
        h.state.farmAutomation.harvest = false;
        h.state.farmAutomation.plant = false;
        h.state.failSetAutomationOn = 'plant';
        h.svc.setAutoApply('1', true);
        const result = await h.svc.onStatus('1', connected);
        assert.equal(result.triggered, true);
        assert.equal(result.result.ok, false);
        assert.equal(result.result.audit.status, 'partial');
        assert.equal(h.svc.getSettings('1').lastAutoApply.status, 'partial');
        assert.equal(result.result.audit.applied.length, 1);
        assert.equal(h.state.farmAutomation.harvest, true);
        assert.equal(h.state.farmAutomation.plant, false);
        assert.equal(result.result.audit.error.includes('setAutomation failed'), true);
    } finally { h.cleanup(); }
});

test('rollback restores the pre-apply value using the audit snapshot', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        const applied = await h.svc.onStatus('1', connected);
        assert.equal(applied.result.ok, true);
        const auditId = applied.result.audit.id;
        assert.equal(h.state.restaurantPolicy.autoLayout, true);
        const rolled = await h.svc.rollback('1', auditId);
        assert.equal(rolled.ok, true);
        assert.equal(h.state.restaurantPolicy.autoLayout, false);
        assert.equal(rolled.audit.mode, 'rollback');
        assert.equal(rolled.audit.applied.length, 1);
        assert.equal(rolled.audit.applied[0].key, 'autoLayout');
        assert.equal(rolled.audit.applied[0].before, true);
        assert.equal(rolled.audit.applied[0].after, false);
    } finally { h.cleanup(); }
});

test('manual and auto apply are serialized per account', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        const [autoResult, manualResult] = await Promise.all([
            h.svc.applyWithAudit('1', 'auto'),
            h.svc.applyWithAudit('1', 'manual'),
        ]);
        assert.equal(autoResult.changed, 1);
        assert.equal(manualResult.changed, 0);
        assert.equal(manualResult.audit.status, 'no_change');
        assert.equal(h.calls.filter(row => row[0] === 'restaurant').length, 1);
    } finally { h.cleanup(); }
});

test('a new connection cycle re-evaluates and records a no-change audit when already compliant', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        await h.svc.onStatus('1', connected);
        await h.svc.onStatus('1', disconnected);
        const secondCycle = await h.svc.onStatus('1', connected);
        assert.equal(secondCycle.triggered, true);
        assert.equal(secondCycle.result.ok, true);
        assert.equal(secondCycle.result.audit.status, 'no_change');
        assert.equal(secondCycle.result.changed, 0);
    } finally { h.cleanup(); }
});

test('rollback refuses to overwrite a field changed after the audited apply', async () => {
    const h = createHarness();
    try {
        h.state.restaurantPolicy.staffCookTarget = 3;
        h.svc.setAutoApply('1', true);
        const applied = await h.svc.onStatus('1', connected);
        assert.equal(applied.result.ok, true);
        const auditId = applied.result.audit.id;
        assert.equal(h.state.restaurantPolicy.staffCookTarget, 4);
        h.state.restaurantPolicy.staffCookTarget = 5;
        await assert.rejects(
            () => h.svc.rollback('1', auditId),
            error => error.code === 'STRATEGY_ROLLBACK_CONFLICT' && /staffCookTarget/.test(error.message),
        );
        assert.equal(h.state.restaurantPolicy.staffCookTarget, 5);
        assert.equal(h.state.restaurantPolicy.autoLayout, true);
        assert.equal(h.svc.getSettings('1').audits.find(row => row.id === auditId).rolledBackAt, undefined);
    } finally { h.cleanup(); }
});

test('an applied audit can be rolled back only once and rollback records are not targets', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        const applied = await h.svc.onStatus('1', connected);
        const auditId = applied.result.audit.id;
        const rolled = await h.svc.rollback('1', auditId);
        assert.equal(rolled.ok, true);
        await assert.rejects(() => h.svc.rollback('1', auditId), /已经回滚/);
        await assert.rejects(() => h.svc.rollback('1', rolled.audit.id), /不能再作为回滚目标/);
        assert.equal(h.state.restaurantPolicy.autoLayout, false);
    } finally { h.cleanup(); }
});

test('default rollback never picks a rollback record', async () => {
    const h = createHarness();
    try {
        h.svc.setAutoApply('1', true);
        const applied = await h.svc.onStatus('1', connected);
        await h.svc.rollback('1', applied.result.audit.id);
        await assert.rejects(() => h.svc.rollback('1'), /没有找到可回滚的应用记录/);
        assert.equal(h.state.restaurantPolicy.autoLayout, false);
    } finally { h.cleanup(); }
});
