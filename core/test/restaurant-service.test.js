'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const generated = require('../src/services/restaurant-proto.generated');
const codec = require('../src/services/restaurant-codec');
const warehouse = require('../src/services/warehouse');
const { createRestaurantService, employeeSummary, layoutReservedPointSet } = require('../src/services/restaurant-service');

const NOW = 1800000000000;

function restaurantState(overrides = {}) {
    return {
        profile: { name: '测试餐厅', level: '33' },
        status: 2,
        open_orders: [
            { order_id: '101', place_id: '201', main_dish_id: '301', client_order_id: '401', checkout_at_ms: String(NOW - 1000) },
            { order_id: '102', place_id: '202', main_dish_id: '302', client_order_id: '402', checkout_at_ms: String(NOW + 60000) },
        ],
        social: { can_clean_trash: true, trashes: [{ trash_id: '901', placer_gid: '10001' }] },
        ...overrides,
    };
}

function encodeExtension(restaurant) {
    return Buffer.from(generated().scene.RestaurantSceneExtData.encode({ restaurant }).finish());
}

function harness({ state = restaurantState(), replyState = null } = {}) {
    const calls = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-test-'));
    const file = path.join(dir, 'restaurant.json');
    const network = {
        getUserState: () => ({ gid: '10001' }),
        withRestaurantScene: async (callback, _options) => callback({
            initial: encodeExtension(state),
            assertCurrent() {},
            world: { key: 'restaurant', id: 3 },
        }),
        sendMsgAsync: async (service, method, wire) => {
            calls.push({ service, method, wire: Buffer.from(wire) });
            if (method === 'CleanTrash') {
                return { body: codec.encode('CleanTrashReply', { cleaned_count: '1', rewards: [], clean_results: {} }) };
            }
            if (method === 'ProcessOrders') {
                return {
                    body: codec.encode('ProcessOrdersReply', {
                        accepted_orders: [], rejected_orders: [],
                        receipts: [{ order_id: '101', coin: '100', exp: '10' }], rejected_checkouts: [],
                    }),
                };
            }
            if (method === 'GetRestaurant') return { body: codec.encode('GetRestaurantReply', { restaurant: replyState || state }) };
            throw new Error(`unexpected restaurant RPC: ${service}.${method}`);
        },
    };
    const log = [];
    const service = createRestaurantService({
        network, file: () => file, now: () => NOW, wallNow: () => NOW,
        log: (level, message, meta) => log.push({ level, message, meta }),
    });
    return { service, calls, file, dir, log, network };
}

function cleanup(dir) {
    fs.rmSync(dir, { recursive: true, force: true });
}

test('restaurant automation reads state and performs checkout plus trash cleanup', async () => {
    const h = harness();
    try {
        await h.service.setAutomation({ enabled: true, cleanTrash: true, checkoutDue: true, submitOrders: false });
        const result = await h.service.runAutomation();
        assert.equal(result.ok, true);
        assert.equal(result.state.openOrders.length, 2);
        assert.deepEqual(result.actions.map(row => row.type), ['cleanTrash', 'processOrders']);
        assert.equal(result.actions[0].cleaned, 1);
        assert.equal(result.actions[1].receipts, 1);
        const calls = h.calls.map(row => `${row.service}.${row.method}`);
        assert.deepEqual(calls, [
            'gamepb.restaurantpb.RestaurantSocialService.CleanTrash',
            'gamepb.restaurantpb.RestaurantOrderService.ProcessOrders',
            'gamepb.restaurantpb.RestaurantService.GetRestaurant',
        ]);
        const clean = codec.decode('CleanTrashRequest', h.calls[0].wire);
        assert.equal(clean.host_gid, '10001');
        assert.deepEqual(clean.trash_ids, ['901']);
        const orders = codec.decode('ProcessOrdersRequest', h.calls[1].wire);
        assert.deepEqual(orders.orders, []);
        assert.deepEqual(orders.checkout_order_ids, ['101']);
        assert.equal(orders.timestamp, String(NOW));
    } finally { cleanup(h.dir); }
});

