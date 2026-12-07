const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compiled = ts.transpileModule(fs.readFileSync('src/lib/pillarProgress.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
}).outputText;
const context = { exports: {}, fetch, Date, AbortController };
vm.runInNewContext(compiled, context);
const { progressScoreLabel, progressStatusLabel, progressStatusColor, conceptProgressAriaLabel, conceptProgressShortLabel, sortProgressPillars, progressPillarOverview, progressDateOffset, requestConceptGuidance } = context.exports;

test('week navigation crosses month, year, leap-day and daylight-saving boundaries using calendar days', () => {
  assert.equal(progressDateOffset('2026-12-07', -1), '2026-12-06');
  assert.equal(progressDateOffset('2027-01-04', -7), '2026-12-28');
  assert.equal(progressDateOffset('2024-03-04', -7), '2024-02-26');
  assert.equal(progressDateOffset('2026-03-23', 7), '2026-03-30');
  assert.equal(progressDateOffset('2026-10-26', -7), '2026-10-19');
});

test('absent and non-finite scores stay grey while recorded zero stays scored', () => {
  assert.equal(progressScoreLabel(null), '—');
  assert.equal(progressScoreLabel(undefined), '—');
  assert.equal(progressScoreLabel(NaN), '—');
  assert.equal(progressScoreLabel(0), '0');
  assert.equal(progressStatusLabel('red', null), 'Not scored');
  assert.equal(progressStatusLabel('grey', null), 'Not scored');
  assert.equal(progressStatusLabel('red', 0), 'Needs attention');
  assert.equal(progressStatusColor('red', null), progressStatusColor('grey', null));
  assert.notEqual(progressStatusColor('red', 0), progressStatusColor('grey', null));
});

test('backend traffic-light status is respected without reclassifying its numeric score', () => {
  assert.equal(progressStatusLabel('green', 40), 'On track');
  assert.equal(progressStatusLabel('amber', 90), 'Building');
  assert.equal(progressStatusLabel('grey', 0), 'Not scored');
});

test('circles announce concept, status and score and distinguish evidence-only circles', () => {
  assert.equal(conceptProgressAriaLabel({ label: 'Contribution', score: 0, status: 'red', scored_days_count: 1 }),
    'Contribution: Needs attention, 0 out of 100. Get guidance');
  assert.equal(conceptProgressAriaLabel({ label: 'Adaptability', score: null, status: 'grey', scored_days_count: 0 }),
    'Adaptability: Not scored. View check-ins');
});

test('dense row labels keep all eight nutrition concepts distinct and brief', () => {
  const keys = ['protein_intake', 'fruit_veg', 'hydration', 'processed_food', 'alcohol_units', 'fasting_adherence', 'omega_3', 'vitamin_d'];
  const labels = keys.map(concept_key => conceptProgressShortLabel({ concept_key, label: concept_key }, true));
  assert.equal(new Set(labels).size, 8);
  assert.ok(labels.every(label => label.length <= 5));
  assert.equal(conceptProgressShortLabel({ concept_key: 'emotional_awareness', label: 'Self & Emotional Awareness' }), 'Awareness');
  assert.equal(conceptProgressShortLabel({ concept_key: 'future_question', label: 'A future question' }, true), 'Afq');
});

test('pillars follow the visible app order without mutating the API response', () => {
  const input = ['training', 'purpose', 'nutrition', 'recovery', 'reflection', 'resilience'].map(pillar_key => ({ pillar_key }));
  assert.equal(sortProgressPillars(input).map(item => item.pillar_key).join(','), 'reflection,purpose,resilience,recovery,nutrition,training');
  assert.equal(input[0].pillar_key, 'training');
});

