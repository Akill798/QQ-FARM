'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeRestaurantTasks, taskIdOf } = require('../src/services/restaurant-tasks');

test('restaurant task summary keeps types 7/8/9 and only marks completed unlocked tasks claimable', () => {
    const result = summarizeRestaurantTasks({
        daily_tasks: [
            { id: '1', task_type: 8, desc: '<b>每日</b>', progress: '10', total_progress: '10', is_unlocked: true, is_claimed: false },
            { id: '2', task_type: 8, desc: '已领', progress: '10', total_progress: '10', is_unlocked: true, is_claimed: true },
        ],
        growth_tasks: [
            { id: '3', task_type: 7, desc: '成长', progress: '1', total_progress: '2', is_unlocked: true, is_claimed: false },
        ],
        tasks: [
            { id: '4', task_type: 9, desc: '未解锁', progress: '2', total_progress: '2', is_unlocked: false, is_claimed: false },
            { id: '5', task_type: 2, desc: '农场任务', progress: '2', total_progress: '2', is_unlocked: true, is_claimed: false },
        ],
    });
    assert.equal(result.rows.length, 4);
    assert.deepEqual(result.claimableIds, [1]);
    assert.equal(result.rows.find(row => row.id === 1).desc, '每日');
    assert.equal(result.rows.find(row => row.id === 2).claimable, false);
    assert.equal(result.rows.find(row => row.id === 3).claimable, false);
    assert.equal(result.rows.find(row => row.id === 4).claimable, false);
    assert.equal(result.rows.some(row => row.id === 5), false);
});

test('restaurant active rewards use status 2 and progress thresholds', () => {
    const result = summarizeRestaurantTasks({
        actives: [
            {
                type: 1, progress: '10',
                rewards: [
                    { point_id: '11', need_progress: '5', status: 2 },
                    { point_id: '12', need_progress: '15', status: 2 },
                ],
            },
            { type: 2, progress: '20', rewards: [{ point_id: '21', need_progress: '20', status: 1 }] },
        ],
    });
    assert.equal(result.activeRows.length, 3);
    assert.deepEqual(result.claimableActiveRewards, [{ type: 1, pointIds: [11] }]);
    assert.equal(result.activeCounts.claimable, 1);
});

test('restaurant task id accepts scalar and object forms but rejects invalid ids', () => {
    assert.equal(taskIdOf('500125'), '500125');
    assert.equal(taskIdOf({ taskId: '600001' }), '600001');
    assert.equal(taskIdOf({ task_id: 600002 }), '600002');
    assert.equal(taskIdOf('0'), null);
    assert.equal(taskIdOf('[object Object]'), null);
    assert.equal(taskIdOf({}), null);
});
