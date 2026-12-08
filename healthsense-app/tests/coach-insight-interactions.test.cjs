// Exercise the real selection, AI helper and shared guidance UI with async hook lifecycles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const compile = filename => ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2017 },
}).outputText;
const styles = new Proxy({ guidanceReveal: 'guidance-reveal', reflectionReveal: 'reflection-reveal' }, {
  get: (classes, name) => classes[name] || String(name),
});

function sample({ userId = 42, offTrackCount = 2, onTrackCount = 2, unloggedCount = 0, notApplicableCount = 0, focusCount = Math.min(offTrackCount, 3) } = {}) {
  return {
    user_id: userId,
    review: {
      status: offTrackCount > 0 ? 'off_track' : onTrackCount > 0 && unloggedCount === 0 ? 'on_track' : 'insufficient_data',
      reviewed_count: offTrackCount + onTrackCount + unloggedCount + notApplicableCount,
      off_track_count: offTrackCount, on_track_count: onTrackCount,
      unlogged_count: unloggedCount, not_applicable_count: notApplicableCount,
      focus_count: focusCount, working_on_count: 0, week_start_date: '2026-11-16', through_date: '2026-11-18',
    },
    available_concepts: Array.from({ length: focusCount }, (_, index) => ({
      status: 'off_track', pillar_key: 'purpose', pillar_label: 'Purpose',
      concept_key: `concept_${index + 1}`, label: `Concept ${index + 1}`, score: index + 20,
      target_label: `PRIVATE TARGET ${index}`, anchor_date: '2026-11-18',
      is_working_on: false,
    })),
    working_on_concepts: [],
  };
}

function ai(body, extra = {}) {
  return {
    source: 'ai', pillar_key: body.pillarKey, concept_key: body.conceptKey,
    concept_label: body.conceptKey, week_start: '2026-11-16', through: '2026-11-18',
    cached: false, generated_at: '2026-11-18T10:00:00Z',
    action: `AI step for ${body.conceptKey}.`, ...extra,
  };
}

