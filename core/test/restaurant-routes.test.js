'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { registerAdminRestaurantRoutes } = require('../src/controllers/admin-restaurant-routes');

function appStub() {
    const routes = new Map();
    const app = {
        get: (path, handler) => routes.set(`GET ${path}`, handler),
        post: (path, handler) => routes.set(`POST ${path}`, handler),
    };
    return { app, routes };
}

function responseStub() {
    return {
        statusCode: 200,
        body: null,
        status(code) { this.statusCode = code; return this },
        json(value) { this.body = value; return this },
    };
}

test('restaurant routes wrap state, automation, run and aux responses', async () => {
    const { app, routes } = appStub();
    const calls = [];
    const provider = {
        isAccountRunning: async () => true,
        getStatus: () => ({ connection: { connected: true } }),
        getRestaurantState: async (id, refresh) => { calls.push(['state', id, refresh]); return { level: 33 } },
        getRestaurantSnapshot: async id => { calls.push(['snapshot', id]); return { snapshot: { level: 33 } } },
        getRestaurantAutomation: async id => { calls.push(['automation', id]); return { policy: { enabled: false }, lastRun: null } },
        setRestaurantAutomation: async (id, body) => { calls.push(['setAutomation', id, body]); return { ...body, enabled: true } },
        runRestaurantAutomation: async id => { calls.push(['run', id]); return { ok: true, actions: [] } },
        getRestaurantAux: async (id, view) => { calls.push(['aux', id, view]); return { view } },
        restockRestaurantDish: async (id, slotId, count) => { calls.push(['restock', id, slotId, count]); return { slotId, count } },
    };
    registerAdminRestaurantRoutes({
        app, provider,
        getAccountIdFromRequest: () => 'acc-1',
        canAccessAccount: () => true,
        sendProviderError: (res, error) => res.status(500).json({ ok: false, error: error.message }),
    });
    const invoke = async (method, path, req = {}) => {
        const res = responseStub();
        await routes.get(`${method} ${path}`)({ headers: {}, query: {}, body: {}, ...req }, res);
        return res;
    };

    let res = await invoke('GET', '/api/restaurant/state', { query: { refresh: '1' } });
    assert.deepEqual(res.body, { ok: true, state: { level: 33 } });
    assert.deepEqual(calls.at(-1), ['state', 'acc-1', true]);

    res = await invoke('GET', '/api/restaurant/automation');
    assert.equal(res.body.ok, true);
    assert.equal(res.body.policy.enabled, false);

    res = await invoke('POST', '/api/restaurant/automation', { body: { enabled: true, cleanTrash: true } });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.policy.enabled, true);

    res = await invoke('POST', '/api/restaurant/run');
    assert.deepEqual(res.body, { ok: true, actions: [] });

    res = await invoke('GET', '/api/restaurant/aux', { query: { view: 'recipeProgress' } });
    assert.deepEqual(res.body, { ok: true, view: 'recipeProgress', data: { view: 'recipeProgress' } });

    res = await invoke('POST', '/api/restaurant/restock', { body: { slotId: '1', count: 5 } });
    assert.equal(res.statusCode, 400);
    res = await invoke('POST', '/api/restaurant/restock', { body: { slotId: '1', count: 5, confirm: true } });
    assert.equal(res.body.ok, true);
    assert.deepEqual(calls.at(-1), ['restock', 'acc-1', '1', 5]);
});

test('restaurant routes reject unknown read-only views', async () => {
    const { app, routes } = appStub();
    let invoked = false;
    registerAdminRestaurantRoutes({
        app,
        provider: { isAccountRunning: async () => { invoked = true; return true }, getStatus: () => ({ connection: { connected: true } }) },
        getAccountIdFromRequest: () => 'acc-1',
        canAccessAccount: () => true,
        sendProviderError: () => {},
    });
    const res = responseStub();
    await routes.get('GET /api/restaurant/aux')({ headers: {}, query: { view: 'secret' }, body: {} }, res);
    assert.equal(res.statusCode, 400);
    assert.equal(invoked, false);
});
