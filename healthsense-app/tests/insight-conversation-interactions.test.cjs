const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { harness, STEP, SUMMARY, CONFIG } = require('./helpers/voice-ui-harness.cjs');

const conversations = h => h.calls.filter(call => call.url.endsWith('/conversation'));
const speeches = h => h.calls.filter(call => call.url.endsWith('/speech'));

test('the coach exposes only compact icon controls while keeping speech text private', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.visibleText(), '');
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  for (const type of ['select', 'textarea', 'input', 'form']) assert.equal(h.nodes(type).length, 0, `No ${type} belongs in the voice controls`);
  assert.equal(h.roles().some(item => item.role === 'log'), false);
  assert.deepEqual(h.buttons().map(item => item.label).sort(), ['Speak your message', 'Stop coach'].sort());
  await h.click('Speak your message');
  h.dictation.transcript = 'PRIVATE LIVE MICROPHONE TRANSCRIPT'; await h.update({});
  assert.equal(h.visibleText(), '');
  assert.doesNotMatch(h.text(), /PRIVATE LIVE MICROPHONE TRANSCRIPT/);
  await h.dictate('A PRIVATE QUESTION');
  assert.equal(JSON.parse(conversations(h).at(-1).options.body).message, 'A PRIVATE QUESTION');
  assert.doesNotMatch(h.text(), /A PRIVATE QUESTION|You have a few small steps/);
  assert.equal(h.visibleText(), '');
});

test('the coach uses the saved British voice and ignores legacy accent settings without offering selectors', async t => {
  const storage = new Map([['hs_insight_voice:42', 'en-GB-LibbyNeural'], ['hs_insight_accent:42', 'en-US']]);
  const fetcher = async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
  const h = harness({ storage, fetcher }); t.after(() => h.unmount()); await h.flush();
  assert.deepEqual(JSON.parse(speeches(h)[0].options.body), { userId: '42', text: SUMMARY, voice: 'en-GB-LibbyNeural' });
  assert.equal(h.nodes('select').length, 0);
  assert.equal(h.visibleText(), '');
  h.unmount();
  const other = harness({ storage, fetcher, props: { userId: '43' } }); t.after(() => other.unmount()); await other.flush();
  assert.deepEqual(JSON.parse(speeches(other)[0].options.body), { userId: '43', text: SUMMARY, voice: 'en-GB-SoniaNeural' });
  for (const saved of ['marin', 'sage', 'PRIVATE TRANSCRIPT']) {
    const invalid = new Map([['hs_insight_voice:42', saved], ['hs_insight_accent:42', 'en-US']]);
    const clean = harness({ storage: invalid, fetcher }); t.after(() => clean.unmount()); await clean.flush();
    assert.deepEqual(JSON.parse(speeches(clean)[0].options.body), { userId: '42', text: SUMMARY, voice: 'en-GB-SoniaNeural' });
  }
});

test('an existing coach session applies changed British voices on explicit replay and ignores obsolete accent choices', async t => {
  const storage = new Map([['hs_insight_voice:42', 'en-GB-SoniaNeural'], ['hs_insight_accent:42', 'en-US']]);
  const fetcher = async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
  const h = harness({ storage, fetcher }); t.after(() => h.unmount()); await h.flush();
  await h.click('Stop coach');

  storage.set('hs_insight_accent:42', 'en-GB');
  await h.update({});
  assert.equal(speeches(h).length, 1, 'Changing Preferences in another tab never starts speech');
  assert.equal(h.audio[0].paused, true);
  await h.click('Start coach');
  assert.equal(speeches(h).length, 1, 'An obsolete accent preference does not replace British voice audio');

  for (const [index, voice] of ['en-GB-LibbyNeural', 'en-GB-RyanNeural'].entries()) {
    await h.click('Stop coach');
    storage.set('hs_insight_voice:42', voice);
    await h.update({});
    assert.equal(speeches(h).length, index + 1);
    await h.click('Start coach');
    assert.equal(speeches(h).length, index + 2);
    assert.deepEqual(JSON.parse(speeches(h).at(-1).options.body), { userId: '42', text: SUMMARY, voice });
    assert.ok(h.revoked.includes(h.created[index].value), 'The previous voice audio is released');
  }
  assert.equal(conversations(h).length, 1, 'Changing voices does not regenerate the advice');
  await h.click('Stop coach'); await h.click('Start coach');
  assert.equal(speeches(h).length, 3, 'An unchanged voice still reuses the prepared audio');
});