test('the overview includes all six pillars without inventing scores for unselected pillars', () => {
  const purpose = { pillar_key: 'purpose', label: 'Purpose', score: 0, status: 'red' };
  const recovery = { pillar_key: 'recovery', label: 'Recovery', score: null, status: 'grey' };
  const input = [recovery, purpose];
  const overview = progressPillarOverview(input);
  assert.equal(overview.map(item => item.pillar_key).join(','), 'reflection,purpose,resilience,recovery,nutrition,training');
  assert.equal(overview.find(item => item.pillar_key === 'purpose').progress, purpose);
  assert.equal(overview.find(item => item.pillar_key === 'recovery').progress, recovery);
  assert.equal(overview.find(item => item.pillar_key === 'reflection').label, 'Reflection');
  assert.ok(overview.filter(item => !['purpose', 'recovery'].includes(item.pillar_key)).every(item => item.progress === null));
  assert.deepEqual(input, [recovery, purpose]);
  assert.equal(input[0], recovery);
  assert.equal(purpose.score, 0);
  assert.equal(recovery.score, null);
});

test('an empty overview still shows six unselected pillars and preserves future API pillars after them', () => {
  const empty = progressPillarOverview([]);
  assert.equal(empty.length, 6);
  assert.ok(empty.every(item => item.progress === null));
  const future = { pillar_key: 'future_pillar', label: 'Future pillar', score: 72, status: 'amber' };
  const overview = progressPillarOverview([future]);
  assert.equal(overview.length, 7);
  assert.equal(overview.at(-1).pillar_key, future.pillar_key);
  assert.equal(overview.at(-1).label, future.label);
  assert.equal(overview.at(-1).progress, future);
});

const selection = () => ({ userId: '42', pillarKey: 'purpose', conceptKey: 'contribution_connection', weekStart: '2026-11-16', through: '2026-11-18', signal: new AbortController().signal });
const guidance = (overrides = {}) => ({ source: 'ai', pillar_key: 'purpose', concept_key: 'contribution_connection', week_start: '2026-11-16', through: '2026-11-18', action: 'Choose one small act of kindness.', ...overrides });

test('guidance request sends the selected concept and evidence period and releases cancellation after completion', async () => {
  const controller = new AbortController();
  const picked = { ...selection(), signal: controller.signal };
  let upstreamSignal;
  const result = await requestConceptGuidance(picked, async (url, options) => {
    assert.equal(url, '/api/pillar-progress/coaching');
    assert.equal(options.method, 'POST');
    assert.deepEqual(JSON.parse(options.body), { userId: '42', pillarKey: 'purpose', conceptKey: 'contribution_connection', weekStart: '2026-11-16', through: '2026-11-18' });
    upstreamSignal = options.signal;
    assert.notEqual(upstreamSignal, picked.signal, 'The upstream request has its own shared cancellation signal');
    assert.equal(upstreamSignal.aborted, false);
    assert.equal(options.cache, 'no-store');
    return Response.json(guidance());
  });
  assert.equal(result.concept_key, picked.conceptKey);
  assert.equal(result.action, 'Choose one small act of kindness.');
  assert.equal(Object.hasOwn(result, 'insight'), false);
  assert.equal(Object.hasOwn(result, 'reflection'), false);
  controller.abort();
  assert.equal(upstreamSignal.aborted, false, 'Cancelling a completed caller does not abort the settled upstream request');
});

test('other concepts, weeks, non-AI and missing guidance are rejected without a fallback', async () => {
  for (const overrides of [
    { pillar_key: 'reflection' }, { concept_key: 'values_alignment' },
    { week_start: '2026-11-09' }, { through: '2026-11-17' },
    { source: 'fallback' }, { action: '' }, { action: '  ' }, { action: null },
  ]) {
    await assert.rejects(requestConceptGuidance(selection(), async () => Response.json(guidance(overrides))), /check-ins may have changed/);
  }
});

test('AI service errors remain explicit errors', async () => {
  await assert.rejects(requestConceptGuidance(selection(), async () => Response.json({ error: 'AI guidance is unavailable right now.' }, { status: 503 })), /AI guidance is unavailable/);
});
