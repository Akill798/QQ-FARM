'use strict';

const CONFIG = require('./restaurant-strategy-config.generated.json');

const COIN_ITEM_ID = 1034;

function levelParams(level) {
    const target = Math.max(1, Number(level) || 1);
    let chosen = null;
    for (const row of CONFIG.levels || []) {
        if (Number(row.level) <= target) chosen = row;
    }
    return chosen || (CONFIG.levels || [])[0] || null;
}

function getDish(dishId) {
    return CONFIG.dishes[String(dishId)] || null;
}

function amountOf(price) {
    return price && Number(price.itemId) === COIN_ITEM_ID ? Number(price.amount) || 0 : 0;
}

function dishEconomics(dishId) {
    const dish = getDish(dishId);
    if (!dish) return null;
    const buy = amountOf(dish.buyPrice);
    const sell = amountOf(dish.sellPrice);
    return {
        dishId: String(dishId),
        dish,
        buy,
        sell,
        profit: sell - buy,
        exp: Number(dish.exp) || 0,
        type: dish.type,
        condLevel: Number(dish.condLevel) || 0,
    };
}

function mastered(recipeProgress) {
    const rows = recipeProgress && recipeProgress.recipes ? recipeProgress.recipes : recipeProgress || {};
    const result = new Map();
    for (const [id, row] of Object.entries(rows)) result.set(String(row?.dish_id || id), Number(row?.recipe_state) || 0);
    return result;
}

function researchInProgress(recipeProgress) {
    const rows = recipeProgress && recipeProgress.recipes ? recipeProgress.recipes : recipeProgress || {};
    return Object.values(rows).some(row => Number(row?.recipe_state) === 4);
}

function availableDish(dishId, level, recipes) {
    const dish = getDish(dishId);
    if (!dish || Number(dish.condLevel) > Number(level)) return false;
    if (dish.type === 'side') return true;
    if (dish.type !== 'main') return false;
    return recipes.get(String(dishId)) === 2;
}

function menuCandidates(type, level, recipeProgress) {
    const recipes = mastered(recipeProgress);
    return Object.values(CONFIG.dishes)
        .filter(dish => dish.type === type && availableDish(dish.dishId, level, recipes))
        .map(dish => dishEconomics(dish.dishId))
        .sort((a, b) => b.profit - a.profit || b.exp - a.exp || a.buy - b.buy);
}

function bestMenu(level, recipeProgress) {
    const main = menuCandidates('main', level, recipeProgress).slice(0, 3).map(row => row.dishId);
    const side = menuCandidates('side', level, recipeProgress).slice(0, 2).map(row => row.dishId);
    return { main, side };
}

function planReplacement(state, level, recipeProgress) {
    const used = new Set((state.slots || []).map(slot => String(slot.dishId || '')).filter(Boolean));
    const plans = [];
    for (const slot of state.slots || []) {
        if (!slot.unlocked || !slot.dishId) continue;
        const current = dishEconomics(slot.dishId);
        if (!current) continue;
        const best = menuCandidates(current.type, level, recipeProgress)
            .filter(row => !used.has(row.dishId))
            .find(row => row.dishId !== current.dishId && (row.profit > current.profit || (row.profit === current.profit && row.exp > current.exp)));
        if (best) {
            plans.push({ slotId: String(slot.slotId), fromDishId: String(slot.dishId), toDishId: best.dishId, gainPerServing: best.profit - current.profit });
            // A planned replacement frees the old dish and occupies the new
            // one; keep the menu unique across every plan in this batch.
            used.delete(String(slot.dishId));
            used.add(best.dishId);
        }
    }
    return plans;
}

