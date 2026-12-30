'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createGameSceneCoordinator, SCENE_SERVICE, SCENE_METHOD } = require('../src/runtime/game-scene-coordinator');
const ranchCodec = require('../src/services/ranch-codec');

function configuredCoordinator() {
    const calls = [];
    const farmExt = Buffer.from([10, 0]);
    const restaurantExt = Buffer.from([18, 2, 8, 1]);
    const replyFor = id => id === 3
        ? ranchCodec.encode('PlayerSceneLoginReply', { global_scene_id: 3, restaurant_scene_ext_data: restaurantExt })
        : ranchCodec.encode('PlayerSceneLoginReply', { global_scene_id: 1, farm_scene_ext_data: farmExt });
    const options = {
        identity: () => ({ key: 'connection-1', connected: true, level: 100, revision: 0 }),
        encodeScene: id => ranchCodec.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
        decodeScene: body => ranchCodec.decode('PlayerSceneLoginReply', body),
        send: async (service, method, body) => {
            const request = ranchCodec.decode('PlayerSceneLoginRequest', body);
            calls.push({ service, method, sceneId: request.global_scene_id });
            return { body: replyFor(request.global_scene_id) };
        },
        profile: () => ({ policySupported: true, enabled: false }),
        priority: () => false,
        save: () => {},
        load: () => null,
        scheduleRecovery: () => false,
    };
    return { coordinator: createGameSceneCoordinator(options), calls, restaurantExt, farmExt };
}

test('restaurant world uses scene 3, returns the restaurant extension, and restores farm scene 1', async () => {
    const { coordinator, calls, restaurantExt, farmExt } = configuredCoordinator();
    const result = await coordinator.runScene('restaurant', async ({ initial, assertCurrent, world }) => {
        assertCurrent();
        assert.equal(world.key, 'restaurant');
        return { initial, worldKey: world.key };
    });
    assert.equal(result.worldKey, 'restaurant');
    assert.deepEqual(result.initial, restaurantExt);
    assert.deepEqual(calls, [
        { service: SCENE_SERVICE, method: SCENE_METHOD, sceneId: 3 },
        { service: SCENE_SERVICE, method: SCENE_METHOD, sceneId: 1 },
    ]);
    assert.equal(coordinator.snapshot().scene, 1);
    assert.equal(result.sceneRecoveryRequired, false);
    assert.equal(farmExt.length > 0, true);
});

test('ranch and restaurant leases cannot overlap on one physical connection', async () => {
    const { coordinator, calls } = configuredCoordinator();
    await coordinator.runScene('restaurant', async () => {
        await assert.rejects(
            coordinator.runScene('ranch', async () => 'unexpected'),
            error => error.code === 'RANCH_BUSY',
        );
    });
    assert.equal(calls.filter(row => row.sceneId === 3).length, 1);
});

test('a second restaurant lease is rejected while the first is active', async () => {
    const { coordinator } = configuredCoordinator();
    await coordinator.runScene('restaurant', async () => {
        await assert.rejects(
            coordinator.runScene('restaurant', async () => 'unexpected'),
            error => error.code === 'RESTAURANT_BUSY',
        );
    });
});

test('restaurant scene login rejects a reply without restaurant extension data', async () => {
    const calls = [];
    const coordinator = createGameSceneCoordinator({
        identity: () => ({ key: 'connection-2', connected: true, level: 100, revision: 0 }),
        encodeScene: id => ranchCodec.encode('PlayerSceneLoginRequest', { global_scene_id: id }),
        decodeScene: body => ranchCodec.decode('PlayerSceneLoginReply', body),
        send: async (service, method, body) => {
            const request = ranchCodec.decode('PlayerSceneLoginRequest', body);
            calls.push(request.global_scene_id);
            if (request.global_scene_id === 3) return { body: ranchCodec.encode('PlayerSceneLoginReply', { global_scene_id: 3 }) };
            return { body: ranchCodec.encode('PlayerSceneLoginReply', { global_scene_id: 1, farm_scene_ext_data: Buffer.from([1]) }) };
        },
        profile: () => ({ policySupported: true, enabled: false }),
        priority: () => false, save: () => {}, load: () => null, scheduleRecovery: () => false,
    });
    await assert.rejects(
        coordinator.runScene('restaurant', async () => 'unexpected'),
        error => error.code === 'RESTAURANT_SCENE_UNAVAILABLE',
    );
    assert.deepEqual(calls, [3, 1]);
});