test('replay respects server availability and never sends obsolete voice or accent values', async t => {
  const settings = { ...CONFIG, voices: CONFIG.voices.filter(voice => voice.id !== 'en-GB-RyanNeural') };
  const storage = new Map();
  const h = harness({ storage, fetcher: async url => url.includes('voice-config') ? settings : url.endsWith('/conversation') ? { text: SUMMARY }
    : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush(); await h.click('Stop coach');
  storage.set('hs_insight_voice:42', 'en-GB-LibbyNeural');
  storage.set('hs_insight_accent:42', 'en-US');
  await h.click('Start coach');
  assert.deepEqual(JSON.parse(speeches(h).at(-1).options.body), { userId: '42', text: SUMMARY, voice: 'en-GB-LibbyNeural' });
  await h.click('Stop coach');
  storage.set('hs_insight_voice:42', 'en-GB-RyanNeural');
  await h.click('Start coach');
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).voice, 'en-GB-SoniaNeural', 'An unavailable British voice falls back to the server default');
  await h.click('Stop coach');
  storage.set('hs_insight_voice:42', 'cedar');
  await h.click('Start coach');
  assert.equal(speeches(h).length, 3, 'Obsolete saved voices resolve to Sonia and reuse its prepared audio');
});

test('the coach controls remain inline without adding a white card or modal surface', async t => {
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY } : new Response('PRIVATE FAILURE', { status: 503 }) });
  t.after(() => h.unmount()); await h.flush();
  const controls = h.host('Coach insight controls');
  assert.equal(controls.element.type, 'div');
  assert.equal(controls.element.props.id, 'coach-insight-voice-controls');
  assert.equal(h.portalContainers.length, 0);
  assert.equal(controls.parentElement, h.appScroller);
  assert.ok(h.document.body.contains(controls));
  assert.ok(h.appShell.contains(controls));
  assert.ok(h.appScroller.contains(controls));
  assert.equal(h.roles().some(item => item.role === 'dialog'), false);
  assert.equal(controls.element.props['aria-modal'], undefined);
  assert.ok(controls.contains(h.host('Try again')));
  assert.equal(h.nodes('article').length, 0);
  assert.equal(h.nodes('h2').length, 0);
  assert.equal(h.nodes('header').length, 0);
  assert.ok(!h.buttons().some(button => /Close conversation|Back to concepts/.test(button.label)));
  const error = h.roleHost('alert');
  assert.ok(error && controls.contains(error));
  const controlsCss = fs.readFileSync('src/components/InsightConversationCard.module.css', 'utf8');
  assert.doesNotMatch(controlsCss, /position:\s*fixed|\.backdrop\b|\.card\b/);
  assert.deepEqual(h.bodyOverflowWrites, []);
  assert.equal(h.visibleText(), '', 'Errors remain accessible without adding visible paragraphs');
});

test('server rendering emits compact icon controls without requiring a DOM', () => {
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const modules = new Map();
  function load(filename) {
    filename = path.resolve(filename);
    if (modules.has(filename)) return modules.get(filename);
    const exports = {}; modules.set(filename, exports);
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2017, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    vm.runInNewContext(compiled, {
      exports,
      require(name) {
        if (name.includes('useInsightDictation')) return { useInsightDictation: () => ({ stop() {}, status: 'idle', transcript: '', error: null, active: false }) };
        if (name.endsWith('.module.css')) return { default: {} };
        if (name.startsWith('@/')) return load(path.join('src', `${name.slice(2)}.ts`));
        return require(name);
      },
    });
    return exports;
  }
  const Card = load('src/components/InsightConversationCard.tsx').default;
  const markup = renderToStaticMarkup(React.createElement(Card, { userId: '42', steps: [STEP] }));
  assert.match(markup, /<div\b[^>]*id="coach-insight-voice-controls"/);
  assert.match(markup, /aria-label="Coach insight controls"/);
  assert.doesNotMatch(markup, /<article\b|<h[1-6]\b|role="dialog"|aria-modal=|<select\b|<textarea\b|You have a few small steps/);
});

test('starting the coach combines existing step references, speaks once and never opens the microphone', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.nodes('article').length, 0);
  assert.equal(h.host('Coach insight controls').element.props.id, 'coach-insight-voice-controls');
  assert.equal(h.roles().some(item => item.role === 'dialog'), false);
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.equal(conversations(h).length, 1);
  const body = JSON.parse(conversations(h)[0].options.body);
  assert.equal(body.userId, '42');
  assert.deepEqual(body.steps, [{ pillarKey: STEP.pillarKey, conceptKey: STEP.conceptKey, guidanceGeneratedAt: STEP.guidanceGeneratedAt }]);
  assert.equal(speeches(h).length, 1);
  assert.equal(JSON.parse(speeches(h)[0].options.body).voice, 'en-GB-SoniaNeural');
  assert.equal(h.audio[0].playCalls, 1);
  assert.equal(h.dictation.starts, 0);
  assert.equal(JSON.parse(speeches(h)[0].options.body).accent, undefined, 'The selected British voice determines its locale without an accent field');
  assert.equal(h.visibleText(), '');
  assert.doesNotMatch(h.text(), /Let.s bring it together/);
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
});