function planRestock(state, coinBalance, reserve, excludedSlotIds = new Set()) {
    const threshold = Number(CONFIG.cfg.restockThresholdPermyriad) / 10000;
    const available = Math.max(0, Number(coinBalance) - Math.max(0, Number(reserve) || 0));
    let left = available;
    const thresholdRatio = threshold > 0 && threshold <= 1 ? threshold : 0.5;
    const excluded = excludedSlotIds instanceof Set ? excludedSlotIds : new Set(excludedSlotIds || []);
    const candidates = (state.slots || [])
        .filter(slot => slot.unlocked && slot.dishId && Number(slot.capacity) > 0 && !excluded.has(String(slot.slotId)))
        .map(slot => {
            const economics = dishEconomics(slot.dishId);
            return { slot, economics, ratio: Number(slot.remaining) / Number(slot.capacity) };
        })
        .filter(row => row.economics && row.economics.buy > 0 && row.ratio <= thresholdRatio)
        .sort((a, b) => a.ratio - b.ratio || b.economics.profit - a.economics.profit);
    const plans = [];
    for (const row of candidates) {
        const needed = Math.max(0, Number(row.slot.capacity) - Number(row.slot.remaining));
        const price = row.economics.buy;
        const affordable = Math.min(needed, Math.floor(left / price));
        if (affordable <= 0) continue;
        const cost = affordable * price;
        plans.push({
            slotId: String(row.slot.slotId), dishId: String(row.slot.dishId), count: affordable, cost,
            shortfall: needed - affordable,
        });
        left -= cost;
    }
    return { plans, availableCoins: available, thresholdRatio, reserve: Math.max(0, Number(reserve) || 0) };
}

function planResearch(state, level, recipeProgress, coinBalance, reserve) {
    if (researchInProgress(recipeProgress)) return null;
    const recipes = mastered(recipeProgress);
    const rows = recipeProgress && recipeProgress.recipes ? Object.values(recipeProgress.recipes) : [];
    const lowest = (state.slots || [])
        .filter(slot => slot.unlocked && slot.dishId)
        .map(slot => dishEconomics(slot.dishId))
        .filter(Boolean)
        .sort((a, b) => a.profit - b.profit)[0];
    if (!lowest) return null;
    const candidates = Object.values(CONFIG.dishes)
        .filter(dish => dish.type === 'main' && Number(dish.condLevel) <= Number(level))
        .map(dish => {
            const row = rows.find(item => String(item.dish_id) === String(dish.dishId));
            const stateValue = Number(row?.recipe_state) || recipes.get(String(dish.dishId)) || 0;
            const economics = dishEconomics(dish.dishId);
            const cost = amountOf(dish.researchCost);
            return { dishId: String(dish.dishId), state: stateValue, economics, cost };
        })
        .filter(row => row.state === 1 && row.economics && row.cost > 0 && row.economics.profit > lowest.profit)
        .sort((a, b) => b.economics.profit - a.economics.profit || a.cost - b.cost);
    const best = candidates[0];
    if (!best) return null;
    if (Number(coinBalance) - Math.max(0, Number(reserve) || 0) < best.cost) return null;
    return {
        dishId: best.dishId, cost: best.cost, gainPerServing: best.economics.profit - lowest.profit,
        currentDishId: lowest.dishId,
    };
}

function forecast(state, level) {
    const params = levelParams(level) || {};
    const ordersPerHour = Number(state.businessForecast?.ordersPerHour) || 0;
    const gross = Number(state.businessForecast?.coinPerHour) || 0;
    const exp = Number(state.businessForecast?.expPerHour) || 0;
    const sides = (state.slots || []).filter(slot => slot.unlocked && slot.dishId && dishEconomics(slot.dishId)?.type === 'side');
    const mains = (state.slots || []).filter(slot => slot.unlocked && slot.dishId && dishEconomics(slot.dishId)?.type === 'main');
    const avgProfit = row => row.length ? row.reduce((sum, slot) => sum + (dishEconomics(slot.dishId)?.profit || 0), 0) / row.length : 0;
    const typicalNet = avgProfit(mains) + (sides.length ? avgProfit(sides) : 0);
    return {
        level: params.level, enterIntervalMs: Number(params.enter_interval_ms) || 0, totalLimit: Number(params.total_limit) || 0,
        ordersPerHour, grossPerHour: gross, expPerHour: exp, typicalNetPerOrder: typicalNet,
        estimatedNetPerHour: Math.round(ordersPerHour * typicalNet),
    };
}

