const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness, SUMMARY, CONFIG } = require('./helpers/voice-ui-harness.cjs');

const componentPath = 'src/components/CoachVoicePreferences.tsx';
const speeches = h => h.calls.filter(call => call.url.endsWith('/speech'));
const audioResponse = () => new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
const panel = (options = {}) => harness({ componentPath, fetcher: async url => url.includes('voice-config') ? CONFIG : audioResponse(), ...options });

test('Preferences explains how to hear voices and loads metadata without generating speech or opening a microphone', async t => {
  const h = panel(); t.after(() => h.unmount()); await h.flush();
  assert.match(h.visibleText(), /Coach voice.*Choose a voice, then tap Listen to hear it/);
  assert.match(h.visibleText(), /AI.generated speech/);
  assert.equal(h.field('Coach voice').value, 'en-GB-SoniaNeural');
  assert.equal(h.nodes('select').length, 1);
  assert.equal(h.nodes('select')[0]['aria-label'], 'Coach voice');
  assert.deepEqual(h.nodes('option').map(option => option.value), CONFIG.voices.map(voice => voice.id));
  assert.ok(h.nodes('option').every(option => /British English/.test(option.children)));
  assert.doesNotMatch(h.visibleText(), /American English|\bAccent\b/);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, '/api/coach-insight/voice-config?userId=42');
  assert.equal(speeches(h).length, 0);
  assert.equal(h.audio.length, 0);
  assert.equal(h.dictation.starts, 0);
  assert.equal(h.nodes('textarea').length, 0);
  assert.equal(h.nodes('form').length, 0, 'Voice preferences can be embedded in the existing preferences form');
});

test('changing a British voice saves only the member voice preference and never starts playback', async t => {
  const storage = new Map();
  const h = panel({ storage }); t.after(() => h.unmount()); await h.flush();
  await h.change('Coach voice', 'en-GB-LibbyNeural');
  assert.equal(storage.get('hs_insight_voice:42'), 'en-GB-LibbyNeural');
  assert.equal(storage.has('hs_insight_accent:42'), false);
  assert.equal(h.field('Coach voice').value, 'en-GB-LibbyNeural');
  assert.equal(speeches(h).length, 0);
  assert.equal(h.audio.length, 0);
  assert.ok([...storage.values()].every(value => !value.includes(SUMMARY)));
  for (const invalid of ['PRIVATE TRANSCRIPT', 'marin', 'en-US-JennyNeural']) await h.change('Coach voice', invalid);
  assert.equal(storage.get('hs_insight_voice:42'), 'en-GB-LibbyNeural');
  assert.equal(storage.has('hs_insight_accent:42'), false);
});

test('Listen explicitly plays a fixed sample in the selected British voice with mobile audio activated on the tap', async t => {
  const storage = new Map();
  const h = panel({ strictGesture: true, storage }); t.after(() => h.unmount()); await h.flush();
  await h.change('Coach voice', 'en-GB-ThomasNeural');
  assert.equal(h.field('Coach voice').value, 'en-GB-ThomasNeural');
  assert.equal(storage.get('hs_insight_voice:42'), 'en-GB-ThomasNeural');
  await h.click('Listen to voice');
  assert.equal(speeches(h).length, 1);
  const body = JSON.parse(speeches(h)[0].options.body);
  assert.deepEqual(Object.keys(body).sort(), ['text', 'userId', 'voice']);
  assert.equal(body.userId, '42'); assert.equal(body.voice, 'en-GB-ThomasNeural');
  assert.match(body.text, /^Hello,/);
  assert.doesNotMatch(body.text, /You have a few small steps/);
  assert.equal(h.audio.length, 1); assert.equal(h.audio[0].unlocked, true); assert.equal(h.audio[0].playCalls, 1);
  assert.equal(h.calls.some(call => /conversation|coaching|pillar-progress/.test(call.url)), false);
  assert.equal(h.dictation.starts, 0);
  assert.equal(h.field('Stop voice preview')['aria-pressed'], true);
  await h.click('Stop voice preview');
  assert.ok(h.audio[0].paused);
  assert.ok(h.revoked.includes(h.created[0].value));
  assert.equal(h.field('Listen to voice')['aria-pressed'], false);
  assert.equal(h.audioSession.type, 'auto');
});

test('saved British voices are isolated by member and invalid stored voices fall back safely', async t => {
  const storage = new Map([['hs_insight_voice:42', 'en-GB-LibbyNeural'], ['hs_insight_accent:42', 'en-US']]);
  const first = panel({ storage }); t.after(() => first.unmount()); await first.flush();
  assert.equal(first.field('Coach voice').value, 'en-GB-LibbyNeural');
  assert.equal(first.nodes('select').length, 1);
  first.unmount();
  const other = panel({ storage, props: { userId: '43' } }); t.after(() => other.unmount()); await other.flush();
  assert.equal(other.field('Coach voice').value, 'en-GB-SoniaNeural');
  const invalid = panel({ storage: new Map([['hs_insight_voice:42', SUMMARY], ['hs_insight_accent:42', 'en-AU']]) });
  t.after(() => invalid.unmount()); await invalid.flush();
  assert.equal(invalid.field('Coach voice').value, 'en-GB-SoniaNeural');
});

