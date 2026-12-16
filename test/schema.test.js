'use strict';

// Mirrors the homebridge/plugins verification checks on config.schema.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../config.schema.json');

function booleanRequired(node, path = 'schema') {
  if (!node || typeof node !== 'object') return [];
  const hits = [];
  if (typeof node.required === 'boolean') hits.push(path);
  for (const [k, v] of Object.entries(node.properties || {})) hits.push(...booleanRequired(v, `${path}.${k}`));
  const items = Array.isArray(node.items) ? node.items : node.items ? [node.items] : [];
  items.forEach((it, i) => hits.push(...booleanRequired(it, `${path}.items[${i}]`)));
  for (const c of ['oneOf', 'anyOf', 'allOf']) {
    (node[c] || []).forEach((b, i) => hits.push(...booleanRequired(b, `${path}.${c}[${i}]`)));
  }
  return hits;
}

test('no boolean required on individual fields', () => {
  assert.deepEqual(booleanRequired(schema.schema), []);
});

test('has a top-level name property', () => {
  assert.ok(Object.keys(schema.schema.properties.name || {}).length > 0);
});

test('required lists only declared properties', () => {
  for (const [obj, at] of [[schema.schema, 'schema'], [schema.schema.properties.devices.items, 'devices.items']]) {
    for (const key of obj.required || []) assert.ok(key in obj.properties, `${at}: ${key}`);
  }
});