test('the blue coach circle pauses and starts the current guidance without generating new advice', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
  assert.ok(h.host('Stop coach').element.type === 'button');
  assert.match(h.field('Stop coach').className, /coachButton/, 'The existing blue circle is the control');
  assert.equal(h.field('Stop coach')['data-state'], 'speaking');
  await h.click('Stop coach');
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  assert.equal(h.field('Start coach')['data-state'], 'idle');
  assert.ok(h.audio[0].paused);
  await h.click('Start coach');
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
  assert.equal(h.audio[0].playCalls, 2);
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
  assert.equal(h.dictation.starts, 0);
});

test('stopping the coach during speech preparation aborts its request and ignores late audio', async t => {
  let completeSpeech, attempts = 0;
  const audioResponse = () => new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : ++attempts === 1 ? new Promise(resolve => { completeSpeech = resolve; }) : audioResponse() });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
  await h.click('Stop coach');
  assert.equal(speeches(h)[0].options.signal.aborted, true);
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  completeSpeech(audioResponse()); await h.flush();
  assert.equal(h.audio.reduce((total, audio) => total + audio.playCalls, 0), 0);
  await h.click('Start coach');
  assert.equal(speeches(h).length, 2);
  assert.equal(conversations(h).length, 1);
  assert.equal(h.audio.reduce((total, audio) => total + audio.playCalls, 0), 1);
});

test('stopping the coach cancels the microphone and a pending conversation reply without late speech', async t => {
  let finishReply;
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message ? new Promise(resolve => { finishReply = resolve; }) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Speak your message');
  assert.equal(h.dictation.active, true);
  await h.click('Stop coach');
  assert.equal(h.dictation.active, false);
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  await h.click('Speak your message');
  assert.equal(h.dictation.active, true);
  assert.match(h.text(), /Listening to you/);
  assert.doesNotMatch(h.text(), /Coach stopped/);
  await h.click('Stop coach');
  await h.click('Speak your message'); await h.dictate('Could we try this after lunch?');
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
  await h.click('Stop coach');
  assert.equal(conversations(h)[1].options.signal.aborted, true);
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  finishReply({ text: 'LATE REPLY MUST NOT SPEAK' }); await h.flush();
  assert.equal(speeches(h).length, 1);
  assert.doesNotMatch(h.text(), /LATE REPLY MUST NOT SPEAK/);
  await h.click('Start coach');
  assert.equal(conversations(h).length, 2, 'Starting can replay the existing guidance without resending the cancelled message');
});

test('stopping initial preparation is recoverable by explicitly starting the coach', async t => {
  let configs = 0, firstConfig;
  const h = harness({ fetcher: async url => url.includes('voice-config')
    ? ++configs === 1 ? new Promise(resolve => { firstConfig = resolve; }) : CONFIG
    : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Stop coach');
  assert.equal(h.calls[0].options.signal.aborted, true);
  firstConfig(CONFIG); await h.flush();
  assert.equal(conversations(h).length, 0);
  await h.click('Start coach');
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
  assert.equal(h.dictation.starts, 0);
});

test('pause, resume and starting after playback ends reuse the spoken response without another model request', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.click('Stop coach');
  assert.ok(h.audio[0].paused);
  await h.click('Start coach');
  assert.equal(h.audio[0].playCalls, 2);
  h.audio[0].currentTime = 8; h.audio[0].end(); await h.flush();
  await h.click('Start coach');
  assert.equal(h.audio[0].currentTime, 0);
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
});

test('blocked autoplay keeps the spoken summary available through the blue start control', async t => {
  const h = harness({ blockedAudio: true }); t.after(() => h.unmount()); await h.flush();
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.doesNotMatch(h.text(), /AUTOPLAY PRIVATE DETAIL/);
  assert.ok(h.buttons().some(item => item.label === 'Start coach' && !item.disabled));
  h.setBlockedAudio(false); await h.click('Start coach');
  assert.equal(speeches(h).length, 1);
  assert.equal(h.audio[0].playCalls, 2);
});

test('the initiating tap primes one reusable element before asynchronous summary and speech loading', async t => {
  const h = harness({ strictGesture: true, primeAudio: true });
  t.after(() => h.unmount());
  assert.equal(h.calls.length, 0);
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].unlocked, true);
  await h.flush();
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].playCalls, 1);
  assert.ok(h.buttons().some(button => button.label === 'Stop coach'));
  assert.doesNotMatch(h.text(), /or read it below/);
});

