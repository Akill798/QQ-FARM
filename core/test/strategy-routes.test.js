'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
    FARM_BOOLEAN_FLAGS, RANCH_BOOLEAN_FLAGS, RESTAURANT_BOOLEAN_FLAGS,
    FARM_REQUEST_BASELINE, FARM_INTERVAL_BASELINE,
} = require('../src/services/account-strategy-optimizer');
const {
    getAccountStrategyAuto, resetAccountStrategyAutoForTests,
} = require('../src/services/account-strategy-auto');
const { registerAdminSettingsRoutes } = require('../src/controllers/admin-settings-routes');

function createFixture() {
    const state = {
        connected: true,
        calls: [],
        farmAutomation: Object.fromEntries(FARM_BOOLEAN_FLAGS.map(key => [key, true])),
        requestPolicy: { ...FARM_REQUEST_BASELINE },
        intervals: { ...FARM_INTERVAL_BASELINE },
        ranchPolicy: Object.fromEntries(RANCH_BOOLEAN_FLAGS.map(key => [key, true])),
        restaurantPolicy: Object.fromEntries(RESTAURANT_BOOLEAN_FLAGS.map(key => [key, true])),
    };
    Object.assign(state.ranchPolicy, {
        growGrass: false, grassSeedDailyGold: 0, smartFeed: true, smartFeedThreshold: 200, upgradeEnabled: false,
    });
    Object.assign(state.restaurantPolicy, {
        autoLayout: false, submitOrders: false, staffCookTarget: 4, staffWaiterTarget: 2, staffHireTier: 3,
        maxOrdersPerRun: 5, pollIntervalMs: 30000, coinReserve: 300000,
    });
    const provider = {
        getStatus: () => ({ connection: { connected: state.connected }, accountName: 'fixture' }),
        getRanchAutomation: async () => ({ data: { policy: { ...state.ranchPolicy } } }),
        getRestaurantAutomation: async () => ({
            policy: { ...state.restaurantPolicy },
            dashboard: { level: { level: 35 }, forecast: { ordersPerHour: 603 } },
            flowControl: { token_window: '5' }, studyAuto: null,
        }),
        getRestaurantMetrics: async () => ({ history: [{ staff: 6 }] }),
        setAutomation: async (id, key, value) => { state.calls.push(['automation', key, value]); state.farmAutomation[key] = value; },
        saveSettings: async (id, patch) => {
            state.calls.push(['settings']);
            if (patch.requestPolicy) state.requestPolicy = patch.requestPolicy;
            if (patch.intervals) state.intervals = patch.intervals;
        },
        setRanchAutomation: async (id, policy) => { state.calls.push(['ranch']); state.ranchPolicy = policy; },
        setRestaurantAutomation: async (id, policy) => { state.calls.push(['restaurant']); state.restaurantPolicy = policy; },
    };
    const store = {
        getAutomation: () => ({ ...state.farmAutomation }),
        getConfigSnapshot: () => ({ requestPolicy: { ...state.requestPolicy } }),
        getIntervals: () => ({ ...state.intervals }),
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategy-routes-'));
    const file = path.join(dir, 'strategy-auto.json');
    resetAccountStrategyAutoForTests();
    const service = getAccountStrategyAuto({ provider, store, file, log: () => {}, now: () => 1700000000000 });
    const routes = new Map();
    const app = {
        get: (route, handler) => routes.set(`GET ${route}`, handler),
        post: (route, handler) => routes.set(`POST ${route}`, handler),
        put: (route, handler) => routes.set(`PUT ${route}`, handler),
    };
    registerAdminSettingsRoutes({
        app, provider, store,
        logger: { info: () => {}, error: () => {} },
        getAccountIdFromRequest: () => '1', canAccessAccount: () => true,
        requireDangerConfirmation: () => true,
    });
    async function call(method, route, { body = {}, query = {} } = {}) {
        const handler = routes.get(`${method} ${route}`);
        if (!handler) throw new Error(`missing route ${method} ${route}`);
        let status = 200;
        let payload;
        const req = { body, query, currentUser: { username: 'admin' }, headers: {}, currentUserRole: 'admin' };
        const res = {
            status(code) { status = code; return this; },
            json(data) { payload = data; return this; },
            send(data) { payload = data; return this; },
        };
        const result = await handler(req, res);
        return { status: result === undefined ? status : (res.statusCode || status), payload };
    }
    return {
        state, provider, store, file, service, call, dir,
        cleanup() { resetAccountStrategyAutoForTests(); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

test('strategy routes: evaluate, confirm gate, arbitrary patch ignored, audit, auto setting and rollback', async () => {
    const f = createFixture();
    try {
        const eval1 = await f.call('GET', '/api/strategy/evaluate');
        assert.equal(eval1.status, 200);
        assert.equal(eval1.payload.data.account.connected, true);
        assert.equal(eval1.payload.data.changes.length, 1);
        assert.equal(eval1.payload.data.changes[0].key, 'autoLayout');

        const gate = await f.call('POST', '/api/strategy/apply', { body: {} });
        assert.equal(gate.status, 400);
        assert.equal(f.state.restaurantPolicy.autoLayout, false);

        const applied = await f.call('POST', '/api/strategy/apply', {
            body: { confirm: true, policy: { submitOrders: true, coinReserve: 1 } },
        });
        assert.equal(applied.status, 200);
        assert.equal(applied.payload.ok, true);
        assert.equal(applied.payload.changed, 1);
        assert.equal(applied.payload.data.latest, undefined);
        assert.equal(f.state.restaurantPolicy.autoLayout, true);
        assert.equal(f.state.restaurantPolicy.submitOrders, false);
        assert.equal(f.state.restaurantPolicy.coinReserve, 300000);
        assert.equal(f.state.calls.filter(row => row[0] === 'restaurant').length, 1);
        const auditId = applied.payload.audit.id;

        const settings1 = await f.call('GET', '/api/strategy/settings');
        assert.equal(settings1.payload.data.autoApply, false);
        assert.equal(settings1.payload.data.audits.some(row => row.id === auditId && row.applied.length === 1), true);

        const autoGate = await f.call('POST', '/api/strategy/auto', { body: { enabled: true } });
        assert.equal(autoGate.status, 400);
        const autoOn = await f.call('POST', '/api/strategy/auto', { body: { enabled: true, confirm: true } });
        assert.equal(autoOn.status, 200);
        assert.equal(autoOn.payload.data.autoApply, true);

        const rolled = await f.call('POST', '/api/strategy/rollback', { body: { auditId, confirm: true } });
        assert.equal(rolled.status, 200);
        assert.equal(rolled.payload.ok, true);
        assert.equal(f.state.restaurantPolicy.autoLayout, false);
        const eval2 = await f.call('GET', '/api/strategy/evaluate');
        assert.equal(eval2.payload.data.changes.length, 1);
    } finally { f.cleanup(); }
});
