'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const codec = require('../src/services/restaurant-codec');
const policyTools = require('../src/services/restaurant-policy');
const { createRestaurantService } = require('../src/services/restaurant-service');
const warehouse = require('../src/services/warehouse');

const NOW = 1700000000000;
const COIN_BAG = { items: [{ id: 1034, count: '900000' }] };

function createStudyHarness({ records = [], candidates = {}, payGain = 8, bagCount = 900000 } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restaurant-study-auto-'));
    const file = path.join(dir, 'restaurant.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1 }));
    const calls = [];
    const dispatchRequests = [];
    let currentRecords = records;
    const network = {
        async withRestaurantScene(callback) {
            return callback({ assertCurrent() {}, initial: Buffer.alloc(0) });
        },
        async sendMsgAsync(service, method, wire) {
            calls.push(`${service.split('.').pop()}.${method}`);
            if (service === 'gamepb.visitpb.VisitService') return { body: Buffer.alloc(0) };
            if (service.endsWith('RestaurantService') && method === 'GetRestaurantVisitorView') {
                return { body: codec.encode('GetRestaurantVisitorViewReply', { restaurant: {} }) };
            }
            if (service.endsWith('RestaurantStudyService')) {
                if (method === 'GetStudyDispatches') {
                    return { body: codec.encode('GetStudyDispatchesReply', { records: currentRecords }) };
                }
                if (method === 'GetStudyCandidates') {
                    const request = codec.decode('GetStudyCandidatesRequest', wire);
                    return { body: codec.encode('GetStudyCandidatesReply', { candidates: candidates[String(request.host_gid)] || [] }) };
                }
                if (method === 'DispatchStudy') {
                    const request = codec.decode('DispatchStudyRequest', wire);
                    dispatchRequests.push(request);
                    return {
                        body: codec.encode('DispatchStudyReply', {
                            dispatch_id: '99',
                            preview: { plan_study_sec: '1800', expected_proficiency: '7', max_tuition: { id: '1034', count: '1600' } },
                            protection_end_at: '1700000030000', recall_ready_at: '1700000000000',
                        }),
                    };
                }
                if (method === 'PayStudyTuition') {
                    return {
                        body: codec.encode('PayStudyTuitionReply', {
                            gain_result: { gained_proficiency: String(payGain), total_proficiency: String(payGain), proficiency_full: true },
                            cost: { id: '1034', count: '0' },
                        }),
                    };
                }
            }
            throw new Error(`unexpected RPC ${service}/${method}`);
        },
    };
    const originalGetBag = warehouse.getBag;
    const originalGetBagItems = warehouse.getBagItems;
    warehouse.getBag = async () => (bagCount >= 0 ? COIN_BAG : null);
    warehouse.getBagItems = () => [{ id: 1034, count: String(bagCount) }];
    const service = createRestaurantService({
        network, file: () => file, now: () => NOW, wallNow: () => NOW, log: () => {},
    });
    const policy = {
        ...policyTools.DEFAULTS, autoStudy: true, coinReserve: 300000,
        staffCookTarget: 4, staffWaiterTarget: 2, staffHireTier: 3,
    };
    return {
        service, policy, calls, dispatchRequests, file,
        setRecords(value) { currentRecords = value; },
        restore() {
            warehouse.getBag = originalGetBag;
            warehouse.getBagItems = originalGetBagItems;
            fs.rmSync(dir, { recursive: true, force: true });
        },
    };
}

test('maybeAutoStudy settles a full state-2 dispatch exactly once and records the gain', async () => {
    const h = createStudyHarness({
        records: [{
            dispatch_id: '20', state: '2', host_gid: '20973', host_type: '1',
            dish_id: '1902018', learned_sec: '2880', plan_study_sec: '2880',
        }],
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, true);
        assert.equal(result.settled, '20');
        const calls = h.calls.filter(row => row.endsWith('PayStudyTuition'));
        assert.equal(calls.length, 1);
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
        const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        assert.equal(saved.studyAuto.lastSettlement.gainedProficiency, 8);
        assert.equal(saved.studyAuto.active, null);
        const again = await h.service.maybeAutoStudy(h.policy);
        assert.equal(again, null);
        assert.equal(h.calls.filter(row => row.endsWith('PayStudyTuition')).length, 1);
    } finally { h.restore(); }
});

test('maybeAutoStudy does not pay for a state-2 dispatch with incomplete proficiency', async () => {
    const h = createStudyHarness({
        records: [{
            dispatch_id: '30', state: '2', host_gid: '20973', host_type: '1',
            dish_id: '1902014', learned_sec: '600', plan_study_sec: '1800',
        }],
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, true);
        assert.equal(result.skipped, 'manual-tuition');
        assert.equal(h.calls.some(row => row.endsWith('PayStudyTuition')), false);
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
    } finally { h.restore(); }
});

test('maybeAutoStudy waits on a learning dispatch without paying or dispatching', async () => {
    const h = createStudyHarness({
        records: [{
            dispatch_id: '31', state: '1', host_gid: '20973', host_type: '1',
            dish_id: '1902018', learned_sec: '60', plan_study_sec: '2880',
        }],
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, true);
        assert.equal(result.skipped, 'active');
        assert.equal(h.calls.some(row => row.endsWith('PayStudyTuition')), false);
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
    } finally { h.restore(); }
});

test('maybeAutoStudy dispatches only the highest official-level candidate across hosts', async () => {
    const candidate = (dishId, cap, seconds, tuition) => ({
        dish_id: String(dishId), proficiency_cap: String(cap),
        preview: { plan_study_sec: String(seconds), expected_proficiency: String(cap), max_tuition: { id: '1034', count: String(tuition) } },
    });
    const h = createStudyHarness({
        records: [
            { dispatch_id: '1', state: '3', host_gid: '20973', host_type: '1', dish_id: '1901001' },
            { dispatch_id: '2', state: '3', host_gid: '23778', host_type: '1', dish_id: '1901001' },
        ],
        candidates: {
            20973: [candidate(1901002, 1, 720, 300), candidate(1902018, 8, 2880, 2400)],
            23778: [candidate(1903018, 8, 2880, 2400), candidate(1903013, 5, 1800, 1500)],
        },
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, true);
        assert.equal(result.dispatch.dishId, '1902018');
        assert.equal(result.dispatch.level, 35);
        assert.equal(h.dispatchRequests.length, 1);
        assert.equal(String(h.dispatchRequests[0].dish_id), '1902018');
        assert.equal(String(h.dispatchRequests[0].host_gid), '20973');
    } finally { h.restore(); }
});

test('maybeAutoStudy stops when the known host has no candidates', async () => {
    const h = createStudyHarness({
        records: [{ dispatch_id: '1', state: '3', host_gid: '20973', host_type: '1' }],
        candidates: { 20973: [] },
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'no-candidate');
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
    } finally { h.restore(); }
});

test('maybeAutoStudy reports no-host without inventing a target', async () => {
    const h = createStudyHarness({ records: [] });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, false);
        assert.equal(result.reason, 'no-host');
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
    } finally { h.restore(); }
});

test('maybeAutoStudy refuses dispatch when the coin reserve cannot cover max tuition', async () => {
    const h = createStudyHarness({
        records: [{ dispatch_id: '1', state: '3', host_gid: '20973', host_type: '1' }],
        candidates: {
            20973: [{
                dish_id: '1902018', proficiency_cap: '8',
                preview: { plan_study_sec: '2880', expected_proficiency: '8', max_tuition: { id: '1034', count: '2400' } },
            }],
        },
        bagCount: 300500,
    });
    try {
        const result = await h.service.maybeAutoStudy(h.policy);
        assert.equal(result.ok, false);
        assert.equal(result.error.includes('学费不足'), true);
        assert.equal(h.calls.some(row => row.endsWith('DispatchStudy')), false);
        const saved = JSON.parse(fs.readFileSync(h.file, 'utf8'));
        assert.equal(saved.studyAuto.active, null);
        assert.equal(saved.studyAuto.lastError.includes('学费不足'), true);
    } finally { h.restore(); }
});
