import Link from "next/link";
import AdminNav from "@/components/AdminNav";
import { getAdminAICosts, type AICostSummary } from "@/lib/api";

export const dynamic = "force-dynamic";

type SearchParams = { days?: string | string[] };

function money(value: number | null): string {
  return value != null && Number.isFinite(value) ? `£${value.toFixed(4)}` : "Not priced";
}

function number(value: number): string {
  return value.toLocaleString("en-GB", { maximumFractionDigits: 2 });
}

function label(value: string | null | undefined): string {
  return (value || "").replace(/[_-]+/g, " ").trim() || "Not supplied";
}

function pricingSource(value: string): string {
  const names: Record<string, string> = {
    model_db: "Saved model rate", stored_gbp: "Recorded GBP estimate",
    provider_db_estimate: "Saved provider estimate", generic_db_estimate: "Shared saved rate estimate",
    provider_env_estimate: "Configured provider estimate", generic_env_estimate: "Shared configured estimate",
    db_estimate: "Saved estimate", env_estimate: "Configured estimate", zero_usage: "No billable units",
    fx_env: "Configured USD/GBP conversion", unpriced: "No usable price", none: "No rate source",
  };
  return value.split(", ").map((source) => source.split("+").map((part) => {
    if (names[part]) return names[part];
    const dated = part.match(/^(official_fallback|azure_uksouth_reference|legacy_character_estimate)_(\d{4}-\d{2}-\d{2})$/);
    if (dated) return `${dated[1] === "official_fallback" ? "Official list price" : dated[1] === "azure_uksouth_reference" ? "Azure UK South reference" : "Legacy speech character estimate"} (${dated[2]})`;
    if (part.startsWith("fx_estimate_")) return `Estimated USD/GBP ${part.slice("fx_estimate_".length)}`;
    return label(part);
  }).join("; ")).join(", ");
}

function warningText(value: string): string {
  const names: Record<string, string> = {
    legacy_events_without_request_ids_counted_individually: "Historical records without request IDs are counted individually; the request total may exceed actual calls.",
    gbp_conversion_uses_estimated_usd_exchange_rate: "GBP costs use an estimated USD exchange rate.",
    cost_total_excludes_unpriced_events: "The known cost excludes records with missing prices.",
    invalid_usage_units: "Some usage quantities are invalid and cannot be priced.",
    speech_character_cost_is_estimated: "Speech costs based on character counts are estimates rather than audio token bills.",
    shared_tts_rate_may_differ_by_provider: "A shared speech rate is used; provider prices can differ.",
    azure_uksouth_payg_reference_verify_region_tier_and_allowances: "Azure UK South pay-as-you-go rates are reference estimates; verify your region, tier and allowances.",
  };
  if (names[value]) return names[value];
  if (value.startsWith("fallback_list_prices_checked_")) return `Fallback list prices were checked on ${value.slice("fallback_list_prices_checked_".length)}.`;
  if (value.startsWith("missing_price:")) return `No price is available for ${value.slice("missing_price:".length).replace(/:/g, " / ")}.`;
  if (value.startsWith("cached_input_rate_unknown:")) return `Cached input pricing is unavailable for ${value.slice("cached_input_rate_unknown:".length).replace(/:/g, " / ")}; the standard input rate is used.`;
  return value.includes("_") ? label(value) : value;
}

function timestamp(value: string): string {
  const parsed = new Date(/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? value : `${value}Z`);
  if (Number.isNaN(parsed.getTime())) return "Unavailable";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London", day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  }).format(parsed);
}

function units(values: Record<string, number>): string {
  const names: Record<string, string> = {
    tokens_in: "input tokens", tokens_out: "output tokens", tts_chars: "speech characters",
    characters: "characters", avatar_seconds: "avatar seconds", audio_seconds: "audio seconds",
  };
  return Object.entries(values).map(([unit, value]) => `${number(value)} ${names[unit] || label(unit)}`).join(" · ") || "Not recorded";
}

function Cost({ value, unpriced }: { value: number | null; unpriced: number }) {
  return <>
    <span className="whitespace-nowrap font-semibold">{money(value)}</span>
    {unpriced > 0 ? <span className="mt-1 block text-xs text-[#825b0b]">{number(unpriced)} unpriced{value != null ? " · partial total" : ""}</span> : null}
  </>;
}