test('Strict Mode effect replay preserves the opening tap audio approval while cancelling the first request', async t => {
  let initialConfig, configs = 0;
  const h = harness({ strictGesture: true, primeAudio: true, fetcher: async url => {
    if (url.includes('voice-config')) return ++configs === 1 ? new Promise(resolve => { initialConfig = resolve; }) : CONFIG;
    if (url.endsWith('/conversation')) return { text: SUMMARY };
    return new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } });
  } });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.audio.length, 1);
  await h.replayEffects();
  assert.equal(h.calls[0].options.signal.aborted, true);
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].unlocked, true);
  assert.ok(h.buttons().some(button => button.label === 'Stop coach'));
  initialConfig(CONFIG); await h.flush();
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
});

test('spoken replies restore playback routing after recording and unmount restores the original audio session', async () => {
  const h = harness({ strictGesture: true, primeAudio: true });
  await h.flush();
  assert.equal(h.audioSession.type, 'playback');
  await h.click('Speak your message');
  h.audioSession.type = 'play-and-record';
  await h.dictate('Where could I begin?');
  assert.equal(h.audioSession.type, 'playback');
  assert.equal(h.audio.length, 1);
  assert.ok(h.buttons().some(button => button.label === 'Stop coach'));
  h.unmount();
  await h.flush();
  assert.equal(h.audioSession.type, 'auto');
});

test('a spoken follow-up uses the same small-step references and bounded private conversation history', async t => {
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : { text: JSON.parse(options.body).message ? 'Try your chosen step after lunch, and keep it small enough to repeat.' : SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Speak your message'); await h.dictate('What can I fit around lunch?');
  assert.equal(conversations(h).length, 2);
  const body = JSON.parse(conversations(h)[1].options.body);
  assert.equal(body.message, 'What can I fit around lunch?');
  assert.deepEqual(body.messages, [{ role: 'assistant', content: SUMMARY }]);
  assert.equal(body.steps.length, 1);
  assert.match(JSON.parse(speeches(h).at(-1).options.body).text, /Try your chosen step after lunch/);
  assert.doesNotMatch(h.text(), /What can I fit around lunch|Try your chosen step after lunch/);
  assert.equal(speeches(h).length, 2);
  assert.ok(h.audio[0].pauseCalls >= 1);
});

test('microphone starts only on explicit choice and a recognised message becomes a follow-up', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.dictation.starts, 0);
  await h.click('Speak your message');
  assert.equal(h.dictation.starts, 1);
  assert.ok(h.audio[0].paused);
  await h.dictate('How can I make this easier?');
  assert.equal(conversations(h).length, 2);
  assert.equal(JSON.parse(conversations(h)[1].options.body).message, 'How can I make this easier?');
});

test('the inline controls leave normal keyboard navigation and outside focus available', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  assert.equal(h.globalListenerCount('keydown'), 0, 'The controls do not install a global focus trap or Escape handler');
  h.previousFocus.focus();
  assert.equal((await h.keydown('Tab')).prevented, false);
  assert.equal((await h.keydown('Tab', true)).prevented, false);
  assert.equal((await h.keydown('Escape')).prevented, false);
  assert.equal(h.document.activeElement, h.previousFocus);
  for (const control of h.nodes('button')) {
    assert.ok(control.tabIndex === undefined || control.tabIndex >= 0);
    assert.equal(control.onKeyDown, undefined, 'Native buttons retain standard keyboard activation');
  }
  assert.deepEqual(h.bodyOverflowWrites, []);
});

test('unmounting stops audio and revokes its URL without changing page scroll or focus', async () => {
  const h = harness(); await h.flush();
  h.unmount();
  assert.ok(h.audio[0].paused);
  assert.ok(h.revoked.includes(h.created[0].value));
  assert.equal(h.document.body.style.overflow, '');
  assert.deepEqual(h.bodyOverflowWrites, []);
  assert.equal(h.previousFocus.focused, 0, 'No card navigation or modal focus restoration occurs');
});

