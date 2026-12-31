'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    evaluateAccountStrategy,
    FARM_BOOLEAN_FLAGS,
    RANCH_BOOLEAN_FLAGS,
    RESTAURANT_BOOLEAN_FLAGS,
    FARM_REQUEST_BASELINE,
    FARM_INTERVAL_BASELINE,
} = require('../src/services/account-strategy-optimizer');

function baseline() {
    const farmAutomation = Object.fromEntries(FARM_BOOLEAN_FLAGS.map(key => [key, true]));
    const ranchPolicy = Object.fromEntries(RANCH_BOOLEAN_FLAGS.map(key => [key, true]));
    Object.assign(ranchPolicy, {
        growGrass: false, grassSeedDailyGold: 0, smartFeedThreshold: 200, upgradeEnabled: false,
        smartFeed: true, enabled: true,
    });
    const restaurantPolicy = Object.fromEntries(RESTAURANT_BOOLEAN_FLAGS.map(key => [key, true]));
    Object.assign(restaurantPolicy, {
        submitOrders: false, staffCookTarget: 4, staffWaiterTarget: 2, staffHireTier: 3,
        maxOrdersPerRun: 5, pollIntervalMs: 30000, coinReserve: 300000,
    });
    return {
        account: { id: '1', name: 'fixture' },
        status: { connection: { connected: true }, accountName: 'fixture', farmDailyEarnings: {}, ranchDailyEarnings: {} },
        farm: {
            available: true, automation: farmAutomation,
            requestPolicy: { ...FARM_REQUEST_BASELINE }, intervals: { ...FARM_INTERVAL_BASELINE },
        },
        ranch: { available: true, policy: ranchPolicy },
        restaurant: {
            available: true, policy: restaurantPolicy, level: 35, staffCount: 6,
            flowControl: { token_window: '5' }, studyAuto: null, forecast: { ordersPerHour: 603 },
        },
        at: 1,
    };
}

test('baseline account produces no speculative policy changes', () => {
    const result = evaluateAccountStrategy(baseline());
    assert.equal(result.changes.length, 0);
    assert.deepEqual(result.summary.farmChanges, 0);
    assert.deepEqual(result.summary.ranchChanges, 0);
    assert.deepEqual(result.summary.restaurantChanges, 0);
    assert.equal(result.account.connected, true);
});

test('deficient account gets only verified feature/guardrail changes and apply patches', () => {
    const input = baseline();
    input.farm.automation = {};
    input.farm.requestPolicy = {};
    input.farm.intervals = {};
    input.ranch.policy = { growGrass: true, grassSeedDailyGold: 0, smartFeed: false, smartFeedThreshold: 0 };
    input.restaurant.policy = {
        enabled: false, maxOrdersPerRun: 6, pollIntervalMs: 60000, coinReserve: 0,
        staffCookTarget: 2, staffWaiterTarget: 1,
    };
    input.restaurant.staffCount = 5;
    const result = evaluateAccountStrategy(input);
    const keys = result.changes.map(row => `${row.scene}:${row.key}`);
    assert.equal(keys.includes('farm:requestPolicy'), true);
    assert.equal(keys.includes('farm:intervals'), true);
    assert.equal(keys.some(key => key.startsWith('farm:') && FARM_BOOLEAN_FLAGS.some(flag => key.endsWith(`:${flag}`))), true);
    assert.equal(keys.includes('ranch:growGrass'), true);
    assert.equal(keys.includes('ranch:smartFeed'), true);
    assert.equal(keys.includes('ranch:smartFeedThreshold'), true);
    assert.equal(keys.includes('restaurant:maxOrdersPerRun'), true);
    assert.equal(keys.includes('restaurant:pollIntervalMs'), true);
    assert.equal(keys.includes('restaurant:coinReserve'), true);
    assert.equal(keys.includes('restaurant:staffCookTarget'), true);
    assert.equal(keys.includes('restaurant:staffWaiterTarget'), true);
    assert.equal(result.apply.farmAutomation.plant, true);
    assert.equal(result.apply.farmSettings.requestPolicy.enabled, true);
    assert.equal(result.apply.ranchPolicy.growGrass, false);
    assert.equal(result.apply.ranchPolicy.smartFeedThreshold, 200);
    assert.equal(result.apply.restaurantPolicy.maxOrdersPerRun, 5);
    assert.equal(result.apply.restaurantPolicy.autoHire, true);
    assert.equal(result.apply.restaurantPolicy.autoStudy, true);
    assert.equal(result.warnings.some(text => text.includes('员工 5 人')), true);
});

