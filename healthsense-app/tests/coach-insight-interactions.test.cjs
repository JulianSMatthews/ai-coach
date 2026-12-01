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

function sample({ userId = 42, offTrackCount = 2, onTrackCount = 2, unloggedCount = 0, notApplicableCount = 0, focusCount = Math.min(offTrackCount, 6) } = {}) {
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
    cached: false, generated_at: '2026-11-18T10:00:00',
    action: `AI step for ${body.conceptKey}.`, ...extra,
  };
}

function componentHarness(componentPath, request, initialProps = {}) {
  const instances = new Map(), modules = new Map(), hosts = new Map(), calls = [], renders = [], frames = [];
  const timers = new Map();
  let clock = 0, nextTimer = 1;
  const schedule = (fn, delay = 0) => { const id = nextTimer++; timers.set(id, { fn, due: clock + delay }); return id; };
  const cancel = id => timers.delete(id);
  let active, effects = [], dirty = true, tree, unmounted = false, updatesAfterUnmount = 0, reducedMotion = false, seenHosts;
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
      window: { matchMedia: () => ({ matches: reducedMotion }), setTimeout: schedule, clearTimeout: cancel },
      require(name) {
        if (name === 'react') return react;
        if (name.endsWith('.module.css')) return { default: styles };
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
      scrollLeft: 0, clientWidth: 320, scrollCalls: [], focus() {},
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
    calls, renders, flush, text: () => text(tree).replace(/\s+/g, ' ').trim(), updatesAfterUnmount: () => updatesAfterUnmount,
    rows: () => all(tree, node => node.type === 'article').map(node => ({
      label: node.props['aria-label'], text: text(node), className: node.props.className,
      description: node.props['aria-roledescription'],
    })),
    cards: () => all(tree, node => node.type === 'article').map(canonical),
    guidanceRegions: () => all(tree, node => node.props?.role === 'region').map(node => ({
      label: node.props['aria-label'], tabIndex: node.props.tabIndex,
      live: node.props['aria-live'], busy: node.props['aria-busy'],
    })),
    sections: () => all(tree, node => node.props?.className?.split(' ').includes('guidance-reveal')).map(canonical),
    roles: () => all(tree, node => node.props?.role).map(node => node.props.role),
    buttons: () => all(tree, node => node.type === 'button').map(node => ({
      label: node.props['aria-label'] || text(node).trim(), disabled: Boolean(node.props.disabled), current: node.props['aria-current'],
      selected: node.props['aria-selected'], pressed: node.props['aria-pressed'],
    })),
    carousel: () => {
      const section = all(tree, node => node.props?.['aria-label'] === 'Concept insights')[0];
      const scroller = all(tree, node => node.props?.['aria-label'] === 'Concept cards')[0];
      return {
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

function harness(reviewRequest = async () => sample(), coachRequest = async body => ai(body), props = {}, workingRequest = async () => sample()) {
  return componentHarness('src/components/CoachInsightPanel.tsx', (url, options, attempt) => url === '/api/coach-insight/working-on'
    ? workingRequest(JSON.parse(options.body), options, attempt)
    : options.method === 'POST' ? coachRequest(JSON.parse(options.body), options, attempt)
    : reviewRequest(url, options, attempt), props);
}
const coachingCalls = h => h.calls.filter(call => call.url === '/api/pillar-progress/coaching');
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
  assert.ok(h.buttons().some(button => button.label.startsWith('Refresh insights')));
  assert.doesNotMatch(h.text(), /AI step|PRIVATE TARGET|HIDDEN INSIGHT/);
  await h.click('Get small step', 'Concept 1: off track');
  assert.deepEqual(coachingCalls(h).map(call => ({ url: call.url, cache: call.options.cache, body: JSON.parse(call.options.body) })), [
    { url: '/api/pillar-progress/coaching', cache: 'no-store', body: { userId: '42', pillarKey: 'purpose', conceptKey: 'concept_1' } },
  ]);
  assert.match(h.rows()[0].text, /AI step for concept_1/);
  assert.doesNotMatch(h.rows()[1].text, /Preparing guidance|AI step/);
  assert.doesNotMatch(h.rows()[2].text, /Preparing guidance|AI step/);
});

test('client ranks the complete selection before capping six and only generates the chosen concept', async t => {
  const data = sample({ offTrackCount: 8, focusCount: 8 });
  [45, 0, 20, 5, 10, 30, 20, 70].forEach((score, i) => {
    Object.assign(data.available_concepts[i], { score, guidance: 'OLD BANK ADVICE', reflection: 'FIXED QUESTION' });
  });
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  const expected = [2, 4, 5, 3, 7, 6];
  assert.deepEqual(h.rows().map(row => row.label), expected.map(i => `Concept ${i}: off track`));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Show Concept 7');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['concept_7']);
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

test('programmatic carousel scrolls and post-save resets do not generate steps', async t => {
  let data = sample();
  const h = harness(async () => structuredClone(data), undefined, {}, async () => {
    const marked = data.available_concepts[0];
    data.available_concepts = [data.available_concepts[1]];
    data.working_on_concepts = [{ ...marked, is_working_on: true }];
    data.review.focus_count = 1; data.review.working_on_count = 1;
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.scrollConcepts(0, { userInitiated: false }); await h.advanceTime(200);
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Working on this', 'Concept 1: off track');
  await h.scrollConcepts(0, { userInitiated: false }); await h.advanceTime(200);
  assert.equal(coachingCalls(h).length, 0);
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
  assert.equal(coachingCalls(h)[0].options.signal.aborted, true);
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

test('first-day and cross-month selections accept action-only responses for the same reporting period', async t => {
  for (const [start, through] of [
    ['2026-11-16', '2026-11-16'], ['2026-10-26', '2026-11-01'],
  ]) {
    const data = sample({ offTrackCount: 1 });
    data.review.week_start_date = start; data.review.through_date = through;
    const h = harness(async () => data, async body => ai(body, { week_start: start, through }));
    t.after(() => h.unmount()); await h.flush(); await h.click('Get small step', 'Concept 1: off track');
    assert.match(h.text(), /AI step for concept_1/);
    assert.equal(coachingCalls(h).length, 1);
  }
});

test('Working on this persists a concept, frees its suggestion slot and supports undo', async t => {
  let data = sample();
  const saved = structuredClone(data.available_concepts[0]);
  const h = harness(async () => structuredClone(data), undefined, {}, async body => {
    if (body.workingOn) {
      data.available_concepts = [data.available_concepts[1]];
      data.working_on_concepts = [{ ...saved, is_working_on: true }];
      data.review.focus_count = 1; data.review.working_on_count = 1;
    } else {
      data.available_concepts = [{ ...saved, is_working_on: false }, ...data.available_concepts];
      data.working_on_concepts = [];
      data.review.focus_count = 2; data.review.working_on_count = 0;
    }
    return structuredClone(data);
  });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Working on this', 'Concept 1: off track');
  assert.deepEqual(JSON.parse(workingCalls(h)[0].options.body), { userId: '42', pillarKey: 'purpose', conceptKey: 'concept_1', workingOn: true });
  assert.equal(coachingCalls(h).length, 0);
  assert.ok(!h.rows().some(row => row.label === 'Concept 1: off track'));
  await h.click('Working on');
  assert.ok(h.rows().some(row => row.text.includes('Concept 1')));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Stop working on this');
  assert.equal(JSON.parse(workingCalls(h)[1].options.body).workingOn, false);
  await h.click('Suggested');
  assert.deepEqual(h.rows().map(row => row.label), ['Concept 1: off track', 'Concept 2: off track']);
  await h.click('Refresh insights');
  assert.equal(coachingCalls(h).length, 0);
});

test('Working on restores saved concepts and unscored saved concepts do not generate AI', async t => {
  const data = sample({ offTrackCount: 0, onTrackCount: 1, unloggedCount: 1 });
  data.working_on_concepts = [{
    pillar_key: 'purpose', pillar_label: 'Purpose', concept_key: 'saved_concept', label: 'Saved concept',
    score: null, status: 'unlogged', is_working_on: true,
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  await h.click('Working on');
  assert.ok(h.rows().some(row => row.text.includes('Saved concept')));
  assert.ok(!h.buttons().some(button => button.label.startsWith('Get small step')));
  assert.ok(h.buttons().some(button => button.label.startsWith('Stop working on this')));
  assert.equal(coachingCalls(h).length, 0);
});

test('a failed Working on update stays retryable and does not claim success', async t => {
  const h = harness(async () => sample(), undefined, {}, async () => Response.json({ error: 'Could not save your focus.' }, { status: 503 }));
  t.after(() => h.unmount()); await h.flush(); await h.click('Working on this', 'Concept 1: off track');
  assert.ok(h.roles().includes('alert'));
  assert.ok(h.rows().some(row => row.label === 'Concept 1: off track'));
  assert.equal(coachingCalls(h).length, 0);
  assert.equal(workingCalls(h).length, 1);
});

test('all off-track concepts can be working on without making the review invalid', async t => {
  const data = sample({ offTrackCount: 1, focusCount: 0 });
  data.working_on_concepts = [{
    pillar_key: 'purpose', pillar_label: 'Purpose', concept_key: 'saved_concept', label: 'Saved concept',
    score: 20, status: 'off_track', is_working_on: true,
  }];
  data.review.working_on_count = 1;
  const h = harness(async () => data); t.after(() => h.unmount()); await h.flush();
  assert.ok(!h.roles().includes('alert'));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Working on');
  assert.ok(h.rows().some(row => row.text.includes('Saved concept')));
  assert.equal(coachingCalls(h).length, 0);
  await h.click('Get small step');
  assert.deepEqual(coachingCalls(h).map(call => JSON.parse(call.options.body).conceptKey), ['saved_concept']);
});

test('member changes cancel a Working on write and ignore its late response', async t => {
  let pending;
  const h = harness(async url => sample({ userId: Number(new URL(url, 'https://app.test').searchParams.get('userId')) }), undefined, {},
    (body, options) => new Promise(resolve => { pending = { body, options, resolve }; }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Working on this', 'Concept 1: off track');
  await h.update({ userId: '43' });
  assert.equal(pending.options.signal.aborted, true);
  const old = sample();
  old.available_concepts = [old.available_concepts[1]]; old.review.focus_count = 1;
  old.working_on_concepts = [{ ...sample().available_concepts[0], label: 'OLD MEMBER FOCUS', is_working_on: true }];
  old.review.working_on_count = 1;
  pending.resolve(old); await h.flush();
  assert.doesNotMatch(h.text(), /OLD MEMBER FOCUS/);
  await h.click('Working on');
  assert.doesNotMatch(h.text(), /OLD MEMBER FOCUS/);
  assert.equal(coachingCalls(h).length, 0);
});
