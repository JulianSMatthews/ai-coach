const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync('src/lib/api.ts', 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const configured = { API_BASE_URL: 'https://api.test/', ADMIN_API_TOKEN: 'server-admin-token', ADMIN_USER_ID: '999' };

function load({ session = 'real-session', cookieHeader = '', cookiesUnavailable = false, env = configured, fetcher } = {}) {
  const calls = [];
  const exports = {};
  vm.runInNewContext(`${compiled}\nexports.__apiAdmin = apiAdmin;`, {
    exports, process: { env }, URL, URLSearchParams, Headers, JSON,
    fetch: async (url, options) => {
      calls.push({ url, options });
      return fetcher ? fetcher(url, options) : assert.fail('No request expected');
    },
    require(name) {
      if (name === 'react') return { cache: fn => fn };
      assert.equal(name, 'next/headers');
      return {
        cookies: async () => {
          if (cookiesUnavailable) throw new Error('cookie context unavailable');
          const value = typeof session === 'function' ? session() : session;
          return { get: key => key === 'hs_session' && value ? { value } : undefined };
        },
        headers: async () => new Headers({ cookie: cookieHeader }),
      };
    },
  });
  return { api: exports, calls };
}

test('admin requests with no or blank session fail before any admin or identity fetch', async () => {
  for (const session of ['', ' ', null]) {
    const h = load({ session });
    await assert.rejects(h.api.getAdminProfile(), /Sign in/);
    assert.equal(h.calls.length, 0);
  }
});

test('forged, expired, malformed and failing sessions cannot use configured admin identity', async () => {
  for (const fetcher of [
    async () => new Response('private expired-session details', { status: 401 }),
    async () => new Response('private auth-service error', { status: 503 }),
    async () => { throw new Error('private network credentials'); },
    async () => new Response('not JSON'),
    ...[{}, { user: {} }, { user: { id: 0 } }, { user: { id: -1 } }, { user: { id: '77' } }, { user: { id: 1.5 } }].map(payload => async () => Response.json(payload)),
  ]) {
    const h = load({ session: 'forged', fetcher });
    await assert.rejects(h.api.getAdminUserInsightSelection(42), error => {
      assert.match(error.message, /could not be verified|temporarily unavailable/);
      assert.doesNotMatch(error.message, /private|credentials|not JSON|999/);
      return true;
    });
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0].url, 'https://api.test/api/v1/auth/me');
    assert.deepEqual(Object.entries(h.calls[0].options.headers), [['X-Session-Token', 'forged']]);
    assert.equal(h.calls[0].options.cache, 'no-store');
  }
});

test('only missing or rejected sessions are typed as expired; outages never force a new login', async () => {
  const missing = load({ session: null });
  await assert.rejects(missing.api.getAdminProfile(), error => error instanceof missing.api.AdminSessionError);
  for (const failure of ['expired', 'forbidden', 'network', 'unavailable', 'malformed']) {
    const h = load({ fetcher: async () => {
      if (failure === 'network') throw new Error('private network data');
      if (failure === 'malformed') return new Response('invalid upstream JSON');
      return new Response('', { status: failure === 'expired' ? 401 : failure === 'forbidden' ? 403 : 503 });
    } });
    await assert.rejects(h.api.getAdminProfile(), error => {
      assert.equal(error instanceof h.api.AdminSessionError, failure === 'expired');
      assert.equal(error instanceof h.api.AdminAccessError, failure === 'forbidden');
      assert.doesNotMatch(error.message, /private|upstream JSON/);
      return true;
    });
    assert.equal(h.calls.length, 1, 'Failed identity verification never calls an admin endpoint');
  }
});

test('authenticated admin identity comes from the verified session rather than configured or cookie IDs', async () => {
  const h = load({ cookieHeader: 'hs_user_id=999; x-admin-user-id=999', fetcher: async (url, options) => {
    if (url.endsWith('/auth/me')) {
      assert.deepEqual(Object.entries(options.headers), [['X-Session-Token', 'real-session']]);
      return Response.json({ user: { id: 77 } });
    }
    assert.equal(url, 'https://api.test/admin/users/42/insight-selection');
    assert.equal(options.headers.get('X-Admin-User-Id'), '77');
    assert.equal(options.headers.get('X-Admin-Token'), 'server-admin-token');
    assert.equal(options.headers.get('X-Session-Token'), null);
    assert.equal(options.cache, 'no-store');
    return Response.json({ user_id: 42, selected_concepts: [] });
  } });
  assert.deepEqual(await h.api.getAdminUserInsightSelection(42), { user_id: 42, selected_concepts: [] });
  assert.equal(h.calls.length, 2);
});

