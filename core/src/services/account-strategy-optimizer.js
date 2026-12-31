'use strict';

// Rules in this file are deliberately narrow: every automatic change is tied to
// a previously observed failure, or to the policy envelope already validated on
// the main account. Unknown or unmeasured optimizations are reported, not guessed.

const FARM_BOOLEAN_FLAGS = Object.freeze([
    'farm', 'harvest', 'plant', 'farm_push', 'land_upgrade', 'friend',
    'friend_help_exp_limit', 'friend_steal', 'friend_help', 'friend_bad',
    'friend_golden_bug', 'task', 'dog_auto_feed', 'dog_auto_supply',
    'fertilizer_gift', 'gold_bean_gift', 'fertilizer_buy_organic',
    'fertilizer_buy_normal', 'mystery_shop_auto_buy', 'mystery_shop_allow_gold',
    'mystery_shop_allow_coupon', 'mystery_shop_allow_gold_bean', 'sell',
    'fertilizer_multi_season', 'skip_own_weed_bug', 'golden_bug_clear',
    'farm_clear_props', 'farm_light_fireworks',
]);

const RANCH_BOOLEAN_FLAGS = Object.freeze([
    'shineResearch', 'shineRaise', 'shineDisplay', 'shineCollectSet', 'harvest',
    'produce', 'clean', 'tasks', 'smartFeed', 'grassEnabled', 'placeEnabled',
    'buyEnabled', 'stockCoop', 'stockShed', 'useGiantCubs', 'buyMissingCubs',
    'eggSale', 'sellProducts', 'friendSteal', 'friendClean', 'mallGift',
    'albumRewards', 'friendMosquito', 'marketEnabled', 'marketAllGoods',
    'canEnabled', 'canRefill',
]);

const RESTAURANT_BOOLEAN_FLAGS = Object.freeze([
    'enabled', 'cleanTrash', 'checkoutDue', 'autoOrders', 'autoRestock',
    'autoReplace', 'autoResearch', 'autoLayout', 'autoHire', 'autoStaffOptimize', 'autoStudy',
    'autoRestaurantTasks',
]);
// ResearchRecipe requires a successful TrialRecipe attempt first (live error
// 1054208). The reveal -> trial -> research flow is implemented and live
// verified; keep this gate explicit so a future protocol change can disable
// automatic re-enable again without touching the policy whitelist.
const AUTO_RESEARCH_READY = true;

const FARM_REQUEST_BASELINE = Object.freeze({
    enabled: true, rosterBonusPer100: 20, total60s: 140, friend60s: 100, method60s: 40,
});
const FARM_INTERVAL_BASELINE = Object.freeze({
    farm: 8, farmMin: 8, farmMax: 12, helpMin: 30, helpMax: 35,
    stealMin: 25, stealMax: 30, stealRediscoveryMinutes: 1,
});
const RESTAURANT_STAFF_TARGETS = Object.freeze({ cook: 4, waiter: 2 });
const RESTAURANT_MAX_ORDERS = 5;
const RESTAURANT_POLL_MS = 30000;
const RESTAURANT_COIN_RESERVE = 300000;

function addChange(changes, change) {
    if (changes.some(row => row.scene === change.scene && row.kind === change.kind && row.key === change.key)) return;
    changes.push(change);
}

function boolChanges(changes, scene, kind, source, flags, reason) {
    for (const key of flags) {
        if (key === 'autoResearch' && !AUTO_RESEARCH_READY) continue;
        if (source?.[key] !== true) {
            addChange(changes, {
                scene, kind, key, from: source?.[key], to: true,
                reason,
            });
        }
    }
}

function intervalsDiffer(current, baseline) {
    return Object.keys(baseline).some(key => Number(current?.[key]) !== baseline[key]);
}

/**
 * @param {object} input
 * @param {object} input.status current /api/status shape (or its data)
 * @param {object} input.farm {automation, requestPolicy, intervals, available}
 * @param {object} input.ranch {policy, available}
 * @param {object} input.restaurant {policy, level, staffCount, flowControl, studyAuto, available}
 */
