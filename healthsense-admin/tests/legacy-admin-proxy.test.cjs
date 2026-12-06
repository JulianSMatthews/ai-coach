const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const routePath = 'src/app/api/legacy-admin/[...path]/route.ts';
const configured = { API_BASE_URL: 'https://backend.test', ADMIN_API_TOKEN: 'server-only-token', ADMIN_USER_ID: '999' };
function load(path, requireMock, globals = {}) {
  const exports = {};
  const code = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  vm.runInNewContext(code, { exports, URL, URLSearchParams, Headers, Request, Response, AbortSignal,
    ...globals, require: requireMock });
  return exports;
}
function harness({ session = 'verified-session', env = configured, authStatus = 200, backend } = {}) {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/v1/auth/me')) {
      return authStatus === 200 ? Response.json({ user: { id: 77 } }) : new Response('', { status: authStatus });
    }
    return backend ? backend(url, options) : new Response('<h1>Editor</h1>', { headers: { 'Content-Type': 'text/html' } });
  };
  const api = load('src/lib/api.ts', name => {
    if (name === 'react') return { cache: fn => fn };
    assert.equal(name, 'next/headers');
    return { cookies: async () => ({ get: key => key === 'hs_session' && session ? { value: session } : undefined }),
      headers: async () => new Headers() };
  }, { process: { env }, fetch });
  const route = load(routePath, name => { assert.equal(name, '@/lib/api'); return api; }, { process: { env } });
  const request = (method = 'GET', path = ['education-programmes'], options = {}) => {
    const { search = '', headers = {}, body } = options;
    const req = new Request(`https://admin.test/api/legacy-admin/${path.join('/')}${search}`, { method, headers, ...(body !== undefined ? { body } : {}) });
    return route[method](req, { params: Promise.resolve({ path }) });
  };
  return { api, route, calls, request };
}

test('legacy bridge requires an actual session and server token before any upstream request', async () => {
  for (const options of [{ session: null }, { session: ' ' }, { env: { API_BASE_URL: 'https://backend.test' } }]) {
    const h = harness(options);
    const result = await h.request();
    assert.ok([401, 503].includes(result.status));
    assert.equal(h.calls.length, 0);
    assert.match(result.headers.get('cache-control'), /private.*no-store/);
    assert.doesNotMatch(await result.text(), /server-only|999|backend\.test/);
  }
});

test('rejected sessions and ordinary or club members cannot access the catalogue', async () => {
  const expired = harness({ authStatus: 401 });
  assert.equal((await expired.request()).status, 401);
  assert.equal(expired.calls.length, 1);
  const denied = harness({ backend: async () => new Response('Global admin access required', { status: 403 }) });
  const result = await denied.request();
  assert.equal(result.status, 403);
  assert.match(await result.text(), /Global admin/);
  assert.equal(denied.calls.length, 2);
});

test('bridge uses verified member identity and never forwards browser credentials', async () => {
  const h = harness({ backend: async (url, options) => {
    assert.equal(url, 'https://backend.test/admin/education-programmes/edit?id=12');
    assert.equal(options.headers.get('X-Admin-Token'), 'server-only-token');
    assert.equal(options.headers.get('X-Admin-User-Id'), '77');
    assert.equal(options.headers.get('X-Session-Token'), null);
    assert.equal(options.headers.get('Cookie'), null);
    assert.equal(options.headers.get('Authorization'), null);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'manual');
    return new Response('editor', { headers: { 'Content-Type': 'text/html', 'Set-Cookie': 'upstream-secret=never-forward', 'X-Admin-Token': 'never-forward' } });
  } });
  const result = await h.request('GET', ['education-programmes', 'edit'], { search: '?id=12', headers: {
    'X-Admin-Token': 'forged', 'X-Admin-User-Id': '999', 'Authorization': 'Bearer forged', 'Cookie': 'hs_session=forged',
  } });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('Set-Cookie'), null);
  assert.equal(result.headers.get('X-Admin-Token'), null);
  assert.equal(h.calls[0].options.headers['X-Session-Token'], 'verified-session');
  assert.doesNotMatch(await result.text(), /secret|token|forged|999/);
});

