// Exercise the real component with asynchronous requests and React hook state simulated.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compile = filename => ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2017 },
}).outputText;
const componentCode = compile('src/components/PillarProgressPanel.tsx');
const helperCode = compile('src/lib/pillarProgress.ts');
const paletteCode = compile('src/lib/pillars.ts');
const iconCode = compile('src/components/PillarIcon.tsx');
const guidanceIconCode = compile('src/components/GuidanceIcon.tsx');
const guidanceSectionsCode = compile('src/components/ConceptGuidanceSections.tsx');
const guidanceCardCode = compile('src/components/ConceptGuidanceCard.tsx');
const cssModule = { default: new Proxy({ guidanceReveal: 'guidance-reveal', reflectionReveal: 'reflection-reveal' }, {
  get: (classes, name) => classes[name] || String(name),
}) };

function sample() {
  const concept = (key, label, score, extra = {}) => ({
    concept_key: key, label, helper: `Question about ${label.toLowerCase()}?`, score,
    status: score == null ? 'grey' : score === 0 ? 'red' : 'green',
    answered_days_count: 1, scored_days_count: score == null ? 0 : 1,
    not_applicable_days_count: score == null ? 1 : 0, elapsed_days: 3,
    contribution_points: score == null ? null : score / 2,
    days: [{ date: '2026-11-18', label: 'Wed', value_label: score == null ? 'No challenges today' : 'Yes', score, not_applicable: score == null }], ...extra,
  });
  return {
    user_id: 42, week: { start: '2026-11-16', end: '2026-11-22', through: '2026-11-18', elapsed_days: 3 },
    score_explanation: 'Scores use your recorded check-ins.',
    pillars: [{ pillar_key: 'purpose', label: 'Purpose', score: 50, status: 'amber', completed_days_count: 1, elapsed_days: 3,
      score_explanation: 'An average of recorded answers.', concepts: [concept('values_alignment', 'Values', 100), concept('contribution_connection', 'Contribution', 0)] },
      { pillar_key: 'resilience', label: 'Resilience', score: null, status: 'grey', completed_days_count: 1, elapsed_days: 3,
        score_explanation: 'No scored answers.', concepts: [concept('adaptability', 'Adaptability', null)] }],
  };
}

