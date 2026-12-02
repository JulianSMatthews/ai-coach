const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const STEP = { pillarKey: 'purpose', conceptKey: 'values_alignment', guidanceGeneratedAt: '2026-12-02T10:00:00Z', label: 'Values' };
const SUMMARY = 'You have a few small steps to choose from. Start with one that fits your day, and give yourself room to practise.';
const CONFIG = { voices: [{ id: 'marin', label: 'Marin' }, { id: 'sage', label: 'Sage' }], default_voice: 'marin', conversation_available: true, speech_available: true };

function harness({ fetcher, props = {}, blockedAudio = false, storage = new Map(), strictGesture = false, primeAudio = false } = {}) {
  const instances = new Map(), modules = new Map(), hosts = new Map(), calls = [], audio = [], created = [], revoked = [], renders = [], events = new Map();
  let active, effects = [], dirty = true, tree, unmounted = false, updatesAfterUnmount = 0, closed = 0;
  let currentProps = { userId: '42', steps: [{ ...STEP }], onClose() { closed++; }, ...props };
  let gesture = false;
  const audioSession = { type: 'auto' };
  const previousFocus = { focused: 0, focus() { this.focused++; } };
  const document = {
    activeElement: previousFocus, body: { style: { overflow: '' } }, hidden: false, visibilityState: 'visible',
    addEventListener(name, fn) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(fn); },
    removeEventListener(name, fn) { events.get(name)?.delete(fn); },
  };
  const localStorage = {
    getItem: key => storage.has(String(key)) ? storage.get(String(key)) : null,
    setItem: (key, value) => storage.set(String(key), String(value)),
    removeItem: key => storage.delete(String(key)),
  };
  const dictation = { starts: 0, stops: 0, callback: null, status: 'idle', active: false, transcript: '', error: null };
  const dictationHook = (_userId, onResult) => {
    dictation.callback = onResult;
    return { ...dictation,
      start: async () => { dictation.starts++; dictation.status = 'listening'; dictation.active = true; dirty = true; },
      stop: () => { dictation.stops++; dictation.status = 'idle'; dictation.active = false; dictation.transcript = ''; dirty = true; },
    };
  };
  class FakeAudio {
    constructor(src) { this.src = src || ''; this.paused = true; this.ended = false; this.currentTime = 0; this.playCalls = 0; this.unlockCalls = 0; this.unlocked = false; this.pauseCalls = 0; this.listeners = new Map(); audio.push(this); }
    addEventListener(name, fn) { if (!this.listeners.has(name)) this.listeners.set(name, new Set()); this.listeners.get(name).add(fn); }
    removeEventListener(name, fn) { this.listeners.get(name)?.delete(fn); }
    emit(name) { this[`on${name}`]?.(); for (const fn of this.listeners.get(name) || []) fn(); }
    async play() {
      if (this.src.startsWith('data:audio/wav')) this.unlockCalls++;
      else this.playCalls++;
      if (blockedAudio || (strictGesture && !gesture && !this.unlocked)) throw new Error('AUTOPLAY PRIVATE DETAIL');
      if (gesture) this.unlocked = true;
      this.paused = false; this.ended = false; this.emit('play'); this.emit('playing');
    }
    pause() { this.pauseCalls++; this.paused = true; this.emit('pause'); }
    load() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    end() { this.ended = true; this.paused = true; this.emit('ended'); }
  }
  class BlobURL extends URL {
    static createObjectURL(blob) { const value = `blob:voice-${created.length + 1}`; created.push({ value, blob }); return value; }
    static revokeObjectURL(value) { revoked.push(value); }
  }
  const equal = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) {
      const instance = active, index = instance.cursor++;
      const slot = instance.slots[index] ||= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, next => {
        if (!instance.alive) { updatesAfterUnmount++; return; }
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
      }];
    },
    useRef(current) { return (active.slots[active.cursor++] ||= { value: { current } }).value; },
    useMemo(fn, deps) {
      const instance = active, index = instance.cursor++;
      if (!instance.slots[index] || !equal(instance.slots[index].deps, deps)) instance.slots[index] = { deps, value: fn() };
      return instance.slots[index].value;
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const instance = active, index = instance.cursor++;
      if (!instance.slots[index] || !equal(instance.slots[index].deps, deps)) {
        const previous = instance.slots[index]?.cleanup;
        const slot = instance.slots[index] = { deps, setup: fn };
        effects.push(() => { previous?.(); if (instance.alive && instance.slots[index] === slot) slot.cleanup = fn(); });
      }
    },
  };
  const request = async (url, options = {}) => {
    calls.push({ url, options });
    const response = fetcher ? await fetcher(url, options) :
      url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
    return response instanceof Response ? response : Response.json(response);
  };
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    vm.runInNewContext(compiled, {
      exports, AbortController, URL: BlobURL, URLSearchParams, Date, Error, Blob, Audio: FakeAudio,
      navigator: { audioSession },
      fetch: request, document, localStorage, sessionStorage: localStorage, HTMLElement: Object,
      window: { localStorage, sessionStorage: localStorage, matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout },
      setTimeout, clearTimeout, requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {},
      require(name) {
        if (name === 'react') return react;
        if (name.includes('useInsightDictation')) return { useInsightDictation: dictationHook };
        if (name.endsWith('.module.css')) return { default: new Proxy({}, { get: (_target, key) => String(key) }) };
        if (name.startsWith('@/')) {
          const target = path.join('src', name.slice(2));
          return load(fs.existsSync(`${target}.tsx`) ? `${target}.tsx` : `${target}.ts`);
        }
        return require(name);
      },
    });
    return exports;
  }
  const Component = load('src/components/InsightConversationCard.tsx').default;
  if (primeAudio) {
    gesture = true;
    currentProps.audioChannel = load('src/lib/insightAudio.ts').primeInsightAudio();
    gesture = false;
  }
  const text = node => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join(' ') : typeof node === 'object' ? text(node.props?.children) : String(node);
  const all = (node, check) => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(child => all(child, check)) : [...(check(node) ? [node] : []), ...all(node.props?.children, check)];
  const cleanup = instance => { instance.alive = false; instance.slots.forEach(slot => slot?.cleanup?.()); };
  function expand(node, id, seen) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${id}/${child?.key ?? i}`, seen));
    if (typeof node.type === 'function') {
      const key = `${id}:${node.type.name}`;
      const instance = instances.get(key) || { slots: [], alive: true };
      instances.set(key, instance); seen.add(key); instance.cursor = 0;
      const previous = active; active = instance;
      const result = node.type(node.props); active = previous;
      return expand(result, `${key}/render`, seen);
    }
    const element = { ...node, props: { ...node.props, children: expand(node.props.children, `${id}/children`, seen) } };
    const host = hosts.get(id) || {
      focus() { document.activeElement = this; }, contains(target) { return [...hosts.values()].includes(target); },
      querySelectorAll() { return [...hosts.values()].filter(item => item.element?.props && !item.element.props.disabled && ['button', 'textarea', 'input', 'select'].includes(item.element.type)); },
      querySelector() { return this.querySelectorAll()[0] || null; }, scrollIntoView() {},
    };
    hosts.set(id, host); host.element = element; element.host = host;
    if (element.props.ref) typeof element.props.ref === 'function' ? element.props.ref(host) : element.props.ref.current = host;
    return element;
  }
  const flush = async () => {
    for (let index = 0; index < 60; index++) {
      if (dirty && !unmounted) {
        dirty = false; const seen = new Set(); tree = expand({ type: Component, props: currentProps }, 'root', seen);
        for (const [key, instance] of instances) if (!seen.has(key)) { cleanup(instance); instances.delete(key); }
        renders.push(text(tree).replace(/\s+/g, ' ').trim());
        const pending = effects; effects = []; pending.forEach(fn => fn());
      }
      await new Promise(resolve => setImmediate(resolve));
      if (!dirty || unmounted) return;
    }
    throw new Error('Voice card did not settle');
  };
  function field(label) { const found = all(tree, node => node.props?.['aria-label'] === label)[0]; assert.ok(found, `Missing field ${label}`); return found; }
  return {
    calls, audio, created, revoked, renders, dictation, document, previousFocus, audioSession, flush,
    text: () => text(tree).replace(/\s+/g, ' ').trim(),
    buttons: () => all(tree, node => node.type === 'button').map(node => ({ label: node.props['aria-label'] || text(node).trim(), disabled: Boolean(node.props.disabled) })),
    roles: () => all(tree, node => node.props?.role).map(node => ({ role: node.props.role, label: node.props['aria-label'] })),
    field: label => field(label).props,
    closed: () => closed, updatesAfterUnmount: () => updatesAfterUnmount,
    async click(label) {
      const button = all(tree, node => node.type === 'button' && (node.props['aria-label'] || text(node).trim()) === label)[0];
      assert.ok(button, `Missing button ${label}. Available: ${this.buttons().map(item => item.label).join(', ')}`);
      assert.ok(!button.props.disabled, `Button ${label} is disabled`);
      gesture = true;
      try { button.props.onClick?.({ preventDefault() {}, stopPropagation() {} }); } finally { gesture = false; }
      await flush();
    },
    async change(label, value) { field(label).props.onChange({ target: { value }, currentTarget: { value } }); await flush(); },
    async submit() {
      const form = all(tree, node => node.type === 'form')[0]; assert.ok(form, 'Missing message form');
      form.props.onSubmit({ preventDefault() {} }); await flush();
    },
    async update(next) { currentProps = { ...currentProps, ...next }; dirty = true; await flush(); },
    async visibility(hidden) { document.hidden = hidden; document.visibilityState = hidden ? 'hidden' : 'visible'; for (const listener of events.get('visibilitychange') || []) listener(); await flush(); },
    async keydown(key, shiftKey = false) { for (const listener of events.get('keydown') || []) listener({ key, shiftKey, preventDefault() {} }); await flush(); },
    async replayEffects() {
      for (const instance of instances.values()) for (const slot of instance.slots) if (slot?.setup) slot.cleanup?.();
      for (const instance of instances.values()) for (const slot of instance.slots) if (slot?.setup) slot.cleanup = slot.setup();
      await flush();
    },
    async dictate(text) { dictation.active = false; dictation.status = 'idle'; dictation.callback(text); dirty = true; await flush(); },
    setBlockedAudio(value) { blockedAudio = value; },
    unmount() { if (!unmounted) { unmounted = true; for (const instance of instances.values()) cleanup(instance); } },
  };
}

const conversations = h => h.calls.filter(call => call.url.endsWith('/conversation'));
const speeches = h => h.calls.filter(call => call.url.endsWith('/speech'));

test('opening the voice card combines existing step references, speaks once and never opens the microphone', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.ok(h.roles().some(item => item.role === 'dialog' && item.label === 'Insight conversation'));
  assert.ok(h.text().includes(SUMMARY));
  assert.equal(conversations(h).length, 1);
  const body = JSON.parse(conversations(h)[0].options.body);
  assert.equal(body.userId, '42');
  assert.deepEqual(body.steps, [{ pillarKey: STEP.pillarKey, conceptKey: STEP.conceptKey, guidanceGeneratedAt: STEP.guidanceGeneratedAt }]);
  assert.equal(speeches(h).length, 1);
  assert.equal(JSON.parse(speeches(h)[0].options.body).voice, 'marin');
  assert.equal(h.audio[0].playCalls, 1);
  assert.equal(h.dictation.starts, 0);
  assert.match(h.text(), /AI.generated voice/i);
  assert.equal(h.field('Voice').value, 'marin');
});

test('changing voice stops playback and uses the new voice only on explicit play', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.change('Voice', 'sage');
  assert.ok(h.audio[0].pauseCalls >= 1);
  assert.ok(h.revoked.includes(h.created[0].value));
  assert.equal(speeches(h).length, 1);
  assert.equal(conversations(h).length, 1);
  await h.click('Play guidance');
  assert.equal(speeches(h).length, 2);
  assert.equal(JSON.parse(speeches(h)[1].options.body).voice, 'sage');
  assert.equal(conversations(h).length, 1);
});

test('pause, resume and replay reuse the spoken response without another model request', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.click('Pause guidance');
  assert.ok(h.audio[0].paused);
  await h.click('Resume guidance');
  assert.equal(h.audio[0].playCalls, 2);
  h.audio[0].currentTime = 8; h.audio[0].end(); await h.flush();
  await h.click('Replay guidance');
  assert.equal(h.audio[0].currentTime, 0);
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
});

test('blocked autoplay keeps the summary readable and offers explicit playback', async t => {
  const h = harness({ blockedAudio: true }); t.after(() => h.unmount()); await h.flush();
  assert.ok(h.text().includes(SUMMARY));
  assert.doesNotMatch(h.text(), /AUTOPLAY PRIVATE DETAIL/);
  assert.ok(h.buttons().some(item => item.label === 'Play guidance' && !item.disabled));
  h.setBlockedAudio(false); await h.click('Play guidance');
  assert.equal(speeches(h).length, 1);
  assert.equal(h.audio[0].playCalls, 2);
});

test('the initiating tap primes one reusable element before asynchronous summary and speech loading', async t => {
  const h = harness({ strictGesture: true, primeAudio: true });
  t.after(() => h.unmount());
  assert.equal(h.calls.length, 0);
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].unlocked, true);
  await h.flush();
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].playCalls, 1);
  assert.ok(h.buttons().some(button => button.label === 'Pause guidance'));
  assert.doesNotMatch(h.text(), /Tap Play/);
});

test('one Play tap unlocks a newly selected voice even when initial autoplay was blocked', async t => {
  const h = harness({ strictGesture: true });
  t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /Tap Play/);
  assert.equal(h.audio[0].unlocked, false);
  await h.change('Voice', 'sage');
  await h.click('Play guidance');
  assert.equal(h.audio.length, 1, 'Changing voices must reuse the approved element');
  assert.equal(h.audio[0].unlocked, true);
  assert.ok(h.buttons().some(button => button.label === 'Pause guidance'));
  assert.doesNotMatch(h.text(), /Tap Play/);
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).voice, 'sage');
});

test('Strict Mode effect replay preserves the opening tap audio approval while cancelling the first request', async t => {
  let initialConfig, configs = 0;
  const h = harness({ strictGesture: true, primeAudio: true, fetcher: async url => {
    if (url.includes('voice-config')) return ++configs === 1 ? new Promise(resolve => { initialConfig = resolve; }) : CONFIG;
    if (url.endsWith('/conversation')) return { text: SUMMARY };
    return new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
  } });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.audio.length, 1);
  await h.replayEffects();
  assert.equal(h.calls[0].options.signal.aborted, true);
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].unlocked, true);
  assert.ok(h.buttons().some(button => button.label === 'Pause guidance'));
  initialConfig(CONFIG); await h.flush();
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
});

test('spoken replies restore playback routing after recording and close restores the original audio session', async () => {
  const h = harness({ strictGesture: true, primeAudio: true });
  await h.flush();
  assert.equal(h.audioSession.type, 'playback');
  await h.click('Speak your message');
  h.audioSession.type = 'play-and-record';
  await h.dictate('Where could I begin?');
  assert.equal(h.audioSession.type, 'playback');
  assert.equal(h.audio.length, 1);
  assert.ok(h.buttons().some(button => button.label === 'Pause guidance'));
  await h.click('Close conversation');
  assert.equal(h.audioSession.type, 'auto');
  h.unmount();
  assert.equal(h.audioSession.type, 'auto');
});

test('a typed follow-up uses the same small-step references and bounded prior conversation', async t => {
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : { text: JSON.parse(options.body).message ? 'Try your chosen step after lunch, and keep it small enough to repeat.' : SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.change('Your message', 'What can I fit around lunch?'); await h.submit();
  assert.equal(conversations(h).length, 2);
  const body = JSON.parse(conversations(h)[1].options.body);
  assert.equal(body.message, 'What can I fit around lunch?');
  assert.deepEqual(body.messages, [{ role: 'assistant', content: SUMMARY }]);
  assert.equal(body.steps.length, 1);
  assert.ok(h.text().includes('Try your chosen step after lunch'));
  assert.equal(speeches(h).length, 2);
  assert.ok(h.audio[0].pauseCalls >= 1);
});

test('microphone starts only on explicit choice and a recognised message becomes a follow-up', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.dictation.starts, 0);
  await h.click('Speak your message');
  assert.equal(h.dictation.starts, 1);
  assert.ok(h.audio[0].paused);
  await h.dictate('How can I make this easier?');
  assert.equal(conversations(h).length, 2);
  assert.equal(JSON.parse(conversations(h)[1].options.body).message, 'How can I make this easier?');
});

test('closing and unmounting stop audio, revoke its URL and restore focus', async () => {
  const h = harness(); await h.flush();
  await h.click('Close conversation');
  assert.equal(h.closed(), 1);
  h.unmount();
  assert.ok(h.audio[0].paused);
  assert.ok(h.revoked.includes(h.created[0].value));
  assert.equal(h.document.body.style.overflow, '');
  assert.ok(h.previousFocus.focused >= 1);
});

test('unmounting aborts pending guidance and ignores late responses without audio or state updates', async () => {
  let resolve;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : new Promise(done => { resolve = done; }) });
  await h.flush();
  assert.equal(conversations(h).length, 1);
  h.unmount();
  assert.equal(conversations(h)[0].options.signal.aborted, true);
  resolve({ text: 'A late private summary.' }); await h.flush();
  assert.equal(speeches(h).length, 0);
  assert.equal(h.audio.reduce((count, item) => count + item.playCalls, 0), 0);
  assert.equal(h.updatesAfterUnmount(), 0);
});

test('backgrounding stops existing playback without automatically resuming it on return', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.visibility(true);
  assert.ok(h.audio[0].paused);
  const calls = h.audio[0].playCalls;
  await h.visibility(false);
  assert.equal(h.audio[0].playCalls, calls);
  assert.equal(h.dictation.starts, 0);
});

test('a follow-up that completes in the background remains readable without starting speech', async t => {
  let resolveReply;
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message ? new Promise(resolve => { resolveReply = resolve; }) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.change('Your message', 'How can I start?'); await h.submit();
  assert.equal(conversations(h).length, 2);
  await h.visibility(true);
  resolveReply({ text: 'Begin with the one small step that feels easiest today.' }); await h.flush();
  assert.ok(h.text().includes('Begin with the one small step'));
  assert.equal(speeches(h).length, 1);
  await h.visibility(false);
  assert.equal(speeches(h).length, 1);
  await h.click('Play guidance');
  assert.equal(speeches(h).length, 2);
});

test('unavailable speech keeps guidance readable and supports an explicit retry without another summary', async t => {
  let attempts = 0;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : ++attempts === 1 ? new Response('PRIVATE PROVIDER FAILURE', { status: 503 })
      : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.ok(h.text().includes(SUMMARY));
  assert.match(h.text(), /read your guidance/i);
  assert.doesNotMatch(h.text(), /PRIVATE PROVIDER FAILURE/);
  assert.equal(h.audio.reduce((count, item) => count + item.playCalls, 0), 0);
  await h.click('Play guidance');
  assert.equal(speeches(h).length, 2);
  assert.equal(conversations(h).length, 1);
  assert.equal(h.audio.length, 1);
});

test('failed follow-up restores the draft for retry and never reads private errors aloud', async t => {
  let followups = 0;
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message && ++followups === 1 ? new Response('PRIVATE FOLLOWUP DETAIL', { status: 502 }) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.change('Your message', 'What if I forget?'); await h.submit();
  assert.equal(h.field('Your message').value, 'What if I forget?');
  assert.doesNotMatch(h.text(), /PRIVATE FOLLOWUP DETAIL/);
  assert.equal(speeches(h).length, 1);
  await h.submit();
  assert.equal(conversations(h).length, 3);
  assert.equal(speeches(h).length, 2);
});

test('no generated small steps means no conversation or speech generation', async t => {
  const h = harness({ props: { steps: [] }, fetcher: async () => assert.fail('Empty steps must not trigger provider calls') });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.calls.length, 0);
  assert.equal(h.audio.length, 0);
  assert.match(h.text(), /small step/i);
  assert.equal(h.dictation.starts, 0);
});

test('voice preferences remain member-specific and never store conversation text', async t => {
  const storage = new Map();
  const first = harness({ storage }); t.after(() => first.unmount()); await first.flush(); await first.change('Voice', 'sage');
  first.unmount();
  const sameMember = harness({ storage }); t.after(() => sameMember.unmount()); await sameMember.flush();
  assert.equal(sameMember.field('Voice').value, 'sage');
  assert.equal(JSON.parse(speeches(sameMember)[0].options.body).voice, 'sage');
  sameMember.unmount();
  const otherMember = harness({ storage, props: { userId: '43' } }); t.after(() => otherMember.unmount()); await otherMember.flush();
  assert.equal(otherMember.field('Voice').value, 'marin');
  assert.equal(JSON.parse(speeches(otherMember)[0].options.body).userId, '43');
  assert.ok([...storage.values()].every(value => !value.includes(SUMMARY)));
});

test('summary-only mode speaks the existing steps without exposing microphone or message controls', async t => {
  const h = harness({ props: { interactive: false } }); t.after(() => h.unmount()); await h.flush();
  assert.ok(h.text().includes(SUMMARY));
  assert.equal(speeches(h).length, 1);
  assert.ok(!h.buttons().some(item => ['Speak your message', 'Send message'].includes(item.label)));
  assert.throws(() => h.field('Your message'), /Missing field/);
  assert.equal(h.dictation.starts, 0);
});

test('unavailable configuration waits for an explicit retry before preparing guidance', async t => {
  let configurations = 0;
  const h = harness({ fetcher: async url => url.includes('voice-config')
    ? ++configurations === 1 ? new Response('PRIVATE CONFIGURATION DETAIL', { status: 503 }) : CONFIG
    : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 0);
  assert.doesNotMatch(h.text(), /PRIVATE CONFIGURATION DETAIL/);
  await h.click('Try again');
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
  assert.ok(h.text().includes(SUMMARY));
});

test('invalid or oversized replies are never rendered or sent for speech', async t => {
  for (const text of ['', '   ', 123, 'x'.repeat(1201)]) {
    const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : { text } });
    t.after(() => h.unmount()); await h.flush();
    assert.equal(speeches(h).length, 0);
    assert.equal(h.audio.length, 0);
    assert.match(h.text(), /could not be prepared/i);
    assert.doesNotMatch(h.text(), /x{30}/);
  }
});
