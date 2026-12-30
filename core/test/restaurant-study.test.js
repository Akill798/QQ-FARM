'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseHighestStudyCandidate, countCapacityRejections, nextOrderBatchCapacity } = require('../src/services/restaurant-service');
const policyTools = require('../src/services/restaurant-policy');

test('study selection picks exactly one dish at the highest official unlock level', () => {
    const entries = [
        { hostGid: '20973', dishId: '1901002', planStudySec: 720, expectedProficiency: 2 },
        { hostGid: '20973', dishId: '1902018', planStudySec: 2880, expectedProficiency: 8 },
        { hostGid: '23778', dishId: '1903018', planStudySec: 2880, expectedProficiency: 8 },
    ];
    const picked = chooseHighestStudyCandidate(entries);
    assert.equal(picked.level, 35);
    assert.equal(picked.dishId, '1902018');
});

test('study selection skips unknown dish levels instead of guessing', () => {
    const picked = chooseHighestStudyCandidate([
        { hostGid: 'x', dishId: '999999', planStudySec: 1, expectedProficiency: 9 },
        { hostGid: 'x', dishId: '1903013', planStudySec: 1800, expectedProficiency: 5 },
    ]);
    assert.equal(picked.dishId, '1903013');
    assert.equal(picked.level, 25);
});

test('study selection breaks equal-level ties by shorter plan then dish id', () => {
    const shorter = chooseHighestStudyCandidate([
        { hostGid: 'a', dishId: '1903018', planStudySec: 2880, expectedProficiency: 8 },
        { hostGid: 'b', dishId: '1902018', planStudySec: 1200, expectedProficiency: 8 },
    ]);
    assert.equal(shorter.level, 35);
    assert.equal(shorter.dishId, '1902018');
    const tied = chooseHighestStudyCandidate([
        { hostGid: 'a', dishId: '1903018', planStudySec: 2880, expectedProficiency: 8 },
        { hostGid: 'b', dishId: '1902018', planStudySec: 2880, expectedProficiency: 8 },
    ]);
    assert.equal(tied.dishId, '1902018');
});

test('autoStudy is a validated boolean policy field', () => {
    assert.equal(policyTools.normalizePolicy({ autoStudy: true }).autoStudy, true);
    assert.equal(policyTools.normalizePolicy({}).autoStudy, false);
    assert.throws(() => policyTools.normalizePolicy({ autoStudy: 'yes' }), /autoStudy/);
});

test('orderBatchCap drops on reason 4 capacity rejection and recovers without rejection', () => {
    assert.equal(nextOrderBatchCapacity({ previousCap: 5, policyCap: 5, generatedCount: 5, capacityRejected: 2 }), 3);
    assert.equal(nextOrderBatchCapacity({ previousCap: 3, policyCap: 5, generatedCount: 5, capacityRejected: 0 }), 4);
    assert.equal(nextOrderBatchCapacity({ previousCap: 5, policyCap: 5, generatedCount: 5, capacityRejected: 0 }), 5);
    assert.equal(nextOrderBatchCapacity({ previousCap: 2, policyCap: 5, generatedCount: 1, capacityRejected: 0 }), 3);
});

test('non-capacity rejection reasons are not counted as capacity rejections', () => {
    assert.equal(countCapacityRejections([
        { reason: 4 }, { reason: 2 }, { reason: 4 }, { reason: 1 },
    ]), 2);
    assert.equal(countCapacityRejections([]), 0);
    assert.equal(nextOrderBatchCapacity({
        previousCap: 5, policyCap: 5, generatedCount: 5,
        capacityRejected: countCapacityRejections([{ reason: 2 }, { reason: 1 }]),
    }), 5);
});