test('unmounting aborts pending guidance and ignores late responses without audio or state updates', async () => {
  let resolve;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : new Promise(done => { resolve = done; }) });
  await h.flush();
  assert.equal(conversations(h).length, 1);
  h.unmount();
  assert.equal(conversations(h)[0].options.signal.aborted, true);
  resolve({ text: 'A late private summary.' }); await h.flush();
  assert.equal(speeches(h).length, 0);
  assert.equal(h.audio.reduce((count, item) => count + item.playCalls, 0), 0);
  assert.equal(h.updatesAfterUnmount(), 0);
});

test('backgrounding stops existing playback without automatically resuming it on return', async t => {
  const h = harness(); t.after(() => h.unmount()); await h.flush();
  await h.visibility(true);
  assert.ok(h.audio[0].paused);
  const calls = h.audio[0].playCalls;
  await h.visibility(false);
  assert.equal(h.audio[0].playCalls, calls);
  assert.equal(h.dictation.starts, 0);
});

test('a spoken follow-up that completes in the background remains private until explicit playback', async t => {
  let resolveReply;
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message ? new Promise(resolve => { resolveReply = resolve; }) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Speak your message'); await h.dictate('How can I start?');
  assert.equal(conversations(h).length, 2);
  await h.visibility(true);
  resolveReply({ text: 'Begin with the one small step that feels easiest today.' }); await h.flush();
  assert.doesNotMatch(h.text(), /Begin with the one small step/);
  assert.equal(speeches(h).length, 1);
  await h.visibility(false);
  assert.equal(speeches(h).length, 1);
  await h.click('Start coach');
  assert.equal(speeches(h).length, 2);
});

test('unavailable speech keeps private guidance available for explicit retry without another summary', async t => {
  let attempts = 0;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : ++attempts === 1 ? new Response('PRIVATE PROVIDER FAILURE', { status: 503 })
      : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.doesNotMatch(h.text(), /PRIVATE PROVIDER FAILURE/);
  assert.equal(h.audio.reduce((count, item) => count + item.playCalls, 0), 0);
  await h.click('Try again');
  assert.equal(speeches(h).length, 2);
  assert.equal(conversations(h).length, 1);
  assert.equal(h.audio.length, 1);
});

test('a failed spoken follow-up can be explicitly retried without exposing provider details', async t => {
  let followups = 0;
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message && ++followups === 1 ? new Response('PRIVATE FOLLOWUP DETAIL', { status: 502 }) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush();
  await h.click('Speak your message'); await h.dictate('What if I forget?');
  assert.throws(() => h.field('Your message'), /Missing field/);
  assert.doesNotMatch(h.text(), /PRIVATE FOLLOWUP DETAIL/);
  assert.equal(speeches(h).length, 1);
  await h.click('Speak your message'); await h.dictate('What if I forget?');
  assert.equal(conversations(h).length, 3);
  assert.equal(speeches(h).length, 2);
});

test('no existing small steps speaks a starting instruction without generating any concepts or advice', async t => {
  const h = harness({ props: { steps: [] }, strictGesture: true, primeAudio: true });
  t.after(() => h.unmount()); await h.flush();
  assert.deepEqual(h.calls.map(call => call.url), ['/api/coach-insight/voice-config?userId=42', '/api/coach-insight/conversation-steps?userId=42', '/api/coach-insight/speech']);
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 1);
  assert.match(JSON.parse(speeches(h)[0].options.body).text, /open a concept in Insights and select Get small step/);
  assert.equal(h.audio.length, 1);
  assert.equal(h.audio[0].playCalls, 1, 'The opening tap authorises spoken instructions even with no cached steps');
  assert.equal(h.visibleText(), '');
  assert.ok(h.buttons().some(button => button.label === 'Stop coach' && !button.disabled));
  assert.equal(h.buttons().some(button => button.label === 'Speak your message'), false);
  assert.throws(() => h.field('Your message'), /Missing field/);
  assert.equal(h.calls.some(call => call.url.includes('/pillar-progress/coaching')), false);
  assert.equal(h.nodes('select').length, 0);
  assert.equal(h.dictation.starts, 0);
  await h.click('Stop coach');
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  assert.ok(h.audio[0].paused);
});

test('summary-only mode speaks the existing steps without exposing microphone or message controls', async t => {
  const h = harness({ props: { interactive: false } }); t.after(() => h.unmount()); await h.flush();
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.equal(speeches(h).length, 1);
  assert.ok(!h.buttons().some(item => ['Speak your message', 'Send message'].includes(item.label)));
  assert.throws(() => h.field('Your message'), /Missing field/);
  assert.equal(h.dictation.starts, 0);
});