function harness(coachRequest = async body => ({ source: 'ai', pillar_key: body.pillarKey, concept_key: body.conceptKey, week_start: '2026-11-16', through: '2026-11-18', action: `Step for ${body.conceptKey}` }), progressData = sample(), initialProps = {}) {
  let slots = [], cursor = 0, effects = [], dirty = true, tree, unmounted = false;
  let props = { userId: '42', onBack() {}, onEditGoals() {}, ...initialProps };
  const calls = [], frames = [], focused = [];
  const equal = (left, right) => left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
  const react = {
    createElement: require('react').createElement,
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { value: typeof initial === 'function' ? initial() : initial };
      return [slots[index].value, next => {
        const value = typeof next === 'function' ? next(slots[index].value) : next;
        if (!Object.is(value, slots[index].value)) { slots[index].value = value; dirty = true; }
      }];
    },
    useRef(current) { const index = cursor++; return (slots[index] ||= { value: { current } }).value; },
    useMemo(fn, deps) { const index = cursor++; if (!slots[index] || !equal(slots[index].deps, deps)) slots[index] = { value: fn(), deps }; return slots[index].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const index = cursor++;
      if (!slots[index] || !equal(slots[index].deps, deps)) {
        const cleanup = slots[index]?.cleanup;
        slots[index] = { deps, cleanup };
        effects.push(() => { cleanup?.(); slots[index].cleanup = fn(); });
      }
    },
  };
  const fetcher = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.method === 'POST') {
      const result = await coachRequest(JSON.parse(options.body), options);
      return result instanceof Response ? result : Response.json(result);
    }
    const result = typeof progressData === 'function' ? await progressData(url, options) : progressData;
    if (result instanceof Response) return result;
    const data = JSON.parse(JSON.stringify(result)); data.user_id = Number(new URL(url, 'https://app.test').searchParams.get('userId'));
    return Response.json(data);
  };
  const helperExports = {};
  vm.runInNewContext(helperCode, { exports: helperExports, fetch: fetcher, Date, Error, AbortController });
  const paletteExports = {};
  vm.runInNewContext(paletteCode, { exports: paletteExports });
  const iconExports = {};
  vm.runInNewContext(iconCode, { exports: iconExports, require });
  const guidanceIconExports = {};
  vm.runInNewContext(guidanceIconCode, { exports: guidanceIconExports, require });
  const guidanceSectionsExports = {};
  vm.runInNewContext(guidanceSectionsCode, {
    exports: guidanceSectionsExports,
    require(name) {
      if (name === './PillarProgressPanel.module.css') return cssModule;
      return name === '@/components/GuidanceIcon' ? guidanceIconExports : require(name);
    },
  });
  const guidanceCardExports = {};
  vm.runInNewContext(guidanceCardCode, {
    exports: guidanceCardExports,
    require(name) {
      return name === '@/lib/pillars' ? paletteExports : name === '@/lib/pillarProgress' ? helperExports : name === '@/components/PillarIcon' ? iconExports : require(name);
    },
  });
  const exports = {};
  vm.runInNewContext(componentCode, {
    exports, AbortController, URLSearchParams, fetch: fetcher, Error,
    requestAnimationFrame: fn => frames.push(fn),
    require(name) {
      if (name === './PillarProgressPanel.module.css') return cssModule;
      return name === 'react' ? react : name === '@/lib/pillarProgress' ? helperExports : name === '@/lib/pillars' ? paletteExports : name === '@/components/PillarIcon' ? iconExports : name === '@/components/ConceptGuidanceSections' ? guidanceSectionsExports : name === '@/components/ConceptGuidanceCard' ? guidanceCardExports : require(name);
    },
  });
  const text = node => node == null || typeof node === 'boolean' ? '' : Array.isArray(node) ? node.map(text).join(' ') : typeof node === 'object' ? text(node.props?.children) : String(node);
  const all = (node, predicate) => !node || typeof node !== 'object' ? [] : Array.isArray(node) ? node.flatMap(child => all(child, predicate)) : [...(predicate(node) ? [node] : []), ...all(node.props?.children, predicate)];
  const expand = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(expand);
    if (typeof node.type === 'function') return expand(node.type(node.props));
    const element = { ...node, props: { ...node.props, children: expand(node.props?.children) } };
    if (element.props.ref) {
      const host = { focus() { focused.push(element.props['aria-label'] || text(element)); } };
      if (typeof element.props.ref === 'function') element.props.ref(host);
      else element.props.ref.current = host;
    }
    return element;
  };
  const flush = async () => {
    for (let count = 0; count < 20; count++) {
      if (dirty && !unmounted) {
        cursor = 0; dirty = false; tree = expand(exports.default(props));
        const pending = effects; effects = []; pending.forEach(fn => fn());
      }
      frames.splice(0).forEach(fn => fn());
      await new Promise(resolve => setImmediate(resolve));
      if (!dirty || unmounted) return;
    }
    throw new Error('Component did not settle');
  };
  return {
    calls, focused, flush, text: () => text(tree),
    checkins: () => all(tree, node => node.type === 'td' && node.props['data-checkin-date']).map(node => ({
      date: node.props['data-checkin-date'], pillar: node.props['data-checkin-pillar'], state: node.props['data-checkin-state'], label: node.props['aria-label'],
      buttons: all(node, child => child.type === 'button').map(child => ({
        type: child.props.type, label: child.props['aria-label'], className: child.props.className,
      })),
    })),
    checkinDates: () => all(tree, node => node.type === 'time').map(node => ({ date: node.props.dateTime, label: node.props['aria-label'], text: text(node).trim() })),
    pillarMarks: () => all(tree, node => node.props?.['data-pillar-key']).map(node => ({
      key: node.props['data-pillar-key'], state: node.props['data-score-state'], type: node.type,
      disabled: Boolean(node.props.disabled), interactive: typeof node.props.onClick === 'function',
      label: node.props['aria-label'], text: text(node).replace(/\s+/g, ' ').trim(),
      heights: all(node, child => child.props?.style?.height != null).map(child => child.props.style.height),
    })),
    rows: () => all(tree, node => node.type === 'article').map(node => ({
      label: node.props['aria-label'], style: node.props.style, className: node.props.className, text: text(node).replace(/\s+/g, ' ').trim(),
      grids: all(node, child => child.props?.style?.gridTemplateColumns).map(child => child.props.style.gridTemplateColumns),
      buttons: all(node, child => child.type === 'button').map(child => child.props['aria-label'] || text(child).trim()),
      buttonItems: all(node, child => child.type === 'button').map(child => ({ label: child.props['aria-label'] || text(child).trim(), className: child.props.className || '' })),
      buttonClasses: all(node, child => child.type === 'button').map(child => child.props.className || ''),
      summaries: all(node, child => child.type === 'summary').map(child => text(child).trim()),
      scoreLabels: all(node, child => child.props?.role === 'img').map(child => child.props['aria-label']),
      icons: all(node, child => child.type === 'svg').map(child => child.props['aria-hidden']),
    })),
    scoreBreakdownOpen: () => all(tree, node => node.type === 'details' && text(node).includes('How this score is made')).map(node => Boolean(node.props.open)),
    guidanceHeadings: () => all(tree, node => node.type === 'h3').map(node => text(node).trim()),
    reveals: () => all(tree, node => node.props?.className?.includes('guidance-reveal')).map(node => node.props.className),
    buttons: () => all(tree, node => node.type === 'button').map(node => node.props['aria-label'] || text(node).trim()),
    disabled: label => Boolean(all(tree, node => node.type === 'button').find(node => node.props['aria-label'] === label)?.props.disabled),
    async swipe(horizontal, vertical = 0, pointerType = 'touch', cancel = false) {
      const article = all(tree, node => node.type === 'article' && typeof node.props.onPointerDown === 'function')[0];
      assert.ok(article);
      article.props.onPointerDown({ pointerType, isPrimary: true, clientX: 120, clientY: 120 });
      if (cancel) article.props.onPointerCancel();
      article.props.onPointerUp({ pointerType, isPrimary: true, clientX: 120 + horizontal, clientY: 120 + vertical });
      await flush();
    },
    async click(label) {
      const button = all(tree, node => node.type === 'button').find(node => (node.props['aria-label'] || text(node).trim()).startsWith(label));
      assert.ok(button, `Missing button ${label}`); if (!button.props.disabled) button.props.onClick(); await flush();
    },
    async update(next) { props = { ...props, ...next }; dirty = true; await flush(); },
    unmount() { unmounted = true; slots.forEach(slot => slot?.cleanup?.()); },
  };
}

