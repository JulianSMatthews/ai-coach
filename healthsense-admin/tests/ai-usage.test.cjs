const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

function load(file, mocks) {
  const exports = {};
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  }).outputText, { exports, process, Intl, Date, require: name => name in mocks ? mocks[name] : require(name) });
  return exports.default;
}

function fixture(overrides = {}) {
  return {
    as_of_uk: '2026-12-05T16:30:00+00:00',
    window: { start_utc: '2026-11-28T16:30:00', end_utc: '2026-12-05T16:30:00' }, currency: 'GBP',
    totals: { events: 8, requests: 4, cost_est_gbp: 0.1234, unpriced_events: 0, estimated_events: 8 },
    by_model: [{ provider: 'openai', product: 'llm', model: 'gpt-5-mini', feature: 'insight_conversation',
      events: 8, requests: 4, units_by_type: { tokens_in: 1000, tokens_out: 120 }, cost_est_gbp: 0.1234,
      unpriced_events: 0, estimated_events: 8, rate_source: 'official_usd_estimated_gbp' }],
    daily: [{ date: '2026-12-05', events: 8, requests: 4, cost_est_gbp: 0.1234, unpriced_events: 0 }],
    warnings: [], ...overrides,
  };
}

async function render({ report = fixture(), days, error = false, home = false, engagementError = false } = {}) {
  const calls = [];
  const mocks = {
    '@/lib/api': {
      getAdminAICosts: async windowDays => { calls.push(windowDays); if (error) throw new Error('private provider key and auth details'); return report; },
      getAdminProfile: async () => ({ user: { display_name: 'Admin' } }),
      getAdminStats: async () => ({}), getAdminAppEngagement: async () => { if (engagementError) throw new Error('unavailable'); return {}; }, getAdminMarketingFunnel: async () => ({}),
    },
    'next/link': { default: props => React.createElement('a', props) },
  };
  mocks['@/components/AdminNav'] = { default: load('src/components/AdminNav.tsx', mocks) };
  const Page = load(home ? 'src/app/admin/page.tsx' : 'src/app/admin/ai-usage/page.tsx', mocks);
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ days }) }));
  return { html, calls };
}

test('unavailable engagement is not displayed as zero activity while real empty activity remains zero', async () => {
  const unavailable = (await render({ home: true, engagementError: true })).html;
  const empty = (await render({ home: true })).html;
  const today = html => html.slice(html.indexOf('Today'), html.indexOf('Last 7 days'));
  assert.doesNotMatch(today(unavailable), />0<\/a>/);
  assert.equal((today(unavailable).match(/>—<\/a>/g) || []).length, 3);
  assert.equal((today(empty).match(/>0<\/a>/g) || []).length, 3);
});

test('AI usage shows separate requests and records, model/feature units, daily cost and source information', async () => {
  const { html, calls } = await render();
  assert.deepEqual(calls, [7]);
  assert.match(html, /AI usage &amp; costs/);
  assert.match(html, /href="\/admin\/ai-usage"/);
  assert.match(html, /Known cost estimate/);
  assert.match(html, /£0\.1234/);
  assert.match(html, /Requests<\/p><p[^>]*>4<\/p>/);
  assert.match(html, /8 usage records/);
  assert.match(html, /gpt-5-mini/);
  assert.match(html, /insight conversation/);
  assert.match(html, /1,000 input tokens · 120 output tokens/);
  assert.match(html, /official usd estimated gbp/);
  assert.match(html, /8 estimated records/);
  assert.match(html, /Daily usage/);
  assert.match(html, /dateTime="2026-12-05"/);
  assert.match(html, /Provider invoices remain authoritative/);
  assert.match(html, /28 Nov 2026, 16:30 GMT/);
});

test('AI usage bounds period links to seven or thirty days and marks the current window', async () => {
  for (const [days, expected] of [['30', 30], [['30'], 30], ['365', 7], [undefined, 7]]) {
    const { html, calls } = await render({ days });
    assert.deepEqual(calls, [expected]);
    assert.match(html, new RegExp(`href="/admin/ai-usage\\?days=${expected}" aria-current="page"`));
    assert.match(html, /href="\/admin\/ai-usage\?days=7"/);
    assert.match(html, /href="\/admin\/ai-usage\?days=30"/);
  }
});

