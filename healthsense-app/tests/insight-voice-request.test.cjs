const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function harness() {
  const timers = new Map();
  let next = 1;
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/insightVoiceRequest.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017 },
  }).outputText, {
    exports, AbortController, Error, Promise,
    setTimeout(fn, delay) { const id = next++; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  return {
    request: exports.insightVoiceRequest,
    timers,
    expire() { for (const [id, timer] of [...timers]) { timers.delete(id); timer.fn(); } },
  };
}

function parentSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const listeners = new Set();
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (name, listener, options) => { if (name === 'abort') listeners.add(listener); add(name, listener, options); };
  signal.removeEventListener = (name, listener, options) => { if (name === 'abort') listeners.delete(listener); remove(name, listener, options); };
  return { controller, signal, listeners };
}

test('a completed voice operation returns its value and removes timeout and parent listeners', async () => {
  const h = harness(), parent = parentSignal();
  let child;
  const result = await h.request(async signal => { child = signal; return { text: 'Ready' }; }, parent.signal);
  assert.deepEqual(result, { text: 'Ready' });
  assert.notEqual(child, parent.signal);
  assert.equal(child.aborted, false);
  assert.equal(h.timers.size, 0);
  assert.equal(parent.listeners.size, 0);
  parent.controller.abort();
  assert.equal(child.aborted, false, 'A completed operation no longer observes parent cancellation');
});

test('a stalled provider request times out, aborts its internal signal and releases its listeners', async () => {
  const h = harness(), parent = parentSignal();
  let child;
  const pending = h.request(signal => { child = signal; return new Promise(() => {}); }, parent.signal, 12000);
  const rejected = assert.rejects(pending);
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [12000]);
  h.expire();
  await rejected;
  assert.equal(child.aborted, true);
  assert.equal(parent.signal.aborted, false);
  assert.equal(h.timers.size, 0);
  assert.equal(parent.listeners.size, 0);
});

test('the timeout includes a response body that never finishes after headers arrive', async () => {
  const h = harness();
  let bodyStarted = false, child;
  const pending = h.request(async signal => {
    child = signal;
    const response = { json() { bodyStarted = true; return new Promise(() => {}); } };
    return response.json();
  });
  const rejected = assert.rejects(pending);
  assert.equal(bodyStarted, true);
  assert.deepEqual([...h.timers.values()].map(timer => timer.delay), [45000]);
  h.expire();
  await rejected;
  assert.equal(child.aborted, true);
  assert.equal(h.timers.size, 0);
});

test('closing the voice card cancels an in-flight operation without waiting for the provider', async () => {
  const h = harness(), parent = parentSignal();
  let child, finish;
  const pending = h.request(signal => { child = signal; return new Promise(resolve => { finish = resolve; }); }, parent.signal);
  const rejected = assert.rejects(pending);
  parent.controller.abort();
  await rejected;
  assert.equal(child.aborted, true);
  assert.equal(h.timers.size, 0);
  assert.equal(parent.listeners.size, 0);
  finish('LATE RESPONSE');
  await Promise.resolve();
  await assert.rejects(pending, 'A late provider response cannot reverse cancellation');
});

test('an already cancelled parent never starts a provider request or keeps a timeout', async () => {
  const h = harness(), parent = parentSignal();
  parent.controller.abort();
  let starts = 0;
  await assert.rejects(h.request(async () => { starts++; return 'late'; }, parent.signal));
  assert.equal(starts, 0);
  assert.equal(h.timers.size, 0);
  assert.equal(parent.listeners.size, 0);
});

test('provider rejection and synchronous failure still clear the timeout and parent listener', async () => {
  for (const work of [async () => { throw new Error('Provider unavailable'); }, () => { throw new Error('Provider unavailable'); }]) {
    const h = harness(), parent = parentSignal();
    await assert.rejects(h.request(work, parent.signal), /Provider unavailable/);
    assert.equal(h.timers.size, 0);
    assert.equal(parent.listeners.size, 0);
  }
});