function levelProgress(level, exp) {
    const rows = CONFIG.levels || [];
    const current = rows.find(row => Number(row.level) === Number(level)) || null;
    const next = rows.find(row => Number(row.level) > Number(level)) || null;
    const currentExp = Number(current?.exp) || 0;
    const nextExp = Number(next?.exp) || 0;
    const span = Math.max(1, nextExp - currentExp);
    const currentValue = Math.max(0, Number(exp) || 0);
    return {
        level: Number(level) || 0,
        exp: currentValue,
        currentLevelExp: currentExp,
        nextLevel: next ? Number(next.level) : 0,
        nextLevelExp: nextExp,
        remainingExp: next ? Math.max(0, nextExp - currentValue) : 0,
        progressPermyriad: next ? Math.max(0, Math.min(10000, Math.round(((currentValue - currentExp) / span) * 10000))) : 10000,
    };
}

function decorProgress(totalScore) {
    const rows = CONFIG.decorLevels || [];
    const score = Number(totalScore) || 0;
    let current = rows[0] || null;
    for (const row of rows) if (score >= Number(row.requiredScore)) current = row;
    const next = rows.find(row => Number(row.requiredScore) > score) || null;
    const currentScore = Number(current?.requiredScore) || 0;
    const nextScore = Number(next?.requiredScore) || 0;
    return {
        level: Number(current?.level) || 0,
        score,
        currentRequiredScore: currentScore,
        nextLevel: next ? Number(next.level) : 0,
        nextRequiredScore: nextScore,
        remainingScore: next ? Math.max(0, nextScore - score) : 0,
        progressPermyriad: next ? Math.max(0, Math.min(10000, Math.round(((score - currentScore) / Math.max(1, nextScore - currentScore)) * 10000))) : 10000,
    };
}

function menuSnapshot(state) {
    return (state.slots || []).filter(slot => slot.unlocked && slot.dishId).map(slot => {
        const economics = dishEconomics(slot.dishId);
        const capacity = Number(slot.capacity) || 0;
        const remaining = Number(slot.remaining) || 0;
        return {
            slotId: String(slot.slotId),
            dishId: String(slot.dishId),
            name: economics?.dish?.name || '',
            slotType: economics?.type || (Number(slot.slotType) === 1 ? 'main' : 'side'),
            buy: economics?.buy || 0,
            sell: economics?.sell || 0,
            profit: economics?.profit || 0,
            exp: economics?.exp || 0,
            remaining,
            capacity,
            stockRatioPermyriad: capacity > 0 ? Math.max(0, Math.min(10000, Math.round((remaining / capacity) * 10000))) : 0,
            stockValue: remaining * (economics?.buy || 0),
        };
    });
}

function profitDashboard(state) {
    const menu = menuSnapshot(state);
    return {
        forecast: forecast(state, state.level),
        level: levelProgress(state.level, state.exp),
        decor: decorProgress(state.score?.total || 0),
        menu,
        averageStockRatioPermyriad: menu.length
            ? Math.round(menu.reduce((sum, row) => sum + row.stockRatioPermyriad, 0) / menu.length)
            : 0,
    };
}

module.exports = {
    CONFIG,
    COIN_ITEM_ID,
    levelParams,
    getDish,
    amountOf,
    dishEconomics,
    mastered,
    bestMenu,
    planReplacement,
    planRestock,
    planResearch,
    forecast,
    levelProgress,
    decorProgress,
    menuSnapshot,
    profitDashboard,
};
