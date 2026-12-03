const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, CONFIG, SUMMARY } = require('./helpers/voice-ui-harness.cjs');

const WEEK_START = '2026-11-30';
const THROUGH = '2026-12-03';
const GUIDANCE_URL = '/api/pillar-progress/coaching';
const callsFor = (h, suffix) => h.calls.filter(call => call.url.endsWith(suffix));
const body = call => JSON.parse(call.options.body);
const stepRef = index => ({ pillarKey: 'purpose', conceptKey: `concept_${index}`, guidanceGeneratedAt: `2026-12-03T10:00:0${index}Z`, label: `Concept ${index}` });
const concept = (index, extra = {}) => ({
  pillar_key: 'purpose', pillar_label: 'Purpose', concept_key: `concept_${index}`, label: `Concept ${index}`,
  score: index * 10, status: 'off_track', is_working_on: false, evidence_signature: `evidence-${index}`, ...extra,
});
const focus = (concepts = Array.from({ length: 6 }, (_, index) => concept(index + 1))) => ({ concepts, weekStart: WEEK_START, through: THROUGH });
const guidance = (request, extra = {}) => ({
  source: 'ai', pillar_key: request.pillarKey, concept_key: request.conceptKey,
  concept_label: request.conceptKey, week_start: WEEK_START, through: THROUGH,
  action: `The small step for ${request.conceptKey}.`, generated_at: stepRef(Number(request.conceptKey.split('_').at(-1))).guidanceGeneratedAt,
  cached: false, ...extra,
});
const audioResponse = () => new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
function requests(prepare) {
  return async (url, options) => {
    if (url.includes('voice-config')) return CONFIG;
    if (url === GUIDANCE_URL) return prepare(body({ options }), options);
    if (url.endsWith('/conversation')) return { text: SUMMARY };
    if (url.endsWith('/speech')) return audioResponse();
    assert.fail(`Unexpected request: ${url}`);
  };
}

test('an explicit voice start prepares all six unopened Suggested steps before summarising them', async t => {
  const ready = [];
  const h = harness({ props: { steps: [], focus: focus(), onStepReady: (selected, step) => ready.push({ selected, step }) },
    fetcher: requests(async request => guidance(request)), strictGesture: true, primeAudio: true });
  t.after(() => h.unmount()); await h.flush();
  assert.deepEqual(callsFor(h, GUIDANCE_URL).map(call => body(call).conceptKey), Array.from({ length: 6 }, (_, index) => `concept_${index + 1}`));
  assert.equal(ready.length, 6);
  assert.ok(ready.every(({ selected, step }) => selected.concept_key === step.concept_key && step.action === `The small step for ${selected.concept_key}.`));
  assert.equal(callsFor(h, '/conversation').length, 1);
  assert.deepEqual(body(callsFor(h, '/conversation')[0]).steps, Array.from({ length: 6 }, (_, index) => {
    const { label, ...reference } = stepRef(index + 1); return reference;
  }));
  assert.equal(callsFor(h, '/speech').length, 1);
  assert.equal(h.audio[0].playCalls, 1);
  assert.equal(h.calls.some(call => call.url.includes('conversation-steps')), false);
  assert.equal(h.dictation.starts, 0);
});

test('partial cached context still prepares missing focus steps, excludes Tagged and preserves ranking across out-of-order completions', async t => {
  const pending = new Map(), ready = [];
  const tagged = concept(9, { is_working_on: true, score: 0 });
  const selection = focus([
    ...Array.from({ length: 8 }, (_, index) => concept(index + 1)).reverse(), tagged,
    concept(10, { status: 'on_track', score: 0 }), concept(11, { status: 'unlogged', score: null }),
  ]);
  const h = harness({ props: { steps: [stepRef(9), stepRef(1)], focus: selection, onStepReady: (selected, step) => ready.push({ selected, step }) },
    fetcher: requests((request, options) => new Promise(resolve => pending.set(request.conceptKey, { request, options, resolve }))) });
  t.after(() => h.unmount()); await h.flush();
  assert.deepEqual([...pending.keys()], ['concept_2', 'concept_3', 'concept_4', 'concept_5', 'concept_6']);
  assert.equal(callsFor(h, '/conversation').length, 0);
  for (const index of [6, 2, 5, 4]) {
    const item = pending.get(`concept_${index}`); item.resolve(guidance(item.request)); await h.flush();
    assert.equal(callsFor(h, '/conversation').length, 0, 'Every focus concept must have guidance before the summary starts');
  }
  const last = pending.get('concept_3'); last.resolve(guidance(last.request)); await h.flush();
  assert.deepEqual(body(callsFor(h, '/conversation')[0]).steps.map(step => step.conceptKey), [
    'concept_1', 'concept_2', 'concept_3', 'concept_4', 'concept_5', 'concept_6',
  ]);
  assert.deepEqual(ready.map(item => item.selected.concept_key), ['concept_6', 'concept_2', 'concept_5', 'concept_4', 'concept_3']);
  assert.equal(h.calls.some(call => call.url.includes('conversation-steps')), false);
  assert.equal(callsFor(h, '/speech').length, 1);
});

