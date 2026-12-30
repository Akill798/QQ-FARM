'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const generated = require('../src/services/restaurant-proto.generated');
const codec = require('../src/services/restaurant-codec');
const ranchCodec = require('../src/services/ranch-codec');

test('all official restaurant service methods have codec routes', () => {
    const library = generated();
    const namespace = library.restaurant || generated().gamepb?.restaurantpb || {};
    const routes = Object.values(codec.ROUTES);
    for (const serviceName of Object.keys(namespace).filter(name => name.endsWith('Service'))) {
        const service = namespace[serviceName];
        for (const method of Object.getOwnPropertyNames(service.prototype).filter(name => name !== 'constructor')) {
            const pascal = method[0].toUpperCase() + method.slice(1);
            assert.ok(routes.some(route => route.service === `gamepb.restaurantpb.${serviceName}` && route.method === pascal),
                `missing route ${serviceName}.${pascal}`);
        }
    }
    assert.equal(Object.keys(codec.ROUTES).length, 57);
});

test('every restaurant rpc call has a codec route', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/services/restaurant-service.js'), 'utf8');
    const used = [...new Set([...source.matchAll(/rpc\('([^']+)'/g)].map(match => match[1]))];
    const missing = used.filter(name => !codec.ROUTES[name]);
    assert.deepEqual(missing, []);
    assert.equal(codec.ROUTES.replaceDish.method, 'ReplaceDish');
    assert.equal(codec.ROUTES.researchRecipe.method, 'ResearchRecipe');
    assert.equal(codec.ROUTES.trialRecipe.method, 'TrialRecipe');
    assert.equal(codec.ROUTES.revealRecipe.method, 'RevealRecipe');
    for (const [route, request] of [
        ['trialRecipe', 'TrialRecipeRequest'],
        ['revealRecipe', 'RevealRecipeRequest'],
        ['replaceDish', 'ReplaceDishRequest'],
        ['researchRecipe', 'ResearchRecipeRequest'],
    ]) {
        const wire = codec.encode(request, {});
        assert.doesNotThrow(() => codec.decode(request, wire));
        assert.ok(codec.ROUTES[route].reply);
    }
});

test('restaurant codec round-trips ProcessOrdersRequest without losing int64 ids', () => {
    const wire = codec.encode('ProcessOrdersRequest', {
        orders: [{ place_id: '9007199254740993', client_order_id: '9007199254740995' }],
        checkout_order_ids: ['9007199254740997'],
        timestamp: '1700000000000',
    });
    const decoded = codec.decode('ProcessOrdersRequest', wire);
    assert.deepEqual(decoded.orders, [{ place_id: '9007199254740993', client_order_id: '9007199254740995' }]);
    assert.deepEqual(decoded.checkout_order_ids, ['9007199254740997']);
    assert.equal(decoded.timestamp, '1700000000000');
});

test('restaurant scene login field 12 decodes without loading farm/ranch extension types', () => {
    const library = generated();
    const extension = library.scene.RestaurantSceneExtData.encode({
        restaurant: { profile: { name: '测试餐厅', level: '33' }, status: 2, open_orders: [] },
    }).finish();
    const body = ranchCodec.encode('PlayerSceneLoginReply', {
        global_scene_id: 3,
        restaurant_scene_ext_data: Buffer.from(extension),
    });
    const decoded = codec.decodeSceneLoginReply(body);
    assert.equal(decoded.global_scene_id, 3);
    assert.equal(decoded.restaurant_scene_ext_data.restaurant.profile.name, '测试餐厅');
    assert.equal(decoded.restaurant_scene_ext_data.restaurant.profile.level, '33');
});

test('restaurant scene login parser skips a farm extension field', () => {
    const library = generated();
    const extension = library.scene.RestaurantSceneExtData.encode({
        restaurant: { profile: { name: '餐厅', level: '12' }, status: 2 },
    }).finish();
    // Minimal top-level reply: field 10 (unknown-length message) followed by field 12.
    // The parser must skip field 10 without decoding farm extension types.
    const farm = Buffer.from([0x52, 0x02, 0x08, 0x01]);
    const restaurant = Buffer.concat([Buffer.from([0x62, extension.length]), Buffer.from(extension)]);
    const body = Buffer.concat([Buffer.from([0x08, 0x03]), farm, restaurant]);
    const decoded = codec.decodeSceneLoginReply(body);
    assert.equal(decoded.global_scene_id, 3);
    assert.equal(decoded.restaurant_scene_ext_data.restaurant.profile.name, '餐厅');
});

test('restaurant map-bearing replies decode with the bundle typeof helper', () => {
    const library = generated();
    const recipeWire = library.restaurant.RecipeProgressOverview.encode({
        cuisine_id: '7',
        recipes: { '123': { level: '2' } },
        settings: { restock_threshold_permyriad: '3000' },
    }).finish();
    const recipe = library.restaurant.RecipeProgressOverview.decode(recipeWire);
    assert.equal(String(recipe.cuisine_id), '7');
    assert.equal(Object.keys(recipe.recipes).length, 1);
    assert.equal(String(recipe.settings.restock_threshold_permyriad), '3000');

    const cleanWire = library.restaurant.CleanTrashReply.encode({
        cleaned_count: '1',
        clean_results: { '203': {} },
    }).finish();
    const clean = library.restaurant.CleanTrashReply.decode(cleanWire);
    assert.equal(String(clean.cleaned_count), '1');
    assert.equal(Object.keys(clean.clean_results).length, 1);
});

test('restaurant codec encodes CheckoutRequest with empty-array defaults', () => {
    const wire = codec.encode('ProcessOrdersRequest', {});
    assert.equal(wire.length, 0);
    assert.deepEqual(codec.decode('ProcessOrdersRequest', wire), {
        orders: [], checkout_order_ids: [],
    });
});