function componentHarness(componentPath, request, initialProps = {}, options = {}) {
  const instances = new Map(), modules = new Map(), hosts = new Map(), calls = [], renders = [], frames = [];
  const storageValues = options.storage || new Map();
  const storage = {
    getItem: key => storageValues.has(String(key)) ? storageValues.get(String(key)) : null,
    setItem: (key, value) => storageValues.set(String(key), String(value)),
    removeItem: key => storageValues.delete(String(key)),
    clear: () => storageValues.clear(),
    key: index => [...storageValues.keys()][index] ?? null,
    get length() { return storageValues.size; },
  };
  const voiceLifecycles = { mounts: 0, unmounts: 0 };
  const timers = new Map();
  let clock = 0, nextTimer = 1;
  const schedule = (fn, delay = 0) => { const id = nextTimer++; timers.set(id, { fn, due: clock + delay }); return id; };
  const cancel = id => timers.delete(id);
  let active, effects = [], dirty = true, tree, unmounted = false, updatesAfterUnmount = 0, reducedMotion = false, seenHosts, focusedHost;
  let props = { userId: '42', onBack() {}, onEditGoals() {}, ...initialProps };
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    createElement: require('react').createElement,
    useState(initial) {
      const instance = active, index = instance.cursor++;
      const slot = instance.slots[index] ||= { value: typeof initial === 'function' ? initial() : initial };
      return [slot.value, next => {
        if (!instance.alive) { updatesAfterUnmount++; return; }
        const value = typeof next === 'function' ? next(slot.value) : next;
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true; }
      }];
    },
    useRef(current) { const slot = active.slots[active.cursor++] ||= { value: { current } }; return slot.value; },
    useMemo(fn, deps) {
      const instance = active, index = instance.cursor++;
      if (!instance.slots[index] || !same(instance.slots[index].deps, deps)) instance.slots[index] = { value: fn(), deps };
      return instance.slots[index].value;
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const instance = active, index = instance.cursor++;
      if (!instance.slots[index] || !same(instance.slots[index].deps, deps)) {
        const previousCleanup = instance.slots[index]?.cleanup;
        const slot = instance.slots[index] = { deps };
        effects.push(() => {
          previousCleanup?.();
          if (instance.alive && instance.slots[index] === slot) slot.cleanup = fn();
        });
      }
    },
  };
  const fetcher = async (url, options = {}) => {
    calls.push({ url, options });
    const result = await request(url, options, calls.length);
    return result instanceof Response ? result : Response.json(result);
  };
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    vm.runInNewContext(compile(filename), {
      exports, AbortController, URLSearchParams, Date, Error, fetch: fetcher,
      setTimeout: schedule, clearTimeout: cancel,
      requestAnimationFrame: fn => frames.push(fn),
      sessionStorage: storage,
      window: { matchMedia: () => ({ matches: reducedMotion }), setTimeout: schedule, clearTimeout: cancel,
        sessionStorage: storage, addEventListener() {}, removeEventListener() {} },
      require(name) {
        if (name === 'react') return react;
        if (name.endsWith('.module.css')) return { default: styles };
        if (name === '@/components/InsightConversationCard') return { default: function InsightConversationCard({ userId, steps, focus, interactive }) {
          const [playing, setPlaying] = react.useState(true);
          react.useEffect(() => { voiceLifecycles.mounts++; return () => { voiceLifecycles.unmounts++; }; }, []);
          return require('react/jsx-runtime').jsx('div', { id: 'coach-insight-voice-controls', 'aria-label': 'Coach insight controls', 'data-user-id': userId, 'data-steps': steps, 'data-focus': focus, 'data-interactive': interactive,
            children: require('react/jsx-runtime').jsx('button', { 'aria-label': playing ? 'Stop coach' : 'Start coach', 'aria-pressed': playing, onClick: () => setPlaying(value => !value) }) });
        } };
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
  const text = node => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join(' ') : typeof node === 'object' ? text(node.props?.children) : String(node);
  const all = (node, predicate) => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(child => all(child, predicate)) : [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)];
  const canonical = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? Array.from(node).filter(child => child != null && typeof child !== 'boolean').map(canonical) : {
    type: typeof node.type === 'symbol' ? 'fragment' : node.type,
    className: node.props.className, ariaHidden: node.props['aria-hidden'],
    ariaLabel: node.props['aria-label'], role: node.props.role,
    style: node.props.style && JSON.parse(JSON.stringify(node.props.style)),
    viewBox: node.props.viewBox, d: node.props.d, children: canonical(node.props.children),
  };
  const cleanup = instance => { instance.alive = false; instance.slots.forEach(slot => slot?.cleanup?.()); };
  const expand = (node, id, seen) => {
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
      scrollLeft: 0, clientWidth: 320, scrollCalls: [], focusCalls: 0,
      focus() { focusedHost = this; this.focusCalls++; },
      scrollTo(options) { this.scrollLeft = options.left; this.scrollCalls.push(options); },
    };
    hosts.set(id, host);
    seenHosts.add(id);
    host.element = element;
    element.host = host;
    host.children = [element.props.children].flat(Infinity).filter(child => child?.host).map((child, index) => {
      child.host.offsetLeft = index * (host.clientWidth + 16);
      return child.host;
    });
    host.children.item = index => host.children[index] || null;
    if (element.props.ref) {
      if (typeof element.props.ref === 'function') element.props.ref(host);
      else element.props.ref.current = host;
    }
    return element;
  };
  const flush = async () => {
    for (let count = 0; count < 50; count++) {
      if (dirty && !unmounted) {
        dirty = false;
        const seen = new Set();
        seenHosts = new Set();
        tree = expand({ type: Component, props }, 'root', seen);
        for (const [key, instance] of instances) if (!seen.has(key)) { cleanup(instance); instances.delete(key); }
        for (const key of hosts.keys()) if (!seenHosts.has(key)) hosts.delete(key);
        renders.push(text(tree).replace(/\s+/g, ' ').trim());
        const pending = effects; effects = []; pending.forEach(fn => fn());
      }
      frames.splice(0).forEach(fn => fn());
      await new Promise(resolve => setImmediate(resolve));
      if (!dirty || unmounted) return;
    }
    throw new Error('Component did not settle');
  };
  return {
    calls, renders, voiceLifecycles, flush, text: () => text(tree).replace(/\s+/g, ' ').trim(), updatesAfterUnmount: () => updatesAfterUnmount,
    rows: () => all(tree, node => node.type === 'article').map(node => ({
      label: node.props['aria-label'], text: text(node), className: node.props.className,
      description: node.props['aria-roledescription'],
      headerText: text([node.props.children].flat(Infinity).find(child => all(child, element => element.type === 'h2').length)),
      headerButtons: all([node.props.children].flat(Infinity).find(child => all(child, element => element.type === 'h2').length), child => child.type === 'button').map(child => child.props['aria-label'] || text(child).trim()),
      bodyText: all(node, child => child.props?.role === 'region').map(text).join(' '),
    })),
    cards: () => all(tree, node => node.type === 'article').map(canonical),
    guidanceRegions: () => all(tree, node => node.props?.role === 'region').map(node => ({
      label: node.props['aria-label'], tabIndex: node.props.tabIndex,
      live: node.props['aria-live'], busy: node.props['aria-busy'],
    })),
    sections: () => all(tree, node => node.props?.className?.split(' ').includes('guidance-reveal')).map(canonical),
    roles: () => all(tree, node => node.props?.role).map(node => node.props.role),
    conversation: () => {
      const controls = all(tree, node => node.type === 'div' && node.props.id === 'coach-insight-voice-controls' && node.props['aria-label'] === 'Coach insight controls')[0];
      return controls ? { userId: controls.props['data-user-id'], steps: JSON.parse(JSON.stringify(controls.props['data-steps'])) } : null;
    },
    conversationFocus: () => {
      const controls = all(tree, node => node.type === 'div' && node.props.id === 'coach-insight-voice-controls')[0];
      return controls?.props['data-focus'] ? JSON.parse(JSON.stringify(controls.props['data-focus'])) : null;
    },
    conversationInteractive: () => all(tree, node => node.type === 'div' && node.props.id === 'coach-insight-voice-controls')[0]?.props['data-interactive'],
    voiceToolbarButtons: () => {
      const toolbar = all(tree, node => node.type === 'div' &&
        all(node, child => child.props?.id === 'coach-insight-voice-controls').length &&
        all(node, child => child.type === 'button' && child.props['aria-label'] === 'Refresh insights').length).at(-1);
      return toolbar ? all(toolbar, child => child.type === 'button').map(child => child.props['aria-label']) : [];
    },
    buttons: () => all(tree, node => node.type === 'button').map(node => ({
      label: node.props['aria-label'] || text(node).trim(), disabled: Boolean(node.props.disabled), current: node.props['aria-current'],
      selected: node.props['aria-selected'], pressed: node.props['aria-pressed'], controls: node.props['aria-controls'],
    })),
    focusedButton: () => focusedHost?.element?.props?.['aria-label'] || text(focusedHost?.element).trim(),
    carousel: () => {
      const section = all(tree, node => node.props?.['aria-label'] === 'Concept insights')[0];
      const scroller = all(tree, node => node.props?.['aria-label'] === 'Concept cards')[0];
      return {
        exists: Boolean(scroller), host: scroller?.host,
        description: section?.props['aria-roledescription'], role: scroller?.props.role,
        tabIndex: scroller?.props.tabIndex, className: scroller?.props.className,
        offsets: scroller?.host.children.map(card => card.offsetLeft),
        scrollLeft: scroller?.host.scrollLeft, scrollCalls: scroller?.host.scrollCalls,
      };
    },
    setReducedMotion(value) { reducedMotion = value; },
    async advanceTime(milliseconds) {
      clock += milliseconds;
      for (let count = 0; count < 100; count++) {
        const next = [...timers].filter(([, item]) => item.due <= clock).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) return;
        timers.delete(next[0]); next[1].fn(); await flush();
      }
      throw new Error('Timers did not settle');
    },
    async scrollConcepts(left, { userInitiated = true } = {}) {
      const node = all(tree, node => node.props?.['aria-label'] === 'Concept cards')[0];
      assert.ok(node, 'Missing concept cards scroller');
      if (userInitiated) node.props.onPointerDown?.({ pointerType: 'touch' });
      node.host.scrollLeft = left;
      node.props.onScroll({ currentTarget: node.host, target: node.host });
      await flush();
    },
    async wheelConcepts(left, { deltaX = 0, deltaY = 0, shiftKey = false } = {}) {
      const node = all(tree, item => item.props?.['aria-label'] === 'Concept cards')[0];
      assert.ok(node, 'Missing concept cards scroller');
      node.props.onWheel?.({ deltaX, deltaY, shiftKey });
      node.host.scrollLeft = left;
      node.props.onScroll({ currentTarget: node.host, target: node.host });
      await flush();
    },
    async keyConcepts(key, { fromChild = false } = {}) {
      const node = all(tree, node => node.props?.['aria-label'] === 'Concept cards')[0];
      assert.ok(node, 'Missing concept cards scroller');
      let prevented = false;
      node.props.onKeyDown({ key, currentTarget: node.host, target: fromChild ? node.host.children.item(0) : node.host, preventDefault() { prevented = true; } });
      await flush();
      return prevented;
    },
    async click(label, rowLabel) {
      const scope = rowLabel ? all(tree, node => node.type === 'article' && node.props['aria-label'] === rowLabel)[0] : tree;
      const button = all(scope, node => node.type === 'button').find(node => (node.props['aria-label'] || text(node).trim()).startsWith(label));
      assert.ok(button, `Missing button ${label}`);
      if (!button.props.disabled) button.props.onClick();
      await flush();
    },
    async update(next) { props = { ...props, ...next }; dirty = true; await flush(); },
    unmount() { if (unmounted) return; unmounted = true; instances.forEach(cleanup); },
  };
}

function harness(reviewRequest = async () => sample(), coachRequest = async body => ai(body), props = {}, workingRequest = async () => sample(), options = {}) {
  return componentHarness('src/components/CoachInsightPanel.tsx', (url, options, attempt) => url === '/api/coach-insight/working-on'
    ? workingRequest(JSON.parse(options.body), options, attempt)
    : options.method === 'POST' ? coachRequest(JSON.parse(options.body), options, attempt)
    : reviewRequest(url, options, attempt), props, options);
}
const coachingCalls = h => h.calls.filter(call => call.url === '/api/pillar-progress/coaching');

test('voice starts from the header with Suggested steps and all unopened focus concepts, excluding Tagged', async t => {
  const data = sample();
  const saved = { pillar_key: 'recovery', concept_key: 'sleep_quality', label: 'Sleep quality', score: 10,
    status: 'off_track', is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: 'recovery', conceptKey: 'sleep_quality' }, { action: 'AN EXISTING SAVED STEP' }) };
  data.working_on_concepts = [saved]; data.review.working_on_count = 1;
  const h = harness(async () => structuredClone(data));
  t.after(() => h.unmount()); await h.flush();
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Get small step', 'Concept 1: off track');
  const rows = h.rows();
  const carouselHost = h.carousel().host;
  await h.click('Talk through small steps');
  assert.equal(h.conversationInteractive(), false, 'Insights exposes only the spoken summary, with no microphone');
  assert.deepEqual(h.conversation(), { userId: '42', steps: [
    { pillarKey: 'purpose', conceptKey: 'concept_1', guidanceGeneratedAt: '2026-11-18T10:00:00Z', label: 'Concept 1' },
  ] });
  assert.deepEqual(h.conversationFocus(), {
    concepts: data.available_concepts, weekStart: '2026-11-16', through: '2026-11-18',
  });
  assert.equal(coachingCalls(h).length, 1);
  assert.equal(h.calls.filter(call => call.url.endsWith('/conversation')).length, 0, 'The voice controls own explicit conversation generation');
  assert.deepEqual(h.rows(), rows, 'Voice leaves the visible concept cards and small steps unchanged');
  assert.equal(h.carousel().host, carouselHost, 'The concept carousel stays mounted');
  assert.equal(h.carousel().description, 'carousel');
  assert.equal(h.roles().includes('dialog'), false);
  assert.ok(h.buttons().some(button => button.label === 'Stop coach' && button.pressed));
  assert.deepEqual(h.voiceToolbarButtons(), ['Stop coach', 'Refresh insights'], 'The voice control replaces the original icon beside Refresh');
  assert.ok(!h.buttons().some(button => /Close conversation|Back to concepts/.test(button.label)));
  for (const label of ['Previous concept', 'Next concept', 'Show Concept 1', 'Show Concept 2']) assert.ok(h.buttons().some(button => button.label === label));
});

