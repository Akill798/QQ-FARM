'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertSafeStrategyPatch } = require('../src/services/account-strategy-service');

test('strategy patch whitelist rejects unsafe or unknown fields', () => {
    assert.throws(() => assertSafeStrategyPatch({ restaurantPolicy: { submitOrders: true } }), /submitOrders/);
    assert.throws(() => assertSafeStrategyPatch({ restaurantPolicy: { coinReserve: 1000 } }), /300000/);
    assert.throws(() => assertSafeStrategyPatch({ restaurantPolicy: { dismissStaff: true } }), /未授权/);
    assert.throws(() => assertSafeStrategyPatch({ farmSettings: { requestPolicy: { enabled: false } } }), /请求治理器/);
    assert.throws(() => assertSafeStrategyPatch({ farmAutomation: { milk_tea_auto_open: true } }), /未授权/);
    assert.doesNotThrow(() => assertSafeStrategyPatch({
        farmSettings: { requestPolicy: { enabled: true, total60s: 140, friend60s: 100, method60s: 40 } },
        restaurantPolicy: { autoLayout: true, coinReserve: 300000, staffCookTarget: 4, staffWaiterTarget: 2 },
    }));
});
