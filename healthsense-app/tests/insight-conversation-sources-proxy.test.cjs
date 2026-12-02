const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ENV = { API_BASE_URL: 'https://api.example.test/', ADMIN_API_TOKEN: 'NEVER FORWARD', ADMIN_USER_ID: '1' };
const SOURCE = { pillar_key: 'purpose', concept_key: 'values_alignment', guidance_generated_at: '2026-12-02T10:00:00.123456Z', label: 'Values alignment' };
const EXPECTED = { pillarKey: SOURCE.pillar_key, conceptKey: SOURCE.concept_key, guidanceGeneratedAt: SOURCE.guidance_generated_at, label: SOURCE.label };

function route(fetcher = async () => assert.fail('Invalid requests must not reach the API'), env = ENV) {
  const modules = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
    }).outputText, {
      exports, URL, URLSearchParams, Date, Response, Headers, Request, AbortController,
      process: { env }, fetch: fetcher,
      require(name) {
        if (name === 'next/server') return { NextResponse: { json: (value, options) => Response.json(value, options) } };
        if (name === 'server-only') return {};
        if (name.startsWith('@/')) return load(path.join('src', `${name.slice(2)}.ts`));
        if (name.startsWith('.')) return load(path.resolve(path.dirname(filename), `${name}.ts`));
        return require(name);
      },
    });
    return exports;
  }
  return load('src/app/api/coach-insight/conversation-steps/route.ts').GET;
}

function request({ query = '', cookie = 'hs_session=member-session;hs_user_id=42', signal } = {}) {
  return new Request(`https://app.example.test/api/coach-insight/conversation-steps${query}`, { headers: { cookie }, signal });
}

test('existing-step discovery requires a member session even when admin credentials are configured', async () => {
  for (const cookie of ['', 'hs_user_id=42', 'hs_session=;hs_user_id=42', 'hs_session= ;hs_user_id=42']) {
    const response = await route()(request({ cookie }));
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('existing-step discovery forwards only the member session, user ID and cancellation', async () => {
  const controller = new AbortController();
  const req = request({ query: '?userId=42&admin=true&action=PRIVATE', signal: controller.signal });
  const response = await route(async (url, options) => {
    assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/conversation-steps');
    assert.equal(options.method, 'GET');
    assert.deepEqual(Object.entries(options.headers), [['X-Session-Token', 'member-session']]);
    assert.equal(options.signal, req.signal);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.body, undefined);
    return Response.json({ steps: [{ ...SOURCE, action: 'PRIVATE SAVED ACTION', score: 7, checkins: ['PRIVATE CHECK-IN'] }], private: 'PRIVATE PROFILE' });
  })(req);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { steps: [EXPECTED] });
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('no existing generated steps is a valid empty discovery result', async () => {
  const response = await route(async () => Response.json({ steps: [] }))(request());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { steps: [] });
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('invalid user IDs fail before any upstream access', async () => {
  for (const userId of ['', '0', '-1', 'abc', '42/../43']) {
    const response = await route()(request({ query: `?userId=${encodeURIComponent(userId)}` }));
    assert.equal(response.status, 400, userId);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal((await route()(request({ cookie: 'hs_session=member-session' }))).status, 400);
});

test('malformed, duplicate, oversized or mismatched source references never reach the card', async () => {
  const invalid = [
    {}, null, { steps: null }, { steps: {} }, { steps: [null] }, { steps: [SOURCE, SOURCE] },
    { steps: Array.from({ length: 13 }, (_, index) => ({ ...SOURCE, concept_key: `concept_${index}` })) },
    ...['', 'other', null].map(pillar_key => ({ steps: [{ ...SOURCE, pillar_key }] })),
    ...['', '../values', 'Uppercase', 'x'.repeat(81), null].map(concept_key => ({ steps: [{ ...SOURCE, concept_key }] })),
    ...['', 'not a date', '2026-12-02', '2026-12-02T10:00:00', '2026-02-30T10:00:00Z', 'x'.repeat(41), null].map(guidance_generated_at => ({ steps: [{ ...SOURCE, guidance_generated_at }] })),
    ...['', ' ', 'x'.repeat(201), null].map(label => ({ steps: [{ ...SOURCE, label }] })),
  ];
  for (const payload of invalid) {
    const response = await route(async () => Response.json(payload))(request());
    assert.equal(response.status, 502, JSON.stringify(payload));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('discovery returns at most twelve unique references and bounded public labels', async () => {
  const sources = Array.from({ length: 12 }, (_, index) => ({ ...SOURCE, concept_key: `concept_${index}`, label: index ? `Concept ${index}` : 'x'.repeat(200) }));
  const response = await route(async () => Response.json({ steps: sources }))(request());
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.steps.length, 12);
  assert.equal(data.steps[0].label.length, 200);
  assert.deepEqual(data.steps.map(step => step.conceptKey), sources.map(step => step.concept_key));
});

test('cross-member rejections, unavailable configuration and provider details stay private', async () => {
  assert.equal((await route(undefined, {})(request())).status, 503);
  for (const status of [401, 403, 404, 409, 500, 503]) {
    const response = await route(async (_url, options) => {
      assert.equal(options.headers['X-Session-Token'], 'member-session');
      assert.equal(options.headers['X-Admin-Token'], undefined);
      return new Response('PRIVATE SERVER DETAIL', { status });
    })(request({ query: '?userId=99' }));
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await response.text(), /PRIVATE SERVER DETAIL/);
  }
  for (const fetcher of [async () => { throw new Error('PRIVATE NETWORK DETAIL'); }, async () => new Response('PRIVATE BAD JSON')]) {
    const response = await route(fetcher)(request());
    assert.equal(response.status, 502);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await response.text(), /PRIVATE NETWORK DETAIL|PRIVATE BAD JSON/);
  }
});