test('legacy catalogue HTML navigation, forms, inline fetches and media are rewritten', async () => {
  const h = harness({ backend: async () => new Response(`
    <nav class='admin-menu'><a href='/admin/runs'>Sensitive diagnostics</a><a href='/admin/prompt-templates/test'>Paid GET</a></nav>
    <a href='/admin/education-programmes/edit?id=2'>Edit</a>
    <form action="/admin/education-programmes/save" method="post"></form>
    <script>fetch('/admin/education-programmes/day/llm-generate', {method:'POST'});
    fetch(\`/admin/education-programmes/lesson-variants/\${id}/avatar/\${mode}\`, {method:'POST'});</script>
    <video src='/reports/content/education/lesson.mp4'></video>`, { headers: {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '9999', 'Content-Encoding': 'gzip',
    } }) });
  const result = await h.request();
  const html = await result.text();
  assert.match(html, /href='\/admin\/education' target='_top'/);
  assert.match(html, /href='\/api\/legacy-admin\/education-programmes\/edit\?id=2'/);
  assert.match(html, /action="\/api\/legacy-admin\/education-programmes\/save"/);
  assert.match(html, /fetch\('\/api\/legacy-admin\/education-programmes\/day\/llm-generate'/);
  assert.match(html, /fetch\(`\/api\/legacy-admin\/education-programmes\/lesson-variants\/\$\{id\}\/avatar\/\$\{mode\}`/);
  assert.match(html, /https:\/\/backend.test\/reports\/content\/education\/lesson.mp4/);
  assert.doesNotMatch(html, /Sensitive diagnostics|Paid GET|\/admin\/runs|\/admin\/prompt-templates/);
  assert.equal(result.headers.get('Content-Length'), null);
  assert.equal(result.headers.get('Content-Encoding'), null);
  assert.equal(result.headers.get('Referrer-Policy'), 'same-origin', 'HTML form submissions must retain a verifiable Origin');
  assert.equal(result.headers.get('Content-Type'), 'text/html; charset=utf-8');
});

test('only explicitly supported Education paths are bridged; traversal and paid GETs never fetch', async () => {
  for (const path of [
    ['prompt-templates', 'test'], ['reports', 'prompt-audit'], ['runs'], ['education-programmes', 'delete'],
    ['education-programmes', '..', 'users'], ['education-programmes', '%2e%2e'],
    ['education-programmes', '%252e%252e'], ['education-programmes/edit'],
    ['education-programmes', '\\users'], ['https:', 'evil.test'], ['education-programmes', 'edit?outside=1'],
  ]) {
    const h = harness();
    assert.equal((await h.request('GET', path)).status, 404, JSON.stringify(path));
    assert.equal(h.calls.length, 0);
  }
});

test('POST requires a same-origin browser submission before verification or upstream mutation', async () => {
  for (const headers of [{}, { Origin: 'https://evil.test' }, { Origin: 'null' },
    { Origin: 'https://admin.test', 'Sec-Fetch-Site': 'cross-site' }]) {
    const h = harness();
    assert.equal((await h.request('POST', ['education-programmes', 'save'], { headers, body: 'id=1' })).status, 403);
    assert.equal(h.calls.length, 0);
  }
});

test('POST checks browser-facing Host behind Next/Render rather than an internal request URL', async () => {
  for (const [host, origin, protocol] of [
    ['public-admin.test', 'https://public-admin.test', 'https'],
    ['127.0.0.1:3210', 'http://127.0.0.1:3210', 'http'],
  ]) {
    const h = harness({ session: null });
    const request = new Request('http://localhost:3210/api/legacy-admin/education-programmes/save', {
      method: 'POST', headers: { Host: host, Origin: origin, 'X-Forwarded-Proto': protocol }, body: 'id=12',
    });
    const result = await h.route.POST(request, { params: Promise.resolve({ path: ['education-programmes', 'save'] }) });
    assert.equal(result.status, 401, 'Matched browser origin passes CSRF and reaches the session check');
    assert.equal(h.calls.length, 0, 'An anonymous POST never reaches the backend mutation');
  }
  for (const headers of [
    { Host: 'public-admin.test', Origin: 'https://evil.test', 'X-Forwarded-Host': 'evil.test', 'X-Forwarded-Proto': 'https' },
    { Host: 'public-admin.test', Origin: 'https://public-admin.test', 'X-Forwarded-Proto': 'http' },
    { Host: 'public-admin.test', Origin: 'https://public-admin.test', 'X-Forwarded-Proto': 'https', 'Sec-Fetch-Site': 'cross-site' },
    { Host: 'localhost:3210', Origin: 'https://evil.test', 'X-Forwarded-Host': 'evil.test', 'X-Forwarded-Proto': 'https' },
  ]) {
    const h = harness({ session: null });
    const request = new Request('http://localhost:3210/api/legacy-admin/education-programmes/save', { method: 'POST', headers, body: 'id=12' });
    const result = await h.route.POST(request, { params: Promise.resolve({ path: ['education-programmes', 'save'] }) });
    assert.equal(result.status, 403);
    assert.equal(h.calls.length, 0);
  }
});

test('forwarded Host fallback requires an explicitly trusted public origin and a loopback Host', async () => {
  const env = { ...configured, RENDER_EXTERNAL_URL: 'https://public-admin.test' };
  const h = harness({ session: null, env });
  const request = new Request('http://localhost:3210/api/legacy-admin/education-programmes/save', { method: 'POST', headers: {
    Host: 'localhost:3210', Origin: 'https://public-admin.test', 'X-Forwarded-Host': 'public-admin.test', 'X-Forwarded-Proto': 'https',
  }, body: 'id=12' });
  const result = await h.route.POST(request, { params: Promise.resolve({ path: ['education-programmes', 'save'] }) });
  assert.equal(result.status, 401);
  assert.equal(h.calls.length, 0);
});

test('same-origin form and JSON POST bodies preserve encoding and redirects stay inside bridge', async () => {
  for (const [contentType, body, path] of [
    ['application/x-www-form-urlencoded', 'id=12&name=Sleep%20%26%20recovery', ['education-programmes', 'save']],
    ['application/json', '{"programme_id":12,"text":"literal & value"}', ['education-programmes', 'programme', 'llm-regenerate']],
    ['multipart/form-data; boundary=test-boundary', '--test-boundary\r\nname: value\r\n--test-boundary--', ['education-programmes', 'save']],
  ]) {
    const h = harness({ backend: async (_url, options) => {
      assert.equal(options.method, 'POST');
      assert.equal(options.headers.get('Content-Type'), contentType);
      assert.equal(new TextDecoder().decode(options.body), body);
      return new Response(null, { status: 303, headers: { Location: '/admin/education-programmes/edit?id=12', 'Set-Cookie': 'secret=removed' } });
    } });
    const result = await h.request('POST', path, { headers: { Origin: 'https://admin.test', 'Content-Type': contentType }, body });
    assert.equal(result.status, 303);
    assert.equal(result.headers.get('Location'), '/api/legacy-admin/education-programmes/edit?id=12');
    assert.equal(result.headers.get('Set-Cookie'), null);
  }
});

test('relative redirects resolve safely while absolute, external and traversal redirects are denied', async () => {
  for (const location of ['https://evil.test/steal', 'https://backend.test/admin/education-programmes', '//evil.test/',
    '/admin/../users', '/admin/education-programmes/%2e%2e/edit', '/admin/education-programmes/%252e%252e/edit',
    '/admin/education-programmes\\edit', '/admin/prompt-templates/test?run_llm=true']) {
    const h = harness({ backend: async () => new Response(null, { status: 303, headers: { Location: location } }) });
    const result = await h.request();
    assert.equal(result.status, 502, location);
    assert.equal(result.headers.get('Location'), null);
    assert.equal(h.calls.length, 2, 'The upstream redirect is never followed');
  }
  const h = harness({ backend: async () => new Response(null, { status: 303, headers: { Location: 'edit?id=12' } }) });
  const result = await h.request('POST', ['education-programmes', 'save'], { headers: { Origin: 'https://admin.test' }, body: 'id=12' });
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('Location'), '/api/legacy-admin/education-programmes/edit?id=12');
});

test('JSON route URL fields and binary content retain their required response types', async () => {
  const json = harness({ backend: async () => Response.json({ next: '/admin/education-programmes/edit?id=2', avatar: { url: '/reports/content/education/lesson.mp4' } }) });
  assert.deepEqual(await (await json.request()).json(), {
    next: '/api/legacy-admin/education-programmes/edit?id=2', avatar: { url: 'https://backend.test/reports/content/education/lesson.mp4' },
  });
  const binary = harness({ backend: async () => new Response(new Uint8Array([0, 255, 10, 2]), { headers: { 'Content-Type': 'application/octet-stream' } }) });
  const result = await binary.request();
  assert.deepEqual([...new Uint8Array(await result.arrayBuffer())], [0, 255, 10, 2]);
  assert.equal(result.headers.get('Content-Type'), 'application/octet-stream');
});

test('native education entry embeds the same-origin bridge and explains global-admin denial', async () => {
  let calls = 0;
  class AdminAccessError extends Error {}
  class AdminSessionError extends Error {}
  const loadPage = denied => load('src/app/admin/education/page.tsx', name => {
    if (name === '@/components/AdminNav') return { default: () => React.createElement('nav', null, 'Admin') };
    if (name === '@/lib/api') return { AdminAccessError, AdminSessionError, fetchLegacyAdminResponse: async path => {
      calls++; assert.equal(path, 'education-programmes');
      if (denied) throw new AdminAccessError();
      return new Response('editor');
    } };
    return require(name);
  }).default;
  const good = renderToStaticMarkup(await loadPage(false)());
  assert.match(good, /src="\/api\/legacy-admin\/education-programmes"/);
  assert.match(good, /href="\/api\/legacy-admin\/education-programmes\/edit"/);
  assert.doesNotMatch(good, /backend\.test|ADMIN_API_TOKEN|API_BASE_URL/);
  const denied = renderToStaticMarkup(await loadPage(true)());
  assert.match(denied, /global admin account is required/);
  assert.doesNotMatch(denied, /<iframe/);
  assert.equal(calls, 2);
});
