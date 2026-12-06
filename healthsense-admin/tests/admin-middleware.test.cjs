const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function harness({ fetcher, configured = true } = {}) {
  const calls = [], timeouts = [], exports = {};
  const signal = new AbortController().signal;
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/middleware.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, {
    exports, process: { env: configured ? { API_BASE_URL: 'https://api.test/', ADMIN_USER_ID: '999' } : {} },
    AbortSignal: { timeout: milliseconds => { timeouts.push(milliseconds); return signal; } },
    fetch: async (url, options) => { calls.push({ url, options }); return fetcher ? fetcher(url, options) : assert.fail('No upstream request expected'); },
    require(name) {
      assert.equal(name, 'next/server');
      return { NextResponse: { next: () => ({ kind: 'next', cookies: { set() {} } }), redirect: url => ({ kind: 'redirect', status: 307, location: url.toString() }) } };
    },
  });
  return { calls, timeouts, signal, run: (path, session, soft = false) => {
    const url = new URL(path, 'https://admin.test');
    url.clone = () => new URL(url.toString());
    const headers = new Headers(soft ? { RSC: '1', 'Next-Router-State-Tree': encodeURIComponent(JSON.stringify(['', { children: ['admin', { children: ['__PAGE__', {}] }] }, null, null, true])), 'Next-Url': '/admin' } : {});
    return exports.middleware({ nextUrl: url, headers, cookies: { get: key => key === 'hs_session' && session ? { value: session } : undefined } });
  } };
}

test('public login, API routes and static assets never fetch identity; missing page sessions go directly to sign-in', async () => {
  const h = harness();
  for (const path of ['/login', '/login?reason=session-expired', '/api/auth/me', '/api/users/77/preferences', '/_next/static/app.js', '/assets/logo.png', '/favicon.ico', '/coachsense-logo.svg', '/healthsense-mark.svg']) {
    assert.equal((await h.run(path, 'test-expired', true)).kind, 'next');
  }
  for (const session of [undefined, '   ']) {
    const result = await h.run('/admin/users', session, true);
    assert.equal(result.kind, 'redirect'); assert.equal(new URL(result.location).pathname, '/login');
  }
  assert.equal(h.calls.length, 0); assert.equal(h.timeouts.length, 0);
});

test('expired cookies redirect full loads and RSC client navigation before protected page rendering', async () => {
  for (const soft of [false, true]) {
    const h = harness({ fetcher: async () => new Response('', { status: 401 }) });
    const result = await h.run('/admin/users?q=private-search', 'test-expired', soft);
    assert.equal(result.kind, 'redirect'); assert.equal(result.status, 307);
    assert.equal(result.location, 'https://admin.test/login?reason=session-expired');
    assert.equal(h.calls.length, 1); assert.equal(h.calls[0].url, 'https://api.test/api/v1/auth/me');
    assert.deepEqual(Object.entries(h.calls[0].options.headers), [['X-Session-Token', 'test-expired']]);
    assert.equal(h.calls[0].options.cache, 'no-store'); assert.equal(h.calls[0].options.signal, h.signal);
    assert.deepEqual(h.timeouts, [5000]);
  }
});

test('valid, forbidden, unavailable and timed-out identity responses never log users out or grant a role', async () => {
  for (const status of [200, 403, 500, 503, 'network', 'timeout']) {
    const h = harness({ fetcher: async () => {
      if (typeof status === 'string') throw new Error(status);
      return new Response('', { status });
    } });
    assert.equal((await h.run('/admin/ai-usage?days=30', 'test-session', true)).kind, 'next');
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].options.headers['X-Admin-User-Id'], undefined);
    assert.equal(h.calls[0].options.headers['X-Admin-Token'], undefined);
  }
  const missingConfig = harness({ configured: false });
  assert.equal((await missingConfig.run('/admin', 'test-session', true)).kind, 'next');
  assert.equal(missingConfig.calls.length, 0, 'Existing protected data checks handle unavailable configuration');
});