test('valid ordinary members and out-of-club admins remain denied by backend authorization', async () => {
  for (const identity of [12, 77]) {
    const h = load({ fetcher: async (url, options) => {
      if (url.endsWith('/auth/me')) return Response.json({ user: { id: identity } });
      assert.equal(options.headers.get('X-Admin-User-Id'), String(identity));
      return new Response(identity === 12 ? 'private member role' : 'private foreign club', { status: 403 });
    } });
    await assert.rejects(h.api.getAdminUserInsightSelection(42), error => {
      assert.equal(error.message, 'Admin access denied.');
      return true;
    });
  }
});

test('caller-supplied admin headers are replaced with the authenticated identity and cancellation is forwarded', async () => {
  const controller = new AbortController();
  const h = load({ fetcher: async (url, options) => {
    assert.equal(options.signal, controller.signal);
    if (url.endsWith('/auth/me')) return Response.json({ user: { id: 77 } });
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.get('X-Admin-User-Id'), '77');
    assert.equal(options.headers.get('X-Admin-Token'), 'server-admin-token');
    assert.equal(options.headers.get('Content-Type'), 'application/json');
    return Response.json({ saved: true });
  } });
  await h.api.__apiAdmin('/admin/users/42', {
    method: 'POST', signal: controller.signal,
    headers: { 'x-admin-user-id': '999', 'X-Admin-Token': 'spoofed-token', 'Content-Type': 'application/json' },
  });
});

test('identity validation is request isolated, including overlapping administrator requests', async () => {
  const sessions = ['session-a', 'session-b'];
  const pending = new Map();
  const h = load({ session: () => sessions.shift(), fetcher: async (url, options) => {
    if (url.endsWith('/auth/me')) return new Promise(resolve => pending.set(options.headers['X-Session-Token'], resolve));
    return Response.json({ id: options.headers.get('X-Admin-User-Id') });
  } });
  const first = h.api.getAdminProfile();
  const second = h.api.getAdminProfile();
  for (let attempt = 0; attempt < 10 && pending.size < 2; attempt++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.size, 2);
  pending.get('session-b')(Response.json({ user: { id: 22 } }));
  assert.deepEqual(await second, { id: '22' });
  pending.get('session-a')(Response.json({ user: { id: 11 } }));
  assert.deepEqual(await first, { id: '11' });
  assert.equal(h.calls.length, 4);
});

test('fallback cookie-header lookup still verifies the session and ignores supplied member identity', async () => {
  const h = load({ cookiesUnavailable: true, cookieHeader: 'hs_user_id=999;hs_session=fallback-session', fetcher: async (url, options) => {
    if (url.endsWith('/auth/me')) {
      assert.equal(options.headers['X-Session-Token'], 'fallback-session');
      return Response.json({ user: { id: 51 } });
    }
    assert.equal(options.headers.get('X-Admin-User-Id'), '51');
    return Response.json({ user: { id: 51 } });
  } });
  assert.deepEqual(await h.api.getAdminProfile(), { user: { id: 51 } });
});

test('missing server configuration fails closed without upstream calls', async () => {
  for (const env of [{}, { API_BASE_URL: 'https://api.test' }]) {
    const h = load({ env });
    await assert.rejects(h.api.getAdminProfile());
    assert.equal(h.calls.length, 0);
  }
});