test('unavailable configuration waits for an explicit retry before preparing guidance', async t => {
  let configurations = 0;
  const h = harness({ fetcher: async url => url.includes('voice-config')
    ? ++configurations === 1 ? new Response('PRIVATE CONFIGURATION DETAIL', { status: 503 }) : CONFIG
    : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 0);
  assert.doesNotMatch(h.text(), /PRIVATE CONFIGURATION DETAIL/);
  await h.click('Try again');
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
});

test('invalid or oversized replies are never rendered or sent for speech', async t => {
  for (const text of ['', '   ', 123, 'x'.repeat(1201)]) {
    const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : { text } });
    t.after(() => h.unmount()); await h.flush();
    assert.equal(speeches(h).length, 0);
    assert.equal(h.audio.length, 0);
    assert.match(h.text(), /could not be prepared/i);
    assert.doesNotMatch(h.text(), /x{30}/);
  }
});

test('existing server-cached steps restore a conversation after browser session state is lost', async t => {
  const recovered = [STEP, { ...STEP, pillarKey: 'reflection', conceptKey: 'emotional_awareness', label: 'Emotional awareness' }];
  const h = harness({ props: { steps: [] }, fetcher: async url => url.includes('voice-config') ? CONFIG : url.includes('conversation-steps') ? { steps: recovered }
    : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.calls.filter(call => call.url.includes('conversation-steps')).length, 1);
  assert.equal(conversations(h).length, 1);
  assert.deepEqual(JSON.parse(conversations(h)[0].options.body).steps, recovered.map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt })));
  assert.equal(speeches(h).length, 1);
  assert.equal(h.visibleText(), '');
  await h.click('Speak your message'); await h.dictate('Which fits my morning?');
  assert.deepEqual(JSON.parse(conversations(h)[1].options.body).steps, JSON.parse(conversations(h)[0].options.body).steps);
  assert.equal(h.calls.filter(call => call.url.includes('/pillar-progress/coaching')).length, 0, 'Only existing steps are recovered; untouched concepts are never generated');
});

test('failed spoken starting instructions expose retry without any model generation', async t => {
  let attempts = 0;
  const h = harness({ props: { steps: [] }, fetcher: async url => url.includes('voice-config') ? CONFIG : url.includes('conversation-steps') ? { steps: [] }
    : ++attempts === 1 ? new Response('PRIVATE AUDIO FAILURE', { status: 503 }) : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.ok(h.roleHost('alert'));
  assert.doesNotMatch(h.text(), /PRIVATE AUDIO FAILURE/);
  assert.ok(h.buttons().some(button => button.label === 'Try again' && !button.disabled));
  await h.click('Try again');
  assert.equal(speeches(h).length, 2);
  assert.equal(JSON.parse(speeches(h)[0].options.body).text, JSON.parse(speeches(h)[1].options.body).text);
  assert.equal(conversations(h).length, 0);
  assert.equal(h.calls.some(call => call.url.includes('/pillar-progress/coaching')), false);
  assert.equal(h.dictation.starts, 0);
  assert.equal(h.pendingTimers(), 0);
});

test('empty controls with unavailable speech announce the limitation accessibly and expose no transcript', async t => {
  const h = harness({ props: { steps: [] }, fetcher: async url => url.includes('voice-config') ? { ...CONFIG, speech_available: false } : { steps: [] } });
  t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /Voice playback is unavailable right now/);
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 0);
});

test('a stalled configuration request times out visibly and can be retried', async t => {
  let attempts = 0;
  const h = harness({ fetcher: async url => url.includes('voice-config') && ++attempts === 1 ? new Promise(() => {})
    : url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.visibleText(), '');
  await h.advanceTime(44999);
  assert.equal(h.roleHost('alert'), undefined);
  await h.advanceTime(1);
  assert.ok(h.roleHost('alert'));
  assert.ok(h.calls[0].options.signal.aborted);
  assert.ok(h.buttons().some(button => button.label === 'Try again' && !button.disabled));
  assert.equal(h.visibleText(), '', 'Loading and retry states preserve the icon-only controls');
  assert.equal(conversations(h).length, 0);
  await h.click('Try again');
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.equal(speeches(h).length, 1);
  assert.equal(h.pendingTimers(), 0);
});

test('reading a stalled summary response body times out before any speech and ignores its late completion', async t => {
  let finishBody;
  const pending = new ReadableStream({ start(controller) { finishBody = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify({ text: 'LATE PRIVATE SUMMARY' }))); controller.close(); }; } });
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : new Response(pending, { headers: { 'Content-Type': 'application/json' } }) });
  t.after(() => h.unmount()); await h.flush();
  await h.advanceTime(45000);
  assert.ok(h.roleHost('alert'));
  assert.ok(conversations(h)[0].options.signal.aborted);
  assert.equal(speeches(h).length, 0);
  assert.ok(h.buttons().some(button => button.label === 'Try again' && !button.disabled));
  finishBody(); await h.flush();
  assert.doesNotMatch(h.text(), /LATE PRIVATE SUMMARY/);
  assert.equal(speeches(h).length, 0);
  assert.equal(h.pendingTimers(), 0);
});

