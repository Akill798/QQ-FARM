'use strict';

const generated = require('./restaurant-proto.generated');

const SERVICES = Object.freeze({
    restaurant: 'gamepb.restaurantpb.RestaurantService',
    order: 'gamepb.restaurantpb.RestaurantOrderService',
    recipe: 'gamepb.restaurantpb.RestaurantRecipeService',
    staff: 'gamepb.restaurantpb.RestaurantStaffService',
    social: 'gamepb.restaurantpb.RestaurantSocialService',
    build: 'gamepb.restaurantpb.RestaurantBuildService',
    study: 'gamepb.restaurantpb.RestaurantStudyService',
});

// Only methods the single-account helper actually calls are listed. Read-only
// methods are safe to expose first; order processing is enabled separately.
const ROUTES = Object.freeze({
    getRestaurant: { service: SERVICES.restaurant, method: 'GetRestaurant', request: 'GetRestaurantRequest', reply: 'GetRestaurantReply' },
    createRestaurant: { service: SERVICES.restaurant, method: 'CreateRestaurant', request: 'CreateRestaurantRequest', reply: 'CreateRestaurantReply' },
    renameRestaurant: { service: SERVICES.restaurant, method: 'RenameRestaurant', request: 'RenameRestaurantRequest', reply: 'RenameRestaurantReply' },
    setRestaurantCharacter: { service: SERVICES.restaurant, method: 'SetRestaurantCharacter', request: 'SetRestaurantCharacterRequest', reply: 'SetRestaurantCharacterReply' },
    restaurantVisitorView: { service: SERVICES.restaurant, method: 'GetRestaurantVisitorView', request: 'GetRestaurantVisitorViewRequest', reply: 'GetRestaurantVisitorViewReply' },
    processOrders: { service: SERVICES.order, method: 'ProcessOrders', request: 'ProcessOrdersRequest', reply: 'ProcessOrdersReply' },
    cleanTrash: { service: SERVICES.social, method: 'CleanTrash', request: 'CleanTrashRequest', reply: 'CleanTrashReply' },
    restockDish: { service: SERVICES.recipe, method: 'RestockDish', request: 'RestockDishRequest', reply: 'RestockDishReply' },
    trialRecipe: { service: SERVICES.recipe, method: 'TrialRecipe', request: 'TrialRecipeRequest', reply: 'TrialRecipeReply' },
    revealRecipe: { service: SERVICES.recipe, method: 'RevealRecipe', request: 'RevealRecipeRequest', reply: 'RevealRecipeReply' },
    replaceDish: { service: SERVICES.recipe, method: 'ReplaceDish', request: 'ReplaceDishRequest', reply: 'ReplaceDishReply' },
    researchRecipe: { service: SERVICES.recipe, method: 'ResearchRecipe', request: 'ResearchRecipeRequest', reply: 'ResearchRecipeReply' },
    selectCuisine: { service: SERVICES.recipe, method: 'SelectCuisine', request: 'SelectCuisineRequest', reply: 'SelectCuisineReply' },
    speedUpRecipeResearch: { service: SERVICES.recipe, method: 'SpeedUpRecipeResearch', request: 'SpeedUpRecipeResearchRequest', reply: 'SpeedUpRecipeResearchReply' },
    recycleDish: { service: SERVICES.recipe, method: 'RecycleDish', request: 'RecycleDishRequest', reply: 'RecycleDishReply' },
    markRecipeViewed: { service: SERVICES.recipe, method: 'MarkRecipeViewed', request: 'MarkRecipeViewedRequest', reply: 'MarkRecipeViewedReply' },
    markResearchPopupViewed: { service: SERVICES.recipe, method: 'MarkResearchPopupViewed', request: 'MarkResearchPopupViewedRequest', reply: 'MarkResearchPopupViewedReply' },
    markResearchableRedDot: { service: SERVICES.recipe, method: 'MarkResearchableRedDot', request: 'MarkResearchableRedDotRequest', reply: 'MarkResearchableRedDotReply' },
    recipeProgress: { service: SERVICES.recipe, method: 'GetAllRecipeProgress', request: 'GetAllRecipeProgressRequest', reply: 'RecipeProgressOverview' },
    employment: { service: SERVICES.staff, method: 'GetEmployOverview', request: 'GetEmployOverviewRequest', reply: 'GetEmployOverviewResponse' },
    staffCandidates: { service: SERVICES.staff, method: 'GetStaffCandidates', request: 'GetStaffCandidatesRequest', reply: 'GetStaffCandidatesResponse' },
    hireStaff: { service: SERVICES.staff, method: 'HireStaff', request: 'HireStaffRequest', reply: 'HireStaffResponse' },
    claimWage: { service: SERVICES.staff, method: 'ClaimWage', request: 'ClaimWageRequest', reply: 'ClaimWageResponse' },
    claimEmploymentReward: { service: SERVICES.staff, method: 'ClaimEmploymentReward', request: 'ClaimEmploymentRewardRequest', reply: 'ClaimEmploymentRewardResponse' },
    getEmploymentRecords: { service: SERVICES.staff, method: 'GetEmploymentRecords', request: 'GetEmploymentRecordsRequest', reply: 'GetEmploymentRecordsResponse' },
    changeStaffJob: { service: SERVICES.staff, method: 'ChangeStaffJob', request: 'ChangeStaffJobRequest', reply: 'ChangeStaffJobResponse' },
    previewDismissStaff: { service: SERVICES.staff, method: 'PreviewDismissStaff', request: 'PreviewDismissStaffRequest', reply: 'PreviewDismissStaffResponse' },
    dismissStaff: { service: SERVICES.staff, method: 'DismissStaff', request: 'DismissStaffRequest', reply: 'DismissStaffResponse' },
    previewResignEmployment: { service: SERVICES.staff, method: 'PreviewResignEmployment', request: 'PreviewResignEmploymentRequest', reply: 'PreviewResignEmploymentResponse' },
    resignEmployment: { service: SERVICES.staff, method: 'ResignEmployment', request: 'ResignEmploymentRequest', reply: 'ResignEmploymentResponse' },
    studyDispatches: { service: SERVICES.study, method: 'GetStudyDispatches', request: 'GetStudyDispatchesRequest', reply: 'GetStudyDispatchesReply' },
    trustCheckStart: { service: SERVICES.social, method: 'TrustCheckStart', request: 'TrustCheckStartRequest', reply: 'TrustCheckStartReply' },
    trustCheckDecide: { service: SERVICES.social, method: 'TrustCheckDecide', request: 'TrustCheckDecideRequest', reply: 'TrustCheckDecideReply' },
    trustCheckMarkViewed: { service: SERVICES.social, method: 'TrustCheckMarkViewed', request: 'TrustCheckMarkViewedRequest', reply: 'TrustCheckMarkViewedReply' },
    moochDish: { service: SERVICES.social, method: 'MoochDish', request: 'MoochDishRequest', reply: 'MoochDishReply' },
    cleanSocialItems: { service: SERVICES.social, method: 'CleanSocialItems', request: 'CleanSocialItemsRequest', reply: 'CleanSocialItemsReply' },
    studyCandidates: { service: SERVICES.study, method: 'GetStudyCandidates', request: 'GetStudyCandidatesRequest', reply: 'GetStudyCandidatesReply' },
    recallStudy: { service: SERVICES.study, method: 'RecallStudy', request: 'RecallStudyRequest', reply: 'RecallStudyReply' },
    getHostLearners: { service: SERVICES.study, method: 'GetHostLearners', request: 'GetHostLearnersRequest', reply: 'GetHostLearnersReply' },
    previewEvictLearner: { service: SERVICES.study, method: 'PreviewEvictLearner', request: 'PreviewEvictLearnerRequest', reply: 'PreviewEvictLearnerReply' },
    evictLearner: { service: SERVICES.study, method: 'EvictLearner', request: 'EvictLearnerRequest', reply: 'EvictLearnerReply' },
    exposeLearner: { service: SERVICES.study, method: 'ExposeLearner', request: 'ExposeLearnerRequest', reply: 'ExposeLearnerReply' },
    dispatchStudy: { service: SERVICES.study, method: 'DispatchStudy', request: 'DispatchStudyRequest', reply: 'DispatchStudyReply' },
    payStudyTuition: { service: SERVICES.study, method: 'PayStudyTuition', request: 'PayStudyTuitionRequest', reply: 'PayStudyTuitionReply' },
    getLayoutSet: { service: SERVICES.build, method: 'GetLayoutSet', request: 'GetLayoutSetRequest', reply: 'GetLayoutSetReply' },
    buyLayout: { service: SERVICES.build, method: 'BuyLayout', request: 'BuyLayoutRequest', reply: 'BuyLayoutReply' },
    switchLayout: { service: SERVICES.build, method: 'SwitchLayout', request: 'SwitchLayoutRequest', reply: 'SwitchLayoutReply' },
    renameLayout: { service: SERVICES.build, method: 'RenameLayout', request: 'RenameLayoutRequest', reply: 'RenameLayoutReply' },
    expandLayout: { service: SERVICES.build, method: 'ExpandLayout', request: 'ExpandLayoutRequest', reply: 'ExpandLayoutReply' },
    upgradeFurniture: { service: SERVICES.build, method: 'UpgradeFurniture', request: 'UpgradeFurnitureRequest', reply: 'UpgradeFurnitureReply' },
    markBuildViewed: { service: SERVICES.build, method: 'MarkBuildViewed', request: 'MarkBuildViewedRequest', reply: 'MarkBuildViewedReply' },
    layout: { service: SERVICES.build, method: 'GetLayout', request: 'GetLayoutRequest', reply: 'GetLayoutReply' },
    previewLayout: { service: SERVICES.build, method: 'PreviewSaveLayout', request: 'PreviewSaveLayoutRequest', reply: 'PreviewSaveLayoutReply' },
    saveLayout: { service: SERVICES.build, method: 'SaveLayout', request: 'SaveLayoutRequest', reply: 'SaveLayoutReply' },
    furnitureLimits: { service: SERVICES.build, method: 'GetFurnitureLimits', request: 'GetFurnitureLimitsRequest', reply: 'GetFurnitureLimitsReply' },
    buildInventory: { service: SERVICES.build, method: 'GetBuildInventory', request: 'GetBuildInventoryRequest', reply: 'GetBuildInventoryReply' },
    decorLevelRewards: { service: SERVICES.build, method: 'GetDecorLevelRewards', request: 'GetDecorLevelRewardsRequest', reply: 'GetDecorLevelRewardsReply' },
});