function Metric({ title, value, detail }: { title: string; value: string; detail: string }) {
  return <div className="rounded-2xl border border-[#efe7db] bg-white p-5">
    <p className="text-xs uppercase tracking-[0.16em] text-[#6b6257]">{title}</p>
    <p className="mt-3 text-3xl font-semibold tabular-nums">{value}</p>
    <p className="mt-2 text-sm text-[#6b6257]">{detail}</p>
  </div>;
}

export default async function AIUsagePage({ searchParams }: { searchParams?: Promise<SearchParams> }) {
  const params = await searchParams;
  const rawDays = Array.isArray(params?.days) ? params.days[0] : params?.days;
  const days = rawDays === "30" ? 30 : 7;
  let report: AICostSummary | null = null;
  try { report = await getAdminAICosts(days); } catch { /* Show an unavailable state without exposing backend details. */ }
  const totals = report?.totals;

  return <main className="min-h-screen bg-[#f7f4ee] px-4 py-8 text-[#1e1b16] sm:px-6 sm:py-10">
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <AdminNav title="AI usage & costs" subtitle="Monitor recorded AI activity, model costs, and gaps in pricing." />

      <section className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-[#efe7db] bg-white p-5">
        <div>
          <h2 className="text-lg font-semibold">Last {days} days</h2>
          {report ? <p className="mt-1 text-sm text-[#6b6257]">{timestamp(report.window.start_utc)} – {timestamp(report.window.end_utc)}</p> : null}
        </div>
        <nav aria-label="AI usage period" className="flex gap-2">
          {([7, 30] as const).map((windowDays) => <Link key={windowDays} href={`/admin/ai-usage?days=${windowDays}`} aria-current={days === windowDays ? "page" : undefined}
            className={`rounded-full border px-4 py-2 text-sm font-semibold ${days === windowDays ? "border-[#1d6a4f] bg-[#1d6a4f] text-white" : "border-[#d8d1c4] hover:border-[#1d6a4f]"}`}>{windowDays} days</Link>)}
        </nav>
      </section>

      {!report || !totals ? <section role="alert" className="rounded-2xl border border-[#cc9a2f] bg-[#fff6e6] p-5">
        <h2 className="text-lg font-semibold">AI usage is unavailable</h2>
        <p className="mt-2 text-sm">Check your admin session and try again. No cost total is available.</p>
        <Link href={`/admin/ai-usage?days=${days}`} className="mt-3 inline-block text-sm font-semibold underline underline-offset-4">Try again</Link>
      </section> : <>
        <section aria-label="AI usage totals" className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Metric title="Known cost estimate" value={money(totals.cost_est_gbp)} detail={totals.unpriced_events > 0 ? "Partial total; some usage has no price." : "GBP estimate for recorded usage."} />
          <Metric title="Requests" value={number(totals.requests)} detail={`${number(totals.events)} usage records across models and features.`} />
          <Metric title="Estimated records" value={number(totals.estimated_events)} detail="Usage or pricing includes estimates." />
          <Metric title="Unpriced records" value={number(totals.unpriced_events)} detail="Excluded from the known cost estimate." />
        </section>

        {totals.unpriced_events > 0 || report.warnings.length > 0 ? <section aria-label="Pricing warnings" className="rounded-2xl border border-[#cc9a2f] bg-[#fff6e6] p-5 text-[#714e0b]">
          <h2 className="font-semibold">Pricing & coverage notes</h2>
          {totals.unpriced_events > 0 ? <p className="mt-2 text-sm">{number(totals.unpriced_events)} usage records have no usable price. Their costs are unknown and are excluded from the known total.</p> : null}
          {report.warnings.length > 0 ? <ul className="mt-2 list-disc space-y-1 pl-5 text-sm">{report.warnings.map((warning, index) => <li key={index}>{warningText(warning)}</li>)}</ul> : null}
        </section> : null}

        <section className="overflow-hidden rounded-2xl border border-[#efe7db] bg-white">
          <div className="p-5">
            <h2 className="text-lg font-semibold">Models & features</h2>
            <p className="mt-1 text-sm text-[#6b6257]">Recorded usage by provider, model and app feature. A request can have separate input and output usage records.</p>
          </div>
          {report.by_model.length ? <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] text-left text-sm">
              <caption className="sr-only">AI costs and usage by model and feature for the last {days} days</caption>
              <thead className="border-y border-[#efe7db] bg-[#faf8f4] text-xs uppercase tracking-[0.1em] text-[#6b6257]"><tr>
                <th scope="col" className="px-5 py-3">Model / provider</th><th scope="col" className="px-4 py-3">Feature</th>
                <th scope="col" className="px-4 py-3 text-right">Requests</th><th scope="col" className="px-4 py-3">Usage</th>
                <th scope="col" className="px-4 py-3 text-right">Known cost</th><th scope="col" className="px-5 py-3">Pricing</th>
              </tr></thead>
              <tbody className="divide-y divide-[#efe7db]">{report.by_model.map((row, index) => <tr key={`${row.provider}:${row.product}:${row.model}:${row.feature}:${index}`} className="align-top">
                <th scope="row" className="px-5 py-4 font-normal"><span className="font-semibold">{row.model || "Unknown model"}</span><span className="mt-1 block text-xs text-[#6b6257]">{row.provider || "Unknown provider"} · {label(row.product)}</span></th>
                <td className="px-4 py-4"><span className="capitalize">{label(row.feature)}</span><span className="mt-1 block text-xs text-[#6b6257]">{number(row.events)} records</span></td>
                <td className="px-4 py-4 text-right tabular-nums">{number(row.requests)}</td>
                <td className="max-w-xs px-4 py-4 text-xs leading-5">{units(row.units_by_type)}</td>
                <td className="px-4 py-4 text-right tabular-nums"><Cost value={row.cost_est_gbp} unpriced={row.unpriced_events} /></td>
                <td className="max-w-xs px-5 py-4 text-xs leading-5">{pricingSource(row.rate_source)}{row.estimated_events > 0 ? <span className="mt-1 block text-[#6b6257]">{number(row.estimated_events)} estimated records</span> : null}</td>
              </tr>)}</tbody>
            </table>
          </div> : <p className="px-5 pb-5 text-sm text-[#6b6257]">No AI usage recorded during this period.</p>}
        </section>

        <section className="overflow-hidden rounded-2xl border border-[#efe7db] bg-white">
          <div className="p-5"><h2 className="text-lg font-semibold">Daily usage</h2><p className="mt-1 text-sm text-[#6b6257]">Dates use UTC. Days with missing prices show a partial known cost.</p></div>
          {report.daily.length ? <div className="overflow-x-auto"><table className="w-full min-w-[480px] text-left text-sm">
            <caption className="sr-only">Daily AI usage and known cost estimate</caption>
            <thead className="border-y border-[#efe7db] bg-[#faf8f4] text-xs uppercase tracking-[0.1em] text-[#6b6257]"><tr><th scope="col" className="px-5 py-3">Date</th><th scope="col" className="px-4 py-3 text-right">Requests</th><th scope="col" className="px-4 py-3 text-right">Records</th><th scope="col" className="px-5 py-3 text-right">Known cost</th></tr></thead>
            <tbody className="divide-y divide-[#efe7db]">{report.daily.map((day) => <tr key={day.date}>
              <th scope="row" className="px-5 py-3 font-normal"><time dateTime={day.date}>{day.date}</time></th><td className="px-4 py-3 text-right tabular-nums">{number(day.requests)}</td><td className="px-4 py-3 text-right tabular-nums">{number(day.events)}</td><td className="px-5 py-3 text-right tabular-nums"><Cost value={day.cost_est_gbp} unpriced={day.unpriced_events} /></td>
            </tr>)}</tbody>
          </table></div> : <p className="px-5 pb-5 text-sm text-[#6b6257]">No daily usage recorded during this period.</p>}
        </section>

        <section className="rounded-2xl border border-[#efe7db] bg-white p-5 text-sm leading-6 text-[#6b6257]">
          <h2 className="font-semibold text-[#1e1b16]">About these estimates</h2>
          <p className="mt-2">Costs cover recorded AI usage with an available price. Usage or prices may be estimated; missing prices are shown separately. Provider invoices remain authoritative. Activity that was not recorded is not included.</p>
          <p className="mt-2">Updated {timestamp(report.as_of_uk)}. All costs are in GBP.</p>
        </section>
      </>}
    </div>
  </main>;
}