test('disconnected account is reported without any change or apply patch', () => {
    const input = baseline();
    input.status.connection.connected = false;
    input.farm.automation = {};
    input.restaurant.policy = {};
    const result = evaluateAccountStrategy(input);
    assert.equal(result.account.connected, false);
    assert.equal(result.changes.length, 0);
    assert.equal(Object.keys(result.apply.farmAutomation).length, 0);
    assert.equal(Object.keys(result.apply.ranchPolicy).length, 0);
    assert.equal(Object.keys(result.apply.restaurantPolicy).length, 0);
    assert.equal(result.warnings[0].includes('账号当前未连接'), true);
});

test('restaurant staff/max-order rules are gated by restaurant level', () => {
    const input = baseline();
    input.restaurant.level = 34;
    input.restaurant.policy.staffCookTarget = 1;
    input.restaurant.policy.staffWaiterTarget = 1;
    input.restaurant.policy.maxOrdersPerRun = 6;
    const result = evaluateAccountStrategy(input);
    assert.equal(result.changes.some(row => row.key === 'staffCookTarget'), false);
    assert.equal(result.changes.some(row => row.key === 'staffWaiterTarget'), false);
    assert.equal(result.changes.some(row => row.key === 'maxOrdersPerRun'), false);
});

test('low token window is warned without inventing an unverified order cap change', () => {
    const input = baseline();
    input.restaurant.flowControl = { token_window: '2' };
    const result = evaluateAccountStrategy(input);
    assert.equal(result.changes.some(row => row.key === 'maxOrdersPerRun'), false);
    assert.equal(result.warnings.some(text => text.includes('token_window=2')), true);
});

test('dynamic staff plan overrides stale manual staff targets and uses runtime evidence', () => {
    const input = baseline();
    input.restaurant.level = 39;
    input.restaurant.staffCount = 6;
    input.restaurant.policy.staffCookTarget = 4;
    input.restaurant.policy.staffWaiterTarget = 5;
    input.restaurant.staffPlan = { cookTarget: 3, waiterTarget: 5 };
    input.restaurant.staffAuto = { lastResult: { reason: 'no-candidate' } };
    input.restaurant.orderBatchCap = 3;
    input.restaurant.recent = { n: 60, generated: 549, accepted: 539, rejected: 10, errors: 0 };
    const result = evaluateAccountStrategy(input);
    assert.equal(result.changes.some(row => row.key === 'staffCookTarget'), false);
    assert.equal(result.changes.some(row => row.key === 'maxOrdersPerRun'), false);
    assert.equal(result.scenes.restaurant.targetTotal, 8);
    assert.equal(result.warnings.some(text => text.includes('动态目标 3 厨 5 服')), true);
    assert.equal(result.warnings.some(text => text.includes('最近一轮无候选')), true);
    assert.equal(result.warnings.some(text => text.includes('自适应订单上限已降到 3')), true);
});

test('recent capacity rejection rate is surfaced as a warning', () => {
    const input = baseline();
    input.restaurant.recent = { n: 60, generated: 100, accepted: 90, rejected: 10, errors: 0 };
    const result = evaluateAccountStrategy(input);
    assert.equal(result.warnings.some(text => text.includes('拒绝 10') && text.includes('10.0%')), true);
    assert.equal(result.changes.some(row => row.key === 'maxOrdersPerRun'), false);
});

test('autoResearch is auto-enabled after the TrialRecipe prerequisite is ready', () => {
    const input = baseline();
    input.restaurant.policy.autoResearch = false;
    const result = evaluateAccountStrategy(input);
    assert.equal(result.changes.some(row => row.key === 'autoResearch'), true);
    assert.equal(result.apply.restaurantPolicy.autoResearch, true);
    assert.equal(result.warnings.some(text => text.includes('TrialRecipe')), false);
});

test('staff target repair is skipped when it would exceed the nine-staff policy limit', () => {
    const input = baseline();
    input.restaurant.staffCount = 9;
    input.restaurant.policy.staffCookTarget = 9;
    input.restaurant.policy.staffWaiterTarget = 0;
    const result = evaluateAccountStrategy(input);
    assert.equal(result.changes.some(row => row.key === 'staffWaiterTarget'), false);
    assert.equal(result.apply.restaurantPolicy.staffWaiterTarget, undefined);
    assert.equal(result.warnings.some(text => text.includes('超过 9 人上限')), true);
});

test('an enabled request policy that differs from the verified budget is repaired', () => {
    const input = baseline();
    input.farm.requestPolicy = { enabled: true, total60s: 10000, friend60s: 10000, method60s: 10000, rosterBonusPer100: 0 };
    const result = evaluateAccountStrategy(input);
    const change = result.changes.find(row => row.key === 'requestPolicy');
    assert.ok(change);
    assert.equal(change.to.total60s, 140);
    assert.equal(change.to.friend60s, 100);
    assert.equal(change.to.method60s, 40);
    assert.equal(change.to.rosterBonusPer100, 20);
    assert.equal(change.to.enabled, true);
});
