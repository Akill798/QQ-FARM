'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { getGameRequestDeferral } = require('../utils/game-request-deferral');

function sceneError(code, message) {
  return Object.assign(new Error(message), { code, isLocalRequestRejection: true, outcome: 'not_sent' });
}
const SCENE_SERVICE = 'gamepb.globalscenepb.GlobalSceneService';
const SCENE_METHOD = 'PlayerSceneLogin';
const INITIAL_RECOVERY_DELAY = 1000;
const nextRecoveryDelay = delay => Math.min(30000, delay * 2);
const maintenance = (service, method) => (service === 'gamepb.userpb.UserService' && method === 'Heartbeat')
  || (service === 'gamepb.acepb.AceService' && method === 'AntiData');
const priorityMethod = (service, method) => service === 'gamepb.plantpb.PlantService' && ['Harvest', 'Steal'].includes(method);

// The physical connection has one active scene. Ranch is the existing world;
// restaurant reuses the same coordinator so the two worlds can never overlap.
const WORLD_RANCH = {
  key: 'ranch',
  id: 2,
  extField: 'big_farm_scene_ext_data',
  label: '牧场',
  minLevel: 25,
  codes: {
    recovering: 'RANCH_SCENE_RECOVERING', sessionChanged: 'RANCH_SESSION_CHANGED', settingsChanged: 'RANCH_SETTINGS_CHANGED',
    busy: 'RANCH_BUSY', farmPriority: 'RANCH_FARM_PRIORITY', offline: 'RANCH_OFFLINE', farmBusy: 'RANCH_FARM_BUSY',
    requestBound: 'RANCH_REQUEST_BOUND', sceneUnavailable: 'RANCH_SCENE_UNAVAILABLE', budgetBusy: 'RANCH_BUDGET_BUSY',
    levelRequired: 'RANCH_LEVEL_REQUIRED', sessionUpdateRequired: 'RANCH_SESSION_UPDATE_REQUIRED',
  },
  messages: {
    recovering: '正在恢复农场场景，请稍后刷新；已发送操作不会自动重放',
    sessionChanged: '账号连接已变化，未继续发送牧场操作',
    settingsChanged: '账号设置已变化，请刷新后重试',
    busy: '本次牧场场景处理超时，请稍后重试',
    busyConcurrent: '牧场正在处理其他操作，请稍后刷新',
    farmPriority: '农场收获或好友抢收优先，请稍后重试',
    offline: '账号尚未连接',
    farmBusy: '农场请求正在等待恢复，请稍后重试',
    requestBound: '本次牧场读取已达上限，请分次操作',
    sceneUnavailable: '牧场场景暂不可用或尚未开启',
    budgetBusy: '本轮请求预算不足，已为农场与场景恢复保留额度',
    levelRequired: '农场达到25级后可开启牧场',
    sessionUpdateRequired: '当前游戏连接暂未开放牧场，农场连接已保留；待下次正常登录后再检查',
  },
  sessionUpdateCode: 1045002,
};
const WORLD_RESTAURANT = {
  key: 'restaurant',
  id: 3,
  extField: 'restaurant_scene_ext_data',
  label: '餐厅',
  minLevel: 0,
  codes: {
    recovering: 'RESTAURANT_SCENE_RECOVERING', sessionChanged: 'RESTAURANT_SESSION_CHANGED', settingsChanged: 'RESTAURANT_SETTINGS_CHANGED',
    busy: 'RESTAURANT_BUSY', farmPriority: 'RESTAURANT_FARM_PRIORITY', offline: 'RESTAURANT_OFFLINE', farmBusy: 'RESTAURANT_FARM_BUSY',
    requestBound: 'RESTAURANT_REQUEST_BOUND', sceneUnavailable: 'RESTAURANT_SCENE_UNAVAILABLE', budgetBusy: 'RESTAURANT_BUDGET_BUSY',
    levelRequired: 'RESTAURANT_LEVEL_REQUIRED',
  },
  messages: {
    recovering: '正在恢复餐厅场景，请稍后刷新；已发送操作不会自动重放',
    sessionChanged: '账号连接已变化，未继续发送餐厅操作',
    settingsChanged: '账号设置已变化，请刷新后重试',
    busy: '本次餐厅场景处理超时，请稍后重试',
    busyConcurrent: '餐厅正在处理其他操作，请稍后刷新',
    farmPriority: '农场收获或好友抢收优先，请稍后重试',
    offline: '账号尚未连接',
    farmBusy: '农场请求正在等待恢复，请稍后重试',
    requestBound: '本次餐厅读取已达上限，请分次操作',
    sceneUnavailable: '餐厅场景暂不可用或尚未开启',
    budgetBusy: '本轮请求预算不足，已为农场与场景恢复保留额度',
    levelRequired: '当前账号尚未开放餐厅',
  },
};
const DEFAULT_WORLDS = Object.freeze({ ranch: WORLD_RANCH, restaurant: WORLD_RESTAURANT });

