'use strict';

const codec = require('./restaurant-codec');

function toNumber(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}

function toId(value) {
    return value === null || value === undefined ? '' : String(value);
}

function normalizeSlot(slot) {
    if (!slot) return null;
    const remaining = toNumber(slot.remaining);
    const capacity = toNumber(slot.capacity);
    return {
        slotId: toId(slot.slot_id),
        unlocked: slot.unlocked === true,
        slotType: toNumber(slot.slot_type),
        dishId: toId(slot.dish_id),
        remaining,
        capacity,
        empty: slot.unlocked === true && remaining <= 0,
    };
}

function normalizeOrder(order, nowMs) {
    if (!order) return null;
    const checkoutAt = toNumber(order.checkout_at_ms);
    return {
        orderId: toId(order.order_id),
        placeId: toId(order.place_id),
        mainDishId: toId(order.main_dish_id),
        sideDishId: toId(order.side_dish_id),
        createdAt: toNumber(order.created_at_ms),
        checkoutAt,
        clientOrderId: toId(order.client_order_id),
        due: checkoutAt > 0 && checkoutAt <= nowMs + 500,
    };
}

function normalizeTrash(trash) {
    if (!trash) return null;
    return {
        trashId: toId(trash.trash_id),
        placerGid: toId(trash.placer_gid),
        appearanceId: toId(trash.appearance_id),
    };
}

// Convert a decoded RestaurantSceneExtData / Restaurant into the compact shape
// used by the worker, HTTP API and Vue page. All IDs remain decimal strings;
// timestamps/counts stay numbers because they are far below 2^53.
function normalizeState(extension, nowMs = Date.now()) {
    const restaurant = extension?.restaurant || extension || {};
    const profile = restaurant.profile || {};
    const social = restaurant.social || {};
    const slots = restaurant.dish_slots || {};
    const mainSlots = (slots.main_slot || []).map(normalizeSlot).filter(Boolean);
    const sideSlots = (slots.side_slot || []).map(normalizeSlot).filter(Boolean);
    const openOrders = (restaurant.open_orders || []).map(order => normalizeOrder(order, nowMs)).filter(Boolean);
    const trashes = (social.trashes || []).map(normalizeTrash).filter(row => row && row.trashId);
    const allSlots = [...mainSlots, ...sideSlots];
    const status = toNumber(restaurant.status);
    const staffByJob = { cook: 0, waiter: 0, guard: 0 };
    for (const staff of restaurant.staffs || []) {
        const job = toNumber(staff?.job);
        if (job === 1) staffByJob.cook++;
        else if (job === 2) staffByJob.waiter++;
        else if (job === 3) staffByJob.guard++;
    }
    return {
        observedAt: nowMs,
        name: profile.name || '',
        level: toNumber(profile.level),
        exp: toNumber(profile.exp),
        status,
        statusName: codec.enumName('RestaurantStatus', status),
        isCreated: status === 2,
        openOrders,
        pendingOrders: openOrders.filter(order => !order.due),
        dueOrderIds: openOrders.filter(order => order.due).map(order => order.orderId),
        dishSlots: {
            main: mainSlots,
            side: sideSlots,
        },
        slots: allSlots,
        emptySlots: allSlots.filter(slot => slot.empty).map(slot => ({
            slotId: slot.slotId,
            slotType: slot.slotType,
            dishId: slot.dishId,
        })),
        trashes,
        trashIds: trashes.map(row => row.trashId),
        canCleanTrash: social.can_clean_trash === true,
        businessForecast: restaurant.business_forecast ? {
            sellOutAtMs: toNumber(restaurant.business_forecast.sell_out_at_ms),
            coinPerHour: toNumber(restaurant.business_forecast.coin_per_hour),
            expPerHour: toNumber(restaurant.business_forecast.exp_per_hour),
            ordersPerHour: toNumber(restaurant.business_forecast.orders_per_hour),
        } : null,
        offlineSettlement: restaurant.offline_settlement ? {
            offlineSeconds: toNumber(restaurant.offline_settlement.offline_seconds),
            startedAtMs: toNumber(restaurant.offline_settlement.started_at_ms),
            mainSoldCount: toNumber(restaurant.offline_settlement.main_sold_count),
            sideSoldCount: toNumber(restaurant.offline_settlement.side_sold_count),
            coin: toNumber(restaurant.offline_settlement.coin),
            exp: toNumber(restaurant.offline_settlement.exp),
        } : null,
        staffCount: (restaurant.staffs || []).length,
        staffByJob,
        learnerCount: (restaurant.learners || []).length,
        layout: restaurant.layout ? {
            layoutId: toId(restaurant.layout.layout_id),
            name: restaurant.layout.name || '',
            active: restaurant.layout.active === true,
            coverCount: (restaurant.layout.covers || []).length,
        } : null,
        score: restaurant.score ? {
            total: toNumber(restaurant.score.total_score),
            furniture: toNumber(restaurant.score.furniture_score),
            expansion: toNumber(restaurant.score.expansion_score),
            skin: toNumber(restaurant.score.skin_score),
            decorLevel: toNumber(restaurant.score.decor_level),
        } : null,
    };
}

// The official client batches order work. Keep the two lists explicit:
//  - orders: active customer order requests (experimental until verified)
//  - checkout_order_ids: orders whose checkout time has arrived
// The default helper only checks out due orders; submitting open orders is an
// opt-in policy switch because it changes server-side order creation behavior.
function buildOrderPayload(state, options = {}) {
    const now = options.now ?? state.observedAt ?? Date.now();
    const skipOrders = options.skipOrders || new Set();
    const skipCheckouts = options.skipCheckouts || new Set();
    const orders = [];
    if (options.submitOrders === true) {
        for (const order of state.openOrders || []) {
            if (!order.clientOrderId || skipOrders.has(order.clientOrderId)) continue;
            orders.push({ place_id: order.placeId, client_order_id: order.clientOrderId });
        }
    }
    const checkouts = [];
    if (options.checkoutDue !== false) {
        for (const order of state.openOrders || []) {
            if (!order.due || !order.orderId || skipCheckouts.has(order.orderId)) continue;
            checkouts.push(order.orderId);
        }
    }
    if (!orders.length && !checkouts.length) return null;
    return {
        orders,
        checkout_order_ids: checkouts,
        timestamp: String(now),
    };
}

function buildCleanPayload(state, selfGid) {
    if (!state || !state.trashIds?.length) return null;
    // can_clean_trash is the visitor-view flag for a friend's restaurant. Our
    // own trashes stay cleanable even when that visitor flag is false.
    return {
        host_gid: String(selfGid),
        trash_ids: state.trashIds.map(String),
    };
}

// protobufjs/minimal returns int64 map keys as an 8-byte hash string. The
// official client uses that hash internally; expose the real id for the panel.
function longHashToId(key) {
    if (typeof key !== 'string' || key.length !== 8) return key;
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(key.charCodeAt(i) & 0xFF);
    return value.toString();
}

function normalizeLongMapKeys(map) {
    if (!map || typeof map !== 'object') return {};
    return Object.fromEntries(Object.entries(map).map(([key, value]) => [longHashToId(key), value]));
}

module.exports = {
    normalizeState,
    buildOrderPayload,
    buildCleanPayload,
    normalizeLongMapKeys,
    toNumber,
    toId,
};
