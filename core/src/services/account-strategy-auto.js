'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { getDataFile } = require('../config/runtime-paths');
const {
    collectAccountStrategy, applyStrategyPatch, withStrategyLock,
} = require('./account-strategy-service');

const MAX_AUDITS = 50;
let singleton = null;

function createFileStore(file) {
    function read() {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!parsed || parsed.version !== 1 || typeof parsed.accounts !== 'object' || !parsed.accounts) {
                return { version: 1, accounts: {} };
            }
            return parsed;
        } catch (error) {
            if (error?.code === 'ENOENT') return { version: 1, accounts: {} };
            throw error;
        }
    }
    function save(data) {
        const dir = path.dirname(file);
        fs.mkdirSync(dir, { recursive: true });
        const temporary = `${file}.${crypto.randomUUID()}.tmp`;
        const fd = fs.openSync(temporary, 'w', 0o600);
        try {
            fs.writeFileSync(fd, JSON.stringify(data, null, 2));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temporary, file);
    }
    return { read, save };
}

/**
 * Per-account automatic strategy application, audit and rollback.
 * `provider`, `store`, `file`, `log` and `now` are injectable for tests.
 */
function createAccountStrategyAuto({
    provider, store, file, log = () => {}, now = () => Date.now(),
} = {}) {
    if (!provider || !store) throw new Error('account strategy auto service requires provider and store');
    const storeFile = file || getDataFile('account-strategy-auto.json');
    const persistent = createFileStore(storeFile);
    const connection = new Map();

    function ensureAccount(data, accountId) {
        const id = String(accountId);
        data.accounts[id] = data.accounts[id] && typeof data.accounts[id] === 'object' ? data.accounts[id] : {};
        const account = data.accounts[id];
        if (!Array.isArray(account.audits)) account.audits = [];
        if (account.autoApply !== true) account.autoApply = false;
        return account;
    }

    function accountSettings(accountId) {
        const data = persistent.read();
        const account = ensureAccount(data, accountId);
        return {
            accountId: String(accountId),
            autoApply: account.autoApply === true,
            lastAutoApply: account.lastAutoApply || null,
            audits: account.audits.slice(-20),
        };
    }

    function saveAudit(accountId, audit) {
        const data = persistent.read();
        const account = ensureAccount(data, accountId);
        const index = account.audits.findIndex(row => row.id === audit.id);
        if (index >= 0) account.audits[index] = audit;
        else account.audits.push(audit);
        if (account.audits.length > MAX_AUDITS) account.audits = account.audits.slice(-MAX_AUDITS);
        if (audit.mode === 'auto') account.lastAutoApply = audit;
        persistent.save(data);
    }

    function setAutoApply(accountId, enabled) {
        const data = persistent.read();
        const account = ensureAccount(data, accountId);
        account.autoApply = enabled === true;
        account.autoApplyUpdatedAt = now();
        persistent.save(data);
        log('系统', `账号策略自动应用已${account.autoApply ? '开启' : '关闭'}`, {
            accountId: String(accountId), event: 'account_strategy_auto_setting', enabled: account.autoApply,
        });
        return accountSettings(accountId);
    }

    async function applyWithAudit(accountId, mode = 'manual') {
        return withStrategyLock(accountId, async () => {
            const initial = await collectAccountStrategy({ provider, store, accountId });
            const audit = {
                id: crypto.randomUUID(),
                at: now(),
                mode,
                accountId: String(accountId),
                connected: initial.evaluation.account.connected === true,
                status: 'evaluating',
                changes: [],
                applied: [],
                residual: [],
                error: null,
            };
            if (!initial.evaluation.account.connected) {
                audit.status = 'failed';
                audit.error = '账号未连接，未应用策略';
                saveAudit(accountId, audit);
                return { ok: false, error: audit.error, changed: 0, applied: [], evaluation: initial.evaluation, audit };
            }
            audit.changes = initial.evaluation.changes.map(row => ({
                scene: row.scene, kind: row.kind, key: row.key,
                before: row.from, after: row.to, reason: row.reason,
            }));
            if (!audit.changes.length) {
                audit.status = 'no_change';
                saveAudit(accountId, audit);
                return {
                    ok: true, changed: 0, applied: [], evaluation: initial.evaluation, audit,
                    message: '当前账号已满足已验证策略基线，无需变更',
                };
            }

            audit.status = 'applying';
            saveAudit(accountId, audit);
            let rawApplied = [];
            let failure = null;
            try {
                rawApplied = await applyStrategyPatch({
                    provider, accountId, patch: initial.evaluation.apply, raw: initial.raw,
                });
            } catch (error) {
                failure = error;
                rawApplied = Array.isArray(error.applied) ? error.applied : [];
            }
            const matched = rawApplied.map(row => audit.changes.find(change => change.scene === row.scene
                && change.kind === row.kind && change.key === row.key)).filter(Boolean);
            audit.applied = matched;
            let after = null;
            try { after = await collectAccountStrategy({ provider, store, accountId }); }
            catch (error) { audit.recheckError = error.message; }
            if (after) {
                audit.residual = after.evaluation.changes;
                if (after.evaluation.account.connected !== true) audit.afterConnected = false;
            }
            if (failure) {
                audit.status = audit.applied.length ? 'partial' : 'failed';
                audit.error = failure.message;
            } else if (audit.recheckError || audit.afterConnected === false) {
                audit.status = 'residual';
                audit.error = audit.recheckError || '应用后账号未连接，未完成重估';
            } else if (audit.residual.length) {
                audit.status = 'residual';
            } else if (audit.applied.length === audit.changes.length) {
                audit.status = 'applied';
            } else {
                audit.status = 'partial';
            }
            saveAudit(accountId, audit);
            const ok = audit.status === 'applied';
            log(ok ? '系统' : '错误',
                `账号策略${mode === 'auto' ? '自动' : '手动'}应用：${ok ? '成功' : (audit.error || '存在残余项')}，计划 ${audit.changes.length} 项、已应用 ${audit.applied.length} 项${audit.residual.length ? `、重估仍有 ${audit.residual.length} 项` : ''}`,
                { accountId: String(accountId), event: 'account_strategy_apply', mode, status: audit.status });
            return {
                ok, changed: audit.applied.length, applied: audit.applied,
                residual: audit.residual, error: audit.error || null,
                evaluation: after?.evaluation || initial.evaluation, audit,
                message: ok ? `已应用 ${audit.applied.length} 项已验证策略变更`
                    : (audit.error || `应用后仍有 ${audit.residual.length} 项建议未满足`),
            };
        });
    }

    function currentFieldValue(raw, row) {
        if (row.scene === 'farm' && row.kind === 'automation') return raw?.farmAutomation?.[row.key];
        if (row.scene === 'farm' && row.kind === 'settings') return raw?.farmSettings?.[row.key];
        if (row.scene === 'ranch' && row.kind === 'policy') return raw?.ranchPolicy?.[row.key];
        if (row.scene === 'restaurant' && row.kind === 'policy') return raw?.restaurantPolicy?.[row.key];
        return undefined;
    }

    function reversePatch(audit, applied = audit?.applied) {
        const patch = { farmAutomation: {}, farmSettings: {}, ranchPolicy: {}, restaurantPolicy: {} };
        const rows = Array.isArray(applied) ? applied : [];
        if (!rows.length) throw new Error('该记录没有可回滚的已应用变更');
        for (const change of rows) {
            if (change.before === change.after) continue;
            if (change.kind === 'automation') patch.farmAutomation[change.key] = change.before === undefined ? false : change.before;
            else if (change.kind === 'settings') {
                if (change.before === undefined) throw new Error(`字段 ${change.key} 缺少可回滚的原始值`);
                patch.farmSettings[change.key] = change.before;
            } else if (change.kind === 'policy') {
                if (change.scene === 'ranch') patch.ranchPolicy[change.key] = change.before === undefined ? false : change.before;
                else patch.restaurantPolicy[change.key] = change.before === undefined ? false : change.before;
            }
        }
        return patch;
    }

    function markRolledBack(accountId, sourceId, rollbackId) {
        const data = persistent.read();
        const account = ensureAccount(data, accountId);
        const source = account.audits.find(row => row.id === sourceId);
        if (!source) return;
        source.rolledBackAt = now();
        source.rolledBackBy = rollbackId;
        persistent.save(data);
    }

    async function rollback(accountId, auditId) {
        return withStrategyLock(accountId, async () => {
            const data = persistent.read();
            const account = ensureAccount(data, accountId);
            const source = auditId
                ? account.audits.find(row => row.id === String(auditId))
                : account.audits.slice().reverse().find(row => row.mode !== 'rollback'
                    && Array.isArray(row.applied) && row.applied.length && !row.rolledBackAt);
            if (!source) throw new Error('没有找到可回滚的应用记录');
            if (source.mode === 'rollback') throw new Error('回滚记录不能再作为回滚目标');
            if (source.rolledBackAt) throw new Error('该应用记录已经回滚');
            const before = await collectAccountStrategy({ provider, store, accountId });
            if (!before.evaluation.account.connected) throw new Error('账号未连接，未执行回滚');
            // A rollback must never overwrite a value that was changed after the
            // audited apply. Compare every applied field against the current
            // value first; either revert the exact audited set or change nothing.
            const conflicts = [];
            const rows = [];
            for (const row of source.applied || []) {
                if (row.before === row.after) continue;
                const current = currentFieldValue(before.raw, row);
                if (isDeepStrictEqual(current, row.after)) rows.push(row);
                else if (!isDeepStrictEqual(current, row.before)) conflicts.push({
                    scene: row.scene, kind: row.kind, key: row.key, current, expected: row.after,
                });
            }
            if (conflicts.length) {
                const details = conflicts.map(row => `${row.scene}/${row.key}`).join('、');
                throw Object.assign(new Error(`以下字段已被后续修改，回滚已取消，未改动任何配置：${details}`), {
                    code: 'STRATEGY_ROLLBACK_CONFLICT', conflicts,
                });
            }
            const audit = {
                id: crypto.randomUUID(),
                at: now(),
                mode: 'rollback',
                accountId: String(accountId),
                connected: true,
                status: 'applying',
                sourceAuditId: source.id,
                changes: [],
                applied: [],
                residual: [],
                error: null,
            };
            if (!rows.length) {
                audit.status = 'applied';
                saveAudit(accountId, audit);
                markRolledBack(accountId, source.id, audit.id);
                return {
                    ok: true, changed: 0, applied: [], residual: null, error: null, audit,
                    evaluation: before.evaluation, message: '当前字段已是回滚目标值，无需修改',
                };
            }
            const patch = reversePatch(source, rows);
            for (const row of rows) {
                audit.changes.push({
                    scene: row.scene, kind: row.kind, key: row.key,
                    before: row.after, after: row.before,
                    reason: `回滚记录 ${source.id}`,
                });
            }
            saveAudit(accountId, audit);
            let rawApplied = [];
            let failure = null;
            try {
                rawApplied = await applyStrategyPatch({ provider, accountId, patch, raw: before.raw });
            } catch (error) {
                failure = error;
                rawApplied = Array.isArray(error.applied) ? error.applied : [];
            }
            audit.applied = rawApplied.map(row => audit.changes.find(change => change.scene === row.scene
                && change.kind === row.kind && change.key === row.key)).filter(Boolean);
            let after = null;
            try { after = await collectAccountStrategy({ provider, store, accountId }); }
            catch (error) { audit.recheckError = error.message; }
            if (after) audit.residual = after.evaluation.changes;
            if (failure) {
                audit.status = audit.applied.length ? 'partial' : 'failed';
                audit.error = failure.message;
            } else if (audit.recheckError) {
                audit.status = 'residual';
                audit.error = audit.recheckError;
            } else if (audit.applied.length === audit.changes.length) {
                // Rollback deliberately restores the pre-apply state; a residual
                // evaluation gap can be the expected original policy deficit.
                audit.status = 'applied';
            } else audit.status = 'partial';
            saveAudit(accountId, audit);
            if (audit.status === 'applied') markRolledBack(accountId, source.id, audit.id);
            return {
                ok: audit.status === 'applied', changed: audit.applied.length,
                applied: audit.applied, residual: audit.residual,
                error: audit.error || null, audit, evaluation: after?.evaluation || before.evaluation,
                message: audit.status === 'applied' ? `已回滚 ${audit.applied.length} 项` : (audit.error || '回滚后仍有残余项'),
            };
        });
    }

    async function onStatus(accountId, status) {
        const id = String(accountId);
        const connected = status?.connection?.connected;
        if (connected === false) {
            connection.set(id, false);
            return { triggered: false, reason: 'disconnected' };
        }
        if (connected !== true) return { triggered: false, reason: 'unknown' };
        const wasConnected = connection.get(id) === true;
        connection.set(id, true);
        if (wasConnected) return { triggered: false, reason: 'already-seen' };
        if (accountSettings(id).autoApply !== true) return { triggered: false, reason: 'disabled' };
        const result = await applyWithAudit(id, 'auto');
        return { triggered: true, result };
    }

    return {
        getSettings: accountSettings,
        setAutoApply,
        applyManual: accountId => applyWithAudit(accountId, 'manual'),
        applyWithAudit,
        rollback,
        onStatus,
        _file: storeFile,
    };
}

function getAccountStrategyAuto(options) {
    if (!singleton) {
        if (!options?.provider || !options?.store) throw new Error('account strategy auto service is not configured');
        singleton = createAccountStrategyAuto(options);
    }
    return singleton;
}

function resetAccountStrategyAutoForTests() { singleton = null; }

module.exports = {
    createAccountStrategyAuto,
    getAccountStrategyAuto,
    resetAccountStrategyAutoForTests,
    MAX_AUDITS,
};