function evaluateAccountStrategy(input = {}) {
    const status = input.status || {};
    const connected = status?.connection?.connected === true;
    const now = Number(input.at) || Date.now();
    const changes = [];
    const warnings = [];
    const scenes = {};

    const farmAvailable = input.farm?.available !== false;
    const farmAutomation = input.farm?.automation || {};
    const requestPolicy = input.farm?.requestPolicy || {};
    const intervals = input.farm?.intervals || {};
    if (farmAvailable) {
        boolChanges(changes, 'farm', 'automation', farmAutomation, FARM_BOOLEAN_FLAGS,
            '已验证的农场收益功能开关；关闭会减少收获、好友互动、施肥或出售收益');
        const requestPolicyMatches = requestPolicy.enabled === true
            && ['rosterBonusPer100', 'total60s', 'friend60s', 'method60s']
                .every(key => Number(requestPolicy[key]) === FARM_REQUEST_BASELINE[key]);
        if (!requestPolicyMatches) {
            addChange(changes, {
                scene: 'farm', kind: 'settings', key: 'requestPolicy', from: requestPolicy,
                to: { ...FARM_REQUEST_BASELINE },
                reason: '请求治理器未启用或与已验证的 140/100/40（好友加成 20）基线不一致；恢复基线以避免无约束或过慢的请求',
            });
        }
        if (intervalsDiffer(intervals, FARM_INTERVAL_BASELINE)) {
            addChange(changes, {
                scene: 'farm', kind: 'settings', key: 'intervals', from: intervals,
                to: { ...FARM_INTERVAL_BASELINE }, reason: '巡查参数与已验证的安全基线不一致；恢复到农场 8–12s、帮助 30–35s、偷菜 25–30s',
            });
        }
    } else {
        warnings.push('农场策略数据不可用，未评价农场参数');
    }
    scenes.farm = {
        available: farmAvailable,
        automationEnabled: FARM_BOOLEAN_FLAGS.filter(key => farmAutomation[key] === true).length,
        automationTotal: FARM_BOOLEAN_FLAGS.length,
        requestPolicy,
        intervals,
        dailyEarnings: status.farmDailyEarnings || null,
    };

    const ranchAvailable = input.ranch?.available !== false && input.ranch?.policy != null;
    const ranchPolicy = input.ranch?.policy || {};
    if (ranchAvailable) {
        boolChanges(changes, 'ranch', 'policy', ranchPolicy, RANCH_BOOLEAN_FLAGS,
            '已验证的牧场收益功能开关；关闭会减少收获、生产、好友或闪耀动物收益');
        if (ranchPolicy.growGrass === true && Number(ranchPolicy.grassSeedDailyGold) <= 0) {
            addChange(changes, {
                scene: 'ranch', kind: 'policy', key: 'growGrass', from: true, to: false,
                reason: 'growGrass 开启但种草预算为 0；实测会导致 smartFeed 走自种分支并出现 no_grass，关闭自种改由智能供草购买',
            });
        }
        if (ranchPolicy.smartFeed !== true) {
            addChange(changes, {
                scene: 'ranch', kind: 'policy', key: 'smartFeed', from: ranchPolicy.smartFeed, to: true,
                reason: '智能供草是牧场供草的已验证主链路；关闭后动物可能被供草限制',
            });
        }
        if ((ranchPolicy.smartFeed === true || ranchPolicy.growGrass === true)
            && Number(ranchPolicy.smartFeedThreshold || 0) < 200) {
            addChange(changes, {
                scene: 'ranch', kind: 'policy', key: 'smartFeedThreshold', from: ranchPolicy.smartFeedThreshold,
                to: 200, reason: '供草阈值低于已验证的 200 安全缓冲；提高到 200 以提前补草',
            });
        }
    } else {
        warnings.push('牧场策略数据不可用，未评价牧场参数');
    }
    scenes.ranch = {
        available: ranchAvailable,
        policyAvailable: input.ranch?.policy != null,
        dailyEarnings: status.ranchDailyEarnings || null,
        smartFeed: ranchPolicy.smartFeed ?? null,
        smartFeedThreshold: ranchPolicy.smartFeedThreshold ?? null,
        growGrass: ranchPolicy.growGrass ?? null,
        upgradeEnabled: ranchPolicy.upgradeEnabled ?? null,
    };

    const restaurantAvailable = input.restaurant?.available !== false && input.restaurant?.policy != null;
    const restaurantPolicy = input.restaurant?.policy || {};
    const restaurantLevel = Number(input.restaurant?.level) || 0;
    const staffCount = Number(input.restaurant?.staffCount);
    const flow = input.restaurant?.flowControl || {};
    const staffPlan = input.restaurant?.staffPlan || null;
    const staffAuto = input.restaurant?.staffAuto || null;
    const recent = input.restaurant?.recent || null;
    const orderBatchCap = Number(input.restaurant?.orderBatchCap) || 0;
    const dynamicStaff = restaurantPolicy.autoStaffOptimize === true && staffPlan
        && Number.isFinite(Number(staffPlan.cookTarget)) && Number.isFinite(Number(staffPlan.waiterTarget));
    const dynamicTargetTotal = dynamicStaff
        ? Number(staffPlan.cookTarget) + Number(staffPlan.waiterTarget) : null;
    if (restaurantAvailable) {
        if (!AUTO_RESEARCH_READY) {
            warnings.push('自动研究暂不自动开启：需先完成 TrialRecipe 试配流（当前 ResearchRecipe 会返回 1054208）');
        }
        boolChanges(changes, 'restaurant', 'policy', restaurantPolicy, RESTAURANT_BOOLEAN_FLAGS,
            '已验证的餐厅收益/保护开关；关闭会减少订单、补菜、研究、布局、补员工或偷学收益');
        if (restaurantLevel >= 35) {
            if (!dynamicStaff) {
                const currentCook = Number(restaurantPolicy.staffCookTarget) || 0;
                const currentWaiter = Number(restaurantPolicy.staffWaiterTarget) || 0;
                const nextCook = Math.max(currentCook, RESTAURANT_STAFF_TARGETS.cook);
                const nextWaiter = Math.max(currentWaiter, RESTAURANT_STAFF_TARGETS.waiter);
                const staffDeficit = currentCook < RESTAURANT_STAFF_TARGETS.cook
                    || currentWaiter < RESTAURANT_STAFF_TARGETS.waiter;
                if (staffDeficit && nextCook + nextWaiter <= 9) {
                    if (currentCook < RESTAURANT_STAFF_TARGETS.cook) {
                        addChange(changes, {
                            scene: 'restaurant', kind: 'policy', key: 'staffCookTarget',
                            from: restaurantPolicy.staffCookTarget, to: RESTAURANT_STAFF_TARGETS.cook,
                            reason: 'Lv35 实测 4 厨 2 服（6 人）时预测 603 单/小时、连续周期 0 容量拒绝；补齐厨师目标',
                        });
                    }
                    if (currentWaiter < RESTAURANT_STAFF_TARGETS.waiter) {
                        addChange(changes, {
                            scene: 'restaurant', kind: 'policy', key: 'staffWaiterTarget',
                            from: restaurantPolicy.staffWaiterTarget, to: RESTAURANT_STAFF_TARGETS.waiter,
                            reason: 'Lv35 实测 4 厨 2 服（6 人）时预测 603 单/小时、连续周期 0 容量拒绝；补齐服务员目标',
                        });
                    }
                } else if (staffDeficit) {
                    warnings.push(`餐厅员工目标 ${currentCook} 厨 ${currentWaiter} 服补齐到 4 厨 2 服后会超过 9 人上限；不生成会失败的策略补丁，请人工调整目标`);
                }
            } else if (dynamicTargetTotal > 9) {
                warnings.push(`动态员工目标 ${staffPlan.cookTarget} 厨 ${staffPlan.waiterTarget} 服合计 ${dynamicTargetTotal} 人，超过 9 人上限；不生成会失败的策略补丁`);
            }
            if (Number(restaurantPolicy.maxOrdersPerRun || 0) > RESTAURANT_MAX_ORDERS) {
                addChange(changes, {
                    scene: 'restaurant', kind: 'policy', key: 'maxOrdersPerRun',
                    from: restaurantPolicy.maxOrdersPerRun, to: RESTAURANT_MAX_ORDERS,
                    reason: 'Lv35 实测每轮 6 单会使 token_window 连续下降；回退到稳定的 5 单/轮',
                });
            }
            if (recent && Number(recent.generated) > 0) {
                const recentGenerated = Number(recent.generated) || 0;
                const recentRejected = Number(recent.rejected) || 0;
                const rate = recentRejected / recentGenerated;
                if (rate >= 0.05) {
                    warnings.push(`最近 ${recent.n || 60} 分钟订单生成 ${recentGenerated}、拒绝 ${recentRejected}（${(rate * 100).toFixed(1)}%）；若为容量拒绝，应降低 maxOrdersPerRun 或补齐员工`);
                }
            }
            if (orderBatchCap > 0 && Number(restaurantPolicy.maxOrdersPerRun) > orderBatchCap) {
                warnings.push(`餐厅自适应订单上限已降到 ${orderBatchCap}，低于策略 maxOrdersPerRun=${restaurantPolicy.maxOrdersPerRun}；调度会按自适应上限执行，不要人为提高`);
            }
        }
        if (Number(restaurantPolicy.pollIntervalMs || 0) > RESTAURANT_POLL_MS) {
            addChange(changes, {
                scene: 'restaurant', kind: 'policy', key: 'pollIntervalMs',
                from: restaurantPolicy.pollIntervalMs, to: RESTAURANT_POLL_MS,
                reason: '30 秒巡查是已验证的最快安全节奏；当前更慢会降低订单处理频率',
            });
        }
        if (Number(restaurantPolicy.coinReserve || 0) < RESTAURANT_COIN_RESERVE) {
            addChange(changes, {
                scene: 'restaurant', kind: 'policy', key: 'coinReserve',
                from: restaurantPolicy.coinReserve, to: RESTAURANT_COIN_RESERVE,
                reason: '自动补菜/雇佣需要保留已验证的 300,000 美食金币安全垫',
            });
        }
    } else {
        warnings.push('餐厅策略数据不可用，未评价餐厅参数');
    }
    const targetTotal = dynamicStaff
        ? dynamicTargetTotal
        : Number(restaurantPolicy.staffCookTarget || 0) + Number(restaurantPolicy.staffWaiterTarget || 0);
    if (Number.isFinite(staffCount) && targetTotal > 0) {
        const targetSource = dynamicStaff
            ? `动态目标 ${staffPlan.cookTarget} 厨 ${staffPlan.waiterTarget} 服`
            : `目标 ${targetTotal} 人`;
        if (staffCount < targetTotal) {
            const candidateNote = staffAuto?.lastResult?.reason === 'no-candidate' ? '，最近一轮无候选' : '';
            warnings.push(`餐厅当前员工 ${staffCount} 人，低于${targetSource}（${targetTotal} 人）；autoHire 会按候选处理${candidateNote}`);
        } else if (staffCount > targetTotal) {
            warnings.push(`餐厅当前员工 ${staffCount} 人，高于${targetSource}（${targetTotal} 人）；多出员工可能增加工资，本模式不自动辞退`);
        }
    }
    if (flow.token_window != null && Number(flow.token_window) < 3) {
        warnings.push(`最近订单流 token_window=${flow.token_window}（低于 3）；当前周期仍无拒绝，但如果出现非容量拒绝，应降低 maxOrdersPerRun`);
    }
    const study = input.restaurant?.studyAuto;
    if (study?.active) {
        const state = Number(study.active.state);
        if (state === 2) warnings.push(`学习派遣 ${study.active.dispatchId || ''} 已到待结算状态，自动结算前不会派发下一项`);
        else if (state === 1) warnings.push(`学习派遣 ${study.active.dispatchId || ''} 正在学习中（${study.active.learnedSec || 0}/${study.active.planStudySec || 0} 秒）`);
    }
    scenes.restaurant = {
        available: restaurantAvailable,
        policyAvailable: input.restaurant?.policy != null,
        level: restaurantLevel,
        staffCount: Number.isFinite(staffCount) ? staffCount : null,
        targetTotal,
        staffPlan: staffPlan || null,
        staffAuto: staffAuto || null,
        orderBatchCap: orderBatchCap || null,
        recent: recent || null,
        forecast: input.restaurant?.forecast || null,
        studyAuto: study || null,
        flowControl: flow || null,
    };

    if (!connected) {
        warnings.unshift('账号当前未连接；只做只读评价，不应用任何策略变更');
        changes.length = 0;
    }

    const apply = { farmAutomation: {}, farmSettings: {}, ranchPolicy: {}, restaurantPolicy: {} };
    for (const change of changes) {
        if (change.scene === 'farm' && change.kind === 'automation') apply.farmAutomation[change.key] = change.to;
        else if (change.scene === 'farm' && change.kind === 'settings') apply.farmSettings[change.key] = change.to;
        else if (change.scene === 'ranch' && change.kind === 'policy') apply.ranchPolicy[change.key] = change.to;
        else if (change.scene === 'restaurant' && change.kind === 'policy') apply.restaurantPolicy[change.key] = change.to;
    }

    return {
        version: 1,
        generatedAt: new Date(now).toISOString(),
        account: {
            id: String(input.account?.id || status.accountId || ''),
            name: input.account?.name || status.accountName || status.name || '',
            connected,
        },
        scenes,
        changes,
        warnings,
        apply,
        summary: {
            changeCount: changes.length,
            farmChanges: changes.filter(row => row.scene === 'farm').length,
            ranchChanges: changes.filter(row => row.scene === 'ranch').length,
            restaurantChanges: changes.filter(row => row.scene === 'restaurant').length,
            note: '仅执行已验证失败的修复或已验证策略包络；未测试的调优不作自动改动。',
        },
    };
}

module.exports = {
    evaluateAccountStrategy,
    FARM_BOOLEAN_FLAGS,
    RANCH_BOOLEAN_FLAGS,
    RESTAURANT_BOOLEAN_FLAGS,
    FARM_REQUEST_BASELINE,
    FARM_INTERVAL_BASELINE,
    RESTAURANT_STAFF_TARGETS,
    AUTO_RESEARCH_READY,
};
