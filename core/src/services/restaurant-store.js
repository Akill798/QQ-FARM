'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function storageError(cause) {
    return Object.assign(new Error('餐厅操作记录暂不可用，已停止新的餐厅操作', { cause }), { code: 'RESTAURANT_STORAGE_ERROR' });
}

function emptyState() {
    return {
        version: 1,
        owner: '',
        policy: null,
        snapshot: null,
        snapshotAt: 0,
        lastRun: null,
        lastError: null,
        submittedOrders: {},
        submittedCheckouts: {},
        operations: [],
        history: [],
        metrics: null,
        layoutAuto: null,
        staffAuto: null,
        studyAuto: null,
    };
}

function createRestaurantStore({ file, now = Date.now }) {
    function read() {
        let raw;
        try { raw = fs.readFileSync(file(), 'utf8'); }
        catch (failure) {
            if (failure.code === 'ENOENT') return emptyState();
            throw storageError(failure);
        }
        try {
            const data = JSON.parse(raw);
            if (data.version !== 1) throw new Error('invalid restaurant store version');
            return {
                ...emptyState(),
                ...data,
                submittedOrders: data.submittedOrders && typeof data.submittedOrders === 'object' ? data.submittedOrders : {},
                submittedCheckouts: data.submittedCheckouts && typeof data.submittedCheckouts === 'object' ? data.submittedCheckouts : {},
                operations: Array.isArray(data.operations) ? data.operations.slice(-100) : [],
                history: Array.isArray(data.history) ? data.history.slice(-1440) : [],
            };
        } catch (failure) { throw storageError(failure); }
    }

    function save(data) {
        try {
            const target = file();
            fs.mkdirSync(path.dirname(target), { recursive: true });
            const temporary = `${target}.${crypto.randomUUID()}.tmp`;
            const fd = fs.openSync(temporary, 'wx', 0o600);
            try {
                try {
                    fs.writeFileSync(fd, JSON.stringify({ ...data, operations: (data.operations || []).slice(-100) }));
                    fs.fsyncSync(fd);
                } finally { fs.closeSync(fd); }
                fs.renameSync(temporary, target);
            } catch (failure) {
                try { fs.rmSync(temporary, { force: true }); } catch { /* Keep the first error. */ }
                throw failure;
            }
        } catch (failure) { throw storageError(failure); }
    }

    return { read, save, file: () => file(), now };
}

module.exports = { createRestaurantStore, emptyState };