let loaded;

function runtime() {
    if (!loaded) loaded = generated();
    return loaded;
}

function messageType(name, namespace = 'restaurant') {
    const lib = runtime();
    const type = lib[namespace] && lib[namespace][name];
    if (!type || typeof type.encode !== 'function') throw new TypeError(`unknown restaurant message: ${namespace}.${name}`);
    return type;
}

// protobufjs/minimal generated classes expose Long/bytes values directly. The
// rest of the bot uses plain JSON, so flatten them here.
function normalize(value) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') return value;
    if (Buffer.isBuffer(value)) return Buffer.from(value);
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (Array.isArray(value)) return value.map(normalize);
    if (typeof value === 'object') {
        if (typeof value.low === 'number' && typeof value.high === 'number'
            && typeof value.unsigned === 'boolean' && typeof value.toString === 'function') return value.toString();
        const result = {};
        for (const key of Object.keys(value)) {
            const item = value[key];
            if (item !== undefined) result[key] = normalize(item);
        }
        return result;
    }
    return value;
}

function encode(name, input = {}) {
    return Buffer.from(messageType(name).encode(input).finish());
}

function decode(name, bytes) {
    if (!bytes || !bytes.length) return normalize(messageType(name).decode(bytes || Buffer.alloc(0)));
    return normalize(messageType(name).decode(bytes));
}

