const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const STEP = { pillarKey: 'purpose', conceptKey: 'values_alignment', guidanceGeneratedAt: '2026-12-02T10:00:00Z', label: 'Values' };
const SUMMARY = 'You have a few small steps to choose from. Start with one that fits your day, and give yourself room to practise.';
const CONFIG = { voices: [
  { id: 'en-GB-SoniaNeural', label: 'Sonia · British English' },
  { id: 'en-GB-LibbyNeural', label: 'Libby · British English' },
  { id: 'en-GB-RyanNeural', label: 'Ryan · British English' },
  { id: 'en-GB-ThomasNeural', label: 'Thomas · British English' },
], default_voice: 'en-GB-SoniaNeural', conversation_available: true, speech_available: true };

function harness({ fetcher, props = {}, blockedAudio = false, pendingAudio = false, storage = new Map(), strictGesture = false, primeAudio = false, componentPath = 'src/components/InsightConversationCard.tsx' } = {}) {
  const instances = new Map(), modules = new Map(), hosts = new Map(), calls = [], audio = [], created = [], revoked = [], renders = [], events = new Map(), portalContainers = [];
  let active, effects = [], dirty = true, tree, unmounted = false, updatesAfterUnmount = 0, closed = 0;
  let currentProps = { userId: '42', steps: [{ ...STEP }], onClose() { closed++; }, ...props };
  let gesture = false;
  const timers = new Map();
  let clock = 0, nextTimer = 1;
  const schedule = (fn, delay = 0) => { const id = nextTimer++; timers.set(id, { fn, due: clock + delay }); return id; };
  const cancel = id => timers.delete(id);
  const audioSession = { type: 'auto' };
  const previousFocus = { focused: 0, focus() { this.focused++; document.activeElement = this; } };
  const bodyOverflowWrites = [];
  let bodyOverflow = '';
  const bodyStyle = {};
  Object.defineProperty(bodyStyle, 'overflow', {
    get: () => bodyOverflow,
    set(value) { bodyOverflowWrites.push(value); bodyOverflow = value; },
  });
  const document = {
    activeElement: previousFocus, body: { style: bodyStyle }, hidden: false, visibilityState: 'visible',
    addEventListener(name, fn) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(fn); },
    removeEventListener(name, fn) { events.get(name)?.delete(fn); },
  };
  const contains = (root, target) => {
    for (let node = target; node; node = node.parentElement) if (node === root) return true;
    return false;
  };
  document.body.parentElement = null;
  document.body.contains = target => contains(document.body, target);
  // These are the actual containment rules surrounding Insights in the app.
  const appShell = { parentElement: document.body, style: { contain: 'layout paint', transform: 'translateZ(0)' } };
  const appScroller = { parentElement: appShell, style: { contain: 'layout paint', transform: 'translateZ(0)' } };
  appShell.contains = target => contains(appShell, target);
  appScroller.contains = target => contains(appScroller, target);
  const PORTAL = Symbol('portal');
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
      if (pendingAudio && !this.src.startsWith('data:audio/wav')) return new Promise(() => {});
      if (this.ended) this.currentTime = 0;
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
      url.includes('voice-config') ? CONFIG : url.includes('conversation-steps') ? { steps: [] } : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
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
      window: { localStorage, sessionStorage: localStorage, matchMedia: () => ({ matches: true }), addEventListener() {}, removeEventListener() {}, setTimeout: schedule, clearTimeout: cancel },
      setTimeout: schedule, clearTimeout: cancel, requestAnimationFrame: fn => { fn(); return 1; }, cancelAnimationFrame() {},
      require(name) {
        if (name === 'react') return react;
        if (name === 'react-dom') return { createPortal: (children, container) => ({ type: PORTAL, children, container }) };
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
  const Component = load(componentPath).default;
  if (primeAudio) {
    gesture = true;
    currentProps.audioChannel = load('src/lib/insightAudio.ts').primeInsightAudio();
    gesture = false;
  }
  const text = node => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join(' ') : typeof node === 'object' ? text(node.props?.children) : String(node);
  const visibleText = node => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(visibleText).join(' ') : typeof node === 'object' ? (node.props?.hidden || node.props?.['aria-hidden'] === true || /(?:^|\s)(?:sr-only|srOnly|visuallyHidden|screenReaderOnly)(?:\s|$)/.test(node.props?.className || '') ? '' : visibleText(node.props?.children)) : String(node);
  const all = (node, check) => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(child => all(child, check)) : [...(check(node) ? [node] : []), ...all(node.props?.children, check)];
  const cleanup = instance => { instance.alive = false; instance.slots.forEach(slot => slot?.cleanup?.()); };
  function expand(node, id, seen, parent = appScroller) {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${id}/${child?.key ?? i}`, seen, parent));
    if (node.type === PORTAL) {
      portalContainers.push(node.container);
      return expand(node.children, `${id}/portal`, seen, node.container);
    }
    if (typeof node.type === 'function') {
      const key = `${id}:${node.type.name}`;
      const instance = instances.get(key) || { slots: [], alive: true };
      instances.set(key, instance); seen.add(key); instance.cursor = 0;
      const previous = active; active = instance;
      const result = node.type(node.props); active = previous;
      return expand(result, `${key}/render`, seen, parent);
    }
    const host = hosts.get(id) || {
      focus() { document.activeElement = this; }, contains(target) { return contains(this, target); },
      querySelectorAll() { return [...hosts.values()].filter(item => this.contains(item) && item.element?.props && !item.element.props.disabled && ['button', 'textarea', 'input', 'select'].includes(item.element.type)); },
      querySelector() { return this.querySelectorAll()[0] || null; }, scrollIntoView() {},
    };
    host.parentElement = parent;
    const element = { ...node, props: { ...node.props, children: expand(node.props.children, `${id}/children`, seen, host) } };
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
    appShell, appScroller, portalContainers, bodyOverflowWrites,
    globalListenerCount: name => events.get(name)?.size || 0,
    text: () => text(tree).replace(/\s+/g, ' ').trim(),
    visibleText: () => visibleText(tree).replace(/\s+/g, ' ').trim(),
    nodes: type => all(tree, node => node.type === type).map(node => node.props),
    buttons: () => all(tree, node => node.type === 'button').map(node => ({ label: node.props['aria-label'] || text(node).trim(), disabled: Boolean(node.props.disabled) })),
    roles: () => all(tree, node => node.props?.role).map(node => ({ role: node.props.role, label: node.props['aria-label'] })),
    field: label => field(label).props,
    host: label => field(label).host,
    roleHost: role => all(tree, node => node.props?.role === role)[0]?.host,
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
    async keydown(key, shiftKey = false) {
      let prevented = false;
      for (const listener of events.get('keydown') || []) listener({ key, shiftKey, preventDefault() { prevented = true; } });
      await flush();
      return { prevented };
    },
    async replayEffects() {
      for (const instance of instances.values()) for (const slot of instance.slots) if (slot?.setup) slot.cleanup?.();
      for (const instance of instances.values()) for (const slot of instance.slots) if (slot?.setup) slot.cleanup = slot.setup();
      await flush();
    },
    async advanceTime(milliseconds) {
      const until = clock + milliseconds;
      for (;;) {
        const next = [...timers.entries()].filter(([, timer]) => timer.due <= until).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        clock = next[1].due; timers.delete(next[0]); next[1].fn(); await flush();
      }
      clock = until; await flush();
    },
    async dictate(text) { dictation.active = false; dictation.status = 'idle'; dictation.callback(text); dirty = true; await flush(); },
    setBlockedAudio(value) { blockedAudio = value; },
    setPendingAudio(value) { pendingAudio = value; },
    pendingTimers: () => timers.size,
    unmount() { if (!unmounted) { unmounted = true; for (const instance of instances.values()) cleanup(instance); } },
  };
}

module.exports = { harness, STEP, SUMMARY, CONFIG };
