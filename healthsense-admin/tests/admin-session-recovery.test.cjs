const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function load(file, mocks = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports, process, URLSearchParams, ...globals, require: name => name in mocks ? mocks[name] : require(name) });
  return exports;
}

class AdminSessionError extends Error {}
class AdminAccessError extends Error {}

test('the admin layout redirects expired sessions outside its catch and never renders protected children', async () => {
  const redirectError = new Error('NEXT_REDIRECT');
  let destination;
  const Layout = load('src/app/admin/layout.tsx', {
    '@/lib/api': { AdminSessionError, AdminAccessError, getAdminProfile: async () => { throw new AdminSessionError(); } },
    'next/navigation': { redirect: url => { destination = url; throw redirectError; } },
  }).default;
  await assert.rejects(Layout({ children: 'PRIVATE ADMIN DATA' }), error => error === redirectError);
  assert.equal(destination, '/login?reason=session-expired');
});

test('the layout permits verified admins, denies forbidden accounts, and retains sessions during outages', async () => {
  for (const failure of [null, 'forbidden', 'network']) {
    const Layout = load('src/app/admin/layout.tsx', {
      '@/lib/api': { AdminSessionError, AdminAccessError, getAdminProfile: async () => {
        if (failure) throw failure === 'forbidden' ? new AdminAccessError() : new Error('private backend data');
        return { user: { id: 77 } };
      } },
      'next/navigation': { redirect: () => assert.fail('A valid or temporarily unavailable session must not be logged out') },
    }).default;
    const html = renderToStaticMarkup(await Layout({ children: React.createElement('p', null, 'PRIVATE ADMIN DATA') }));
    if (!failure) assert.match(html, /PRIVATE ADMIN DATA/);
    else {
      assert.doesNotMatch(html, /PRIVATE ADMIN DATA|private backend data/);
      assert.match(html, failure === 'forbidden' ? /Admin access denied/ : /Your saved session has been kept/);
      assert.match(html, failure === 'forbidden' ? /Sign in with another account/ : /Try again/);
    }
  }
});

test('the expired-session login response deletes stale cookies while normal login keeps them', async () => {
  const cookies = [];
  const checked = load('src/middleware.ts', { 'next/server': { NextResponse: {
    next: () => ({ cookies: { set: (name, value, options) => cookies.push({ name, value, options }) } }),
  } } }).middleware;
  for (const reason of ['', '?reason=session-expired']) {
    cookies.length = 0;
    await checked({ nextUrl: new URL(`https://admin.test/login${reason}`) });
    assert.equal(cookies.length, reason ? 2 : 0);
    for (const cookie of cookies) {
      assert.ok(['hs_session', 'hs_user_id'].includes(cookie.name));
      assert.equal(cookie.value, ''); assert.equal(cookie.options.maxAge, 0); assert.equal(cookie.options.path, '/');
    }
  }
});

test('the admin error boundary offers reset and safe navigation without exposing server errors', () => {
  let resets = 0;
  const Boundary = load('src/app/admin/error.tsx').default;
  const tree = Boundary({ error: Object.assign(new Error('PRIVATE SERVER CREDENTIALS'), { digest: 'PRIVATE DIGEST' }), reset: () => { resets++; } });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /Admin page could not be loaded/);
  assert.match(html, /Your saved session has been kept/);
  assert.match(html, /href="\/admin"/); assert.match(html, /href="\/login"/);
  assert.doesNotMatch(html, /PRIVATE|CREDENTIALS|DIGEST/);
  function button(node) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) return node.map(button).find(Boolean);
    return node.type === 'button' ? node : button(node.props?.children);
  }
  button(tree).props.onClick();
  assert.equal(resets, 1);
});

