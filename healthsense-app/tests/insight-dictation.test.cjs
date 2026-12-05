// Exercise the real one-turn microphone hook with browser/SDK lifecycle doubles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function harness({ request, getMedia, nativeIOS = false, microphoneReady, microphoneUnavailable = false } = {}) {
  const states = [], effects = [], calls = [], streams = [], recognizers = [], events = [], results = [];
  const listeners = new Map(), timers = new Map();
  let nextTimer = 1, unmounted = false, updatesAfterUnmount = 0, mediaRequests = 0, sdkLoads = 0;
  const react = {
    useState(initial) {
      const index = states.length; states.push(initial);
      return [initial, next => {
        if (unmounted) updatesAfterUnmount++;
        states[index] = typeof next === 'function' ? next(states[index]) : next;
      }];
    },
    useRef: current => ({ current }), useCallback: fn => fn,
    useEffect: fn => effects.push(fn),
  };
  const document = {
    hidden: false,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); },
  };
  function newStream() {
    const stream = { stopped: false, stopCount: 0, getTracks: () => [{ stop() {
      stream.stopped = true; stream.stopCount++; events.push('microphone stopped');
    } }] };
    streams.push(stream);
    return stream;
  }
  const sdk = {
    SpeechConfig: { fromAuthorizationToken(token, region) {
      const config = { token, region, properties: {}, setProperty(key, value) { this.properties[key] = value; } };
      events.push({ config }); return config;
    } },
    PropertyId: { SpeechServiceConnection_InitialSilenceTimeoutMs: 'initial-silence' },
    ResultReason: { RecognizedSpeech: 1, NoMatch: 0 },
    AudioConfig: { fromStreamInput: stream => stream },
    SpeechRecognizer: class {
      constructor(config, stream) { this.config = config; this.stream = stream; this.closed = false; recognizers.push(this); }
      recognizeOnceAsync(success, failure) { this.success = success; this.failure = failure; }
      close() { this.closed = true; events.push('recognizer closed'); }
    },
  };
  const js = ts.transpileModule(fs.readFileSync(require.resolve('../src/lib/useInsightDictation.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const context = {
    exports: {}, AbortController, Error, Promise, Date,
    require(name) {
      if (name === 'react') return react;
      if (name === '@/lib/speechUsage') return { beginSpeechUsage: () => () => {} };
      if (name === '@capacitor/core') return { Capacitor: {
        isNativePlatform: () => nativeIOS, getPlatform: () => nativeIOS ? 'ios' : 'web',
      } };
      if (name === 'microsoft-cognitiveservices-speech-sdk') { sdkLoads++; return sdk; }
      throw new Error(`Unexpected dependency: ${name}`);
    },
    window: { __healthsenseNativeMicrophoneReady: microphoneReady }, document,
    navigator: { mediaDevices: microphoneUnavailable ? undefined : { getUserMedia: async options => {
      mediaRequests++; calls.push({ media: options });
      return getMedia ? getMedia(options) : newStream();
    } } },
    fetch: async (url, options) => {
      calls.push({ url, options });
      return request ? request(url, options) : { ok: true, json: async () => ({ token: 'MEMBER SPEECH TOKEN', region: 'uksouth', locale: 'en-GB' }) };
    },
    setTimeout: (fn, delay) => { const id = nextTimer++; timers.set(id, { fn, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  };
  vm.runInNewContext(js, context);
  const voice = context.exports.useInsightDictation('42', text => {
    assert.ok(streams.every(stream => stream.stopped), 'microphone is released before submitting a spoken message');
    results.push(text);
  });
  const cleanups = effects.map(effect => effect());
  return {
    voice, states, calls, streams, recognizers, results, timers, events, listeners, newStream,
    mediaRequests: () => mediaRequests, sdkLoads: () => sdkLoads, updatesAfterUnmount: () => updatesAfterUnmount,
    visibility(hidden) { document.hidden = hidden; listeners.get('visibilitychange')?.(); },
    recognize(text = 'How could I fit this into my day?', reason = 1, index = recognizers.length - 1) {
      recognizers[index].success({ reason, text });
    },
    cleanup() { if (!unmounted) { unmounted = true; cleanups.forEach(fn => fn?.()); } },
    flush: () => new Promise(setImmediate),
  };
}

test('mounting the voice card requests no credentials, microphone or recognition', () => {
  const h = harness();
  assert.deepEqual(h.calls, []);
  assert.equal(h.mediaRequests(), 0);
  assert.equal(h.sdkLoads(), 0);
  assert.equal(h.states[0], 'idle');
  assert.deepEqual(h.results, []);
  h.cleanup();
});

test('explicit Speak uses member voice-session credentials and submits one trimmed result after releasing the microphone', async () => {
  const h = harness();
  const running = h.voice.start();
  await h.flush();
  const session = h.calls.find(call => call.url);
  assert.equal(session.url, '/api/pillar-checkin');
  assert.equal(session.options.method, 'POST');
  assert.equal(session.options.cache, 'no-store');
  assert.deepEqual(JSON.parse(session.options.body), { userId: '42', action: 'voice-session' });
  assert.deepEqual(Object.keys(session.options.headers), ['Content-Type']);
  assert.equal(h.mediaRequests(), 1);
  assert.equal(h.recognizers[0].config.token, 'MEMBER SPEECH TOKEN');
  assert.equal(h.recognizers[0].config.region, 'uksouth');
  assert.equal(h.recognizers[0].config.speechRecognitionLanguage, 'en-GB');
  assert.equal(h.states[0], 'listening');
  h.recognizers[0].recognizing(null, { result: { text: 'How could I' } });
  assert.equal(h.states[1], 'How could I');
  h.recognize('  How could I begin today?  ');
  h.recognize('DUPLICATE LATE RESULT');
  await running;
  assert.deepEqual(h.results, ['How could I begin today?']);
  assert.equal(h.streams[0].stopped, true);
  assert.equal(h.recognizers[0].closed, true);
  assert.equal(session.options.signal.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(h.states, ['idle', '', null]);
  h.cleanup();
});

test('recognition result is bounded to a single thousand-character message', async () => {
  const h = harness();
  const running = h.voice.start(); await h.flush();
  h.recognize('x'.repeat(1100)); await running;
  assert.equal(h.results.length, 1);
  assert.equal(h.results[0].length, 1000);
  h.cleanup();
});

test('Stop during credential loading aborts the session and prevents late microphone access', async () => {
  let finish;
  const h = harness({ request: () => new Promise(resolve => { finish = resolve; }) });
  const running = h.voice.start(); await h.flush();
  h.voice.stop();
  assert.equal(h.calls[0].options.signal.aborted, true);
  finish({ ok: true, json: async () => ({ token: 'LATE TOKEN', region: 'uksouth', locale: 'en-GB' }) });
  await running;
  assert.equal(h.mediaRequests(), 0);
  assert.equal(h.sdkLoads(), 0);
  assert.deepEqual(h.results, []);
  assert.deepEqual(h.states, ['idle', '', null]);
  h.cleanup();
});

test('unmounting or backgrounding during credentials prevents late recording and results', async () => {
  for (const mode of ['unmount', 'background']) {
    let finish;
    const h = harness({ request: () => new Promise(resolve => { finish = resolve; }) });
    const running = h.voice.start(); await h.flush();
    if (mode === 'unmount') h.cleanup(); else h.visibility(true);
    finish({ ok: true, json: async () => ({ token: 'LATE TOKEN', region: 'uksouth', locale: 'en-GB' }) });
    await running;
    assert.equal(h.calls[0].options.signal.aborted, true);
    assert.equal(h.mediaRequests(), 0);
    assert.equal(h.recognizers.length, 0);
    assert.deepEqual(h.results, []);
    assert.equal(h.updatesAfterUnmount(), 0);
    h.cleanup();
  }
});

test('Stop and unmount while microphone permission is pending release the late stream without creating recognition', async () => {
  for (const mode of ['stop', 'unmount']) {
    let grant;
    const h = harness({ getMedia: () => new Promise(resolve => { grant = resolve; }) });
    const running = h.voice.start(); await h.flush();
    if (mode === 'unmount') h.cleanup(); else h.voice.stop();
    const lateStream = h.newStream(); grant(lateStream); await running;
    assert.equal(lateStream.stopped, true);
    assert.equal(h.recognizers.length, 0);
    assert.deepEqual(h.results, []);
    assert.equal(h.updatesAfterUnmount(), 0);
    h.cleanup();
  }
});

test('a microphone permission sheet may hide then return; staying in the background never starts recognition', async () => {
  for (const returnToApp of [true, false]) {
    let grant;
    const h = harness({ getMedia: () => new Promise(resolve => { grant = resolve; }) });
    const running = h.voice.start(); await h.flush();
    h.visibility(true);
    if (returnToApp) h.visibility(false);
    const stream = h.newStream(); grant(stream); await h.flush();
    if (returnToApp) {
      assert.equal(h.recognizers.length, 1);
      h.recognize('I am ready.'); await running;
      assert.deepEqual(h.results, ['I am ready.']);
    } else {
      await running;
      assert.equal(h.recognizers.length, 0);
      assert.deepEqual(h.results, []);
      assert.match(h.states[2], /background.*Tap Speak/);
    }
    assert.equal(stream.stopped, true);
    h.cleanup();
  }
});

test('Stop, background and unmount during listening close recognition and ignore late partial or final results', async () => {
  for (const mode of ['stop', 'background', 'unmount']) {
    const h = harness(); const running = h.voice.start(); await h.flush();
    const recognizer = h.recognizers[0];
    recognizer.recognizing(null, { result: { text: 'An unfinished question' } });
    if (mode === 'stop') h.voice.stop(); else if (mode === 'background') h.visibility(true); else h.cleanup();
    recognizer.recognizing(null, { result: { text: 'PRIVATE LATE PARTIAL' } });
    h.recognize('PRIVATE LATE FINAL'); await running;
    assert.equal(recognizer.closed, true);
    assert.ok(h.streams.every(stream => stream.stopped));
    assert.deepEqual(h.results, []);
    assert.equal(h.timers.size, 0);
    assert.equal(h.updatesAfterUnmount(), 0);
    assert.notEqual(h.states[1], 'PRIVATE LATE PARTIAL');
    if (mode !== 'unmount') assert.equal(h.states[0], 'idle');
    h.cleanup();
    assert.equal(h.listeners.size, 0);
  }
});

test('denied microphone access offers listening fallback without submitting a conversation message', async () => {
  const denial = new Error('PRIVATE DEVICE DETAIL'); denial.name = 'NotAllowedError';
  const h = harness({ getMedia: async () => { throw denial; } });
  await h.voice.start();
  assert.equal(h.states[0], 'idle');
  assert.match(h.states[2], /Microphone access was denied.*listen to your coach/);
  assert.doesNotMatch(h.states[2], /PRIVATE/);
  assert.equal(h.recognizers.length, 0);
  assert.deepEqual(h.results, []);
  assert.equal(h.calls[0].options.signal.aborted, true);
  h.cleanup();
});

test('unsupported browsers and older native iOS shells offer listening instead before requesting credentials', async () => {
  for (const options of [{ microphoneUnavailable: true }, { nativeIOS: true }, { nativeIOS: true, microphoneReady: false }]) {
    const h = harness(options); await h.voice.start();
    assert.match(h.states[2], /listen to your coach/);
    assert.equal(h.calls.length, 0);
    assert.equal(h.mediaRequests(), 0);
    assert.deepEqual(h.results, []);
    h.cleanup();
  }
});

test('unavailable credentials, silence, recognition failures and timeout release resources with a retry or listening option', async () => {
  const invalid = harness({ request: async () => ({ ok: false, json: async () => ({ detail: 'PRIVATE PROVIDER DETAIL' }) }) });
  await invalid.voice.start();
  assert.equal(invalid.mediaRequests(), 0);
  assert.match(invalid.states[2], /listen to your coach/);
  assert.doesNotMatch(invalid.states[2], /PRIVATE/);
  invalid.cleanup();
  for (const mode of ['silence', 'failure', 'timeout']) {
    const h = harness(); const running = h.voice.start(); await h.flush();
    if (mode === 'silence') h.recognize('', 0);
    else if (mode === 'failure') h.recognizers[0].failure('PRIVATE SDK DETAIL');
    else [...h.timers.values()][0].fn();
    await running;
    assert.equal(h.states[0], 'idle');
    assert.match(h.states[2], /listen to your coach/);
    assert.doesNotMatch(h.states[2], /PRIVATE/);
    assert.ok(h.streams.every(stream => stream.stopped));
    assert.equal(h.recognizers[0].closed, true);
    assert.equal(h.timers.size, 0);
    assert.deepEqual(h.results, []);
    h.cleanup();
  }
});