test('starting voice passes unopened Suggested concepts to the voice controls and a member change removes the session', async t => {
  const h = harness(async url => sample({ userId: Number(new URL(url, 'https://app.test').searchParams.get('userId')) }));
  t.after(() => h.unmount()); await h.flush();
  const rows = h.rows();
  await h.click('Talk through small steps');
  assert.deepEqual(h.conversation(), { userId: '42', steps: [] });
  assert.deepEqual(h.conversationFocus(), {
    concepts: sample().available_concepts, weekStart: '2026-11-16', through: '2026-11-18',
  });
  assert.deepEqual(h.rows(), rows);
  assert.equal(coachingCalls(h).length, 0);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 0 });
  await h.update({ userId: '43' });
  assert.equal(h.conversation(), null);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 1 });
  assert.ok(h.buttons().some(button => button.label === 'Talk through small steps'));
});

test('starting voice from Tagged still selects the three lowest Suggested concepts, including unopened steps', async t => {
  const data = sample({ offTrackCount: 9, focusCount: 8 });
  data.available_concepts.reverse();
  const saved = {
    pillar_key: 'recovery', concept_key: 'sleep_quality', label: 'Sleep quality', score: 0,
    status: 'off_track', is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: 'recovery', conceptKey: 'sleep_quality' }, { action: 'TAGGED STEP MUST NOT ENTER THE SUMMARY' }),
  };
  data.working_on_concepts = [saved]; data.review.working_on_count = 1;
  const h = harness(async () => structuredClone(data));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Tagged');
  assert.match(h.text(), /TAGGED STEP MUST NOT ENTER THE SUMMARY/);
  await h.click('Talk through small steps');
  assert.deepEqual(h.conversation(), { userId: '42', steps: [] });
  const focus = h.conversationFocus();
  assert.equal(focus.weekStart, '2026-11-16');
  assert.equal(focus.through, '2026-11-18');
  assert.deepEqual(focus.concepts.map(concept => concept.concept_key), [
    'concept_1', 'concept_2', 'concept_3',
  ]);
  assert.ok(focus.concepts.every(concept => !concept.is_working_on && concept.status === 'off_track'));
  assert.deepEqual(h.rows().map(row => row.label), ['Sleep quality: tagged']);
  assert.equal(coachingCalls(h).length, 0, 'The voice controls prepare unopened guidance, not the panel or Tagged view');
});

test('voice receives an empty focus when only Tagged steps exist and never substitutes the saved advice', async t => {
  const data = sample({ offTrackCount: 0 });
  data.working_on_concepts = [{
    pillar_key: 'recovery', concept_key: 'sleep_quality', label: 'Sleep quality', score: 20,
    status: 'off_track', is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: 'recovery', conceptKey: 'sleep_quality' }, { action: 'OLD TAGGED STEP' }),
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => structuredClone(data));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Tagged'); await h.click('Talk through small steps');
  assert.deepEqual(h.conversation(), { userId: '42', steps: [] });
  assert.deepEqual(h.conversationFocus(), { concepts: [], weekStart: '2026-11-16', through: '2026-11-18' });
  assert.equal(coachingCalls(h).length, 0);
});

test('pausing and resuming the header coach preserves selected concept, scroll and cached step without generation', async t => {
  const h = harness(async () => sample({ offTrackCount: 3 }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Show Concept 2');
  const selected = () => h.buttons().filter(button => button.current === 'true').map(button => button.label);
  assert.deepEqual(selected(), ['Show Concept 2']);
  const rows = h.rows();
  const carouselHost = h.carousel().host;
  const offset = h.carousel().scrollLeft;
  assert.match(rows[1].bodyText, /AI step for concept_2/);
  const callsBeforeVoice = h.calls.length;

  await h.click('Talk through small steps');
  assert.equal(h.carousel().host, carouselHost);
  assert.equal(h.carousel().scrollLeft, offset);
  assert.deepEqual(selected(), ['Show Concept 2']);
  assert.deepEqual(h.rows(), rows);
  for (const label of ['Suggested', 'Tagged', 'Show Concept 1', 'Show Concept 2', 'Show Concept 3']) assert.ok(h.buttons().some(button => button.label === label && !button.disabled));
  await h.click('Stop coach');
  assert.ok(h.buttons().some(button => button.label === 'Start coach' && !button.pressed));
  await h.click('Start coach');
  assert.ok(h.buttons().some(button => button.label === 'Stop coach' && button.pressed));
  assert.equal(h.carousel().host, carouselHost);
  assert.equal(h.carousel().scrollLeft, offset);
  assert.deepEqual(h.rows(), rows);
  assert.deepEqual(selected(), ['Show Concept 2']);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 0 }, 'Pausing reuses the conversation rather than remounting it');
  await h.advanceTime(200);
  assert.equal(h.calls.length, callsBeforeVoice);
});

test('Suggested and Tagged remain usable while the same header voice session stays mounted', async t => {
  const data = sample({ offTrackCount: 3 });
  data.working_on_concepts = [1, 2].map(index => ({
    pillar_key: 'recovery', concept_key: `saved_${index}`, label: `Saved ${index}`, score: 10 + index,
    status: 'off_track', is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: 'recovery', conceptKey: `saved_${index}` }),
  }));
  data.review.working_on_count = 2;
  const h = harness(async () => structuredClone(data));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Show Concept 2');
  await h.click('Talk through small steps');
  const session = h.conversation();
  await h.click('Suggested');
  assert.deepEqual(h.conversation(), session);
  assert.deepEqual(h.buttons().filter(button => button.current === 'true').map(button => button.label), ['Show Concept 2']);
  await h.click('Tagged');
  assert.deepEqual(h.conversation(), session);
  assert.deepEqual(h.rows().map(row => row.label), ['Saved 1: tagged', 'Saved 2: tagged']);
  await h.click('Show Saved 2');
  await h.click('Tagged');
  assert.deepEqual(h.buttons().filter(button => button.current === 'true').map(button => button.label), ['Show Saved 2']);
  await h.click('Suggested');
  assert.deepEqual(h.conversation(), session);
  assert.ok(h.buttons().find(button => button.label === 'Suggested').pressed);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 0 });
  assert.equal(coachingCalls(h).length, 1, 'Changing tabs while coaching never generates a new small step');
});

test('starting the header coach does not cancel a swipe to an explicitly selected concept', async t => {
  const h = harness(async () => sample({ offTrackCount: 3 }));
  t.after(() => h.unmount()); await h.flush();
  const offset = h.carousel().offsets[1];
  await h.scrollConcepts(offset);
  await h.advanceTime(150);
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Talk through small steps');
  await h.advanceTime(50);
  assert.equal(coachingCalls(h).length, 1, 'The existing user swipe still selects the visible concept');
  assert.deepEqual(h.buttons().filter(button => button.current === 'true').map(button => button.label), ['Show Concept 2']);
  assert.equal(h.carousel().scrollLeft, offset);
  assert.match(h.rows()[1].bodyText, /AI step for concept_2/);
});