function mondayProgress(url) {
  const data = sample();
  const anchor = new URL(url, 'https://app.test').searchParams.get('anchorDate');
  const through = anchor || '2026-11-23';
  const start = new Date(`${through}T12:00:00Z`);
  start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  data.week = { start: start.toISOString().slice(0, 10), end: anchor || '2026-11-29', through, elapsed_days: anchor ? 7 : 1 };
  if (!anchor) {
    data.pillars = data.pillars.map(pillar => ({ ...pillar, score: null, status: 'grey', completed_days_count: 0, elapsed_days: 1 }));
  }
  return data;
}

function withCheckinDays(data, states = {}) {
  data.pillars.forEach(pillar => {
    pillar.days = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(`${data.week.start}T12:00:00Z`);
      date.setUTCDate(date.getUTCDate() + index);
      const iso = date.toISOString().slice(0, 10);
      const state = iso > data.week.through ? 'future' : (states[pillar.pillar_key]?.[index] || 'missing');
      return { date: iso, label: date.toLocaleDateString('en-GB', { weekday: 'short', timeZone: 'UTC' }),
        complete: state === 'complete', has_entries: ['complete', 'partial'].includes(state), is_future: state === 'future' };
    });
    pillar.completed_days_count = pillar.days.filter(day => day.complete).length;
    pillar.elapsed_days = data.week.elapsed_days;
  });
  return data;
}

test('progress shows dated daily completion for each selected pillar and keeps partial and upcoming days distinct', async t => {
  const data = withCheckinDays(sample(), { purpose: ['complete', 'partial', 'missing'], resilience: ['missing', 'missing', 'complete'] });
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.checkins().length, 14);
  assert.deepEqual(h.checkins().filter(day => day.pillar === 'purpose').map(day => day.state), ['complete', 'partial', 'missing', 'future', 'future', 'future', 'future']);
  assert.deepEqual(h.checkinDates().map(day => day.date), ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
  assert.match(h.checkins()[0].label, /Purpose, Monday,? 16 November 2026: Check-in complete/);
  assert.match(h.text(), /Daily check-ins.*2026/);
  assert.match(h.text(), /1\s*\/\s*3\s+days/);
  assert.equal(h.checkins().some(day => day.pillar === 'training'), false);
  await h.click('Purpose:');
  assert.equal(h.checkins().length, 7);
  assert.ok(h.checkins().every(day => day.pillar === 'purpose'));
  assert.equal(h.calls.length, 1, 'Daily completion is included in the progress response without another request');
});

test('missing and partial days open the exact pillar and date from both progress views', async t => {
  const selected = [];
  const data = withCheckinDays(sample(), { purpose: ['missing', 'partial', 'complete'] });
  const h = harness(undefined, data, { onCheckin: (...selection) => selected.push(selection) });
  t.after(() => h.unmount()); await h.flush();
  const purposeDays = h.checkins().filter(day => day.pillar === 'purpose');
  assert.deepEqual(purposeDays.map(day => day.buttons.length), [1, 1, 0, 0, 0, 0, 0]);
  assert.equal(purposeDays[0].buttons[0].type, 'button');
  assert.match(purposeDays[0].buttons[0].className, /checkinMarker/);
  assert.match(purposeDays[0].buttons[0].label, /Monday,? 16 November 2026: No check-in\. Complete check-in$/);
  await h.click(purposeDays[0].buttons[0].label);
  await h.click('Purpose:');
  const partial = h.checkins().find(day => day.date === '2026-11-17');
  assert.match(partial.buttons[0].label, /Partly checked in\. Complete check-in$/);
  await h.click(partial.buttons[0].label);
  assert.deepEqual(selected, [['purpose', '2026-11-16'], ['purpose', '2026-11-17']]);
  assert.equal(h.calls.length, 1, 'Selecting a day reuses the check-in form without requesting guidance');
});

