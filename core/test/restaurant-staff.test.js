'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { selectStaffHires } = require('../src/services/restaurant-service');
const policyTools = require('../src/services/restaurant-policy');

const tier3 = [{ tier_id: '3', wage: '30312', hire_sec: '86400' }];
const friendTier3 = [{ tier_id: '3', wage: '33343', hire_sec: '86400' }];
const basePolicy = {
    ...policyTools.DEFAULTS,
    autoHire: true,
    staffCookTarget: 4,
    staffWaiterTarget: 2,
    staffHireTier: 3,
    coinReserve: 300000,
};

function staff(job, index) {
    return { job, staff_id: String(index) };
}

test('auto-hire fills waiter first with a flexible friend and then an NPC cook', () => {
    const employer = { max_staffs: '9', staffs: [staff(1, 1), staff(1, 2), staff(1, 3), staff(2, 1)] };
    const candidates = [
        { state: 1, working_job: 1, cfg_id: '15', target: { source: 1 }, hire_costs: tier3, buffs: [] },
        { state: 1, target: { source: 2, gid: '1304289509' }, hire_costs: friendTier3, buffs: [{ effect_value: '100' }] },
    ];
    const plan = selectStaffHires(basePolicy, employer, candidates, 1000000);
    assert.equal(plan.reason, null);
    assert.equal(plan.cost, 63655);
    assert.deepEqual(plan.targets.map(row => row.job), [2, 1]);
    assert.equal(plan.targets[0].source, 2);
    assert.equal(plan.targets[0].target_id, '1304289509');
    assert.equal(plan.targets[1].source, 1);
    assert.equal(plan.targets[1].cfg_id, '15');
    assert.deepEqual(plan.selected, { cook: 1, waiter: 1 });
});

test('auto-hire stops when the cook and waiter targets are already met', () => {
    const employer = { max_staffs: '9', staffs: [staff(1, 1), staff(1, 2), staff(1, 3), staff(1, 4), staff(2, 1), staff(2, 2)] };
    const plan = selectStaffHires(basePolicy, employer, [], 1000000);
    assert.equal(plan.targets.length, 0);
    assert.equal(plan.reason, 'target-met');
});

test('auto-hire respects the coin reserve and reports budget instead of inventing a candidate', () => {
    const employer = { max_staffs: '9', staffs: [staff(1, 1), staff(1, 2), staff(1, 3), staff(2, 1), staff(2, 2)] };
    const candidates = [
        { state: 1, working_job: 1, cfg_id: '15', target: { source: 1 }, hire_costs: tier3, buffs: [] },
    ];
    const plan = selectStaffHires(basePolicy, employer, candidates, 300000 + 1000);
    assert.equal(plan.targets.length, 0);
    assert.equal(plan.reason, 'budget');
});

test('auto-hire policy fields validate bounded cook/waiter targets and contract tiers', () => {
    const normalized = policyTools.normalizePolicy({ autoHire: true, staffCookTarget: 4, staffWaiterTarget: 2, staffHireTier: 3 });
    assert.equal(normalized.autoHire, true);
    assert.equal(normalized.staffCookTarget, 4);
    assert.equal(normalized.staffWaiterTarget, 2);
    assert.equal(normalized.staffHireTier, 3);
    assert.throws(() => policyTools.normalizePolicy({ staffCookTarget: 5, staffWaiterTarget: 5 }), /不能超过 9/);
    assert.throws(() => policyTools.normalizePolicy({ staffHireTier: 4 }), /1 到 3/);
    assert.throws(() => policyTools.normalizePolicy({ autoHire: 'yes' }), /autoHire/);
});
