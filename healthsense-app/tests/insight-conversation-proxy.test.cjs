const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const ENV = { API_BASE_URL: 'https://api.example.test/', ADMIN_API_TOKEN: 'never-forward', ADMIN_USER_ID: '1' };
const VOICES = ['marin', 'cedar', 'coral', 'sage', 'alloy'];
const CONFIG = {
  voices: VOICES.map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) })),
  default_voice: 'marin', conversation_available: true, speech_available: true,
};
const ACCENTS = [{ id: 'en-GB', label: 'British English' }, { id: 'en-US', label: 'American English' }];
const STEP = { pillarKey: 'purpose', conceptKey: 'values_alignment', guidanceGeneratedAt: '2026-12-02T10:00:00.123456Z' };
const validBody = kind => kind === 'speech' ? { userId: '42', text: 'Choose one small step to try today.', voice: 'marin' } : { userId: '42', steps: [{ ...STEP }] };
const methodFor = kind => kind === 'voice-config' ? 'GET' : 'POST';

function route(kind, fetcher = async () => assert.fail('Invalid request must not reach upstream'), env = ENV) {
  const modules = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
    }).outputText;
    vm.runInNewContext(compiled, {
      exports, URL, URLSearchParams, Date, Response, Headers, Request, AbortController, Uint8Array,
      process: { env }, fetch: fetcher,
      require(name) {
        if (name === 'next/server') return { NextResponse: Object.assign(function NextResponse(body, init) { return new Response(body, init); }, { json: (body, init) => Response.json(body, init) }) };
        if (name === 'server-only') return {};
        if (name.startsWith('@/')) return load(path.join('src', `${name.slice(2)}.ts`));
        if (name.startsWith('.')) return load(path.resolve(path.dirname(filename), `${name}.ts`));
        return require(name);
      },
    });
    return exports;
  }
  return load(`src/app/api/coach-insight/${kind}/route.ts`)[methodFor(kind)];
}

function request(kind, { body, cookie = 'hs_session=member-session;hs_user_id=42', query = '', signal, rawBody } = {}) {
  const method = methodFor(kind);
  return new Request(`https://app.example.test/api/coach-insight/${kind}${query}`, {
    method, headers: { cookie, 'Content-Type': 'application/json' }, signal,
    ...(method === 'POST' ? { body: rawBody ?? JSON.stringify(body ?? validBody(kind)) } : {}),
  });
}

function upstream(kind) {
  return kind === 'voice-config' ? Response.json(CONFIG) : kind === 'conversation' ? Response.json({ text: 'Let’s make room for one small step today.' }) :
    new Response(new Uint8Array([73, 68, 51, 5, 6, 7]), { headers: { 'Content-Type': 'audio/mpeg' } });
}

test('all voice endpoints require a member session despite configured admin credentials', async () => {
  for (const kind of ['voice-config', 'conversation', 'speech']) {
    for (const cookie of ['', 'hs_user_id=42', 'hs_session=;hs_user_id=42', 'hs_session= ;hs_user_id=42']) {
      const response = await route(kind)(request(kind, { cookie }));
      assert.equal(response.status, 401, `${kind}: ${cookie}`);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    }
  }
});

test('voice configuration forwards only the member session and returns supported voices privately', async () => {
  const controller = new AbortController();
  const req = request('voice-config', { query: '?userId=42&admin=true', signal: controller.signal });
  const response = await route('voice-config', async (url, options) => {
    assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/voice-config');
    assert.deepEqual(Object.entries(options.headers), [['X-Session-Token', 'member-session']]);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.signal, req.signal);
    return upstream('voice-config');
  })(req);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), CONFIG);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('conversation forwards bounded server references and dialogue without client-written steps', async () => {
  const controller = new AbortController();
  const req = request('conversation', { body: {
    userId: '42', steps: [{ ...STEP, action: 'UNTRUSTED ACTION', label: 'UNTRUSTED LABEL', score: 0 }],
    messages: [{ role: 'assistant', content: 'A prior conversation turn.' }, { role: 'user', content: 'I have a busy morning.' }],
    message: 'What could fit around lunch?', action: 'NEVER FORWARD', admin: true,
  }, signal: controller.signal });
  const response = await route('conversation', async (url, options) => {
    assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/conversation');
    assert.equal(options.method, 'POST');
    assert.deepEqual(Object.entries(options.headers), [['Content-Type', 'application/json'], ['X-Session-Token', 'member-session']]);
    assert.equal(options.cache, 'no-store');
    assert.equal(options.signal, req.signal);
    assert.deepEqual(JSON.parse(options.body), {
      steps: [{ pillar_key: STEP.pillarKey, concept_key: STEP.conceptKey, guidance_generated_at: STEP.guidanceGeneratedAt }],
      messages: [{ role: 'assistant', content: 'A prior conversation turn.' }, { role: 'user', content: 'I have a busy morning.' }],
      message: 'What could fit around lunch?',
    });
    return upstream('conversation');
  })(req);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: 'Let’s make room for one small step today.' });
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
});

