'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const strategy = require('../src/services/restaurant-strategy');
const waitModel = require('../src/services/restaurant-wait');

function pickups() {
    const points = [];
    for (let y = 3; y <= 16; y++) points.push({ x: 7, y });
    points.push({ x: 8, y: 4 });
    return points;
}

function currentPositions() {
    return [
        ...Array.from({ length: 8 }, (_, index) => ({ x: 8, y: 5 + index })),
        ...Array.from({ length: 8 }, (_, index) => ({ x: 10, y: 3 + index })),
    ];
}

function menuState() {
    return {
        slots: [
            { slotId: '1', unlocked: true, slotType: 1, dishId: '1902017' },
            { slotId: '2', unlocked: true, slotType: 1, dishId: '1903017' },
            { slotId: '3', unlocked: true, slotType: 1, dishId: '1902016' },
        ],
    };
}

test('wait simulation counts serving and checkout service time, and more waiters reduce it', () => {
    const tables = waitModel.tableServiceTimes(currentPositions(), pickups());
    assert.equal(tables.reduce((sum, row) => sum + row.serveSteps, 0), 31);
    assert.equal(tables.reduce((sum, row) => sum + row.checkoutSteps, 0), 104);
    const two = waitModel.simulateWait({
        tables, waiterCount: 2, batchSize: 5, batchIntervalMs: 30000, diningTimeMs: 25000,
    });
    const five = waitModel.simulateWait({
        tables, waiterCount: 5, batchSize: 5, batchIntervalMs: 30000, diningTimeMs: 25000,
    });
    assert.equal(two.simulatedOrders, 140);
    assert.equal(five.simulatedOrders, 140);
    assert.ok(five.avgWaitMs < two.avgWaitMs, `${five.avgWaitMs} < ${two.avgWaitMs}`);
    assert.ok(five.avgWaitMs >= 0);
});

test('staff target recommendation uses the current level limit, menu cook time and batch size', () => {
    const plan = waitModel.recommendStaffTargets({
        level: strategy.levelParams(36),
        state: menuState(),
        dishes: strategy.CONFIG.dishes,
        forecastOrdersPerHour: 586,
        maxOrdersPerRun: 5,
        pollIntervalMs: 30000,
        currentStaff: { guard: 0 },
    });
    assert.equal(plan.maxStaff, 9);
    assert.equal(plan.cookTarget, 4);
    assert.equal(plan.waiterTarget, 5);
    assert.equal(plan.totalTarget, 9);
    assert.equal(plan.unusedServiceSlots, 0);
    assert.ok(plan.avgCookTimeSec > 16 && plan.avgCookTimeSec < 17);
});

test('an employed guard keeps its slot and lowers the cook/waiter target cap', () => {
    const plan = waitModel.recommendStaffTargets({
        level: strategy.levelParams(36),
        state: menuState(),
        dishes: strategy.CONFIG.dishes,
        forecastOrdersPerHour: 586,
        maxOrdersPerRun: 5,
        pollIntervalMs: 30000,
        currentStaff: { guard: 1 },
    });
    assert.equal(plan.serviceSlots, 8);
    assert.equal(plan.cookTarget, 4);
    assert.equal(plan.waiterTarget, 4);
    assert.equal(plan.totalTarget, 8);
});

test('staff target recommendation does not invent cooks when the menu has no cook time', () => {
    const plan = waitModel.recommendStaffTargets({
        level: strategy.levelParams(36),
        state: { slots: [] },
        dishes: strategy.CONFIG.dishes,
        forecastOrdersPerHour: 586,
        maxOrdersPerRun: 5,
        pollIntervalMs: 30000,
        currentStaff: { guard: 0 },
    });
    assert.equal(plan, null);
});
