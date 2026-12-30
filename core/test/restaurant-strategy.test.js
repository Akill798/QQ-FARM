'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const strategy = require('../src/services/restaurant-strategy');

function recipeProgress(states) {
    return {
        recipes: Object.fromEntries(Object.entries(states).map(([id, state]) => [id, { dish_id: id, recipe_state: state }])),
    };
}

test('restaurant strategy picks the highest profit mastered main and side dishes', () => {
    const progress = recipeProgress({
        1901017: 2, 1902017: 2, 1903017: 2, 1902016: 2,
    });
    const menu = strategy.bestMenu(34, progress);
    assert.deepEqual(menu.main, ['1901017', '1902017', '1903017']);
    assert.deepEqual(menu.side, ['1900417', '1900416']);
    assert.equal(strategy.levelParams(34).enter_interval_ms, 6340);
    assert.equal(strategy.levelParams(34).total_limit, 19);
});

test('restaurant strategy only replaces a dish when a better mastered main exists', () => {
    const state = {
        slots: [
            { slotId: '1', dishId: '1902017', remaining: 2000, capacity: 3050, unlocked: true },
            { slotId: '2', dishId: '1903017', remaining: 2000, capacity: 3050, unlocked: true },
            { slotId: '3', dishId: '1902016', remaining: 2000, capacity: 3050, unlocked: true },
        ],
    };
    const before = recipeProgress({ 1902017: 2, 1903017: 2, 1902016: 2, 1901017: 4 });
    assert.deepEqual(strategy.planReplacement(state, 34, before), []);
    const after = recipeProgress({ 1902017: 2, 1903017: 2, 1902016: 2, 1901017: 2 });
    const plans = strategy.planReplacement(state, 34, after);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].slotId, '3');
    assert.equal(plans[0].toDishId, '1901017');
    assert.equal(plans[0].gainPerServing, 15);
});

test('restaurant replacement plans never assign the same target dish to two slots', () => {
    const state = {
        slots: [
            { slotId: '1', dishId: '1903001', remaining: 2000, capacity: 3050, unlocked: true },
            { slotId: '2', dishId: '1904001', remaining: 2000, capacity: 3050, unlocked: true },
        ],
    };
    const progress = recipeProgress({ 1903001: 2, 1904001: 2, 1901010: 2, 1902010: 2 });
    const plans = strategy.planReplacement(state, 35, progress);
    assert.equal(plans.length, 2);
    assert.notEqual(plans[0].toDishId, plans[1].toDishId);
    assert.deepEqual(new Set(plans.map(row => row.toDishId)), new Set(['1901010', '1902010']));
});

test('restaurant restock plan fills slots below half capacity while preserving coin reserve', () => {
    const state = {
        slots: [
            { slotId: '1', dishId: '1902017', remaining: 1000, capacity: 3050, unlocked: true },
            { slotId: '2', dishId: '1903017', remaining: 2900, capacity: 3050, unlocked: true },
            { slotId: '5', dishId: '1900416', remaining: 1000, capacity: 3050, unlocked: true },
        ],
    };
    const plan = strategy.planRestock(state, 800000, 300000);
    assert.deepEqual(plan.plans.map(row => [row.slotId, row.count, row.cost]), [
        ['1', 2050, 2050 * 141],
        ['5', 2050, 2050 * 69],
    ]);
    assert.equal(plan.availableCoins, 500000);
    const poor = strategy.planRestock(state, 310000, 300000);
    assert.ok(poor.plans.every(row => row.count > 0 && row.count < 2050 && row.cost > 0));
    assert.ok(poor.plans.reduce((sum, row) => sum + row.cost, 0) <= 10000);
});

test('restaurant research plan waits for the current research and respects the coin reserve', () => {
    const state = { slots: [{ slotId: '3', dishId: '1902016', remaining: 500, capacity: 3050, unlocked: true }] };
    assert.equal(strategy.planResearch(state, 34, recipeProgress({ 1901017: 4 }), 3000000, 300000), null);
    const candidate = strategy.planResearch(state, 34, recipeProgress({ 1901017: 1 }), 3000000, 300000);
    assert.equal(candidate.dishId, '1901017');
    assert.ok(candidate.cost > 0);
    assert.equal(strategy.planResearch(state, 34, recipeProgress({ 1901017: 1 }), 300000, 300000), null);
});

test('restaurant forecast estimates net profit from current menu mix', () => {
    const state = {
        slots: [
            { dishId: '1902017', unlocked: true }, { dishId: '1903017', unlocked: true }, { dishId: '1901017', unlocked: true },
            { dishId: '1900417', unlocked: true }, { dishId: '1900416', unlocked: true },
        ],
        businessForecast: { ordersPerHour: 567, coinPerHour: 274635, expPerHour: 155517 },
    };
    const forecast = strategy.forecast(state, 34);
    assert.equal(forecast.ordersPerHour, 567);
    assert.equal(forecast.typicalNetPerOrder, 297);
    assert.equal(forecast.estimatedNetPerHour, Math.round(567 * 297));
});

test('restaurant dashboard reports level, decoration and menu progress', () => {
    const level = strategy.levelProgress(34, 16000000);
    assert.equal(level.nextLevel, 35);
    assert.equal(level.nextLevelExp, 16349900);
    assert.equal(level.remainingExp, 349900);
    const decor = strategy.decorProgress(17055);
    assert.equal(decor.level, 4);
    assert.equal(decor.nextLevel, 5);
    assert.equal(decor.remainingScore, 2445);
    const state = {
        level: 34,
        exp: 16000000,
        score: { total: 17055 },
        slots: [{ slotId: '1', slotType: 1, dishId: '1902017', remaining: 1500, capacity: 3050, unlocked: true }],
        businessForecast: { ordersPerHour: 333, coinPerHour: 149914, expPerHour: 84912 },
    };
    const dashboard = strategy.profitDashboard(state);
    assert.equal(dashboard.menu[0].name, '糖醋里脊');
    assert.equal(dashboard.menu[0].profit, 197);
    assert.equal(dashboard.menu[0].stockRatioPermyriad, Math.round(1500 / 3050 * 10000));
    assert.equal(dashboard.averageStockRatioPermyriad, Math.round(1500 / 3050 * 10000));
});