test('historical missed days retain their exact dates when selected across weeks', async t => {
  const selected = [];
  const h = harness(undefined, url => withCheckinDays(mondayProgress(url)), {
    onCheckin: (...selection) => selected.push(selection),
  });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Previous week');
  let day = h.checkins().find(day => day.pillar === 'purpose' && day.date === '2026-11-16');
  await h.click(day.buttons[0].label);
  await h.click('Previous week');
  day = h.checkins().find(day => day.pillar === 'resilience' && day.date === '2026-11-09');
  await h.click(day.buttons[0].label);
  assert.deepEqual(selected, [['purpose', '2026-11-16'], ['resilience', '2026-11-09']]);
});

test('completed, upcoming and unavailable days stay inactive and missing callbacks add no buttons', async t => {
  const data = withCheckinDays(sample(), { purpose: ['complete', 'partial', 'missing'] });
  data.pillars[1].days = data.pillars[1].days.filter(day => day.date !== '2026-11-16');
  data.pillars[0].days[6].complete = true;
  data.pillars[0].days[6].is_future = false;
  const h = harness(undefined, data, { onCheckin() {} });
  t.after(() => h.unmount()); await h.flush();
  for (const day of h.checkins().filter(day => ['complete', 'future', 'unknown'].includes(day.state))) {
    assert.equal(day.buttons.length, 0, `${day.pillar} ${day.date} must remain inactive`);
  }
  const readOnly = harness(undefined, data);
  t.after(() => readOnly.unmount()); await readOnly.flush();
  assert.ok(readOnly.checkins().every(day => day.buttons.length === 0));
});

test('previous-week completion uses that weeks exact dates and updates when swiping farther back', async t => {
  const h = harness(undefined, url => withCheckinDays(mondayProgress(url), { purpose: ['complete', 'partial', 'missing', 'complete', 'missing', 'complete', 'complete'] }));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Previous week');
  const purpose = h.checkins().filter(day => day.pillar === 'purpose');
  assert.deepEqual(purpose.map(day => day.date), ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21', '2026-11-22']);
  assert.equal(purpose.filter(day => day.state === 'complete').length, 4);
  assert.equal(h.checkins().some(day => day.state === 'future'), false);
  assert.match(h.text(), /4\s*\/\s*7\s+days/);
  await h.swipe(100);
  assert.equal(h.checkinDates()[0].date, '2026-11-09');
  assert.equal(h.checkinDates().at(-1).date, '2026-11-15');
  await h.click('Purpose:');
  assert.match(h.checkins()[0].label, /Monday,? 9 November 2026/);
});

test('dated completion remains unambiguous across a month and year boundary', async t => {
  const data = sample();
  data.week = { start: '2026-12-28', end: '2027-01-03', through: '2027-01-03', elapsed_days: 7 };
  withCheckinDays(data, { purpose: ['complete', 'complete', 'complete', 'complete', 'complete', 'complete', 'complete'] });
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /2026\s*\/\s*2027/);
  assert.match(h.checkinDates()[0].label, /28 December 2026/);
  assert.match(h.checkinDates().at(-1).label, /3 January 2027/);
  assert.ok(h.checkinDates().some(day => /Dec/.test(day.text)));
  assert.ok(h.checkinDates().some(day => /Jan/.test(day.text)));
});

test('future completion flags cannot look checked in and older responses do not invent daily completion', async t => {
  const data = withCheckinDays(sample());
  data.pillars[0].days[6].complete = true;
  data.pillars[0].days[6].is_future = false;
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.checkins().find(day => day.pillar === 'purpose' && day.date === '2026-11-22').state, 'future');
  const older = harness(undefined, sample()); t.after(() => older.unmount()); await older.flush();
  assert.equal(older.checkins().length, 0);
});

test('Monday progress can browse full previous weeks and return to this week without entering the future', async t => {
  const h = harness(undefined, mondayProgress); t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /23 Nov.*Week to date/);
  assert.equal(h.disabled('Next week'), true);
  assert.equal(h.disabled('Previous week'), false);
  await h.click('Previous week');
  assert.equal(new URL(h.calls.at(-1).url, 'https://app.test').searchParams.get('anchorDate'), '2026-11-22');
  assert.match(h.text(), /16 Nov – 22 Nov.*Full week/);
  assert.match(h.pillarMarks().find(mark => mark.key === 'purpose').text, /50/);
  assert.equal(h.disabled('Next week'), false);
  await h.click('Previous week');
  assert.match(h.text(), /9 Nov – 15 Nov.*Full week/);
  await h.click('Next week');
  assert.match(h.text(), /16 Nov – 22 Nov/);
  await h.click('This week');
  assert.equal(new URL(h.calls.at(-1).url, 'https://app.test').searchParams.has('anchorDate'), false);
  assert.match(h.text(), /23 Nov.*Week to date/);
  const count = h.calls.length;
  await h.click('Next week'); await h.swipe(-100);
  assert.equal(h.calls.length, count);
  assert.equal(h.calls.filter(call => call.options.method === 'POST').length, 0);
});