function resolveWorld(value, worlds = DEFAULT_WORLDS) {
  if (value && typeof value === 'object') return value;
  return worlds[value] || DEFAULT_WORLDS[value];
}

/** One physical connection can only have one confirmed active gameplay scene. */
function createGameSceneCoordinator(options) {
  const context = new AsyncLocalStorage();
  const ordinary = new Set();
  const now = options.now || Date.now;
  const totalMs = options.totalMs || 12000;
  const rpcMs = options.rpcMs || 2500;
  let lease = null;
  let waitingFarm = 0;
  let scene = 1;
  let recovery = null;
  let recoveryDelay = INITIAL_RECOVERY_DELAY;
  let connection = '';
  let taskDirty = false;
  let storageWarning = false;
  const worlds = options.worlds || DEFAULT_WORLDS;
  const defaultWorld = resolveWorld('ranch', worlds);
  const worldError = (world, key) => sceneError(world.codes[key], world.messages[key]);
  const localError = (world = defaultWorld) => worldError(world, 'recovering');
  function identity() { return options.identity(); }
  function syncIdentity() {
    const current = identity();
    if (connection && connection !== current.key) {
      scene = 1; taskDirty = false; recoveryDelay = INITIAL_RECOVERY_DELAY;
      options.cancelRecovery?.();
    }
    connection = current.key;
    return current;
  }
  function save(value) { options.save?.({ version: 1, identity: connection, scene: value, updatedAt: now() }); }
  function profileAllows(calls, sceneCalls, backgroundFriend) {
    const profile = options.profile?.();
    if (profile?.policySupported === true && profile.enabled === false) return true;
    if (!profile || !Number.isFinite(profile.totalLimit) || !Number.isFinite(profile.windowCount)) return false;
    if (backgroundFriend && Number.isFinite(profile.friendLimit) && Number.isFinite(profile.friendCount)) {
      // The total cap scales with roster size. The shared friend cap does not.
      // Reserve a short visit for other work, including in-flight roster pages.
      const pending = Object.values(profile.rosterReads || {}).reduce((n, lane) => n + (lane.pending || 0), 0);
      const reserve = Math.min(8, Math.floor(profile.friendLimit / 4));
      const needed = Math.min(profile.friendLimit, calls - sceneCalls + reserve);
      if (profile.friendCount + pending + needed > profile.friendLimit) return false;
    }
    const top = profile.top || [];
    const found = top.find(item => item.method === `${SCENE_SERVICE}.${SCENE_METHOD}`);
    const used = found ? found.count : top.length < 12 ? 0 : Math.floor(profile.windowCount / 13);
    return profile.windowCount + calls + 8 <= profile.totalLimit && used + sceneCalls <= profile.perMethodLimit;
  }
  function scheduleRecovery() {
    if (scene === 1 || lease || recovery || !identity().connected) return;
    if (options.scheduleRecovery?.(recoveryDelay) === true) recoveryDelay = nextRecoveryDelay(recoveryDelay);
  }
  async function restore(expected) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = syncIdentity();
      if (current.key !== expected) return true; // A new physical login starts in the farm scene.
      if (!current.connected) { lastError = localError(); break; }
      try {
        const response = await options.send(SCENE_SERVICE, SCENE_METHOD, options.encodeScene(1), rpcMs, {}, true);
        if (syncIdentity().key !== expected) return true;
        const decoded = options.decodeScene(response.body);
        if (Number(decoded.global_scene_id) !== 1 || !decoded.farm_scene_ext_data?.length) throw localError();
        scene = 1;
        try { save(1); storageWarning = false; } catch { storageWarning = true; }
        recoveryDelay = INITIAL_RECOVERY_DELAY; options.cancelRecovery?.();
        if (taskDirty) { taskDirty = false; try { options.onFarmRestored?.(); } catch { /* Observation cannot undo confirmed restoration. */ } }
        return true;
      } catch (error) { lastError = error; }
    }
    if (syncIdentity().key !== expected) return true;
    scene = 0;
    throw lastError || localError();
  }
  async function recover(scheduledDelay) {
    if (lease) return false;
    if (recovery) return recovery;
    const current = syncIdentity();
    if (scene === 1) return true;
    if (!current.connected) throw localError();
    // A checkpoint can restore a later retry than this coordinator registered on startup.
    if (scheduledDelay !== undefined) recoveryDelay = nextRecoveryDelay(scheduledDelay);
    const pending = restore(current.key);
    recovery = pending;
    try { return await pending; }
    finally { if (recovery === pending) recovery = null; scheduleRecovery(); }
  }
  function checkOwner(current, forSend = false) {
    const world = current.world || defaultWorld;
    const state = syncIdentity();
    if (!current.live || context.getStore() !== current || state.key !== current.identity.key || !state.connected)
      throw worldError(world, 'sessionChanged');
    if (state.revision !== current.identity.revision) throw worldError(world, 'settingsChanged');
    if (now() >= current.deadline) throw worldError(world, 'busy');
    if (current.yieldRequested || options.priority?.())
      throw worldError(world, 'farmPriority');
    if (forSend && current.calls >= current.maxCalls - 2) throw worldError(world, 'requestBound');
  }
  async function send(service, method, body, timeout, extra) {
    if (maintenance(service, method)) return options.send(service, method, body, timeout, extra, false);
    const current = context.getStore();
    if (current && current === lease) {
      checkOwner(current, true); current.calls++;
      return options.send(service, method, body, Math.min(timeout > 0 ? timeout : rpcMs, rpcMs, Math.max(1, current.deadline - now())), extra, false);
    }
    const started = now();
    if (lease) {
      const active = lease;
      // Normal AllLands reads queue like other farm traffic. A real
      // harvest may still interrupt before the next ranch request.
      if (priorityMethod(service, method) || (method === 'AllLands' && options.priority?.())) {
        active.yieldRequested = true;
        active.wakeDrain?.();
      }
      waitingFarm++;
      let timer;
      try {
        await Promise.race([active.released, new Promise((_, reject) => {
          timer = setTimeout(() => reject(sceneError('LOCAL_REQUEST_TIMEOUT', '请求等待牧场场景恢复已超时，未发送')), timeout > 0 ? timeout : 20000);
        })]);
      } finally { clearTimeout(timer); waitingFarm--; }
      const resumed = syncIdentity();
      if (!resumed.connected || resumed.key !== active.identity.key)
        throw sceneError('RANCH_SESSION_CHANGED', '账号连接已变化，未发送排队的农场请求');
    } else syncIdentity();
    if (scene !== 1) { scheduleRecovery(); throw localError(); }
    const remaining = timeout > 0 ? timeout - (now() - started) : timeout;
    if (timeout > 0 && remaining <= 0) throw sceneError('LOCAL_REQUEST_TIMEOUT', '请求已过期，未发送');
    const pending = Promise.resolve(options.send(service, method, body, remaining, extra, false));
    ordinary.add(pending);
    try { return await pending; } finally { ordinary.delete(pending); }
  }
  async function runScene(worldKey, callback, config = {}) {
    const world = resolveWorld(worldKey, worlds);
    if (!world) throw sceneError('SCENE_UNKNOWN', '未知的请求场景');
    if (waitingFarm) throw worldError(world, 'farmBusy');
    if (lease) {
        const concurrent = worldError(world, 'busy');
        concurrent.message = world.messages.busyConcurrent || concurrent.message;
        throw concurrent;
    }
    const current = syncIdentity();
    if (!current.connected) throw worldError(world, 'offline');
    if (world.minLevel && Number(current.level) < world.minLevel) throw worldError(world, 'levelRequired');
    if (scene !== 1) { scheduleRecovery(); throw localError(world); }
    const maxCalls = Math.min(10, Math.max(4, Number(config.maxCalls) || 7));
    if (options.priority?.()) throw worldError(world, 'farmPriority');
    if (!profileAllows(maxCalls, 3, config.backgroundFriend)) throw worldError(world, 'budgetBusy');
    let release;
    const active = { identity: Object.freeze({ ...current }), world, live: true, calls: 0, maxCalls, deadline: now() + totalMs,
      yieldRequested: false, wakeDrain: null, released: new Promise(resolve => { release = resolve; }) };
    lease = active;
    let value; let failure; let changed = false; let restored = true;
    try {
      // New normal requests now wait; drain requests admitted before this lease.
      if (ordinary.size) {
        let timer;
        const interrupted = new Promise(resolve => { active.wakeDrain = resolve; });
        try {
          await Promise.race([Promise.allSettled([...ordinary]), interrupted, new Promise((_, reject) => {
            timer = setTimeout(() => reject(sceneError(world.codes.farmBusy, world.messages.farmBusy)), Math.min(1500, totalMs));
          })]);
        } finally {
          clearTimeout(timer);
          active.wakeDrain = null;
        }
        if (!active.yieldRequested && !profileAllows(maxCalls, 3, config.backgroundFriend))
          throw worldError(world, 'budgetBusy');
      }
      await context.run(active, async () => {
        checkOwner(active);
        save(0); changed = true; scene = 0;
        let response;
        try { response = await send(SCENE_SERVICE, SCENE_METHOD, options.encodeScene(world.id), rpcMs); }
        catch (failure) {
          if (failure.code === 'LOCAL_BUSINESS_PAUSED' && Number.isFinite(failure.pauseRemainMs)
              && failure.pauseRemainMs > 0 && getGameRequestDeferral(failure) && syncIdentity().key === active.identity.key) {
            // The host stopped scene entry before sending. The confirmed farm scene is still current.
            changed = false;
            scene = 1;
            try { save(1); storageWarning = false; } catch { storageWarning = true; }
          }
          if (world.sessionUpdateCode && failure.isServerBusinessError === true && failure.serverErrorCode === world.sessionUpdateCode) {
            throw Object.assign(new Error(world.messages.sessionUpdateRequired || '当前游戏连接暂未开放该场景，农场连接已保留；待下次正常登录后再检查'), {
              code: world.codes.sessionUpdateRequired || 'SCENE_SESSION_UPDATE_REQUIRED', isServerBusinessError: true, serverErrorCode: world.sessionUpdateCode,
            });
          }
          throw failure;
        }
        const reply = options.decodeScene(response.body);
        if (Number(reply.global_scene_id) !== world.id || !reply[world.extField]?.length)
          throw worldError(world, 'sceneUnavailable');
        scene = world.id;
        checkOwner(active);
        value = await callback({ initial: reply[world.extField], assertCurrent: () => checkOwner(active), world });
      });
    } catch (error) { failure = error; }
    finally {
      if (changed) {
        try { await restore(active.identity.key); }
        catch { restored = false; }
      }
      active.live = false; lease = null; release();
      if (!restored) scheduleRecovery();
    }
    if (failure) { if (!restored) failure.sceneRecoveryRequired = true; throw failure; }
    return value && typeof value === 'object' ? { ...value, sceneRecoveryRequired: !restored } : value;
  }
  function run(callback, config = {}) { return runScene('ranch', callback, config); }
  function acceptsEvent(name) {
    syncIdentity();
    if (scene === 1 && !lease) return true;
    if (name === 'taskInfoNotify') { taskDirty = true; return false; }
    return true;
  }
  try {
    const saved = options.load?.(); const current = syncIdentity();
    if (saved && saved.identity === current.key && saved.scene !== 1) scene = 0;
  } catch { syncIdentity(); scene = 0; }
  scheduleRecovery();
  function adoptRecoverySchedule() {
    const current = syncIdentity();
    scene = 0;
    return current.key;
  }
  return { send, run, runScene, recover, acceptsEvent, adoptRecoverySchedule,
    snapshot: () => ({ scene, busy: !!lease, recoveryRequired: scene !== 1 && !lease, storageWarning }) };
}
module.exports = { createGameSceneCoordinator, sceneError, SCENE_SERVICE, SCENE_METHOD, WORLD_RANCH, WORLD_RESTAURANT };
