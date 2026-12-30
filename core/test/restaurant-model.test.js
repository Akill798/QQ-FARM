'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('../src/services/restaurant-model');

const NOW = 1800000000000;

function extension(overrides = {}) {
    return {
        restaurant: {
            profile: { name: '测试餐厅', level: '33', exp: '1200' },
            status: 2,
            open_orders: [
                { order_id: '101', place_id: '201', main_dish_id: '301', client_order_id: '401', checkout_at_ms: String(NOW - 1000) },
                { order_id: '102', place_id: '202', main_dish_id: '302', client_order_id: '402', checkout_at_ms: String(NOW + 60000) },
            ],
            dish_slots: {
                main_slot: [{ slot_id: '1', unlocked: true, slot_type: 1, dish_id: '301', remaining: '0', capacity: '5' }],
                side_slot: [{ slot_id: '2', unlocked: true, slot_type: 2, dish_id: '302', remaining: '4', capacity: '5' }],
            },
            social: {
                can_clean_trash: true,
                trashes: [{ trash_id: '901', placer_gid: '10001', appearance_id: '7' }],
            },
            business_forecast: { sell_out_at_ms: String(NOW + 3600000), coin_per_hour: '1000' },
            offline_settlement: { offline_seconds: '600', coin: '500' },
            staffs: [{ staff_id: '1' }],
            learners: [{ id: '1' }],
            ...overrides,
        },
    };
}

test('normalizeState exposes orders, slots, trash and forecast in a compact shape', () => {
    const state = model.normalizeState(extension(), NOW);
    assert.equal(state.name, '测试餐厅');
    assert.equal(state.level, 33);
    assert.equal(state.isCreated, true);
    assert.deepEqual(state.dueOrderIds, ['101']);
    assert.equal(state.pendingOrders.length, 1);
    assert.equal(state.openOrders[0].due, true);
    assert.equal(state.openOrders[1].due, false);
    assert.equal(state.emptySlots.length, 1);
    assert.equal(state.emptySlots[0].slotId, '1');
    assert.equal(state.canCleanTrash, true);
    assert.deepEqual(state.trashIds, ['901']);
    assert.equal(state.businessForecast.sellOutAtMs, NOW + 3600000);
    assert.equal(state.offlineSettlement.coin, 500);
    assert.equal(state.staffCount, 1);
    assert.deepEqual(state.staffByJob, { cook: 0, waiter: 0, guard: 0 });
    assert.equal(state.learnerCount, 1);
});

test('buildOrderPayload checks out due orders without creating new orders by default', () => {
    const state = model.normalizeState(extension(), NOW);
    const payload = model.buildOrderPayload(state, { now: NOW });
    assert.deepEqual(payload, {
        orders: [],
        checkout_order_ids: ['101'],
        timestamp: String(NOW),
    });
});

test('buildOrderPayload can opt into submitting open orders and skip recently sent ids', () => {
    const state = model.normalizeState(extension(), NOW);
    const payload = model.buildOrderPayload(state, {
        now: NOW,
        submitOrders: true,
        skipOrders: new Set(['401']),
        skipCheckouts: new Set(),
    });
    assert.deepEqual(payload.orders, [{ place_id: '202', client_order_id: '402' }]);
    assert.deepEqual(payload.checkout_order_ids, ['101']);
});

test('protobuf long map hash keys become decimal ids for the panel', () => {
    const hash = String.fromCharCode(206, 1, 29, 0, 0, 0, 0, 0);
    assert.deepEqual(model.normalizeLongMapKeys({
        [hash]: { dish_id: '1901006' },
        '203': { cleaned: true },
    }), {
        '1901006': { dish_id: '1901006' },
        '203': { cleaned: true },
    });
});

test('buildCleanPayload cleans own trashes even when the visitor flag is false', () => {
    assert.deepEqual(model.buildCleanPayload(model.normalizeState(extension(), NOW), '10001'), {
        host_gid: '10001', trash_ids: ['901'],
    });
    const noTrash = model.normalizeState(extension({ social: { can_clean_trash: true, trashes: [] } }), NOW);
    assert.equal(model.buildCleanPayload(noTrash, '10001'), null);
    const visitorFlagFalse = model.normalizeState(extension({ social: { can_clean_trash: false, trashes: [{ trash_id: '902' }] } }), NOW);
    assert.deepEqual(model.buildCleanPayload(visitorFlagFalse, '10001'), {
        host_gid: '10001', trash_ids: ['902'],
    });
});