test('horizontal touch swipes change weeks while short drags, vertical scrolls, cancelled touches and mouse drags do not', async t => {
  const h = harness(undefined, mondayProgress); t.after(() => h.unmount()); await h.flush();
  for (const gesture of [[30, 0], [100, 110], [100, 0, 'mouse'], [100, 0, 'touch', true]]) await h.swipe(...gesture);
  assert.equal(h.calls.length, 1);
  await h.swipe(100, 10);
  assert.match(h.text(), /16 Nov – 22 Nov.*Full week/);
  await h.swipe(-100, 10);
  assert.match(h.text(), /23 Nov.*Week to date/);
  assert.equal(h.calls.length, 3);
});

test('historical concepts request guidance using the displayed full week', async t => {
  const h = harness(async body => ({ source: 'ai', pillar_key: body.pillarKey, concept_key: body.conceptKey,
    week_start: body.weekStart, through: body.through, action: 'A step based on LAST WEEK.' }), mondayProgress);
  t.after(() => h.unmount()); await h.flush();
  await h.click('Previous week'); await h.click('Purpose:');
  assert.match(h.text(), /16 Nov – 22 Nov.*Full week/);
  await h.click('Contribution:');
  assert.deepEqual(JSON.parse(h.calls.at(-1).options.body), {
    userId: '42', pillarKey: 'purpose', conceptKey: 'contribution_connection', weekStart: '2026-11-16', through: '2026-11-22',
  });
  assert.match(h.text(), /LAST WEEK/);
  await h.click('Back to concepts'); await h.click('Back to pillars');
  assert.match(h.text(), /16 Nov – 22 Nov.*Full week/);
});

test('a failed historical request keeps week navigation available for retry or returning to this week', async t => {
  const h = harness(undefined, url => new URL(url, 'https://app.test').searchParams.has('anchorDate')
    ? Response.json({ error: 'Could not load last week.' }, { status: 503 }) : mondayProgress(url));
  t.after(() => h.unmount()); await h.flush(); await h.click('Previous week');
  assert.match(h.text(), /Could not load last week/);
  assert.match(h.text(), /16 Nov – 22 Nov/);
  assert.ok(h.buttons().includes('Try again'));
  await h.click('This week');
  assert.match(h.text(), /23 Nov.*Week to date/);
  assert.doesNotMatch(h.text(), /Could not load last week/);
});

test('week selection stays on the overview after a cue-card entry and resets when the member changes', async t => {
  const h = harness(undefined, mondayProgress, { initialPillarKey: 'purpose' });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Back to pillars'); await h.click('Previous week');
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
  await h.click('This week');
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
  await h.click('Previous week');
  await h.update({ userId: '43' });
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  const params = new URL(h.calls.at(-1).url, 'https://app.test').searchParams;
  assert.equal(params.get('userId'), '43');
  assert.equal(params.has('anchorDate'), false);
});

test('direct pillar entry can navigate weeks by arrow and swipe while keeping the same pillar open', async t => {
  const h = harness(undefined, mondayProgress, { initialPillarKey: 'purpose' });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  await h.click('Previous week');
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  assert.match(h.text(), /16 Nov – 22 Nov.*Full week/);
  await h.swipe(100);
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  assert.match(h.text(), /9 Nov – 15 Nov.*Full week/);
  await h.click('This week');
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  assert.match(h.text(), /23 Nov.*Week to date/);
  await h.click('Back to pillars'); await h.click('Previous week');
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
});

test('changing members aborts a pending historical week and ignores its late response', async t => {
  let pending;
  const h = harness(undefined, (url, options) => new URL(url, 'https://app.test').searchParams.has('anchorDate')
    ? new Promise(resolve => { pending = { url, options, resolve }; }) : mondayProgress(url));
  t.after(() => h.unmount()); await h.flush(); await h.click('Previous week');
  assert.equal(h.disabled('Previous week'), true);
  await h.update({ userId: '43' });
  assert.equal(pending.options.signal.aborted, true);
  pending.resolve(mondayProgress(pending.url)); await h.flush();
  assert.match(h.text(), /23 Nov.*Week to date/);
  assert.doesNotMatch(h.text(), /16 Nov – 22 Nov/);
});

test('opening progress shows only pillars and opening concept scores does not generate coaching', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].options.method, undefined);
  assert.ok(h.buttons().some(label => /^Purpose:.*View concepts$/.test(label)));
  assert.ok(h.buttons().some(label => /^Resilience:.*View concepts$/.test(label)));
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
  assert.match(h.rows()[0].text, /Pillar progress/);
  assert.ok(h.rows()[0].buttons.includes('Edit goals'));
  assert.doesNotMatch(h.text(), /Values|Contribution|Adaptability/);
  await h.click('Purpose:');
  assert.equal(h.calls.length, 1);
  assert.ok(h.buttons().includes('Contribution: Needs attention, 0 out of 100. Get guidance'));
  assert.match(h.text(), /Get guidance/);
});