test('generating a small step while voice is mounted makes the new reference available without remounting the controls', async t => {
  const h = harness();
  t.after(() => h.unmount()); await h.flush();
  await h.click('Talk through small steps');
  assert.deepEqual(h.conversation().steps, []);
  await h.click('Get small step', 'Concept 1: off track');
  assert.deepEqual(h.conversation().steps, [
    { pillarKey: 'purpose', conceptKey: 'concept_1', guidanceGeneratedAt: '2026-11-18T10:00:00Z', label: 'Concept 1' },
  ]);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 0 });
  assert.equal(coachingCalls(h).length, 1);
});

test('the concept empty state stays visible during voice and refresh and unmount clean up the session', async t => {
  const h = harness(async () => sample({ offTrackCount: 0 }));
  t.after(() => h.unmount()); await h.flush();
  const beforeVoice = h.text();
  await h.click('Talk through small steps');
  assert.equal(h.rows().length, 0);
  assert.equal(h.carousel().exists, false);
  assert.equal(h.text(), beforeVoice);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 0 });
  await h.click('Refresh insights');
  assert.equal(h.conversation(), null);
  assert.deepEqual(h.voiceLifecycles, { mounts: 1, unmounts: 1 });
  assert.ok(h.buttons().some(button => button.label === 'Talk through small steps'));
  await h.click('Talk through small steps');
  h.unmount();
  assert.deepEqual(h.voiceLifecycles, { mounts: 2, unmounts: 2 });
  assert.equal(coachingCalls(h).length, 0);
});
const workingCalls = h => h.calls.filter(call => call.url === '/api/coach-insight/working-on');
const reviewCalls = h => h.calls.filter(call => call.options.method !== 'POST');

test('Insight validates selection and shows scores without generating until a cue card is selected', async t => {
  let resolveSelection;
  const h = harness(() => new Promise(resolve => { resolveSelection = resolve; }));
  t.after(() => h.unmount()); await h.flush();
  assert.equal(coachingCalls(h).length, 0);
  assert.match(h.text(), /Reviewing all your concepts/);
  resolveSelection(sample({ offTrackCount: 3, onTrackCount: 7, unloggedCount: 2 })); await h.flush();
  assert.equal(h.rows().length, 3);
  assert.equal(reviewCalls(h).length, 1);
  assert.equal(reviewCalls(h)[0].url, '/api/coach-insight?userId=42');
  assert.equal(coachingCalls(h).length, 0);
  assert.match(h.rows()[0].text, /20\s*\/\s*100/);
  assert.match(h.rows()[0].headerText, /Concept 1.*20\s*\/\s*100/);
  assert.ok(h.rows()[0].headerButtons.includes('Save Concept 1 to Tagged'));
  assert.doesNotMatch(h.rows()[0].bodyText, /20\s*\/\s*100|Working on this/);
  assert.doesNotMatch(h.text(), /Working on this|Stop working on this/);
  assert.ok(h.buttons().some(button => button.label.startsWith('Refresh insights')));
  assert.doesNotMatch(h.text(), /AI step|PRIVATE TARGET|HIDDEN INSIGHT/);
  await h.click('Get small step', 'Concept 1: off track');
  assert.deepEqual(coachingCalls(h).map(call => ({ url: call.url, cache: call.options.cache, body: JSON.parse(call.options.body) })), [
    { url: '/api/pillar-progress/coaching', cache: 'no-store', body: { userId: '42', pillarKey: 'purpose', conceptKey: 'concept_1', weekStart: '2026-11-16', through: '2026-11-18' } },
  ]);
  assert.match(h.rows()[0].text, /AI step for concept_1/);
  assert.doesNotMatch(h.rows()[1].text, /Preparing guidance|AI step/);
  assert.doesNotMatch(h.rows()[2].text, /Preparing guidance|AI step/);
});

test('client ranks the complete selection before capping three and only generates the chosen concept', async t => {
  const data = sample({ offTrackCount: 8, focusCount: 8 });
  [45, 0, 20, 5, 10, 30, 20, 70].forEach((score, i) => {
    Object.assign(data.available_concepts[i], { score, guidance: 'OLD BANK ADVICE', reflection: 'FIXED QUESTION' });
  });
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  const expected = [2, 4, 5];
  assert.deepEqual(h.rows().map(row => row.label), expected.map(i => `Concept ${i}: off track`));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Show Concept 5');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_5']);
  assert.doesNotMatch(h.text(), /OLD BANK ADVICE|FIXED QUESTION|AI step for concept_[18]/);
});

test('arrows, dots and keyboard select one card and revisiting a loaded card reuses its step', async t => {
  const h = harness(async () => sample({ offTrackCount: 3 }));
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.carousel().description, 'carousel');
  assert.equal(h.carousel().role, 'group');
  assert.equal(h.carousel().tabIndex, 0);
  assert.match(h.carousel().className, /snap-x snap-mandatory/);
  const offsets = h.carousel().offsets;
  assert.deepEqual(offsets, [0, 336, 672]);
  const current = () => h.buttons().filter(button => button.current === 'true').map(button => button.label);
  const button = label => h.buttons().find(button => button.label === label);
  assert.equal(coachingCalls(h).length, 0);
  assert.deepEqual(current(), ['Show Concept 1']);
  assert.equal(button('Previous concept').disabled, true);
  await h.click('Next concept');
  assert.deepEqual(current(), ['Show Concept 2']);
  assert.equal(h.carousel().scrollLeft, offsets[1]);
  assert.equal(h.carousel().scrollCalls.at(-1).behavior, 'smooth');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_2']);
  await h.click('Next concept');
  assert.deepEqual(current(), ['Show Concept 3']);
  assert.equal(button('Next concept').disabled, true);
  const atEnd = h.carousel().scrollCalls.length;
  await h.click('Next concept');
  assert.equal(h.carousel().scrollCalls.length, atEnd);
  await h.click('Previous concept');
  assert.deepEqual(current(), ['Show Concept 2']);
  assert.equal(coachingCalls(h).length, 2);
  await h.click('Show Concept 1');
  assert.deepEqual(current(), ['Show Concept 1']);
  assert.equal(coachingCalls(h).length, 3);
  assert.equal(await h.keyConcepts('End'), true);
  assert.deepEqual(current(), ['Show Concept 3']);
  assert.equal(await h.keyConcepts('Home'), true);
  h.setReducedMotion(true);
  assert.equal(await h.keyConcepts('ArrowRight'), true);
  assert.equal(h.carousel().scrollCalls.at(-1).behavior, 'auto');
  assert.equal(await h.keyConcepts('ArrowRight', { fromChild: true }), false);
  assert.equal(await h.keyConcepts('Enter'), false);
  assert.equal(coachingCalls(h).length, 3);
  assert.equal(reviewCalls(h).length, 1);
});

test('swiping waits for a settled card and never generates intermediate cards', async t => {
  const h = harness(async () => sample({ offTrackCount: 3 }));
  t.after(() => h.unmount()); await h.flush();
  await h.scrollConcepts(h.carousel().offsets[1]);
  await h.advanceTime(150);
  assert.equal(coachingCalls(h).length, 0);
  await h.scrollConcepts(h.carousel().offsets[2]);
  await h.advanceTime(199);
  assert.equal(coachingCalls(h).length, 0);
  await h.advanceTime(1);
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_3']);
  assert.match(h.rows()[2].text, /AI step for concept_3/);
  await h.scrollConcepts(0);
  await h.advanceTime(200);
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_3', 'concept_1']);
});