test('submitOrders is opt-in and repeated runs do not resubmit the same checkout immediately', async () => {
    const h = harness();
    try {
        await h.service.setAutomation({ enabled: true, cleanTrash: false, checkoutDue: true, submitOrders: true });
        const first = await h.service.runAutomation();
        assert.equal(first.ok, true);
        const processCalls = h.calls.filter(row => row.method === 'ProcessOrders');
        assert.equal(processCalls.length, 1);
        const request = codec.decode('ProcessOrdersRequest', processCalls[0].wire);
        assert.deepEqual(request.orders.map(row => row.place_id), ['201', '202']);
        assert.deepEqual(request.checkout_order_ids, ['101']);

        const second = await h.service.runAutomation();
        assert.equal(second.ok, true);
        assert.equal(h.calls.filter(row => row.method === 'ProcessOrders').length, 1);
    } finally { cleanup(h.dir); }
});

test('restaurant automation stays disabled until enabled and never calls the game otherwise', async () => {
    const h = harness();
    try {
        const result = await h.service.runAutomation();
        assert.deepEqual(result, { ok: true, skipped: 'disabled' });
        assert.equal(h.calls.length, 0);
    } finally { cleanup(h.dir); }
});

test('getState refreshes from GetRestaurant only when requested', async () => {
    const h = harness();
    try {
        const state = await h.service.getState();
        assert.equal(state.level, 33);
        assert.equal(h.calls.length, 0);
        const refreshed = await h.service.getState({ refresh: true });
        assert.equal(refreshed.level, 33);
        assert.deepEqual(h.calls.map(row => row.method), ['GetRestaurant']);
    } finally { cleanup(h.dir); }
});

test('restaurant automation setting rejects invalid intervals and booleans', async () => {
    const h = harness();
    try {
        assert.throws(() => h.service.setAutomation({ enabled: 'yes' }), /必须是布尔值/);
        assert.throws(() => h.service.setAutomation({ pollIntervalMs: 1000 }), /频率/);
        assert.throws(() => h.service.setAutomation({ autoOrders: 'yes' }), /必须是布尔值/);
        assert.throws(() => h.service.setAutomation({ autoLayout: 'yes' }), /必须是布尔值/);
        assert.throws(() => h.service.setAutomation({ maxOrdersPerRun: 11 }), /1 到 10/);
        assert.throws(() => h.service.setAutomation({ coinReserve: -1 }), /0 到 10 亿/);
        const saved = h.service.setAutomation({ autoOrders: true, autoRestock: true, autoReplace: true, autoResearch: true, autoLayout: true, autoRestaurantTasks: true, coinReserve: 100000, maxOrdersPerRun: 3 });
        assert.equal(saved.autoLayout, true);
        assert.equal(saved.autoOrders, true);
        assert.equal(saved.autoRestock, true);
        assert.equal(saved.autoReplace, true);
        assert.equal(saved.autoResearch, true);
        assert.equal(saved.autoRestaurantTasks, true);
        assert.equal(saved.coinReserve, 100000);
        assert.equal(saved.maxOrdersPerRun, 3);
    } finally { cleanup(h.dir); }
});

