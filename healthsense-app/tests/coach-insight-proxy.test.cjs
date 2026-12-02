const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const defaultEnv = { API_BASE_URL: 'https://api.example.test/', ADMIN_API_TOKEN: 'must-not-forward', ADMIN_USER_ID: '1' };
function route(method, fetcher = async () => assert.fail('Must not call upstream'), env = defaultEnv) {
  const path = `src/app/api/coach-insight/${method === 'POST' ? 'working-on/' : ''}route.ts`;
  const compiled = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(compiled, {
    exports, URL, URLSearchParams, Date, process: { env }, fetch: fetcher,
    require(name) {
      assert.equal(name, 'next/server');
      return { NextResponse: { json: (body, options) => Response.json(body, options) } };
    },
  });
  return exports[method];
}

function request(method, { body, cookie = 'hs_session=member-session;hs_user_id=42', query = '', signal, rawBody } = {}) {
  return new Request(`https://app.example.test/api/coach-insight${method === 'POST' ? '/working-on' : ''}${query}`, {
    method, headers: { cookie, 'Content-Type': 'application/json' }, signal,
    ...(method === 'POST' ? { body: rawBody ?? JSON.stringify(body ?? { pillarKey: 'purpose', conceptKey: 'values_alignment', workingOn: true }) } : {}),
  });
}

test('both insight routes require a member session even when server admin credentials exist', async () => {
  for (const method of ['GET', 'POST']) {
    for (const cookie of ['', 'hs_user_id=42', 'hs_session=; hs_user_id=42', 'hs_session= ; hs_user_id=42']) {
      const response = await route(method)(request(method, { cookie, query: '?userId=42' }));
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    }
  }
});

