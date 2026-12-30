'use strict';

const TASK_TYPES = Object.freeze({ 7: '成长', 8: '每日', 9: '支线' });

function number(value) {
    const n = Number(value ?? 0);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function stripHtml(value) {
    return String(value || '').replace(/<[^>]*>/g, '').slice(0, 130);
}

function taskIdOf(value) {
    const raw = value && typeof value === 'object' ? (value.taskId ?? value.task_id) : value;
    const id = String(raw ?? '');
    return /^\d+$/.test(id) && id !== '0' ? id : null;
}

function summarizeRestaurantTasks(taskInfo) {
    const info = taskInfo && typeof taskInfo === 'object' ? taskInfo : {};
    const all = [
        ...(Array.isArray(info.daily_tasks) ? info.daily_tasks : []),
        ...(Array.isArray(info.growth_tasks) ? info.growth_tasks : []),
        ...(Array.isArray(info.tasks) ? info.tasks : []),
    ];
    const seen = new Set();
    const rows = [];
    for (const task of all) {
        const type = number(task?.task_type);
        const id = number(task?.id);
        if (!id || !TASK_TYPES[type] || seen.has(id)) continue;
        seen.add(id);
        const progress = number(task.progress);
        const total = number(task.total_progress);
        const complete = total !== null && total > 0 && progress !== null && progress >= total;
        const claimed = task.is_claimed === true;
        const unlocked = task.is_unlocked === true;
        rows.push({
            id,
            type,
            typeLabel: TASK_TYPES[type],
            desc: stripHtml(task.desc || `任务 #${id}`),
            progress,
            total,
            claimed,
            unlocked,
            complete,
            claimable: unlocked && !claimed && complete,
        });
    }
    const activeRows = [];
    const activeGroups = new Map();
    for (const active of Array.isArray(info.actives) ? info.actives : []) {
        const type = number(active?.type);
        if (![1, 2].includes(type)) continue;
        const progress = number(active.progress);
        for (const point of Array.isArray(active.rewards) ? active.rewards : []) {
            const pointId = number(point?.point_id);
            const need = number(point?.need_progress);
            const status = number(point?.status);
            if (!pointId || need === null || need <= 0) continue;
            const claimable = status === 2 && progress !== null && progress >= need;
            activeRows.push({
                type,
                typeLabel: type === 1 ? '日活跃' : '周活跃',
                pointId,
                need,
                progress,
                status,
                claimable,
            });
            if (claimable) {
                if (!activeGroups.has(type)) activeGroups.set(type, []);
                activeGroups.get(type).push(pointId);
            }
        }
    }
    return {
        rows,
        claimableIds: rows.filter(row => row.claimable).map(row => row.id),
        counts: {
            total: rows.length,
            claimable: rows.filter(row => row.claimable).length,
            claimed: rows.filter(row => row.claimed).length,
            locked: rows.filter(row => !row.unlocked).length,
        },
        activeRows,
        claimableActiveRewards: [...activeGroups.entries()].map(([type, pointIds]) => ({ type, pointIds })),
        activeCounts: {
            total: activeRows.length,
            claimable: activeRows.filter(row => row.claimable).length,
        },
    };
}

module.exports = { TASK_TYPES, taskIdOf, summarizeRestaurantTasks };