test('expired login clears saved credentials and pending setup without attempting to restore the rejected session', () => {
  const local = new Map([['hs_session_local', 'rejected-test-session'], ['hs_user_id_local', '77']]);
  const pending = new Map([['hs_admin_login_otp_id', '123'], ['hs_admin_login_phone', 'test-phone'], ['hs_admin_setup_user_id', '77']]);
  const store = map => ({ getItem: key => map.get(key), removeItem: key => map.delete(key) });
  const replaced = [];
  const globals = { window: { location: { pathname: '/login', search: '?reason=session-expired' }, history: { replaceState: (_state, _title, path) => replaced.push(path) }, localStorage: store(local), sessionStorage: store(pending) },
    document: { cookie: '' }, fetch: () => assert.fail('An expired session cannot be restored') };
  const recovery = load('src/lib/adminSessionRecovery.ts', {}, globals);
  const effects = [], states = [];
  const mocks = { '@/lib/adminSessionRecovery': recovery, '@/lib/authErrors': { friendlyAuthError: String },
    react: { useEffect: effect => effects.push(effect), useState: initial => [initial, value => states.push(value)] } };
  load('src/components/SessionBootstrap.tsx', mocks, globals).default();
  load('src/app/login/page.tsx', mocks, globals).default();
  effects.forEach(effect => effect());
  assert.equal(local.size, 0); assert.equal(pending.size, 0);
  assert.ok(states.includes('Your session expired. Please sign in again.'));
  assert.deepEqual(replaced, ['/login'], 'A refresh during new password setup must not clear the newly verified session');
});

function passwordRoute(fetcher) {
  const calls = [];
  const route = load('src/app/api/users/[userId]/preferences/route.ts', {
    'next/server': { NextResponse: { json: (body, options) => Response.json(body, options) } },
  }, { process: { env: { API_BASE_URL: 'https://api.test', ADMIN_API_TOKEN: 'configured-test-admin', ADMIN_USER_ID: '999' } },
    fetch: async (url, options) => { calls.push({ url, options }); return fetcher(url, options); } });
  return { post: (session, userId = '77') => route.POST(new Request('https://admin.test/api/users/77/preferences', {
    method: 'POST', headers: { 'Content-Type': 'application/json', cookie: session ? `hs_session=${session};hs_user_id=999` : 'hs_user_id=999' },
    body: JSON.stringify({ password: 'dummy-test-value', userId: 999 }),
  }), { params: Promise.resolve({ userId }) }), calls };
}

test('password setup requires a verified matching member session and never falls back to configured admin credentials', async () => {
  const anonymous = passwordRoute(() => assert.fail('No request allowed'));
  assert.equal((await anonymous.post(null)).status, 401); assert.equal(anonymous.calls.length, 0);
  for (const failure of ['expired', 'forbidden', 'different-member', 'network', 'unavailable', 'malformed']) {
    const h = passwordRoute(async () => {
      if (failure === 'network') throw new Error('private network details');
      if (failure === 'malformed') return new Response('invalid JSON');
      return failure === 'different-member' ? Response.json({ user: { id: 12 } })
        : new Response('private backend details', { status: failure === 'expired' ? 401 : failure === 'forbidden' ? 403 : 503 });
    });
    const response = await h.post('test-session');
    assert.equal(response.status, failure === 'expired' ? 401 : ['forbidden', 'different-member'].includes(failure) ? 403 : 503);
    assert.equal(h.calls.length, 1, 'Failure must stop before changing any password');
    assert.doesNotMatch(await response.text(), /private|dummy-test-value|NEXT_REDIRECT/);
  }
});

test('verified password setup forwards only the member session and returns JSON rather than page redirects', async () => {
  const h = passwordRoute(async (url, options) => {
    assert.equal(options.headers['X-Session-Token'], 'test-session');
    assert.equal(options.headers['X-Admin-Token'], undefined); assert.equal(options.headers['X-Admin-User-Id'], undefined);
    if (url.endsWith('/auth/me')) return Response.json({ user: { id: 77 } });
    assert.equal(url, 'https://api.test/api/v1/users/77/preferences'); assert.equal(options.method, 'POST');
    assert.deepEqual(Object.keys(JSON.parse(options.body)), ['password']);
    return Response.json({ ok: true });
  });
  const response = await h.post('test-session');
  assert.equal(response.status, 200); assert.equal(h.calls.length, 2); assert.deepEqual(await response.json(), { ok: true });
});