test('AI cost reporting verifies the current administrator and sends only a supported reporting window', async () => {
  for (const days of [undefined, 7, 30, 365]) {
    const h = load({ fetcher: async (url, options) => {
      if (url.endsWith('/auth/me')) return Response.json({ user: { id: 77 } });
      assert.equal(url, `https://api.test/admin/usage/ai-costs?days=${days === 30 ? 30 : 7}`);
      assert.equal(options.headers.get('X-Admin-User-Id'), '77');
      assert.equal(options.headers.get('X-Admin-Token'), 'server-admin-token');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.method, undefined, 'The cost report cannot mutate usage or pricing');
      return Response.json({ currency: 'GBP', totals: { cost_est_gbp: null, unpriced_events: 1 } });
    } });
    const report = await h.api.getAdminAICosts(days);
    assert.equal(report.totals.cost_est_gbp, null, 'Unknown prices survive the API boundary');
    assert.equal(h.calls.length, 2);
  }
});

test('AI cost reporting is unavailable without a session or when backend admin authorization fails', async () => {
  const anonymous = load({ session: null });
  await assert.rejects(anonymous.api.getAdminAICosts(), /Sign in/);
  assert.equal(anonymous.calls.length, 0);
  for (const status of [401, 403]) {
    const h = load({ fetcher: async url => url.endsWith('/auth/me') ? Response.json({ user: { id: 12 } })
      : new Response('private role or account details', { status }) });
    await assert.rejects(h.api.getAdminAICosts(30), error => {
      assert.match(error.message, /Admin access denied|temporarily unavailable/);
      assert.doesNotMatch(error.message, /private|account details/);
      return true;
    });
  }
});

test('legacy admin requests stay on the admin backend, verify the current identity and never inherit caller credentials or redirect policy', async () => {
  const h = load({ fetcher: async (url, options) => {
    if (url.endsWith('/auth/me')) return Response.json({ user: { id: 77 } });
    assert.equal(url, 'https://api.test/admin/education-programmes/edit?id=42');
    assert.equal(options.headers.get('X-Admin-User-Id'), '77');
    assert.equal(options.headers.get('X-Admin-Token'), 'server-admin-token');
    for (const name of ['Cookie', 'Authorization', 'X-Session-Token']) assert.equal(options.headers.get(name), null);
    assert.equal(options.headers.get('Content-Type'), 'application/x-www-form-urlencoded');
    assert.equal(options.redirect, 'manual'); assert.equal(options.cache, 'no-store'); assert.equal(options.method, 'POST');
    return new Response('', { status: 303, headers: { Location: '/admin/education-programmes' } });
  } });
  const response = await h.api.fetchLegacyAdminResponse('education-programmes/edit?id=42', {
    method: 'POST', body: 'title=Test', redirect: 'follow', cache: 'force-cache',
    headers: { 'X-Admin-User-Id': '999', 'X-Admin-Token': 'spoofed', Cookie: 'private-cookie', Authorization: 'private-auth', 'X-Session-Token': 'spoofed-session', 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(response.status, 303);
});

test('legacy admin proxy helpers reject unsafe paths and unauthenticated calls without upstream access', async () => {
  const h = load();
  for (const path of ['../api/v1/users', '%2e%2e/api/v1/users', '/admin/education-programmes', 'https://outside.test', '//outside.test', 'education-programmes/../settings', 'education\\settings', 'education-programmes#fragment']) {
    await assert.rejects(h.api.fetchLegacyAdminResponse(path), /valid admin page/);
  }
  assert.equal(h.calls.length, 0);
  const anonymous = load({ session: null });
  await assert.rejects(anonymous.api.fetchLegacyAdminResponse('education-programmes'), error => error instanceof anonymous.api.AdminSessionError);
  assert.equal(anonymous.calls.length, 0);
  for (const status of [401, 403]) {
    const denied = load({ fetcher: async url => url.endsWith('/auth/me') ? Response.json({ user: { id: 77 } }) : new Response('', { status }) });
    await assert.rejects(denied.api.fetchLegacyAdminResponse('education-programmes'), error => error instanceof (status === 401 ? denied.api.AdminServiceError : denied.api.AdminAccessError));
  }
});

test('a rejected server admin key is a service problem rather than an expired member session', async () => {
  const h = load({ fetcher: async url => url.endsWith('/auth/me') ? Response.json({ user: { id: 77 } }) : new Response('', { status: 401 }) });
  await assert.rejects(h.api.getAdminProfile(), error => {
    assert.equal(error instanceof h.api.AdminServiceError, true);
    assert.equal(error instanceof h.api.AdminSessionError, false);
    assert.match(error.message, /temporarily unavailable/);
    return true;
  });
});