test('a stalled source lookup ends with actionable feedback without generating any concept', async t => {
  const h = harness({ props: { steps: [] }, fetcher: async url => url.includes('voice-config') ? CONFIG : new Promise(() => {}) });
  t.after(() => h.unmount()); await h.flush(); await h.advanceTime(45000);
  assert.ok(h.roleHost('alert'));
  assert.ok(h.calls.find(call => call.url.includes('conversation-steps')).options.signal.aborted);
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 0);
  assert.ok(h.buttons().some(button => button.label === 'Try again' && !button.disabled));
});

test('a stalled speech body keeps the summary and restores retry after its request timeout', async t => {
  let speechAttempts = 0;
  const pending = new ReadableStream({ start() {} });
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation') ? { text: SUMMARY }
    : ++speechAttempts === 1 ? new Response(pending, { headers: { 'Content-Type': 'audio/mpeg' } })
      : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.buttons().find(button => button.label === 'Stop coach').disabled, false, 'Preparing speech remains stoppable');
  await h.advanceTime(45000);
  assert.ok(h.roleHost('alert'));
  assert.ok(speeches(h)[0].options.signal.aborted);
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  assert.doesNotMatch(h.text(), /You have a few small steps/);
  assert.equal(h.buttons().find(button => button.label === 'Try again').disabled, false);
  await h.click('Try again');
  assert.equal(speeches(h).length, 2);
  assert.equal(conversations(h).length, 1);
  assert.equal(h.pendingTimers(), 0);
});

test('a media play promise that never settles becomes retryable after ten seconds', async t => {
  const h = harness({ pendingAudio: true }); t.after(() => h.unmount()); await h.flush();
  assert.match(h.text(), /Preparing your voice/);
  await h.advanceTime(9999);
  assert.equal(h.roleHost('alert'), undefined);
  await h.advanceTime(1);
  assert.match(h.text(), /Audio did not start/);
  assert.equal(h.buttons().find(button => button.label === 'Try again').disabled, false);
  assert.ok(h.audio[0].paused);
  h.setPendingAudio(false); await h.click('Try again');
  assert.match(h.text(), /Speaking to you/);
  assert.equal(speeches(h).length, 1, 'The generated audio remains available for the explicit retry');
  assert.equal(h.pendingTimers(), 0);
});

test('a timed-out spoken follow-up releases the request without speech or transcript exposure', async t => {
  const h = harness({ fetcher: async (url, options) => url.includes('voice-config') ? CONFIG : url.endsWith('/speech')
    ? new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } })
    : JSON.parse(options.body).message ? new Promise(() => {}) : { text: SUMMARY } });
  t.after(() => h.unmount()); await h.flush(); await h.click('Speak your message'); await h.dictate('Could I start tonight?');
  await h.advanceTime(45000);
  assert.ok(h.roleHost('alert'));
  assert.throws(() => h.field('Your message'), /Missing field/);
  assert.doesNotMatch(h.text(), /Could I start tonight/);
  assert.ok(conversations(h)[1].options.signal.aborted);
  assert.equal(speeches(h).length, 1);
});

test('returning after a hidden summary gives an explicit Play instruction without starting background speech', async t => {
  let completeSummary;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? CONFIG : url.endsWith('/conversation')
    ? new Promise(resolve => { completeSummary = resolve; }) : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush(); await h.visibility(true); completeSummary({ text: SUMMARY }); await h.flush();
  assert.equal(speeches(h).length, 0);
  await h.visibility(false);
  assert.match(h.text(), /guidance is ready.*blue circle/i);
  await h.click('Start coach');
  assert.equal(speeches(h).length, 1);
});

