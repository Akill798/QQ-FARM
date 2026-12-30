#!/usr/bin/env node
'use strict';

// Regenerate the self-contained restaurant protobuf runtime from an official
// miniapp game.js. Usage:
//   node scripts/generate-restaurant-proto.js <path-to-main-game.js> [output.js]

const fs = require('node:fs');
const path = require('node:path');

const MODULES = ['__shared_root.ts', 'corepb.ts', 'shoppb.ts', 'mallpb.ts', 'restaurantpb.ts', 'globalscenepb.ts'];

function extractModules(source) {
    const starts = [];
    const re = /System\.register\("chunks:\/\/\/_virtual\/([^"]+)"/g;
    let match = re.exec(source);
    while (match) {
        starts.push({ name: match[1], pos: match.index });
        match = re.exec(source);
    }
    const ranges = new Map();
    starts.forEach((entry, index) => {
        ranges.set(entry.name, [entry.pos, index + 1 < starts.length ? starts[index + 1].pos : source.length]);
    });
    const result = {};
    for (const name of MODULES) {
        const range = ranges.get(name);
        if (!range) throw new Error(`module not found: ${name}`);
        result[name] = source.slice(range[0], range[1]);
    }
    return result;
}

const input = process.argv[2];
if (!input) throw new Error('usage: generate-restaurant-proto.js <game.js> [output.js]');
const output = process.argv[3] || path.join(__dirname, '..', 'src', 'services', 'restaurant-proto.generated.js');
const sources = extractModules(fs.readFileSync(input, 'utf8'));

const runtime = `'use strict';

/*
 * Generated from the official QQ经典农场 client bundle (1.19.0.8_20261228).
 * Contains the client's protobuf message/service classes for:
 *   corepb, shoppb, mallpb, restaurantpb, globalscenepb (restaurant scene only).
 * Regenerate with: node core/scripts/generate-restaurant-proto.js <game.js>
 * Do not edit by hand.
 */

const protobufMinimal = require('protobufjs/minimal');

const MODULE_SOURCES = ${JSON.stringify(sources, null, 2)};

let cached;

function load() {
    if (cached) return cached;
    const registered = new Map();
    const system = {
        register(name, deps, factory) {
            registered.set(name.replace('chunks:///_virtual/', ''), { deps, factory });
        },
    };
    for (const source of Object.values(MODULE_SOURCES)) {
        // The game bundle's protobuf map decoders reference a shared typeof helper
        // named n; it lives outside the per-module factory text we extract.
        new Function('System', 'function n(value) { return typeof value; }\\n' + source + '\\nvoid 0;')(system);
    }
    if (!protobufMinimal.rpc) protobufMinimal.rpc = { Service: function Service() {} };
    let sharedExports;
    const instantiate = (name, override = {}) => {
        const definition = registered.get(name);
        if (!definition) throw new Error('missing protobuf module: ' + name);
        const exports = {};
        const exportFn = (key, value) => {
            if (key && typeof key === 'object') Object.assign(exports, key);
            else exports[key] = value;
            return value;
        };
        const result = definition.factory(exportFn);
        const dependencies = {
            cc: { cclegacy: { _RF: { push() {}, pop() {} } } },
            './minimal.mjs_cjs=&original=.js': {},
            './__shared_root.ts': sharedExports,
            './minimal.js': { default: protobufMinimal },
            ...override,
        };
        result.setters.forEach((setter, index) => {
            if (typeof setter === 'function') setter(dependencies[definition.deps[index]]);
        });
        result.execute();
        return exports;
    };
    sharedExports = instantiate('__shared_root.ts', {});
    for (const name of ['corepb.ts', 'shoppb.ts', 'mallpb.ts', 'restaurantpb.ts', 'globalscenepb.ts']) instantiate(name);
    cached = {
        root: sharedExports.$root,
        restaurant: sharedExports.$root.gamepb.restaurantpb,
        scene: sharedExports.$root.gamepb.globalscenepb,
        core: sharedExports.$root.corepb,
        shop: sharedExports.$root.gamepb.shoppb,
        mall: sharedExports.$root.gamepb.mallpb,
    };
    return cached;
}

module.exports = load;
`;

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, runtime, 'utf8');
console.log(`wrote ${output} (${Buffer.byteLength(runtime)} bytes, modules: ${Object.keys(sources).join(', ')})`);
