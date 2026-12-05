const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

test('speech metering sends duration once without transcripts and bounds interrupted turns', () => {
  const calls = [];
  let now = 1000;
  const context = { exports: {}, Date: { now: () => now }, Math,
    crypto: { randomUUID: () => '12345678-1234-1234-1234-123456789012' },
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: true }; } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/speechUsage.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  const finish = context.exports.beginSpeechUsage('42', 'insight_dictation');
  assert.equal(calls.length, 0);
  now = 4250; finish(); finish();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/voice-usage');
  assert.equal(calls[0].options.keepalive, true);
  assert.deepEqual(JSON.parse(calls[0].options.body), { userId: '42',
    request_id: '12345678-1234-1234-1234-123456789012', feature: 'insight_dictation', audio_seconds: 3.25 });
  const interrupted = context.exports.beginSpeechUsage('42', 'recovery_checkin');
  now += 1000000; interrupted();
  assert.equal(JSON.parse(calls[1].options.body).audio_seconds, 600);
});

test('metering network failures do not interrupt the spoken conversation', async () => {
  const context = { exports: {}, Date, Math, fetch: () => Promise.reject(new Error('offline')) };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/lib/speechUsage.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context);
  assert.doesNotThrow(() => context.exports.beginSpeechUsage('42', 'insight_dictation')());
  await new Promise(setImmediate);
});