test('programmatic carousel scrolls and post-save resets never generate replacement suggestions', async t => {
  let data = sample();
  const h = harness(async () => structuredClone(data), undefined, {}, async () => {
    const marked = data.available_concepts[0];
    data.available_concepts = [data.available_concepts[1]];
    data.working_on_concepts = [{ ...marked, is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
      saved_guidance: ai({ pillarKey: marked.pillar_key, conceptKey: marked.concept_key }) }];
    data.review.focus_count = 1; data.review.working_on_count = 1;
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.scrollConcepts(0, { userInitiated: false }); await h.advanceTime(200);
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  await h.scrollConcepts(0, { userInitiated: false }); await h.advanceTime(200);
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_1']);
  assert.deepEqual(h.rows().map(row => row.label), ['Concept 2: off track']);
});

test('only horizontal or shifted wheel movement selects a carousel card', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.wheelConcepts(0, { deltaY: 40 }); await h.advanceTime(200);
  assert.equal(coachingCalls(h).length, 0);
  await h.wheelConcepts(h.carousel().offsets[1], { deltaX: 40 }); await h.advanceTime(200);
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_2']);
  await h.wheelConcepts(0, { deltaY: -40, shiftKey: true }); await h.advanceTime(200);
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_2', 'concept_1']);
});

test('one concept requires explicit selection and has no previous or next buttons', async t => {
  const h = harness(async () => sample({ offTrackCount: 1 }));
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.rows().length, 1);
  assert.equal(h.carousel().description, 'carousel');
  assert.ok(!h.buttons().some(button => ['Previous concept', 'Next concept'].includes(button.label)));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Get small step', 'Concept 1: off track');
  assert.equal(coachingCalls(h).length, 1);
  await h.keyConcepts('Home');
  assert.equal(coachingCalls(h).length, 1);
});

test('Insight and manual guidance display the same action-only small step', async t => {
  const action = { cached: true, action: 'Choose one small way to help someone today.' };
  const h = harness(async () => sample({ offTrackCount: 1 }), async body => ai(body, action));
  const concept = {
    concept_key: 'concept_1', label: 'Concept 1', helper: 'Question?', score: 20, status: 'red', answered_days_count: 1,
    scored_days_count: 1, not_applicable_days_count: 0, elapsed_days: 3, contribution_points: 20, days: [],
  };
  const progress = {
    user_id: 42, week: { start: '2026-11-16', end: '2026-11-22', through: '2026-11-18', elapsed_days: 3 },
    pillars: [{ pillar_key: 'purpose', label: 'Purpose', score: 20, status: 'red', concepts: [concept], completed_days_count: 1, elapsed_days: 3 }],
  };
  const manual = componentHarness('src/components/PillarProgressPanel.tsx', async (_url, options) => options.method === 'POST'
    ? ai(JSON.parse(options.body), action) : progress, { initialPillarKey: 'purpose' });
  t.after(() => { h.unmount(); manual.unmount(); });
  await h.flush(); await h.click('Get small step', 'Concept 1: off track');
  await manual.flush(); await manual.click('Concept 1:');
  assert.equal(h.sections().length, 1);
  assert.deepEqual(h.sections(), manual.sections());
  assert.match(h.sections()[0].className, /guidance-reveal/);
  assert.equal(h.cards()[0].className, manual.cards()[0].className);
  assert.match(h.rows()[0].text, /One small step/);
  assert.ok(h.rows()[0].text.includes(action.action));
  assert.doesNotMatch(h.text(), /A moment to reflect|HIDDEN INSIGHT|AI reflection|What would help you work towards/);
});