test('auto restock stops before crossing the coin reserve when the server price is higher than configured', async () => {
    const state = restaurantState({
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
        dish_slots: {
            main_slot: [
                { slot_id: '1', unlocked: true, slot_type: 1, dish_id: '1901002', remaining: '9', capacity: '20' },
                { slot_id: '2', unlocked: true, slot_type: 1, dish_id: '1901002', remaining: '1', capacity: '20' },
            ],
            side_slot: [],
        },
    });
    const h = harness({ state });
    const originalGetBag = warehouse.getBag;
    warehouse.getBag = async () => ({ item_bag: { items: [{ id: '1034', count: '300500' }] } });
    let restockCalls = 0;
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'RestockDish') {
            restockCalls += 1;
            return { body: codec.encode('RestockDishReply', { costs: [{ id: '1034', count: '400' }], slots: [] }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        await h.service.setAutomation({
            enabled: true, cleanTrash: false, checkoutDue: false, autoOrders: false,
            autoRestock: true, coinReserve: 300000,
        });
        const result = await h.service.runAutomation();
        assert.equal(result.ok, true);
        assert.equal(restockCalls, 1);
        const action = result.actions.find(row => row.type === 'restockDish');
        assert.equal(action.restocked, 1);
        assert.equal(action.stoppedForReserve, true);
        assert.equal(action.spent, 400);
    } finally {
        warehouse.getBag = originalGetBag;
        cleanup(h.dir);
    }
});

test('auto layout saves the change from its most recent official preview', async () => {
    const tables = [
        { instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '20', direction: 2 } },
        { instance_id: '12', item_id: '18010001', placement: { zone_id: '102', position_x: '10', position_y: '20', direction: 4 } },
    ];
    const state = restaurantState({
        profile: { name: '测试餐厅', level: '36' },
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
        layout: { layout_id: '1', name: 'n', furnitures: tables },
    });
    const h = harness({ state });
    let lastPreview = null;
    let previews = 0;
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayout') {
            return { body: codec.encode('GetLayoutReply', { layout: { layout_id: '1', name: 'n', furnitures: tables } }) };
        }
        if (method === 'GetBuildInventory') return { body: codec.encode('GetBuildInventoryReply', { furnitures: [] }) };
        if (method === 'GetFurnitureLimits') {
            return { body: codec.encode('GetFurnitureLimitsReply', { limits: [{ level: '36', limit: [{ type: 1, count: '16' }] }] }) };
        }
        if (method === 'PreviewSaveLayout') {
            previews += 1;
            const request = codec.decode('PreviewSaveLayoutRequest', wire);
            lastPreview = JSON.stringify(request.change);
            return { body: codec.encode('PreviewSaveLayoutReply', { costs: [] }) };
        }
        if (method === 'SaveLayout') {
            const request = codec.decode('SaveLayoutRequest', wire);
            if (JSON.stringify(request.change) !== lastPreview)
                throw new Error('SaveLayout 错误: code=1054410 缺少有效预览或版本不匹配，需重新预览后保存');
            return { body: codec.encode('SaveLayoutReply', { layout: { layout_id: '1', name: 'n' } }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        const result = await h.service.optimizeLayout({ apply: true, confirm: true, reason: 'test' });
        assert.equal(result.applied, true);
        assert.equal(previews, 1);
    } finally {
        cleanup(h.dir);
    }
});

test('auto layout failure records the failed attempt instead of stale prior results', async () => {
    const tables = [
        { instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '20', direction: 2 } },
        { instance_id: '12', item_id: '18010001', placement: { zone_id: '102', position_x: '10', position_y: '20', direction: 4 } },
    ];
    const state = restaurantState({
        profile: { name: '测试餐厅', level: '36' },
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
        layout: { layout_id: '1', name: 'n', furnitures: tables },
    });
    const h = harness({ state });
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayout') {
            return { body: codec.encode('GetLayoutReply', { layout: { layout_id: '1', name: 'n', furnitures: tables } }) };
        }
        if (method === 'GetBuildInventory') return { body: codec.encode('GetBuildInventoryReply', { furnitures: [] }) };
        if (method === 'GetFurnitureLimits') {
            return { body: codec.encode('GetFurnitureLimitsReply', { limits: [{ level: '36', limit: [{ type: 1, count: '16' }] }] }) };
        }
        if (method === 'PreviewSaveLayout') return { body: codec.encode('PreviewSaveLayoutReply', { costs: [] }) };
        if (method === 'SaveLayout') throw new Error('SaveLayout 错误: code=1054410 缺少有效预览或版本不匹配，需重新预览后保存');
        return originalSend(service, method, wire);
    };
    try {
        await h.service.setAutomation({
            enabled: true, cleanTrash: false, checkoutDue: false, autoOrders: false, autoRestock: false,
            autoReplace: false, autoResearch: false, autoLayout: true, autoHire: false, autoStudy: false,
        });
        const stored = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        stored.layoutAuto = {
            applied: false, targetCount: 999, currentCount: 999, currentMetric: { totalSteps: 1 },
            checkedAt: 1, signature: 'old',
        };
        fs.writeFileSync(h.file, JSON.stringify(stored));
        await h.service.runAutomation();
        const record = h.service.getAutomation().layoutAuto;
        assert.ok(record.failedAt > 0);
        assert.match(record.lastError, /1054410/);
        assert.equal(record.targetCount, undefined);
        assert.equal(record.currentCount, undefined);
        assert.match(record.signature, /^36:0:0:/);
    } finally {
        cleanup(h.dir);
    }
});

