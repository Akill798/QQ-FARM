'use strict';

const { getAuthorizedAccountId, requireConnectedAccount } = require('./admin-activity-route-helpers');

const AUX_VIEWS = new Set(['recipeProgress', 'employment', 'staffCandidates', 'studyDispatches', 'restaurantTasks', 'layoutSet', 'furnitureLimits', 'buildInventory', 'decorLevelRewards']);

function registerAdminRestaurantRoutes(context) {
    const { app, provider, sendProviderError } = context;

    async function account(req, res, needsConnection = true) {
        const id = getAuthorizedAccountId(req, res, context);
        if (!id) return '';
        if (needsConnection && !requireConnectedAccount(res, provider, id, '账号未连接，暂时无法读取餐厅')) return '';
        if (!await provider.isAccountRunning(id)) {
            res.status(409).json({ ok: false, error: '账号未运行' });
            return '';
        }
        return id;
    }

    app.get('/api/restaurant/state', async (req, res) => {
        const id = await account(req, res); if (!id) return;
        try {
            const state = await provider.getRestaurantState(id, req.query.refresh === '1');
            return res.json({ ok: true, state });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/snapshot', async (req, res) => {
        const id = await account(req, res, false); if (!id) return;
        try { return res.json({ ok: true, ...await provider.getRestaurantSnapshot(id) }); }
        catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/automation', async (req, res) => {
        const id = await account(req, res, false); if (!id) return;
        try { return res.json({ ok: true, ...await provider.getRestaurantAutomation(id) }); }
        catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/metrics', async (req, res) => {
        const id = await account(req, res, false); if (!id) return;
        try { return res.json({ ok: true, ...await provider.getRestaurantMetrics(id, req.query.limit) }); }
        catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/automation', async (req, res) => {
        const id = await account(req, res, false); if (!id) return;
        try {
            const policy = await provider.setRestaurantAutomation(id, req.body || {});
            return res.json({ ok: true, policy });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/run', async (req, res) => {
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.runRestaurantAutomation(id);
            return res.status(result?.ok === false ? 409 : 200).json(result || { ok: false, error: '餐厅自动化没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/aux', async (req, res) => {
        const view = String(req.query.view || '');
        if (!AUX_VIEWS.has(view)) return res.status(400).json({ ok: false, error: '不支持的餐厅只读页面' });
        const id = await account(req, res); if (!id) return;
        try { return res.json({ ok: true, view, data: await provider.getRestaurantAux(id, view) }); }
        catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/study-pay', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '支付偷学学费会产生美食金币支出，必须确认后才能执行' });
        const dispatchId = String(body.dispatchId ?? body.dispatch_id ?? '');
        if (!/^\d+$/.test(dispatchId)) return res.status(400).json({ ok: false, error: 'dispatchId 必须为数字' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.payRestaurantStudyTuition(id, { dispatchId });
            return res.json({ ok: true, result });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/employee-claim', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '领取员工侧工资/奖励必须确认后才能执行' });
        if (body.wage !== true && body.rewards !== true) return res.status(400).json({ ok: false, error: '必须明确选择 wage 或 rewards' });
        const employmentIds = Array.isArray(body.employmentIds)
            ? [...new Set(body.employmentIds.map(id => String(id)).filter(id => /^\d+$/.test(id)))]
            : [];
        if (!employmentIds.length || employmentIds.length > 20)
            return res.status(400).json({ ok: false, error: 'employmentIds 必须是 1-20 个数字 ID' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.claimRestaurantEmployee(id, {
                employmentIds, wage: body.wage === true, rewards: body.rewards === true,
            });
            return res.json({ ok: true, result });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/task-claim', async (req, res) => {
        const body = req.body || {};
        const taskId = String(body.taskId ?? '');
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '领取餐厅任务奖励必须确认后才能执行' });
        if (!/^\d+$/.test(taskId) || taskId === '0') return res.status(400).json({ ok: false, error: 'taskId 必须为正整数' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.claimRestaurantTask(id, { taskId });
            return res.json({ ok: true, result });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/visitor-view', async (req, res) => {
        const hostGid = String(req.query.hostGid || '');
        const hostType = Number(req.query.hostType ?? 0);
        if (!/^\d+$/.test(hostGid) || !Number.isSafeInteger(hostType) || hostType < 0)
            return res.status(400).json({ ok: false, error: 'hostGid 必须为数字，hostType 必须为非负整数' });
        const id = await account(req, res); if (!id) return;
        try {
            return res.json({ ok: true, data: await provider.getRestaurantVisitorView(id, { hostGid, hostType }) });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.get('/api/restaurant/study-candidates', async (req, res) => {
        const hostGid = String(req.query.hostGid || '');
        const hostType = Number(req.query.hostType ?? 0);
        if (!/^\d+$/.test(hostGid) || !Number.isSafeInteger(hostType) || hostType < 0)
            return res.status(400).json({ ok: false, error: 'hostGid 必须为数字，hostType 必须为非负整数' });
        const id = await account(req, res); if (!id) return;
        try {
            return res.json({ ok: true, data: await provider.getRestaurantStudyCandidates(id, { hostGid, hostType }) });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/place-order', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '手动下单会产生订单并消耗菜品，必须确认后才能执行' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.placeRestaurantOrder(id, { placeId: body.placeId, clientOrderId: body.clientOrderId });
            return res.json(result || { ok: false, error: '下单没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/restock', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '补菜会产生消耗，必须确认后才能执行' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.restockRestaurantDish(id, body.slotId, body.count);
            return res.json({ ok: true, result });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/layout-preview', async (req, res) => {
        const body = req.body || {};
        if (!Array.isArray(body.updates) || body.updates.length === 0)
            return res.status(400).json({ ok: false, error: '请提供要调整的桌椅 updates' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.previewRestaurantLayout(id, { updates: body.updates });
            return res.json(result || { ok: false, error: '布局预览没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/layout-move', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true) return res.status(400).json({ ok: false, error: '移动桌椅会保存布局，必须确认后才能执行' });
        if (!Array.isArray(body.updates) || body.updates.length === 0)
            return res.status(400).json({ ok: false, error: '请提供要调整的桌椅 updates' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.moveRestaurantLayout(id, {
                updates: body.updates, confirm: true, acceptCosts: body.acceptCosts === true,
            });
            return res.json(result || { ok: false, error: '布局保存没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/layout-optimize', async (req, res) => {
        const body = req.body || {};
        const apply = body.apply === true;
        if (apply && body.confirm !== true)
            return res.status(400).json({ ok: false, error: '应用桌位优化会保存布局，必须确认后才能执行' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.optimizeRestaurantLayout(id, {
                apply, confirm: body.confirm === true, reason: String(body.reason || 'manual'),
            });
            return res.json(result || { ok: false, error: '布局优化没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });

    app.post('/api/restaurant/hire-staff', async (req, res) => {
        const body = req.body || {};
        if (body.confirm !== true)
            return res.status(400).json({ ok: false, error: '雇佣员工会产生工资，必须确认后才能执行' });
        if (!Array.isArray(body.targets) || body.targets.length === 0)
            return res.status(400).json({ ok: false, error: '请提供要雇佣的目标 targets' });
        const id = await account(req, res); if (!id) return;
        try {
            const result = await provider.hireRestaurantStaff(id, { targets: body.targets, confirm: true });
            return res.json(result || { ok: false, error: '雇佣没有返回结果' });
        } catch (error) { return sendProviderError(res, error); }
    });
}

module.exports = { registerAdminRestaurantRoutes };