test('the graph includes all six pillars while only selected pillars can open concepts', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  const marks = h.pillarMarks();
  assert.deepEqual(marks.map(mark => mark.key), ['reflection', 'purpose', 'resilience', 'recovery', 'nutrition', 'training']);
  const selected = marks.filter(mark => mark.state !== 'not-selected');
  assert.deepEqual(selected.map(mark => mark.key), ['purpose', 'resilience']);
  assert.ok(selected.every(mark => mark.type === 'button' && mark.interactive && !mark.disabled));
  const unselected = marks.filter(mark => mark.state === 'not-selected');
  assert.ok(unselected.every(mark => !mark.interactive || mark.disabled));
  assert.ok(unselected.every(mark => /Not selected/.test(mark.text)));
  assert.ok(unselected.every(mark => !mark.heights.some(height => /^\d+(?:\.\d+)?%$/.test(String(height)))));
  assert.match(h.text(), /100/);
  assert.equal(h.calls.length, 1);
  await h.click('Resilience:');
  assert.match(h.text(), /Adaptability/);
  assert.equal(h.calls.length, 1);
});

test('recorded zero, missing scores, and bounded score heights remain distinct in the graph', async t => {
  const data = sample();
  const template = data.pillars[0];
  data.pillars = [
    { ...template, pillar_key: 'reflection', label: 'Reflection', score: -20, status: 'red' },
    { ...template, pillar_key: 'purpose', label: 'Purpose', score: 0, status: 'red' },
    { ...template, pillar_key: 'resilience', label: 'Resilience', score: null, status: 'grey' },
    { ...template, pillar_key: 'recovery', label: 'Recovery', score: 100, status: 'green' },
    { ...template, pillar_key: 'nutrition', label: 'Nutrition', score: 140, status: 'green' },
    { ...template, pillar_key: 'training', label: 'Training', score: 45.5, status: 'red' },
  ];
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  const marks = new Map(h.pillarMarks().map(mark => [mark.key, mark]));
  assert.equal(marks.get('purpose').state, 'scored');
  assert.ok(marks.get('purpose').heights.includes('0%'));
  assert.match(marks.get('purpose').label, /0 out of 100.*Needs attention/);
  assert.equal(marks.get('resilience').state, 'unscored');
  assert.match(marks.get('resilience').text, /—.*Not scored/);
  assert.ok(!marks.get('resilience').heights.some(height => /^\d+(?:\.\d+)?%$/.test(String(height))));
  assert.ok(marks.get('reflection').heights.includes('0%'));
  assert.ok(marks.get('recovery').heights.includes('100%'));
  assert.ok(marks.get('nutrition').heights.includes('100%'));
  assert.ok(marks.get('training').heights.includes('45.5%'));
  assert.equal(h.calls.length, 1);
  await h.click('Purpose:');
  await h.click('Back to pillars');
  assert.match(h.focused.at(-1), /^Purpose:.*View concepts$/);
  assert.equal(h.calls.length, 1);
});

test('cue-card entry opens the requested pillar and Back returns to the overview without reopening it', async t => {
  const h = harness(undefined, sample(), { initialPillarKey: ' Purpose ' });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].label, 'Purpose concept scores');
  assert.ok(h.buttons().includes('Contribution: Needs attention, 0 out of 100. Get guidance'));
  assert.ok(!h.buttons().some(label => label.startsWith('Adaptability:')));
  await h.click('Back to pillars');
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
  assert.match(h.focused.at(-1), /^Purpose:.*View concepts$/);
  assert.doesNotMatch(h.text(), /Values|Contribution|Adaptability/);
  await h.click('Resilience:');
  assert.ok(h.buttons().includes('Adaptability: Not scored. View check-ins'));
  assert.equal(h.calls.length, 1);
});

test('an unavailable cue-card pillar falls back to the overview', async t => {
  const h = harness(undefined, sample(), { initialPillarKey: 'nutrition' });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].label, 'Pillar progress overview');
  assert.ok(h.buttons().some(label => /^Purpose:.*View concepts$/.test(label)));
  assert.equal(h.calls.length, 1);
});

test('changing the requested pillar cancels coaching before showing the new concept scores', async t => {
  let pending;
  const h = harness((body, options) => new Promise(resolve => { pending = { body, options, resolve }; }), sample(), { initialPillarKey: 'purpose' });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Contribution:');
  await h.update({ initialPillarKey: 'resilience' });
  assert.equal(pending.options.signal.aborted, true);
  assert.ok(h.buttons().includes('Adaptability: Not scored. View check-ins'));
  pending.resolve({ source: 'ai', pillar_key: 'purpose', concept_key: 'contribution_connection', week_start: '2026-11-16', through: '2026-11-18', action: 'OLD GUIDANCE' });
  await h.flush();
  assert.doesNotMatch(h.text(), /OLD GUIDANCE|Preparing guidance/);
  assert.equal(h.calls.filter(call => call.options.method === 'POST').length, 1);
});