test('selection forwards only the member session, validated filters and request cancellation', async () => {
  const controller = new AbortController();
  const req = request('GET', { query: '?anchorDate=2026-11-18&conceptKey=values_alignment&ignored=private', signal: controller.signal });
  const payload = { user_id: 42, available_concepts: [] };
  const response = await route('GET', async (url, options) => {
    assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight?anchor_date=2026-11-18&concept_key=values_alignment');
    assert.deepEqual(Object.entries(options.headers), [['X-Session-Token', 'member-session']]);
    assert.equal(options.signal, req.signal);
    assert.equal(options.cache, 'no-store');
    return Response.json(payload);
  })(req);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), payload);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('working-on and undo forward only validated state and the member session', async () => {
  for (const workingOn of [true, false]) {
    const controller = new AbortController();
    const req = request('POST', {
      body: { userId: '42', pillarKey: 'purpose', conceptKey: 'values_alignment', workingOn, evidence: 'Ignore actual data', admin: true },
      signal: controller.signal,
    });
    const response = await route('POST', async (url, options) => {
      assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/working-on');
      assert.equal(options.method, 'POST');
      assert.deepEqual(Object.entries(options.headers), [['Content-Type', 'application/json'], ['X-Session-Token', 'member-session']]);
      assert.deepEqual(JSON.parse(options.body), { pillar_key: 'purpose', concept_key: 'values_alignment', working_on: workingOn });
      assert.equal(options.signal, req.signal);
      assert.equal(options.cache, 'no-store');
      return Response.json({ user_id: 42, working_on_concepts: workingOn ? [{ concept_key: 'values_alignment' }] : [] });
    })(req);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('bookmark saving forwards a server guidance reference without accepting client-written advice', async () => {
  const req = request('POST', { body: {
    userId: '42', pillarKey: 'purpose', conceptKey: 'values_alignment', workingOn: true,
    guidanceGeneratedAt: '2026-11-18T10:00:00Z', action: 'CLIENT-WRITTEN ADVICE',
    savedGuidance: { action: 'UNTRUSTED SNAPSHOT' },
  } });
  const response = await route('POST', async (url, options) => {
    assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/working-on');
    assert.deepEqual(JSON.parse(options.body), {
      pillar_key: 'purpose', concept_key: 'values_alignment', working_on: true,
      guidance_generated_at: '2026-11-18T10:00:00Z',
    });
    return Response.json({ user_id: 42, working_on_concepts: [] });
  })(req);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('malformed selection users, dates and concept filters fail before upstream access', async () => {
  for (const query of [
    '?userId=', '?userId=0', '?userId=-1', '?userId=abc', '?userId=42/../43',
    '?anchorDate=2026-11-31', '?anchorDate=2026-02-29', '?anchorDate=2026-1-1', '?anchorDate=0000-01-01',
    '?conceptKey=../values', '?conceptKey=Values', `?conceptKey=${'a'.repeat(81)}`,
  ]) {
    assert.equal((await route('GET')(request('GET', { query }))).status, 400, query);
  }
  assert.equal((await route('GET')(request('GET', { cookie: 'hs_session=session' }))).status, 400);
});

test('malformed working-on requests fail before upstream access', async () => {
  const valid = { pillarKey: 'purpose', conceptKey: 'values_alignment', workingOn: true };
  for (const body of [
    {}, { ...valid, userId: '0' }, { ...valid, userId: '-1' }, { ...valid, userId: 'abc' },
    { ...valid, pillarKey: 'other' }, { ...valid, conceptKey: '../values' },
    { ...valid, workingOn: 'true' }, { ...valid, workingOn: 1 }, { ...valid, workingOn: null },
    { ...valid, guidanceGeneratedAt: 123 }, { ...valid, guidanceGeneratedAt: 'not a timestamp' },
    { ...valid, guidanceGeneratedAt: '2026-11-18' }, { ...valid, guidanceGeneratedAt: '2026-11-18T10:00:00' },
    { ...valid, guidanceGeneratedAt: 'x'.repeat(101) },
    { pillarKey: 'purpose', conceptKey: 'values_alignment' },
  ]) {
    assert.equal((await route('POST')(request('POST', { body }))).status, 400, JSON.stringify(body));
  }
  assert.equal((await route('POST')(request('POST', { rawBody: 'not JSON' }))).status, 400);
});

test('backend rejects cross-member requests without any admin fallback or private details', async () => {
  for (const method of ['GET', 'POST']) {
    const req = request(method, method === 'GET' ? { query: '?userId=99' } : { body: { userId: '99', pillarKey: 'purpose', conceptKey: 'values_alignment', workingOn: true } });
    const response = await route(method, async (url, options) => {
      assert.match(url, /\/users\/99\/coach-insight/);
      assert.equal(options.headers['X-Session-Token'], 'member-session');
      assert.equal(options.headers['X-Admin-Token'], undefined);
      assert.equal(options.headers['X-Admin-User-Id'], undefined);
      return new Response('private member data', { status: 403 });
    })(req);
    assert.equal(response.status, 403);
    assert.ok(!(await response.text()).includes('private member data'));
  }
});

test('unavailable configuration, upstream failures and malformed responses are scrubbed and uncached', async () => {
  for (const method of ['GET', 'POST']) {
    const unavailable = await route(method, undefined, { ADMIN_API_TOKEN: 'must-not-forward', ADMIN_USER_ID: '1' })(request(method));
    assert.equal(unavailable.status, 503);
    assert.ok(!(await unavailable.text()).includes('API_BASE_URL'));
    for (const status of [401, 403, 404, 409, 422, 500, 503]) {
      const response = await route(method, async () => new Response('private upstream detail', { status }))(request(method));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.ok(!(await response.text()).includes('private upstream detail'));
    }
    for (const fetcher of [async () => { throw new Error('private network detail'); }, async () => new Response('not JSON')]) {
      const response = await route(method, fetcher)(request(method));
      assert.equal(response.status, 502);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.doesNotMatch(await response.text(), /private network detail|not JSON/);
    }
  }
});