test('changing the selection or leaving Preferences stops the active sample and releases its audio URL', async () => {
  for (const action of ['voice', 'hidden', 'unmount']) {
    const h = panel(); await h.flush(); await h.click('Listen to voice');
    if (action === 'voice') await h.change('Coach voice', 'en-GB-LibbyNeural');
    if (action === 'hidden') await h.visibility(true);
    if (action === 'unmount') h.unmount();
    await h.flush();
    assert.ok(h.audio[0].paused, action);
    assert.ok(h.revoked.includes(h.created[0].value), action);
    assert.equal(h.audioSession.type, 'auto', action);
    if (action === 'hidden') { await h.visibility(false); assert.equal(h.audio[0].playCalls, 1); }
    h.unmount();
  }
});

test('Stop, member changes and unmounting cancel pending previews and ignore late audio', async () => {
  for (const action of ['stop', 'member', 'unmount']) {
    let finish;
    const h = panel({ fetcher: async url => url.includes('voice-config') ? CONFIG : new Promise(resolve => { finish = resolve; }) });
    await h.flush(); await h.click('Listen to voice');
    const request = speeches(h)[0];
    if (action === 'stop') await h.click('Stop voice preview');
    if (action === 'member') await h.update({ userId: '43' });
    if (action === 'unmount') h.unmount();
    assert.equal(request.options.signal.aborted, true, action);
    finish(audioResponse()); await h.flush();
    assert.equal(h.audio.reduce((total, audio) => total + audio.playCalls, 0), 0, action);
    assert.equal(h.created.length, 0, action);
    assert.equal(h.updatesAfterUnmount(), 0, action);
    h.unmount();
  }
});

test('a failed or stalled preview remains retryable without exposing provider details', async t => {
  for (const failure of ['provider', 'timeout', 'play']) {
    let attempts = 0;
    const h = panel({ pendingAudio: failure === 'play', fetcher: async url => url.includes('voice-config') ? CONFIG
      : ++attempts === 1 ? failure === 'provider' ? new Response('PRIVATE PROVIDER DETAIL', { status: 503 })
        : failure === 'timeout' ? new Promise(() => {}) : audioResponse() : audioResponse() });
    t.after(() => h.unmount()); await h.flush(); await h.click('Listen to voice');
    if (failure === 'timeout') await h.advanceTime(45000);
    if (failure === 'play') await h.advanceTime(10000);
    assert.ok(h.roleHost('alert'), failure);
    assert.doesNotMatch(h.text(), /PRIVATE PROVIDER DETAIL/);
    assert.equal(h.field('Listen to voice').disabled, false, failure);
    assert.equal(h.pendingTimers(), 0, failure);
    h.setPendingAudio(false); await h.click('Listen to voice');
    assert.equal(speeches(h).length, 2, failure);
    assert.equal(h.audio.reduce((total, audio) => total + audio.playCalls, 0) >= 1, true, failure);
  }
});

test('legacy OpenAI voices and American accent preferences fall back to a British voice without sending an accent', async t => {
  for (const legacyVoice of ['marin', 'cedar', 'coral', 'sage', 'alloy']) {
    const h = panel({ storage: new Map([['hs_insight_voice:42', legacyVoice], ['hs_insight_accent:42', 'en-US']]) });
    t.after(() => h.unmount()); await h.flush();
    assert.equal(h.field('Coach voice').value, 'en-GB-SoniaNeural');
    assert.equal(h.nodes('select').length, 1);
    await h.click('Listen to voice');
    const body = JSON.parse(speeches(h)[0].options.body);
    assert.equal(body.voice, 'en-GB-SoniaNeural');
    assert.equal(Object.hasOwn(body, 'accent'), false);
    assert.equal(h.dictation.starts, 0);
  }
});

test('settings failures expose a retry while no samples are generated automatically', async t => {
  let attempts = 0;
  const h = panel({ fetcher: async () => ++attempts === 1 ? new Response('PRIVATE SETTINGS DETAIL', { status: 503 }) : CONFIG });
  t.after(() => h.unmount()); await h.flush();
  assert.ok(h.roleHost('alert'));
  assert.doesNotMatch(h.text(), /PRIVATE SETTINGS DETAIL/);
  assert.equal(h.field('Listen to voice').disabled, true);
  await h.click('Try again');
  assert.equal(h.field('Listen to voice').disabled, false);
  assert.equal(speeches(h).length, 0);
});
