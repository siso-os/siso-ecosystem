import assert from 'node:assert/strict';
import test from 'node:test';
import { isRecord, parseJson } from '../contract/contract.api.ts';
import { bodyForSchema, valueForSchema } from './door-payloads.ts';

const NIL_UUID = '00000000-0000-4000-8000-000000000000';
const BASE_FILL = { payload: 'sample', uuid: NIL_UUID, valid: true } as const;

test('valueForSchema and bodyForSchema separate full vs requiredOnly shapes while preserving default behavior', () => {
  const schema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  const defaultVal = valueForSchema(schema, BASE_FILL);
  const explicitFalseVal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: false });
  const minimalVal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: true });

  assert.deepEqual(defaultVal, { name: 'sample', memo: 'sample' });
  assert.deepEqual(explicitFalseVal, defaultVal);
  assert.deepEqual(minimalVal, { name: 'sample' });

  assert.deepEqual(Object.keys(defaultVal as Record<string, unknown>), ['name', 'memo']);
  assert.deepEqual(Object.keys(minimalVal as Record<string, unknown>), ['name']);

  assert.deepEqual(parseJson(bodyForSchema(schema, BASE_FILL)), { name: 'sample', memo: 'sample' });
  assert.deepEqual(parseJson(bodyForSchema(schema, { ...BASE_FILL, requiredOnly: true })), { name: 'sample' });
});

test('requiredOnly recurses into nested objects, $ref schemas, and arrays while preserving explicit required types', () => {
  const components = {
    Tag: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        label: { type: 'string' },
      },
    },
  };
  const schema = {
    type: 'object',
    required: ['title', 'count', 'active', 'status', 'profile', 'tags'],
    properties: {
      title: { type: 'string', minLength: 4 },
      memo: { type: 'string' },
      count: { type: 'integer', minimum: 5 },
      active: { type: 'boolean' },
      status: { type: 'string', enum: ['open', 'closed'] },
      profile: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' },
          bio: { type: 'string' },
          settings: {
            type: 'object',
            properties: {
              theme: { type: 'string' },
            },
          },
        },
      },
      tags: {
        type: 'array',
        minItems: 1,
        items: { $ref: '#/components/schemas/Tag' },
      },
    },
  };

  const full = valueForSchema(schema, BASE_FILL, components);
  const minimal = valueForSchema(schema, { ...BASE_FILL, requiredOnly: true }, components);

  assert.deepEqual(full, {
    title: 'sample',
    memo: 'sample',
    count: 5,
    active: true,
    status: 'open',
    profile: {
      email: 'probe@example.invalid',
      bio: 'sample',
      settings: { theme: 'sample' },
    },
    tags: [{ id: NIL_UUID, label: 'sample' }],
  });

  assert.deepEqual(minimal, {
    title: 'sample',
    count: 5,
    active: true,
    status: 'open',
    profile: {
      email: 'probe@example.invalid',
    },
    tags: [{ id: NIL_UUID }],
  });
});

test('requiredOnly yields empty object for optional-only schemas and honors undeclared required keys', () => {
  const noRequiredArray = {
    type: 'object',
    properties: {
      memo: { type: 'string' },
      note: { type: 'string' },
    },
  };
  const emptyRequiredArray = {
    type: 'object',
    required: [],
    properties: {
      memo: { type: 'string' },
    },
  };
  const undeclaredRequired = {
    type: 'object',
    required: ['name', 'extra'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  assert.deepEqual(valueForSchema(noRequiredArray, { ...BASE_FILL, requiredOnly: true }), {});
  assert.deepEqual(valueForSchema(emptyRequiredArray, { ...BASE_FILL, requiredOnly: true }), {});
  assert.deepEqual(valueForSchema(undeclaredRequired, { ...BASE_FILL, requiredOnly: true }), {
    name: 'sample',
    extra: 'sample',
  });
});

test('planted: synthetic handler that mistakenly requires an optional field passes full payload and fails minimal payload', () => {
  const createItemSchema = {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string' },
      memo: { type: 'string' },
    },
  };

  // Buggy handler treats optional "memo" as mandatory.
  function buggyCreateItemHandler(rawBody: string): { readonly status: number; readonly error?: string } {
    const parsed = parseJson(rawBody);
    if (!isRecord(parsed) || typeof parsed['name'] !== 'string' || parsed['name'].length === 0) {
      return { status: 400, error: 'name is required' };
    }
    if (typeof parsed['memo'] !== 'string' || parsed['memo'].length === 0) {
      return { status: 400, error: 'memo is required' };
    }
    return { status: 201 };
  }

  const fullBody = bodyForSchema(createItemSchema, BASE_FILL);
  const minimalBody = bodyForSchema(createItemSchema, { ...BASE_FILL, requiredOnly: true });

  // Full payload hides the bug; minimal required-only payload exposes it.
  assert.equal(buggyCreateItemHandler(fullBody).status, 201);
  const minimalResult = buggyCreateItemHandler(minimalBody);
  assert.equal(minimalResult.status, 400);
  assert.equal(minimalResult.error, 'memo is required');
});