function sceneLoginRequest(sceneId = 3) {
    return Buffer.from(runtime().scene.PlayerSceneLoginRequest.encode({ global_scene_id: sceneId }).finish());
}

function decodeSceneExtension(bytes) {
    if (!bytes || !bytes.length) return null;
    return normalize(runtime().scene.RestaurantSceneExtData.decode(bytes));
}

function readVarint(buffer, state) {
    let value = 0n;
    let shift = 0n;
    for (;;) {
        if (state.pos >= buffer.length) throw new Error('truncated varint');
        const byte = buffer[state.pos++];
        value |= BigInt(byte & 127) << shift;
        if (!(byte & 0x80)) return value;
        shift += 7n;
        if (shift > 70n) throw new Error('varint too long');
    }
}

function skipField(buffer, state, wire) {
    if (wire === 0) { readVarint(buffer, state); return; }
    if (wire === 1) { state.pos += 8; }
    else if (wire === 2) {
        const length = Number(readVarint(buffer, state));
        state.pos += length;
    } else if (wire === 5) { state.pos += 4; }
    else throw new Error(`unsupported protobuf wire type: ${wire}`);
    if (state.pos > buffer.length) throw new Error('truncated protobuf field');
}

// Scene login replies can also carry farm/ranch extension types we do not load
// into the restaurant codec. Read the top-level envelope and decode only field
// 12, so restoring farm data in the same process cannot force unrelated types.
function decodeSceneLoginReply(bytes) {
    const buffer = Buffer.from(bytes || []);
    const state = { pos: 0 };
    const result = { global_scene_id: 0, server_time: '0' };
    while (state.pos < buffer.length) {
        const tag = readVarint(buffer, state);
        const field = Number(tag >> 3n);
        const wire = Number(tag & 7n);
        if (field === 1 && wire === 0) result.global_scene_id = Number(readVarint(buffer, state));
        else if (field === 2 && wire === 0) result.server_time = readVarint(buffer, state).toString();
        else if (field === 12 && wire === 2) {
            const length = Number(readVarint(buffer, state));
            const end = state.pos + length;
            if (end > buffer.length) throw new Error('truncated restaurant_scene_ext_data');
            result.restaurant_scene_ext_data = decodeSceneExtension(buffer.subarray(state.pos, end));
            state.pos = end;
        } else skipField(buffer, state, wire);
    }
    return result;
}

function enumName(enumType, value) {
    const table = runtime().restaurant[enumType] || {};
    for (const [key, item] of Object.entries(table)) if (Number(item) === Number(value)) return key;
    return String(value);
}

module.exports = {
    SERVICES,
    ROUTES,
    encode,
    decode,
    normalize,
    sceneLoginRequest,
    decodeSceneLoginReply,
    decodeSceneExtension,
    enumName,
};