test('neutral circle opens evidence and explanation without generating AI guidance', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.click('Resilience:');
  assert.ok(h.buttons().includes('Adaptability: Not scored. View check-ins'));
  assert.match(h.text(), /View check-ins/);
  await h.click('Adaptability:');
  assert.equal(h.calls.length, 1);
  assert.match(h.text(), /No challenges reported/);
  assert.match(h.text(), /No challenges today/);
  assert.doesNotMatch(h.text(), /Preparing guidance/);
  assert.deepEqual(h.guidanceHeadings(), []);
});

test('only the tapped concept generates guidance and both back levels restore focus without extra requests', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.click('Purpose:');
  await h.click('Contribution:');
  assert.deepEqual(JSON.parse(h.calls[1].options.body), { userId: '42', pillarKey: 'purpose', conceptKey: 'contribution_connection', weekStart: '2026-11-16', through: '2026-11-18' });
  assert.match(h.text(), /Step for contribution_connection/);
  assert.doesNotMatch(h.text(), /Reflect on contribution_connection|Step for values_alignment|HIDDEN INSIGHT/);
  await h.click('Back to concepts');
  assert.equal(h.focused.at(-1), 'Contribution: Needs attention, 0 out of 100. Get guidance');
  assert.ok(h.buttons().includes('Values: On track, 100 out of 100. Get guidance'));
  assert.equal(h.calls.length, 2);
  await h.click('Back to pillars');
  assert.match(h.focused.at(-1), /^Purpose:.*View concepts$/);
  assert.doesNotMatch(h.text(), /Values|Contribution|Adaptability/);
  assert.equal(h.calls.length, 2);
});

test('back aborts pending guidance and an ignored late response cannot replace a new selection', async t => {
  const pending = [];
  const h = harness((body, options) => new Promise(resolve => pending.push({ body, options, resolve })));
  t.after(() => h.unmount()); await h.flush();
  await h.click('Purpose:');
  await h.click('Contribution:');
  await h.click('Back to concepts');
  assert.equal(pending[0].options.signal.aborted, true);
  await h.click('Values:');
  const payload = (item, marker) => ({ source: 'ai', pillar_key: item.body.pillarKey, concept_key: item.body.conceptKey, week_start: '2026-11-16', through: '2026-11-18', action: `${marker} step` });
  pending[1].resolve(payload(pending[1], 'NEW GUIDANCE')); await h.flush();
  pending[0].resolve(payload(pending[0], 'OLD GUIDANCE')); await h.flush();
  assert.match(h.text(), /NEW GUIDANCE/); assert.doesNotMatch(h.text(), /OLD GUIDANCE/);
});

test('scored guidance shows only one small step with a reveal animation', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush(); await h.click('Purpose:'); await h.click('Contribution:');
  assert.deepEqual(h.guidanceHeadings(), ['One small step']);
  assert.doesNotMatch(h.text(), /A moment to reflect|Reflect on|Your insight|HIDDEN INSIGHT|Question about|days answered|Your check-ins this week|How the purpose score is made/);
  assert.equal(h.reveals().length, 1);
});