test('new small steps remain silent until the next explicit Start and replace empty starting instructions', async t => {
  const h = harness({ props: { steps: [] } });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(conversations(h).length, 0);
  assert.equal(speeches(h).length, 1);
  assert.match(JSON.parse(speeches(h)[0].options.body).text, /open a concept in Insights/);
  const callsBeforeStep = h.calls.length;
  await h.update({ steps: [STEP] });
  assert.equal(h.calls.length, callsBeforeStep, 'Making a step available does not automatically ask AI or interrupt speech');
  assert.equal(h.audio[0].paused, false);
  assert.equal(h.field('Stop coach')['data-state'], 'speaking');
  h.audio[0].end(); await h.flush();
  await h.click('Start coach');
  assert.equal(conversations(h).length, 1);
  assert.deepEqual(JSON.parse(conversations(h)[0].options.body).steps, [
    { pillarKey: STEP.pillarKey, conceptKey: STEP.conceptKey, guidanceGeneratedAt: STEP.guidanceGeneratedAt },
  ]);
  assert.equal(speeches(h).length, 2);
  assert.equal(JSON.parse(speeches(h)[1].options.body).text, SUMMARY);
  assert.equal(h.calls.filter(call => call.url.includes('conversation-steps')).length, 1, 'The new supplied step does not require another fallback lookup');
  assert.equal(h.calls.some(call => call.url.includes('/pillar-progress/coaching')), false);
});

test('changed step references refresh only on explicit restart and unchanged reordered references reuse the current summary', async t => {
  const h = harness();
  t.after(() => h.unmount()); await h.flush();
  const extra = { ...STEP, pillarKey: 'recovery', conceptKey: 'sleep_quality', label: 'Sleep quality' };
  await h.update({ steps: [STEP, extra] });
  assert.equal(conversations(h).length, 1);
  assert.equal(speeches(h).length, 1);
  assert.equal(h.audio[0].paused, false);
  await h.click('Stop coach');
  await h.click('Start coach');
  assert.equal(conversations(h).length, 2);
  assert.deepEqual(JSON.parse(conversations(h)[1].options.body).steps, [STEP, extra].map(({ pillarKey, conceptKey, guidanceGeneratedAt }) => ({ pillarKey, conceptKey, guidanceGeneratedAt })));
  assert.equal(speeches(h).length, 2);
  await h.update({ steps: [extra, STEP] });
  await h.click('Stop coach');
  await h.click('Start coach');
  assert.equal(conversations(h).length, 2, 'Reordering the same saved steps does not generate another summary');
  assert.equal(speeches(h).length, 2, 'Resume reuses the prepared audio');
});

test('the circle reports thinking, speaking, listening and idle state without exposing extra visible content', async t => {
  let finishConfig;
  const h = harness({ fetcher: async url => url.includes('voice-config') ? new Promise(resolve => { finishConfig = resolve; })
    : url.endsWith('/conversation') ? { text: SUMMARY } : new Response(new Uint8Array([73, 68, 51]), { headers: { 'Content-Type': 'audio/mpeg' } }) });
  t.after(() => h.unmount()); await h.flush();
  assert.equal(h.field('Stop coach')['data-state'], 'thinking');
  assert.equal(h.field('Stop coach')['aria-busy'], true);
  finishConfig(CONFIG); await h.flush();
  assert.equal(h.field('Stop coach')['data-state'], 'speaking');
  assert.equal(h.field('Stop coach')['aria-busy'], false);
  await h.click('Speak your message');
  assert.equal(h.field('Stop coach')['data-state'], 'listening');
  assert.equal(h.field('Stop coach')['aria-pressed'], true);
  await h.click('Stop coach');
  assert.equal(h.field('Start coach')['data-state'], 'idle');
  assert.equal(h.field('Start coach')['aria-pressed'], false);
  assert.equal(h.visibleText(), '');
  assert.equal(h.nodes('article').length, 0);
});

test('microphone failure leaves coach playback usable and retries recording only through its own icon', async t => {
  const h = harness();
  t.after(() => h.unmount()); await h.flush();
  await h.click('Speak your message');
  h.dictation.active = false;
  h.dictation.status = 'error';
  h.dictation.error = 'Microphone access was declined. Allow microphone access and try again.';
  await h.update({});
  assert.equal(h.field('Start coach')['data-error'], false);
  assert.equal(h.field('Retry microphone')['data-error'], true);
  assert.ok(h.roleHost('alert'));
  assert.equal(h.visibleText(), '');
  await h.click('Start coach');
  assert.equal(h.audio[0].playCalls, 2);
  assert.equal(h.dictation.starts, 1, 'Replaying guidance never retries microphone access');
  assert.equal(conversations(h).length, 1, 'Microphone denial does not regenerate the coaching summary');
  assert.equal(JSON.parse(speeches(h).at(-1).options.body).text, SUMMARY);
  await h.click('Retry microphone');
  assert.equal(h.dictation.starts, 2);
  assert.equal(h.audio[0].paused, true);
  assert.equal(h.field('Stop coach')['data-state'], 'listening');
  assert.equal(h.visibleText(), '');
});