test('restaurant run exposes the first action error at top level', async () => {
    const h = harness();
    h.network.sendMsgAsync = async (service, method) => {
        if (method === 'ProcessOrders')
            throw Object.assign(new Error('农场收获或好友抢收优先，请稍后重试'), { code: 'RESTAURANT_FARM_PRIORITY' });
        throw new Error(`unexpected restaurant RPC: ${service}.${method}`);
    };
    try {
        await h.service.setAutomation({ enabled: true, cleanTrash: false, checkoutDue: true, submitOrders: false });
        const result = await h.service.runAutomation();
        assert.equal(result.ok, false);
        assert.match(result.error, /农场收获或好友抢收优先/);
        assert.equal(result.code, 'RESTAURANT_FARM_PRIORITY');
        assert.equal(result.errors[0].action, 'processOrders');
    } finally {
        cleanup(h.dir);
    }
});

test('employee summary distinguishes active employment from claimable finished wages', () => {
    const summary = employeeSummary({
        active: [{
            employment_id: '9001', status: 1, job: 1, expect_wage: '26452',
            trust_checks: [{ next_action: 1, cost_item: { id: '6020', count: '1' } }],
        }],
        history: [
            { employment_id: '8001', status: 2, job: 1, expect_wage: '6171', settled_wage: '6171' },
            { employment_id: '8002', status: 3, job: 2, settled_wage: '0' },
        ],
    });
    assert.deepEqual(summary.claimableWageIds, ['8001']);
    assert.equal(summary.pendingTrustChecks, 1);
    assert.equal(summary.active[0].expectWage, 26452);
    assert.equal(summary.active[0].trustChecks[0].costItem.id, '6020');
    assert.equal('profile' in summary.active[0], false);
    assert.equal('shop' in summary.active[0], false);
});

test('employee claim filters out active employment and requests only settled history ids', async () => {
    const state = restaurantState({
        open_orders: [], social: { can_clean_trash: false, trashes: [] },
    });
    const h = harness({ state });
    let claimRequest = null;
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetEmployOverview') {
            return { body: codec.encode('GetEmployOverviewResponse', {
                employee_state: {
                    active: [{ employment_id: '9001', status: 1, settled_wage: '0' }],
                    history: [{ employment_id: '8001', status: 2, settled_wage: '6171' }],
                },
            }) };
        }
        if (method === 'ClaimWage') {
            claimRequest = codec.decode('ClaimWageRequest', wire);
            return { body: codec.encode('ClaimWageResponse', { employment_ids: ['8001'], wage: { id: '1034', count: '6171' } }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        const result = await h.service.claimEmployee({ employmentIds: ['8001', '9001'], wage: true });
        assert.deepEqual(result.employmentIds, ['8001']);
        assert.deepEqual(claimRequest.employment_ids, ['8001']);
        assert.equal(String(result.wage.wage.count), '6171');
    } finally {
        cleanup(h.dir);
    }
});

test('readAux layoutSet keeps current layout and adds layout scheme data', async () => {
    const tables = [{ instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '5', direction: 2 } }];
    const state = restaurantState({ layout: { layout_id: '1', name: 'n', furnitures: tables } });
    const h = harness({ state });
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayout') {
            return { body: codec.encode('GetLayoutReply', { layout: { layout_id: '1', name: 'n', furnitures: tables } }) };
        }
        if (method === 'GetLayoutSet') {
            return { body: codec.encode('GetLayoutSetReply', {
                layout_set: { active_layout_id: '1', briefs: [] }, products: [], expansion: {},
            }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        const data = await h.service.readAux('layoutSet');
        assert.equal(data.layout.layout_id, '1');
        assert.equal(data.layout_set.active_layout_id, '1');
        assert.deepEqual(data.products, []);
    } finally {
        cleanup(h.dir);
    }
});

test('GetLayoutSet 1020002 is treated as unsupported and current layout remains readable', async () => {
    const tables = [{ instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '5', direction: 2 } }];
    const state = restaurantState({ layout: { layout_id: '1', name: 'n', furnitures: tables } });
    const h = harness({ state });
    let setCalls = 0;
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayout') {
            return { body: codec.encode('GetLayoutReply', { layout: { layout_id: '1', name: 'n', furnitures: tables } }) };
        }
        if (method === 'GetLayoutSet') {
            setCalls += 1;
            throw new Error('GetLayoutSet 错误: code=1020002 网络繁忙，请稍候再试');
        }
        return originalSend(service, method, wire);
    };
    try {
        const first = await h.service.readAux('layoutSet');
        assert.equal(first.layout.layout_id, '1');
        assert.equal(first.layoutSetUnsupported, true);
        assert.ok(first.layoutSetError);
        await h.service.readAux('layoutSet');
        assert.equal(setCalls, 1);
    } finally {
        cleanup(h.dir);
    }
});