test('partial known totals expose missing prices and never convert an unpriced model or day to zero', async () => {
  const report = fixture();
  report.totals.unpriced_events = 3;
  report.by_model.push({ provider: 'azure', product: 'stt', model: 'unknown-model', feature: 'spoken_reply', events: 3, requests: 3,
    units_by_type: { audio_seconds: 45 }, cost_est_gbp: null, unpriced_events: 3, estimated_events: 0, rate_source: 'missing' });
  report.daily.push({ date: '2026-12-04', events: 3, requests: 3, cost_est_gbp: null, unpriced_events: 3 });
  report.warnings = ['Speech recognition has no configured price.'];
  const { html } = await render({ report });
  assert.match(html, /£0\.1234/);
  assert.match(html, /Partial total; some usage has no price/);
  assert.match(html, /3 usage records have no usable price/);
  assert.match(html, /Speech recognition has no configured price/);
  assert.match(html, /unknown-model/);
  assert.match(html, /45 audio seconds/);
  assert.equal((html.match(/Not priced/g) || []).length, 2);
  assert.doesNotMatch(html, /£0\.0000/);
});

test('wholly unpriced AI usage is unknown while a genuinely empty period may show a known zero', async () => {
  const unknown = fixture({ totals: { events: 1, requests: 1, cost_est_gbp: null, unpriced_events: 1, estimated_events: 0 },
    by_model: [], daily: [] });
  const { html } = await render({ report: unknown });
  assert.match(html, /Known cost estimate<\/p><p[^>]*>Not priced/);
  assert.doesNotMatch(html, /£0\.0000/);
  const empty = fixture({ totals: { events: 0, requests: 0, cost_est_gbp: 0, unpriced_events: 0, estimated_events: 0 }, by_model: [], daily: [] });
  const { html: emptyHtml } = await render({ report: empty });
  assert.match(emptyHtml, /£0\.0000/);
  assert.match(emptyHtml, /No AI usage recorded during this period/);
  assert.doesNotMatch(emptyHtml, /Pricing &amp; coverage notes|AI usage is unavailable/);
});

test('backend pricing and coverage codes become readable notes without losing price dates or exchange assumptions', async () => {
  const report = fixture({ warnings: ['gbp_conversion_uses_estimated_usd_exchange_rate', 'fallback_list_prices_checked_2026-12-05',
    'legacy_events_without_request_ids_counted_individually', 'missing_price:azure:stt:custom-model:audio_seconds'] });
  report.by_model[0].rate_source = 'official_fallback_2026-12-05+fx_estimate_0.80';
  const { html } = await render({ report });
  assert.match(html, /Official list price \(2026-12-05\); Estimated USD\/GBP 0\.80/);
  assert.match(html, /GBP costs use an estimated USD exchange rate/);
  assert.match(html, /Fallback list prices were checked on 2026-12-05/);
  assert.match(html, /request total may exceed actual calls/);
  assert.match(html, /No price is available for azure \/ stt \/ custom-model \/ audio_seconds/);
  assert.doesNotMatch(html, /legacy_events_without|official_fallback|fx_estimate/);
  assert.match(html, /Dates use UTC/);
});

test('report failures offer retry without exposing provider details or presenting an empty usage total', async () => {
  const { html } = await render({ error: true, days: '30' });
  assert.match(html, /role="alert"/);
  assert.match(html, /AI usage is unavailable/);
  assert.match(html, /No cost total is available/);
  assert.match(html, /Try again/);
  assert.doesNotMatch(html, /£0\.0000|private|provider key|No AI usage recorded/);
});

test('the homepage uses the new report and qualifies partial, unknown and unavailable costs', async () => {
  const partial = fixture(); partial.totals.unpriced_events = 2;
  const { html, calls } = await render({ report: partial, home: true });
  assert.deepEqual(calls, [7]);
  assert.match(html, /AI usage · last 7 days/);
  assert.match(html, /2 usage records have missing prices/);
  assert.match(html, /£0\.1234/);
  assert.match(html, /View AI usage/);
  const unpriced = fixture({ totals: { events: 2, requests: 2, cost_est_gbp: null, unpriced_events: 2, estimated_events: 0 } });
  const { html: unpricedHtml } = await render({ report: unpriced, home: true });
  assert.match(unpricedHtml, /Not priced/);
  assert.doesNotMatch(unpricedHtml, /£0\.0000/);
  const { html: failedHtml } = await render({ home: true, error: true });
  assert.match(failedHtml, /AI usage could not be loaded/);
  assert.match(failedHtml, /Unavailable/);
  assert.doesNotMatch(failedHtml, /£0\.0000|private/);
});