test('guidance reveal is finite and disabled for reduced motion', () => {
  const css = fs.readFileSync('src/components/PillarProgressPanel.module.css', 'utf8');
  assert.match(css, /animation:\s*guidanceReveal 420ms[^;]*both;/);
  assert.doesNotMatch(css, /infinite/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*\.guidanceReveal\s*\{\s*animation:\s*none;/);
});

test('unmount and member changes cancel pending guidance', async t => {
  const pending = [];
  const h = harness((_body, options) => new Promise(resolve => pending.push({ options, resolve })));
  t.after(() => h.unmount()); await h.flush(); await h.click('Purpose:'); await h.click('Contribution:');
  await h.update({ userId: '43' });
  assert.equal(pending[0].options.signal.aborted, true);
  assert.match(h.text(), /Pillar progress/); assert.doesNotMatch(h.text(), /Preparing guidance/);
  await h.click('Purpose:');
  await h.click('Values:'); h.unmount();
  assert.equal(pending[1].options.signal.aborted, true);
});

test('AI failure shows an explicit retry state without substitute guidance', async t => {
  const h = harness(async () => Response.json({ error: 'AI guidance is unavailable right now.' }, { status: 503 }));
  t.after(() => h.unmount()); await h.flush(); await h.click('Purpose:'); await h.click('Values:');
  assert.match(h.text(), /AI guidance is unavailable/);
  assert.doesNotMatch(h.text(), /One small step/);
  assert.ok(h.buttons().includes('Try again'));
  assert.ok(h.buttons().includes('Refresh progress'));
});

test('overview shows only pillars and each pillar exposes every optional and historical concept with full labels', async t => {
  const data = sample();
  const definitions = {
    reflection: ['emotional_awareness', 'mindfulness_presence', 'pattern_recognition', 'self_awareness'],
    purpose: ['meaning_fulfilment', 'values_alignment', 'contribution_connection', 'direction_vision'],
    resilience: ['emotional_regulation', 'positive_connection', 'adaptability', 'support_connection', 'stress_recovery', 'optimism_perspective', 'support_openness'],
    recovery: ['sleep_duration', 'sleep_quality', 'bedtime_consistency', 'heat_exposure', 'cold_exposure', 'magnesium'],
    nutrition: ['protein_intake', 'fruit_veg', 'hydration', 'processed_food', 'alcohol_units', 'fasting_adherence', 'omega_3', 'vitamin_d'],
    training: ['cardio_frequency', 'strength_training', 'flexibility_mobility', 'creatine'],
  };
  const conceptLabel = key => key.split('_').map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
  const template = data.pillars[0];
  data.pillars = Object.entries(definitions).map(([key, concepts]) => ({ ...template, pillar_key: key, label: key,
    concepts: concepts.map(concept_key => ({ ...template.concepts[0], concept_key, label: conceptLabel(concept_key),
      is_historical: ['self_awareness', 'direction_vision', 'support_openness'].includes(concept_key) })) }));
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.rows().length, 1);
  const overview = h.rows()[0];
  assert.equal(overview.label, 'Pillar progress overview');
  assert.match(overview.className, /rounded-\[30px\]/);
  assert.ok(overview.className.split(' ').includes('border'));
  assert.match(overview.text, /Pillar progress/);
  assert.match(overview.text, /Week to date/);
  assert.ok(overview.buttons.includes('Edit goals'));
  const pillarButtons = overview.buttonItems.filter(button => /View concepts$/.test(button.label));
  assert.deepEqual(pillarButtons.map(button => button.label.split(':')[0]), Object.keys(definitions));
  assert.ok(pillarButtons.every(button => !button.className.split(' ').includes('border') && !/\brounded-/.test(button.className)));
  assert.ok(overview.icons.every(icon => String(icon) === 'true'));
  assert.doesNotMatch(h.text(), /Question about/);
  assert.equal(h.calls.length, 1);
  for (const [key, concepts] of Object.entries(definitions)) {
    await h.click(`${key}:`);
    for (const concept_key of concepts) {
      const label = conceptLabel(concept_key);
      assert.ok(h.buttons().includes(`${label}: On track, 100 out of 100. Get guidance`), `Missing concept ${label}`);
      assert.ok(h.text().includes(label), `Missing full visible label ${label}`);
    }
    assert.equal(h.calls.length, 1);
    await h.click('Back to pillars');
    assert.match(h.focused.at(-1), new RegExp(`^${key}:.*View concepts$`));
  }
  assert.equal(h.calls.length, 1);
});

test('tapping a pillar puts its total, concepts and score explanation in one cue card without requesting AI', async t => {
  const data = sample();
  data.rag_explanation = 'Green: on track. Amber: building consistency. Red: needs attention.';
  const h = harness(undefined, data); t.after(() => h.unmount()); await h.flush();
  await h.click('Purpose:');
  assert.equal(h.rows().length, 1);
  const card = h.rows()[0];
  assert.equal(card.label, 'Purpose concept scores');
  assert.match(card.className, /max-w-\[29rem\]/);
  assert.match(card.className, /rounded-\[30px\]/);
  assert.ok(card.className.split(' ').includes('border'));
  assert.match(card.text, /Purpose/);
  assert.match(card.text, /1 of 3 daily check-ins complete/);
  assert.match(card.text, /Building/);
  assert.deepEqual(card.scoreLabels, ['Purpose: 50 out of 100']);
  assert.match(card.text, /Concept scores/);
  assert.deepEqual(card.buttons.filter(label => /Get guidance$|View check-ins$/.test(label)), [
    'Values: On track, 100 out of 100. Get guidance',
    'Contribution: Needs attention, 0 out of 100. Get guidance',
  ]);
  assert.ok(card.buttonItems.filter(button => /Get guidance$|View check-ins$/.test(button.label))
    .every(({ className }) => !className.split(' ').includes('border') && !/\brounded-/.test(className)));
  assert.deepEqual(card.summaries, ['How this score is made']);
  assert.match(card.text, /Pillar total/);
  assert.match(card.text, /An average of recorded answers/);
  assert.ok(card.text.includes(data.rag_explanation));
  assert.deepEqual(h.scoreBreakdownOpen(), [false]);
  assert.ok(h.buttons().includes('Values: On track, 100 out of 100. Get guidance'));
  assert.equal(h.calls.length, 1);
  await h.click('Back to pillars');
  assert.match(h.focused.at(-1), /^Purpose:.*View concepts$/);
});