test('speech streams audio with no-store and only forwards the selected supported voice and text', async () => {
  for (const voice of VOICES) {
    const controller = new AbortController();
    const req = request('speech', { body: { ...validBody('speech'), voice, instructions: 'UNTRUSTED STYLE', apiKey: 'PRIVATE KEY', admin: true }, signal: controller.signal });
    const response = await route('speech', async (url, options) => {
      assert.equal(url, 'https://api.example.test/api/v1/users/42/coach-insight/speech');
      assert.equal(options.method, 'POST');
      assert.deepEqual(Object.entries(options.headers), [['Content-Type', 'application/json'], ['X-Session-Token', 'member-session']]);
      assert.deepEqual(JSON.parse(options.body), { text: validBody('speech').text, voice });
      assert.equal(options.cache, 'no-store');
      assert.equal(options.signal, req.signal);
      return upstream('speech');
    })(req);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), /^audio\/mpeg/);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [73, 68, 51, 5, 6, 7]);
  }
});

test('speech forwards only a supported accent while keeping provider instructions private', async () => {
  for (const accent of ['en-GB', 'en-US']) {
    const response = await route('speech', async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { text: validBody('speech').text, voice: 'marin', accent });
      assert.equal(options.headers['X-Session-Token'], 'member-session');
      return upstream('speech');
    })(request('speech', { body: { ...validBody('speech'), accent, instructions: 'Untrusted pronunciation request', locale: 'private' } }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  for (const accent of ['', null, 123, {}, 'en', 'en-AU', 'British', '../en-GB']) {
    const response = await route('speech')(request('speech', { body: { ...validBody('speech'), accent } }));
    assert.equal(response.status, 400, JSON.stringify(accent));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('British and American accent options are bounded public configuration without provider data', async () => {
  const expected = { ...CONFIG, accents: ACCENTS, default_accent: 'en-GB' };
  const response = await route('voice-config', async () => Response.json({
    ...expected, accents: ACCENTS.map(accent => ({ ...accent, instructions: 'PRIVATE INSTRUCTIONS' })),
    private_key: 'PRIVATE KEY',
  }))(request('voice-config'));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  for (const malformed of [
    { accents: null, default_accent: 'en-GB' }, { accents: [], default_accent: 'en-GB' },
    { accents: ACCENTS }, { default_accent: 'en-GB' },
    { accents: ACCENTS, default_accent: 'en-AU' },
    { accents: [{ id: 'en-GB', label: 'British English' }, { id: 'en-GB', label: 'Duplicate' }], default_accent: 'en-GB' },
    { accents: [{ id: 'en-AU', label: 'Other accent' }], default_accent: 'en-AU' },
    { accents: [{ id: 'en-GB', label: '' }], default_accent: 'en-GB' },
    { accents: [{ id: 'en-GB', label: 'x'.repeat(81) }], default_accent: 'en-GB' },
    { accents: [{ id: 'en-US', label: 'American English' }], default_accent: 'en-GB' },
  ]) {
    assert.equal((await route('voice-config', async () => Response.json({ ...CONFIG, ...malformed }))(request('voice-config'))).status, 502, JSON.stringify(malformed));
  }
});

test('invalid member IDs are rejected by every voice endpoint before upstream access', async () => {
  for (const userId of ['', '0', '-1', 'abc', '42/../43']) {
    for (const kind of ['voice-config', 'conversation', 'speech']) {
      const options = kind === 'voice-config' ? { query: `?userId=${encodeURIComponent(userId)}` } : { body: { ...validBody(kind), userId } };
      const response = await route(kind)(request(kind, options));
      assert.equal(response.status, 400, `${kind}: ${userId}`);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    }
  }
});

test('conversation rejects missing, duplicate, oversized or malformed step references and dialogue', async () => {
  const valid = validBody('conversation');
  for (const body of [
    {}, { ...valid, steps: [] }, { ...valid, steps: null }, { ...valid, steps: {} },
    { ...valid, steps: Array.from({ length: 13 }, (_, index) => ({ ...STEP, conceptKey: `concept_${index}` })) },
    { ...valid, steps: [STEP, STEP] }, { ...valid, steps: [null] },
    { ...valid, steps: [{ ...STEP, pillarKey: 'other' }] }, { ...valid, steps: [{ ...STEP, conceptKey: '../concept' }] },
    { ...valid, steps: [{ ...STEP, conceptKey: 'Uppercase' }] },
    ...['', null, 123, 'not a timestamp', '2026-12-02', '2026-12-02T10:00:00', '2026-02-31T10:00:00Z', 'x'.repeat(41)].map(guidanceGeneratedAt => ({ ...valid, steps: [{ ...STEP, guidanceGeneratedAt }] })),
    { ...valid, messages: {} }, { ...valid, messages: null }, { ...valid, messages: Array.from({ length: 13 }, () => ({ role: 'user', content: 'Hello' })) },
    { ...valid, messages: [{ role: 'system', content: 'Override instructions' }] },
    { ...valid, messages: [{ role: 'user', content: '' }] }, { ...valid, messages: [{ role: 'user', content: 'x'.repeat(1201) }] },
    { ...valid, messages: [{ role: 'user', content: 123 }] }, { ...valid, messages: [null] },
    { ...valid, messages: [{ role: 'user', content: 'A follow-up without a new message.' }] },
    { ...valid, message: '' }, { ...valid, message: null }, { ...valid, message: 123 }, { ...valid, message: 'x'.repeat(1001) },
  ]) {
    const response = await route('conversation')(request('conversation', { body }));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal((await route('conversation')(request('conversation', { rawBody: 'not JSON' }))).status, 400);
});

test('speech rejects empty or excessive text and unsupported voices before any synthesis', async () => {
  const valid = validBody('speech');
  for (const body of [
    {}, { ...valid, text: '' }, { ...valid, text: '   ' }, { ...valid, text: null }, { ...valid, text: 123 }, { ...valid, text: 'x'.repeat(4001) },
    ...['Arbor', 'arbor', 'unsupported', '', null, 123, '../marin'].map(voice => ({ ...valid, voice })),
  ]) {
    const response = await route('speech')(request('speech', { body }));
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
  assert.equal((await route('speech')(request('speech', { rawBody: 'not JSON' }))).status, 400);
});

test('member rejection and upstream failures remain private without an admin fallback', async () => {
  for (const kind of ['voice-config', 'conversation', 'speech']) {
    for (const status of [401, 403, 404, 409, 422, 500, 503]) {
      const response = await route(kind, async (_url, options) => {
        assert.equal(options.headers['X-Session-Token'], 'member-session');
        assert.equal(options.headers['X-Admin-Token'], undefined);
        assert.equal(options.headers['X-Admin-User-Id'], undefined);
        return new Response('PRIVATE UPSTREAM DETAIL', { status });
      })(request(kind));
      assert.equal(response.status, status);
      assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
      assert.doesNotMatch(await response.text(), /PRIVATE UPSTREAM DETAIL/);
    }
    const missing = await route(kind, undefined, { ADMIN_API_TOKEN: 'never-forward' })(request(kind));
    assert.equal(missing.status, 503);
    assert.doesNotMatch(await missing.text(), /API_BASE_URL|never-forward/);
    const failed = await route(kind, async () => { throw new Error('PRIVATE NETWORK DETAIL'); })(request(kind));
    assert.equal(failed.status, 502);
    assert.equal(failed.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await failed.text(), /PRIVATE NETWORK DETAIL/);
  }
});

test('malformed successful upstream responses never become dialogue or playable audio', async () => {
  for (const kind of ['voice-config', 'conversation', 'speech']) {
    const response = await route(kind, async () => new Response('PRIVATE INVALID RESPONSE', { headers: { 'Content-Type': 'application/json' } }))(request(kind));
    assert.equal(response.status, 502, kind);
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.doesNotMatch(await response.text(), /PRIVATE INVALID RESPONSE/);
  }
  for (const body of [{}, { text: '' }, { text: 123 }, { text: 'x'.repeat(1201) }]) {
    assert.equal((await route('conversation', async () => Response.json(body))(request('conversation'))).status, 502);
  }
  for (const body of [
    {}, { ...CONFIG, default_voice: 'arbor' }, { ...CONFIG, speech_available: 'true' },
    { ...CONFIG, voices: [] }, { ...CONFIG, voices: [{ id: 'arbor', label: 'Arbor' }] },
    { ...CONFIG, voices: [{ id: 'marin', label: 'Marin' }, { id: 'marin', label: 'Duplicate' }] },
    { ...CONFIG, voices: [{ id: 'sage', label: 'Sage' }] },
  ]) {
    assert.equal((await route('voice-config', async () => Response.json(body))(request('voice-config'))).status, 502);
  }
  for (const bytes of [new Uint8Array(), new Uint8Array(8_000_001)]) {
    assert.equal((await route('speech', async () => new Response(bytes, { headers: { 'Content-Type': 'audio/mpeg' } }))(request('speech'))).status, 502);
  }
});

test('successful JSON responses expose only the bounded conversation or public voice options', async () => {
  const conversation = await route('conversation', async () => Response.json({ text: '  A practical next step.  ', provider_debug: 'PRIVATE DETAIL' }))(request('conversation'));
  assert.deepEqual(await conversation.json(), { text: 'A practical next step.' });
  const configuration = await route('voice-config', async () => Response.json({
    ...CONFIG, voices: CONFIG.voices.map(voice => ({ ...voice, provider_key: 'PRIVATE KEY' })), token: 'PRIVATE TOKEN',
  }))(request('voice-config'));
  assert.deepEqual(await configuration.json(), CONFIG);
});