test('GetLayout probe becomes the secondary layout scheme source', async () => {
    const current = [{ instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '5', direction: 2 } }];
    const other = [{ instance_id: '12', item_id: '18010001', placement: { zone_id: '102', position_x: '10', position_y: '5', direction: 4 } }];
    const state = restaurantState({ layout: { layout_id: '1', name: '当前', furnitures: current } });
    const h = harness({ state });
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayoutSet') throw new Error('GetLayoutSet 错误: code=1020002 网络繁忙');
        if (method === 'GetLayout') {
            const request = codec.decode('GetLayoutRequest', wire);
            const id = String(request.layout_id);
            return { body: codec.encode('GetLayoutReply', {
                layout: { layout_id: id === '2' ? '2' : '1', name: id === '2' ? '备用' : '当前', furnitures: id === '2' ? other : current },
            }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        const data = await h.service.readAux('layoutSet');
        assert.equal(data.layoutSetSource, 'getLayout-probe');
        assert.equal(data.layout_set.briefs.length, 2);
        assert.ok(data.layoutSetAttempts.some(item => item.method === 'getLayout' && item.ok));
    } finally {
        cleanup(h.dir);
    }
});

test('layout reserved points include official map points and pickup points', () => {
    const reserved = layoutReservedPointSet([{ x: 7, y: 4 }]);
    assert.equal(reserved.has('7,4'), true);
    assert.equal(reserved.has('8,4'), true);
    assert.equal(reserved.has('8,3'), true);
});

test('a pending auto layout rollback restores the previous table positions', async () => {
    const current = [
        { instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '3', direction: 2 } },
        { instance_id: '12', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '4', direction: 2 } },
    ];
    const previous = [
        { instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '5', direction: 2 } },
        { instance_id: '12', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '6', direction: 2 } },
    ];
    const state = restaurantState({
        profile: { name: '测试餐厅', level: '36' },
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
        layout: { layout_id: '1', name: 'n', furnitures: current },
    });
    const h = harness({ state });
    let saves = 0;
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'GetLayout') return { body: codec.encode('GetLayoutReply', { layout: { layout_id: '1', name: 'n', furnitures: current } }) };
        if (method === 'PreviewSaveLayout') return { body: codec.encode('PreviewSaveLayoutReply', { costs: [] }) };
        if (method === 'SaveLayout') {
            saves += 1;
            const request = codec.decode('SaveLayoutRequest', wire);
            assert.equal(request.change.updated.length, 2);
            assert.equal(request.change.updated[0].placement.position_y, '5');
            return { body: codec.encode('SaveLayoutReply', { layout: { layout_id: '1', name: 'n' } }) };
        }
        return originalSend(service, method, wire);
    };
    try {
        await h.service.setAutomation({
            enabled: true, cleanTrash: false, checkoutDue: false, autoOrders: false, autoRestock: false,
            autoReplace: false, autoResearch: false, autoLayout: false, autoHire: false, autoStudy: false,
        });
        const stored = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        stored.layoutAuto = {
            applied: true, needsRestore: true, lastError: 'PLACE_REJECT_NO_TABLE',
            pendingValidation: { previous, failures: 2 },
        };
        fs.writeFileSync(h.file, JSON.stringify(stored));
        await h.service.runAutomation();
        assert.equal(saves, 1);
        const record = h.service.getAutomation();
        assert.equal(record.policy.autoLayout, false);
        assert.equal(record.layoutAuto.status, 'rolled_back');
        assert.equal(record.layoutAuto.needsRestore, false);
        assert.equal(record.layoutAuto.rollbackResult, 'restored');
    } finally {
        cleanup(h.dir);
    }
});