test('an empty Suggested set speaks the no-attention message without falling back to Tagged', async t => {
  const h = harness({ props: { steps: [stepRef(1)], focus: focus([]) },
    fetcher: requests(() => assert.fail('No guidance should be generated for an empty focus')) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(callsFor(h, '/conversation').length, 0);
  assert.equal(h.calls.some(call => call.url.includes('conversation-steps')), false);
  assert.equal(callsFor(h, '/speech').length, 1);
  assert.match(body(callsFor(h, '/speech')[0]).text, /no suggested concepts needing attention/i);
  assert.doesNotMatch(body(callsFor(h, '/speech')[0]).text, /Get small step|concept_1/);
});

test('stopping or unmounting while focus guidance is pending aborts every request and suppresses late summaries', async t => {
  for (const operation of ['stop', 'unmount']) {
    await t.test(operation, async t => {
      const pending = [], ready = [];
      const h = harness({ props: { steps: [], focus: focus(), onStepReady: (...args) => ready.push(args) },
        fetcher: requests((request, options) => new Promise(resolve => pending.push({ request, options, resolve }))) });
      t.after(() => h.unmount()); await h.flush();
      assert.equal(pending.length, 6);
      if (operation === 'stop') await h.click('Stop coach');
      else h.unmount();
      assert.ok(pending.every(item => item.options.signal.aborted));
      pending.forEach(item => item.resolve(guidance(item.request))); await h.flush();
      assert.equal(callsFor(h, '/conversation').length, 0);
      assert.equal(callsFor(h, '/speech').length, 0);
      assert.equal(ready.length, 0);
      assert.equal(h.updatesAfterUnmount(), 0);
    });
  }
});

test('invalid or stale focus guidance prevents a partial summary and remains retryable', async t => {
  for (const invalid of [
    { action: ' ' }, { source: 'library' }, { concept_key: 'another_concept' },
    { through: '2026-12-02' }, { generated_at: 'not-a-timestamp' },
  ]) {
    await t.test(JSON.stringify(invalid), async t => {
      let fail = true;
      const h = harness({ props: { steps: [], focus: focus([concept(1), concept(2)]) },
        fetcher: requests(async request => guidance(request, fail && request.conceptKey === 'concept_2' ? invalid : {})) });
      t.after(() => h.unmount()); await h.flush();
      assert.equal(callsFor(h, '/conversation').length, 0);
      assert.equal(callsFor(h, '/speech').length, 0);
      assert.ok(h.roles().some(item => item.role === 'alert'));
      fail = false; await h.click('Try again');
      assert.equal(callsFor(h, '/conversation').length, 1);
      assert.equal(body(callsFor(h, '/conversation')[0]).steps.length, 2);
      assert.equal(callsFor(h, '/speech').length, 1);
    });
  }
});

test('retry reuses successful prepared steps and only requests the failed or unfinished suggestions again', async t => {
  let resolveFirst, resolveFailure, firstAttempt = true;
  const ready = [];
  const h = harness({ props: { steps: [], focus: focus([concept(1), concept(2)]), onStepReady: (selected, step) => ready.push({ selected, step }) },
    fetcher: requests((request) => {
      if (!firstAttempt) return guidance(request);
      return new Promise(resolve => {
        if (request.conceptKey === 'concept_1') resolveFirst = () => resolve(guidance(request));
        else resolveFailure = () => resolve(new Response('{}', { status: 503, headers: { 'Content-Type': 'application/json' } }));
      });
    }) });
  t.after(() => h.unmount()); await h.flush();
  resolveFirst(); await h.flush();
  assert.deepEqual(ready.map(item => item.selected.concept_key), ['concept_1']);
  resolveFailure(); await h.flush();
  assert.equal(callsFor(h, '/conversation').length, 0);
  firstAttempt = false; await h.click('Try again');
  assert.deepEqual(callsFor(h, GUIDANCE_URL).map(call => body(call).conceptKey), ['concept_1', 'concept_2', 'concept_2']);
  assert.deepEqual(ready.map(item => item.selected.concept_key), ['concept_1', 'concept_2']);
  assert.equal(callsFor(h, '/conversation').length, 1);
});

test('changed evidence and focus wait for an explicit Start before preparing a replacement summary', async t => {
  let generations = 0;
  const h = harness({ props: { steps: [], focus: focus([concept(1)]) },
    fetcher: requests(async request => guidance(request, { generated_at: `2026-12-03T10:0${generations++}:00Z` })) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(callsFor(h, GUIDANCE_URL).length, 1);
  assert.equal(callsFor(h, '/conversation').length, 1);
  const changed = focus([concept(1, { evidence_signature: 'updated-evidence' }), concept(2)]);
  await h.update({ focus: changed, steps: [] });
  assert.equal(callsFor(h, GUIDANCE_URL).length, 1, 'A render with updated suggestions must not interrupt playback');
  assert.equal(callsFor(h, '/conversation').length, 1);
  await h.click('Stop coach'); await h.click('Start coach');
  assert.deepEqual(callsFor(h, GUIDANCE_URL).map(call => body(call).conceptKey), ['concept_1', 'concept_1', 'concept_2']);
  assert.equal(callsFor(h, '/conversation').length, 2);
  assert.equal(body(callsFor(h, '/conversation')[1]).steps.length, 2);
  assert.notEqual(body(callsFor(h, '/conversation')[0]).steps[0].guidanceGeneratedAt,
    body(callsFor(h, '/conversation')[1]).steps[0].guidanceGeneratedAt);
  await h.update({ focus: focus([...changed.concepts].reverse()) });
  await h.click('Stop coach'); await h.click('Start coach');
  assert.equal(callsFor(h, '/conversation').length, 2, 'Reordering unchanged focus concepts replays the current summary');
});