test('a failed selected card retries only its own small-step request', async t => {
  const attempts = new Map();
  const h = harness(async () => sample(), async body => {
    const attempt = (attempts.get(body.conceptKey) || 0) + 1; attempts.set(body.conceptKey, attempt);
    if (attempt === 1) return Response.json({ error: 'AI guidance is unavailable right now.' }, { status: 503 });
    return ai(body);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Get small step', 'Concept 1: off track');
  assert.match(h.rows()[0].text, /AI guidance is unavailable/);
  assert.doesNotMatch(h.rows()[1].text, /Preparing guidance|AI step/);
  await h.click('Try again', 'Concept 1: off track');
  assert.match(h.rows()[0].text, /AI step for concept_1/);
  assert.deepEqual([...attempts], [['concept_1', 2]]);
  assert.equal(reviewCalls(h).length, 1);
  assert.equal(coachingCalls(h)[0].options.signal.aborted, false, 'A settled request releases its cancellation listeners before retry');
});

test('non-AI, blank, mismatched and stale actions never become substitute advice', async t => {
  for (const override of [
    { source: 'library' }, { action: '' }, { action: '  ' }, { action: null },
    { pillar_key: 'nutrition' }, { concept_key: 'other_concept' }, { week_start: '2026-11-09' }, { through: '2026-11-19' },
  ]) {
    const data = sample({ offTrackCount: 1 });
    data.available_concepts[0].guidance = 'OLD LIBRARY BODY';
    const h = harness(async () => data, async body => ai(body, override));
    t.after(() => h.unmount()); await h.flush(); await h.click('Get small step', 'Concept 1: off track');
    assert.ok(h.roles().includes('alert'));
    assert.equal(h.sections().length, 0);
    assert.doesNotMatch(h.text(), /OLD LIBRARY BODY|AI step|What would help you work towards/);
  }
});

test('refresh reloads selection, cancels pending guidance and waits for a new card selection', async t => {
  const pending = [];
  const h = harness(async () => sample({ offTrackCount: 1 }), (body, options) => new Promise(resolve => pending.push({ body, options, resolve })));
  t.after(() => h.unmount()); await h.flush(); await h.click('Get small step', 'Concept 1: off track');
  assert.equal(pending.length, 1);
  await h.click('Refresh insights');
  assert.equal(pending[0].options.signal.aborted, true);
  assert.equal(reviewCalls(h).length, 2);
  assert.equal(coachingCalls(h).length, 1);
  pending[0].resolve(ai(pending[0].body, { action: 'OLD AFTER REFRESH' })); await h.flush();
  assert.doesNotMatch(h.text(), /OLD AFTER REFRESH/);
  await h.click('Get small step', 'Concept 1: off track');
  assert.equal(coachingCalls(h).length, 2);
});

test('on-track, incomplete and neutral reviews generate no AI or corrective cards', async t => {
  for (const [data, title] of [
    [sample({ offTrackCount: 0, onTrackCount: 8 }), "You're on track"],
    [sample({ offTrackCount: 0, onTrackCount: 3, unloggedCount: 2 }), 'More data needed'],
    [sample({ offTrackCount: 0, onTrackCount: 0, unloggedCount: 4 }), 'More data needed'],
    [sample({ offTrackCount: 0, onTrackCount: 0, notApplicableCount: 7 }), 'No guidance needed'],
  ]) {
    const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
    assert.ok(h.text().includes(title));
    assert.equal(coachingCalls(h).length, 0);
    assert.equal(h.rows().length, 0);
    assert.doesNotMatch(h.text(), /One small step|AI step/);
  }
});

test('invalid review data never reaches AI or exposes another member', async t => {
  const mutations = [
    data => { data.user_id = 99; }, data => { data.review.reviewed_count++; },
    data => { data.review.status = 'on_track'; }, data => { data.available_concepts.pop(); },
    data => { data.available_concepts[0] = null; }, data => { data.review.focus_count = 0; },
    data => { data.available_concepts[0].score = null; }, data => { data.available_concepts[0].score = 80; },
    data => { data.available_concepts[0].score = -1; }, data => { data.available_concepts[0].score = '20'; },
    data => { data.available_concepts[0].label = ''; }, data => { data.available_concepts[0].concept_key = ''; },
    data => { data.available_concepts[1].concept_key = data.available_concepts[0].concept_key; },
    data => { data.review.week_start_date = '2026-11-31'; }, data => { data.review.through_date = null; },
    data => { data.review.through_date = '2026-11-15'; }, data => { data.review.unlogged_count = -1; },
  ];
  const invalid = mutations.map(mutate => { const data = sample(); mutate(data); return data; });
  for (const data of [{}, null, ...invalid, new Response('not JSON')]) {
    const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
    assert.ok(h.roles().includes('alert'));
    assert.equal(h.rows().length, 0);
    assert.equal(coachingCalls(h).length, 0);
  }
});

test('failed selection retries without server details or automatic AI generation', async t => {
  let attempts = 0;
  const h = harness(async () => ++attempts === 1 ? new Response('PRIVATE SERVER DETAIL', { status: 503 }) : sample());
  t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /Could not load your insights/);
  assert.doesNotMatch(h.text(), /PRIVATE/);
  await h.click('Try again');
  assert.equal(reviewCalls(h).length, 2);
  assert.equal(coachingCalls(h).length, 0);
  assert.equal(reviewCalls(h)[0].options.signal.aborted, true);
  const network = harness(async () => { throw new Error('PRIVATE NETWORK DETAIL'); });
  t.after(() => network.unmount()); await network.flush();
  assert.doesNotMatch(network.text(), /PRIVATE NETWORK DETAIL/);
});

test('changing members cancels pending guidance and removes loaded old guidance', async t => {
  const pending = [];
  const h = harness(async url => sample({ userId: Number(new URL(url, 'https://app.test').searchParams.get('userId')), offTrackCount: 1 }),
    (body, options) => new Promise(resolve => pending.push({ body, options, resolve })));
  t.after(() => h.unmount()); await h.flush(); await h.click('Get small step', 'Concept 1: off track');
  const offset = h.renders.length;
  await h.update({ userId: '43' });
  assert.equal(pending[0].options.signal.aborted, true);
  assert.equal(pending.length, 1);
  pending[0].resolve(ai(pending[0].body, { action: 'STALE MEMBER ADVICE' })); await h.flush();
  assert.doesNotMatch(h.renders.slice(offset).join('\n'), /STALE MEMBER ADVICE/);
  await h.click('Get small step', 'Concept 1: off track');
  assert.equal(pending[1].body.userId, '43');
  pending[1].resolve(ai(pending[1].body, { action: 'CURRENT MEMBER ADVICE' })); await h.flush();
  assert.match(h.text(), /CURRENT MEMBER ADVICE/);
  const nextOffset = h.renders.length;
  await h.update({ userId: '44' });
  assert.doesNotMatch(h.renders.slice(nextOffset).join('\n'), /CURRENT MEMBER ADVICE|STALE MEMBER ADVICE/);
  await h.click('Get small step', 'Concept 1: off track');
  h.unmount(); pending[2].resolve(ai(pending[2].body)); await h.flush();
  assert.equal(pending[2].options.signal.aborted, true);
  assert.equal(h.updatesAfterUnmount(), 0);
});

test('late review responses and settled-swipe timers cannot start generation after member change or unmount', async () => {
  const pending = [];
  const h = harness((url, options) => new Promise(resolve => pending.push({ url, options, resolve })));
  await h.flush(); await h.update({ userId: '43' });
  assert.equal(pending[0].options.signal.aborted, true);
  pending[0].resolve(sample()); await h.flush();
  assert.equal(coachingCalls(h).length, 0);
  assert.match(h.text(), /Reviewing all your concepts/);
  h.unmount(); pending[1].resolve(sample({ userId: 43 })); await h.flush();
  assert.equal(pending[1].options.signal.aborted, true);
  assert.equal(coachingCalls(h).length, 0);
  assert.equal(h.updatesAfterUnmount(), 0);
  const swiping = harness(async () => sample());
  await swiping.flush(); await swiping.scrollConcepts(swiping.carousel().offsets[1]);
  swiping.unmount(); await swiping.advanceTime(200);
  assert.equal(coachingCalls(swiping).length, 0);
  assert.equal(swiping.updatesAfterUnmount(), 0);
});

test('first-day, prior-week fallback and cross-month selections request guidance for the reviewed period', async t => {
  for (const [start, through] of [
    ['2026-11-16', '2026-11-16'], ['2026-11-16', '2026-11-22'], ['2026-10-26', '2026-11-01'],
  ]) {
    const data = sample({ offTrackCount: 1 });
    data.review.week_start_date = start; data.review.through_date = through;
    const h = harness(async () => data, async body => ai(body, { week_start: start, through }));
    t.after(() => h.unmount()); await h.flush(); await h.click('Get small step', 'Concept 1: off track');
    assert.match(h.text(), /AI step for concept_1/);
    assert.equal(coachingCalls(h).length, 1);
    const body = JSON.parse(coachingCalls(h)[0].options.body);
    assert.equal(body.weekStart, start);
    assert.equal(body.through, through);
  }
});

test('bookmark preserves the exact displayed step in Tagged, frees its suggestion slot and supports removal', async t => {
  let data = sample();
  const saved = structuredClone(data.available_concepts[0]);
  const frozen = ai({ pillarKey: 'purpose', conceptKey: 'concept_1' }, { action: 'THE EXACT STEP THE MEMBER SAVED' });
  const h = harness(async () => structuredClone(data), async body => ai(body, { action: frozen.action }), {}, async body => {
    assert.equal(body.action, undefined, 'Clients cannot supply their own saved advice');
    assert.equal(body.savedGuidance, undefined);
    if (body.workingOn) {
      assert.equal(body.guidanceGeneratedAt, frozen.generated_at);
      data.available_concepts = [data.available_concepts[1]];
      data.working_on_concepts = [{ ...saved, is_working_on: true, saved_at: '2026-11-18T10:01:00Z', saved_guidance: frozen }];
      data.review.focus_count = 1; data.review.working_on_count = 1;
    } else {
      data.available_concepts = [{ ...saved, is_working_on: false }, ...data.available_concepts];
      data.working_on_concepts = [];
      data.review.focus_count = 2; data.review.working_on_count = 0;
    }
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Get small step', 'Concept 1: off track');
  assert.ok(h.text().includes(frozen.action));
  await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  assert.deepEqual(JSON.parse(workingCalls(h)[0].options.body), {
    userId: '42', pillarKey: 'purpose', conceptKey: 'concept_1', workingOn: true, guidanceGeneratedAt: frozen.generated_at,
  });
  assert.equal(coachingCalls(h).length, 1);
  assert.ok(!h.rows().some(row => row.label === 'Concept 1: off track'));
  await h.click('Tagged');
  assert.ok(h.text().includes(frozen.action));
  assert.ok(h.rows().some(row => row.headerButtons.includes('Remove Concept 1 from Tagged')));
  assert.equal(coachingCalls(h).length, 1);
  await h.click('Suggested');
  await h.click('Tagged');
  assert.ok(h.text().includes(frozen.action));
  assert.equal(coachingCalls(h).length, 1);
  data.review.week_start_date = '2026-11-23'; data.review.through_date = '2026-11-25';
  await h.click('Refresh insights');
  await h.click('Tagged');
  assert.ok(h.text().includes(frozen.action), 'Saved advice is a snapshot, not current-week generation');
  assert.equal(coachingCalls(h).length, 1);
  const reopened = harness(async () => structuredClone(data), async () => assert.fail('Opening Tagged must use the server snapshot'));
  t.after(() => reopened.unmount()); await reopened.flush(); await reopened.click('Tagged');
  assert.ok(reopened.text().includes(frozen.action));
  assert.match(reopened.rows()[0].headerText, /Concept 1.*20\s*\/\s*100/);
  assert.equal(coachingCalls(reopened).length, 0);
  await h.click('Remove Concept 1 from Tagged');
  assert.equal(JSON.parse(workingCalls(h)[1].options.body).workingOn, false);
  await h.click('Suggested');
  assert.deepEqual(h.rows().map(row => row.label), ['Concept 1: off track', 'Concept 2: off track']);
  assert.equal(coachingCalls(h).length, 1);
});

test('unsaved small steps survive Tagged tab navigation and remount within the same member reporting period', async t => {
  const storage = new Map();
  const first = harness(async () => sample(), async body => ai(body, { action: 'KEEP THIS STEP WHILE NAVIGATING' }), {}, undefined, { storage });
  t.after(() => first.unmount()); await first.flush();
  await first.click('Get small step', 'Concept 1: off track');
  assert.ok(first.text().includes('KEEP THIS STEP WHILE NAVIGATING'));
  await first.click('Tagged');
  await first.click('Suggested');
  assert.ok(first.text().includes('KEEP THIS STEP WHILE NAVIGATING'));
  assert.equal(coachingCalls(first).length, 1);
  first.unmount();
  const remounted = harness(async () => sample(), async () => assert.fail('Remount should reuse the generated step'), {}, undefined, { storage });
  t.after(() => remounted.unmount()); await remounted.flush();
  assert.ok(remounted.text().includes('KEEP THIS STEP WHILE NAVIGATING'));
  assert.equal(coachingCalls(remounted).length, 0);
});

test('returning to Insight restores the Tagged tab and selected saved concept without generation', async t => {
  const storage = new Map();
  const data = sample({ offTrackCount: 2, focusCount: 0 });
  data.review.working_on_count = 2;
  data.working_on_concepts = sample().available_concepts.map(concept => ({
    ...concept, is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: concept.pillar_key, conceptKey: concept.concept_key }, {
      action: `SAVED STEP FOR ${concept.label}`,
    }),
  }));
  const first = harness(async () => structuredClone(data), undefined, {}, undefined, { storage });
  await first.flush(); await first.click('Tagged'); await first.click('Show Concept 2');
  assert.equal(coachingCalls(first).length, 0); first.unmount();
  const reopened = harness(async () => structuredClone(data), async () => assert.fail('Returning must use saved guidance'), {}, undefined, { storage });
  t.after(() => reopened.unmount()); await reopened.flush();
  assert.ok(reopened.buttons().find(button => button.label === 'Tagged').pressed);
  assert.deepEqual(reopened.buttons().filter(button => button.current === 'true').map(button => button.label), ['Show Concept 2']);
  assert.equal(reopened.carousel().scrollLeft, reopened.carousel().offsets[1]);
  assert.ok(reopened.text().includes('SAVED STEP FOR Concept 2'));
  assert.equal(coachingCalls(reopened).length, 0);
});

test('switching to Tagged during a bookmark write preserves the newer tab choice on remount', async t => {
  const storage = new Map();
  let data = sample(), completeSave;
  const original = structuredClone(data.available_concepts[0]);
  const h = harness(async () => structuredClone(data), undefined, {}, () => new Promise(resolve => { completeSave = resolve; }), { storage });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Save Concept 1 to Tagged');
  await h.click('Tagged');
  data.available_concepts.shift(); data.review.focus_count = 1; data.review.working_on_count = 1;
  data.working_on_concepts = [{
    ...original, is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
    saved_guidance: ai({ pillarKey: 'purpose', conceptKey: 'concept_1' }),
  }];
  completeSave(structuredClone(data)); await h.flush();
  assert.ok(h.buttons().find(button => button.label === 'Tagged').pressed);
  h.unmount();
  const reopened = harness(async () => structuredClone(data), async () => assert.fail('Saved advice must not regenerate'), {}, undefined, { storage });
  t.after(() => reopened.unmount()); await reopened.flush();
  assert.ok(reopened.buttons().find(button => button.label === 'Tagged').pressed);
  assert.match(reopened.text(), /AI step for concept_1/);
  assert.equal(coachingCalls(reopened).length, 0);
});

test('session-persisted generated steps remain isolated by member and reporting period', async t => {
  const storage = new Map();
  const first = harness(async () => sample(), async body => ai(body, { action: 'PRIVATE MEMBER42 STEP' }), {}, undefined, { storage });
  await first.flush(); await first.click('Get small step', 'Concept 1: off track'); first.unmount();
  const other = harness(async () => sample({ userId: 43 }), undefined, { userId: '43' }, undefined, { storage });
  t.after(() => other.unmount()); await other.flush();
  assert.doesNotMatch(other.text(), /PRIVATE MEMBER42/);
  assert.equal(coachingCalls(other).length, 0);
  const nextWeekData = sample(); nextWeekData.review.week_start_date = '2026-11-23'; nextWeekData.review.through_date = '2026-11-25';
  const nextWeek = harness(async () => nextWeekData, undefined, {}, undefined, { storage });
  t.after(() => nextWeek.unmount()); await nextWeek.flush();
  assert.doesNotMatch(nextWeek.text(), /PRIVATE MEMBER42/);
  assert.equal(coachingCalls(nextWeek).length, 0);
});

test('malformed browser cache is ignored without preventing card selection', async t => {
  const storage = new Map();
  const first = harness(async () => sample(), undefined, {}, undefined, { storage });
  await first.flush(); await first.click('Get small step', 'Concept 1: off track'); first.unmount();
  assert.ok(storage.size > 0);
  for (const key of storage.keys()) storage.set(key, 'not JSON');
  const next = harness(async () => sample(), undefined, {}, undefined, { storage });
  t.after(() => next.unmount()); await next.flush();
  assert.ok(!next.roles().includes('alert'));
  assert.equal(coachingCalls(next).length, 0);
  await next.click('Get small step', 'Concept 1: off track');
  assert.match(next.rows()[0].text, /AI step for concept_1/);
});

test('refresh retains unchanged generated steps but changed evidence waits for a fresh selection', async t => {
  let data = sample({ offTrackCount: 1 });
  let generations = 0;
  const h = harness(async () => structuredClone(data), async body => ai(body, {
    action: ++generations === 1 ? 'STEP FOR THE ORIGINAL ANSWERS' : 'STEP FOR THE UPDATED ANSWERS',
  }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Get small step', 'Concept 1: off track');
  await h.click('Refresh insights');
  assert.ok(h.text().includes('STEP FOR THE ORIGINAL ANSWERS'));
  assert.equal(coachingCalls(h).length, 1);
  data.available_concepts[0].score = 35;
  await h.click('Refresh insights');
  assert.doesNotMatch(h.text(), /STEP FOR THE ORIGINAL ANSWERS/);
  assert.equal(coachingCalls(h).length, 1);
  await h.click('Get small step', 'Concept 1: off track');
  assert.ok(h.text().includes('STEP FOR THE UPDATED ANSWERS'));
  assert.equal(coachingCalls(h).length, 2);
});

test('a bookmark response with changed evidence invalidates another loaded step even when its score is unchanged', async t => {
  let data = sample(), firstConceptGenerations = 0;
  data.available_concepts[0].evidence_signature = 'original-answers';
  const second = structuredClone(data.available_concepts[1]);
  const h = harness(async () => structuredClone(data), async body => ai(body, {
    action: body.conceptKey === 'concept_1'
      ? ++firstConceptGenerations === 1 ? 'STEP FOR THE OLD SAME-SCORE ANSWERS' : 'STEP FOR THE NEW SAME-SCORE ANSWERS'
      : 'THE SECOND CONCEPT SAVED STEP',
  }), {}, async () => {
    data.available_concepts = [{ ...data.available_concepts[0], evidence_signature: 'updated-answers' }];
    data.working_on_concepts = [{ ...second, is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
      saved_guidance: ai({ pillarKey: 'purpose', conceptKey: 'concept_2' }, { action: 'THE SECOND CONCEPT SAVED STEP' }) }];
    data.review.focus_count = 1; data.review.working_on_count = 1;
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Get small step', 'Concept 1: off track');
  assert.ok(h.text().includes('STEP FOR THE OLD SAME-SCORE ANSWERS'));
  await h.click('Save Concept 2 to Tagged', 'Concept 2: off track');
  assert.doesNotMatch(h.text(), /STEP FOR THE OLD SAME-SCORE ANSWERS/);
  assert.match(h.rows()[0].headerText, /20\s*\/\s*100/);
  assert.equal(coachingCalls(h).length, 2);
  await h.click('Get small step', 'Concept 1: off track');
  assert.ok(h.text().includes('STEP FOR THE NEW SAME-SCORE ANSWERS'));
  assert.equal(coachingCalls(h).length, 3);
});

test('saved historical or inactive concepts remain accessible with their original step outside the current review pool', async t => {
  const data = sample({ offTrackCount: 0, onTrackCount: 0 });
  data.working_on_concepts = [{
    pillar_key: 'reflection', pillar_label: 'Reflection', concept_key: 'self_awareness', label: 'Original concept title',
    score: 20, status: 'off_track', is_working_on: true, is_historical: true, saved_at: '2026-11-11T10:00:00Z',
    saved_guidance: ai({ pillarKey: 'reflection', conceptKey: 'self_awareness' }, {
      week_start: '2026-11-09', through: '2026-11-11', action: 'THE ORIGINAL SAVED HISTORICAL STEP',
    }),
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  assert.ok(!h.roles().includes('alert'));
  await h.click('Tagged');
  assert.ok(h.text().includes('Original concept title'));
  assert.ok(h.text().includes('THE ORIGINAL SAVED HISTORICAL STEP'));
  assert.match(h.rows()[0].headerText, /20\s*\/\s*100/);
  assert.equal(coachingCalls(h).length, 0);
  assert.ok(!h.buttons().some(button => button.label.startsWith('Get small step')));
});

test('legacy unscored saved concepts remain removable without automatic AI generation', async t => {
  const data = sample({ offTrackCount: 0, onTrackCount: 1, unloggedCount: 1 });
  data.working_on_concepts = [{
    pillar_key: 'purpose', pillar_label: 'Purpose', concept_key: 'saved_concept', label: 'Saved concept',
    score: null, status: 'unlogged', is_working_on: true,
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  await h.click('Tagged');
  assert.ok(h.rows().some(row => row.text.includes('Saved concept')));
  assert.ok(!h.buttons().some(button => button.label.startsWith('Get small step')));
  assert.ok(h.buttons().some(button => button.label.startsWith('Remove Saved concept from Tagged')));
  assert.equal(coachingCalls(h).length, 0);
});

test('a legacy concept bookmark with saved_at gains a durable exact step only after explicit selection', async t => {
  let data = sample({ offTrackCount: 1, focusCount: 0 });
  data.review.working_on_count = 1;
  data.working_on_concepts = [{ ...sample().available_concepts[0], is_working_on: true, saved_at: '2026-11-17T09:00:00Z' }];
  const step = ai({ pillarKey: 'purpose', conceptKey: 'concept_1' }, { action: 'THE EXPLICITLY CHOSEN LEGACY STEP' });
  const h = harness(async () => structuredClone(data), async () => step, {}, async body => {
    assert.equal(body.workingOn, true);
    assert.equal(body.guidanceGeneratedAt, step.generated_at);
    data.working_on_concepts[0] = { ...data.working_on_concepts[0], saved_at: '2026-11-18T10:01:00Z', saved_guidance: step };
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush(); await h.click('Tagged');
  assert.equal(coachingCalls(h).length, 0);
  assert.equal(workingCalls(h).length, 0);
  await h.click('Get small step');
  assert.ok(h.text().includes(step.action));
  assert.equal(coachingCalls(h).length, 1);
  assert.equal(workingCalls(h).length, 1);
  const reopened = harness(async () => structuredClone(data), async () => assert.fail('The upgraded bookmark must use its saved step'));
  t.after(() => reopened.unmount()); await reopened.flush(); await reopened.click('Tagged');
  assert.ok(reopened.text().includes(step.action));
  assert.equal(coachingCalls(reopened).length, 0);
});

test('malformed or mismatched saved steps are never rendered for another concept', async t => {
  for (const override of [
    { source: 'library' }, { action: ' ' }, { concept_key: 'other_concept' },
    { pillar_key: 'nutrition' }, { week_start: 'invalid' }, { through: '2026-11-31' },
  ]) {
    const data = sample({ offTrackCount: 1, focusCount: 0 });
    data.review.working_on_count = 1;
    data.working_on_concepts = [{
      ...sample().available_concepts[0], is_working_on: true, saved_at: '2026-11-18T10:01:00Z',
      saved_guidance: ai({ pillarKey: 'purpose', conceptKey: 'concept_1' }, { action: 'MISMATCHED SAVED PRIVATE STEP', ...override }),
    }];
    const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
    assert.doesNotMatch(h.text(), /MISMATCHED SAVED PRIVATE STEP/);
    assert.ok(h.roles().includes('alert'));
    assert.equal(coachingCalls(h).length, 0);
  }
});

test('a failed bookmark update stays retryable and does not discard its generated step', async t => {
  const h = harness(async () => sample(), undefined, {}, async () => Response.json({ error: 'Could not save your focus.' }, { status: 503 }));
  t.after(() => h.unmount()); await h.flush(); await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  assert.ok(h.roles().includes('alert'));
  assert.ok(h.rows().some(row => row.label === 'Concept 1: off track'));
  assert.match(h.rows()[0].text, /AI step for concept_1/);
  assert.equal(coachingCalls(h).length, 1);
  assert.equal(workingCalls(h).length, 1);
});

test('bookmark waits for its chosen step and member changes cancel generation before any write', async t => {
  let pending;
  const h = harness(async url => sample({ userId: Number(new URL(url, 'https://app.test').searchParams.get('userId')) }),
    (body, options) => new Promise(resolve => { pending = { body, options, resolve }; }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_1']);
  assert.equal(workingCalls(h).length, 0);
  await h.update({ userId: '43' });
  assert.equal(pending.options.signal.aborted, true);
  pending.resolve(ai(pending.body, { action: 'OLD MEMBER STEP MUST NEVER BE SAVED' })); await h.flush();
  assert.equal(workingCalls(h).length, 0);
  assert.doesNotMatch(h.text(), /OLD MEMBER STEP/);
});

test('bookmark never writes a reference for invalid generated guidance', async t => {
  const h = harness(async () => sample(), async body => ai(body, { concept_key: 'another_concept' }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  assert.ok(h.roles().includes('alert'));
  assert.equal(coachingCalls(h).length, 1);
  assert.equal(workingCalls(h).length, 0);
});

test('all off-track concepts can be tagged without making the review invalid', async t => {
  const data = sample({ offTrackCount: 1, focusCount: 0 });
  data.working_on_concepts = [{
    pillar_key: 'purpose', pillar_label: 'Purpose', concept_key: 'saved_concept', label: 'Saved concept',
    score: 20, status: 'off_track', is_working_on: true,
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  assert.ok(!h.roles().includes('alert'));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Tagged');
  assert.ok(h.rows().some(row => row.text.includes('Saved concept')));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Get small step');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['saved_concept']);
});

test('member changes cancel a bookmark write and ignore its late response', async t => {
  let pending;
  const h = harness(async url => sample({ userId: Number(new URL(url, 'https://app.test').searchParams.get('userId')) }), undefined, {},
    (body, options) => new Promise(resolve => { pending = { body, options, resolve }; }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Save Concept 1 to Tagged', 'Concept 1: off track');
  await h.update({ userId: '43' });
  assert.equal(pending.options.signal.aborted, true);
  const old = sample();
  old.available_concepts = [old.available_concepts[1]]; old.review.focus_count = 1;
  old.working_on_concepts = [{ ...sample().available_concepts[0], label: 'OLD MEMBER FOCUS', is_working_on: true }];
  old.review.working_on_count = 1;
  pending.resolve(old); await h.flush();
  assert.doesNotMatch(h.text(), /OLD MEMBER FOCUS/);
  await h.click('Tagged');
  assert.doesNotMatch(h.text(), /OLD MEMBER FOCUS/);
  assert.equal(coachingCalls(h).length, 1);
});