test('two all-NO_TABLE order batches mark the applied layout for automatic rollback', async () => {
    const state = restaurantState({
        profile: { name: '测试餐厅', level: '36' },
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
    });
    const h = harness({ state });
    const originalSend = h.network.sendMsgAsync;
    h.network.sendMsgAsync = async (service, method, wire) => {
        if (method === 'ProcessOrders') {
            return { body: codec.encode('ProcessOrdersReply', {
                accepted_orders: [],
                rejected_orders: [{ place_id: '1', reason: 7, client_order_id: '1' }],
                receipts: [], rejected_checkouts: [],
            }) };
        }
        if (method === 'GetRestaurant') return { body: codec.encode('GetRestaurantReply', { restaurant: state }) };
        return originalSend(service, method, wire);
    };
    try {
        await h.service.setAutomation({
            enabled: true, cleanTrash: false, checkoutDue: false, autoOrders: true, autoRestock: false,
            autoReplace: false, autoResearch: false, autoLayout: false, autoHire: false, autoStudy: false,
            pollIntervalMs: 30000, maxOrdersPerRun: 5,
        });
        const stored = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        stored.layoutAuto = {
            applied: true, pendingValidation: {
                previous: [{ instance_id: '11', item_id: '18010001', placement: { zone_id: '102', position_x: '8', position_y: '5', direction: 2 } }],
                failures: 0,
            },
        };
        fs.writeFileSync(h.file, JSON.stringify(stored));
        await h.service.runAutomation();
        let record = h.service.getAutomation();
        assert.equal(record.layoutAuto.pendingValidation.failures, 1);
        assert.notEqual(record.layoutAuto.needsRestore, true);
        const reset = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        reset.lastOrderAt = 0;
        fs.writeFileSync(h.file, JSON.stringify(reset));
        await h.service.runAutomation();
        record = h.service.getAutomation();
        assert.equal(record.layoutAuto.pendingValidation.failures, 2);
        assert.equal(record.layoutAuto.needsRestore, true);
        assert.equal(record.policy.autoLayout, false);
    } finally {
        cleanup(h.dir);
    }
});

test('automation exposes the dynamic staff plan based on the current level and menu', async () => {
    const state = restaurantState({
        profile: { name: '测试餐厅', level: '36' },
        open_orders: [],
        social: { can_clean_trash: false, trashes: [] },
        business_forecast: { orders_per_hour: '586', coin_per_hour: '277303', exp_per_hour: '153174' },
        staffs: [
            { staff_id: '1', job: 1 }, { staff_id: '2', job: 1 },
            { staff_id: '3', job: 1 }, { staff_id: '4', job: 1 },
            { staff_id: '5', job: 2 }, { staff_id: '6', job: 2 },
        ],
        dish_slots: {
            main_slot: [
                { slot_id: '1', unlocked: true, slot_type: 1, dish_id: '1902017', remaining: '10', capacity: '100' },
                { slot_id: '2', unlocked: true, slot_type: 1, dish_id: '1903017', remaining: '10', capacity: '100' },
                { slot_id: '3', unlocked: true, slot_type: 1, dish_id: '1902016', remaining: '10', capacity: '100' },
            ],
            side_slot: [],
        },
    });
    const h = harness({ state });
    try {
        await h.service.setAutomation({
            enabled: true, cleanTrash: false, checkoutDue: false, autoOrders: false, autoRestock: false,
            autoReplace: false, autoResearch: false, autoLayout: false, autoHire: true, autoStaffOptimize: true,
            autoStudy: false, pollIntervalMs: 30000,
        });
        await h.service.runAutomation();
        const plan = h.service.getAutomation().staffPlan;
        assert.equal(plan.maxStaff, 9);
        assert.equal(plan.cookTarget, 4);
        assert.equal(plan.waiterTarget, 5);
    } finally {
        cleanup(h.dir);
    }
});
