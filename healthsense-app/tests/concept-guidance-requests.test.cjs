const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compiled = ts.transpileModule(fs.readFileSync('src/lib/pillarProgress.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
}).outputText;

function harness(fetcher) {
  const exports = {};
  vm.runInNewContext(compiled, { exports, AbortController, fetch: fetcher });
  return exports.requestConceptGuidance;
}

function selection(overrides = {}) {
  return { userId: '42', pillarKey: 'purpose', conceptKey: 'values_alignment',
    weekStart: '2026-11-16', through: '2026-11-18', signal: new AbortController().signal, ...overrides };
}

function guidance(chosen = selection()) {
  return { source: 'ai', pillar_key: chosen.pillarKey, concept_key: chosen.conceptKey,
    concept_label: 'Values', week_start: chosen.weekStart, through: chosen.through,
    generated_at: '2026-11-18T10:00:00Z', cached: false, action: 'Choose one meaningful action today.' };
}

function provider() {
  const calls = [];
  const fetcher = (url, options) => new Promise(resolve => {
    calls.push({ url, options, finish: (payload = guidance()) => resolve(Response.json(payload)) });
  });
  return { calls, fetcher };
}

test('concurrent voice and concept card callers share one generation and the same verified step', async () => {
  const { calls, fetcher } = provider(), request = harness(fetcher);
  const card = request(selection());
  const voice = request(selection());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/pillar-progress/coaching');
  assert.deepEqual(JSON.parse(calls[0].options.body), { userId: '42', pillarKey: 'purpose', conceptKey: 'values_alignment' });
  calls[0].finish();
  const [cardStep, voiceStep] = await Promise.all([card, voice]);
  assert.deepEqual(cardStep, guidance());
  assert.deepEqual(voiceStep, cardStep);
});

test('cancelling one consumer rejects it promptly while the other receives the shared result', async () => {
  const { calls, fetcher } = provider(), request = harness(fetcher);
  const cardController = new AbortController(), voiceController = new AbortController();
  const card = request(selection({ signal: cardController.signal }));
  const voice = request(selection({ signal: voiceController.signal }));
  const cancelled = assert.rejects(card, { name: 'AbortError' });
  cardController.abort();
  await cancelled;
  assert.equal(calls[0].options.signal.aborted, false);
  calls[0].finish();
  assert.deepEqual(await voice, guidance());
  voiceController.abort();
  assert.equal(calls[0].options.signal.aborted, false, 'Settled requests release caller cancellation listeners');
});

test('cancelling every consumer aborts and evicts upstream without letting a late result evict the retry', async () => {
  const { calls, fetcher } = provider(), request = harness(fetcher);
  const first = new AbortController(), second = new AbortController();
  const card = request(selection({ signal: first.signal }));
  const voice = request(selection({ signal: second.signal }));
  const cancelled = Promise.all([assert.rejects(card, { name: 'AbortError' }), assert.rejects(voice, { name: 'AbortError' })]);
  first.abort();
  assert.equal(calls[0].options.signal.aborted, false);
  second.abort();
  await cancelled;
  assert.equal(calls[0].options.signal.aborted, true);
  const retry = request(selection());
  assert.equal(calls.length, 2);
  calls[0].finish();
  await new Promise(resolve => setImmediate(resolve));
  const concurrentRetry = request(selection());
  assert.equal(calls.length, 2, 'A late aborted response cannot remove the replacement request');
  calls[1].finish();
  assert.deepEqual(await retry, guidance());
  assert.deepEqual(await concurrentRetry, guidance());
});

test('successful and failed settlements are evicted so later requests can check current guidance', async () => {
  for (const invalid of [false, true]) {
    const { calls, fetcher } = provider(), request = harness(fetcher);
    const first = request(selection());
    const expected = invalid ? assert.rejects(first, /check-ins may have changed/) : first;
    calls[0].finish(invalid ? { ...guidance(), through: '2026-11-17' } : guidance());
    await expected;
    const next = request(selection());
    assert.equal(calls.length, 2);
    calls[1].finish();
    assert.deepEqual(await next, guidance());
  }
});

test('different members, pillars, concepts and reporting periods never share requests', async () => {
  const { calls, fetcher } = provider(), request = harness(fetcher);
  const choices = [selection(), selection({ userId: '43' }), selection({ pillarKey: 'recovery' }),
    selection({ conceptKey: 'meaning_fulfilment' }), selection({ weekStart: '2026-11-09' }), selection({ through: '2026-11-19' })];
  const pending = choices.map(chosen => request(chosen));
  assert.equal(calls.length, choices.length);
  calls.forEach((call, index) => call.finish(guidance(choices[index])));
  const results = await Promise.all(pending);
  results.forEach((result, index) => assert.deepEqual(result, guidance(choices[index])));
});

test('different fetcher identities remain isolated and already cancelled callers never start a request', async () => {
  const first = provider(), second = provider(), request = harness(first.fetcher);
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(request(selection({ signal: cancelled.signal })), { name: 'AbortError' });
  assert.equal(first.calls.length, 0);
  const a = request(selection(), first.fetcher), b = request(selection(), second.fetcher);
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 1);
  first.calls[0].finish();
  second.calls[0].finish();
  assert.deepEqual(await a, guidance());
  assert.deepEqual(await b, guidance());
});
