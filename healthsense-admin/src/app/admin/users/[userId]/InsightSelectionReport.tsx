import type { AdminInsightSelectionReport } from "@/lib/api";

function dateLabel(value: string | null, withTime = false) {
  if (!value) return "—";
  const raw = value.includes("T") ? value : `${value}T12:00:00Z`;
  const date = new Date(/Z$|[+-]\d{2}:\d{2}$/.test(raw) ? raw : `${raw}Z`);
  if (!Number.isFinite(date.getTime())) return "—";
  return date.toLocaleString("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "Europe/London",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  });
}

export default function InsightSelectionReport({ userId, report, error }: {
  userId: number;
  report: AdminInsightSelectionReport | null;
  error: boolean;
}) {
  return (
    <section className="rounded-3xl border border-[#e7e1d6] bg-white p-6" aria-label="Insight selection report">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold">Insight selection</h2>
          <p className="mt-1 text-sm text-[#6b6257]">Current week’s concepts, scores and reasons for inclusion. Running this report does not generate AI guidance or change the member’s choices.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {report && !error ? <a href={`data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(report, null, 2))}`} download={`insight-selection-${userId}-${report.week.through}.json`} className="inline-flex min-h-11 items-center rounded-full border border-[#e7e1d6] px-5 py-3 text-sm font-medium">Download JSON</a> : null}
          <form action={`/admin/users/${userId}`} method="get">
            <input type="hidden" name="section" value="insight" />
            <button type="submit" className="min-h-11 rounded-full bg-[#c54817] px-5 py-3 text-sm font-medium text-white">Run report</button>
          </form>
        </div>
      </div>
      {error || !report ? (
        <p role="alert" className="mt-4 rounded-2xl border border-[#e5b8ad] bg-[#fff3ee] p-4 text-sm text-[#92321b]">The Insight selection report could not be loaded. Check access to this member or run the report again.</p>
      ) : (
        <>
          <p className="mt-5 font-medium">{dateLabel(report.week.start)} – {dateLabel(report.week.through)} · Week to date</p>
          <p className="mt-1 text-sm text-[#6b6257]">Report run {dateLabel(report.generated_at, true)} · {report.review.reviewed_count} {report.review.reviewed_count === 1 ? "concept" : "concepts"} reviewed</p>
          <p className="mt-4 text-sm leading-6">{report.selection_rule}</p>
          <h3 className="mt-6 font-semibold">Selected suggestions ({report.selected_concepts.length})</h3>
          {report.selected_concepts.length ? (
            <ol className="mt-3 grid list-inside list-decimal gap-2 sm:grid-cols-2">
              {report.selected_concepts.map((concept) => (
                <li key={`${concept.pillar_key}:${concept.concept_key}`} className="text-sm leading-6">
                  <span className="font-medium">{concept.label}</span> · {concept.pillar_label} · {concept.score}/100{concept.is_historical ? " · Earlier question" : ""}
                </li>
              ))}
            </ol>
          ) : <p className="mt-2 text-sm text-[#6b6257]">No eligible concepts currently need a new suggestion. See the full review below for working-on, on-track and unscored concepts.</p>}
          <h3 className="mt-6 font-semibold">Full concept review</h3>
          <p className="mt-1 text-sm text-[#6b6257]">Rank compares all recorded scores. Suggestion rank excludes concepts whose recorded check-ins met their targets, scores of 80 or more, and those marked Working on. Missing answers are not failures.</p>
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[850px] text-left text-sm">
              <caption className="sr-only">All concepts considered for this member’s current-week Insight selection</caption>
              <thead>
                <tr className="border-b border-[#e7e1d6]">
                  <th scope="col" className="py-3 pr-3">Score rank</th>
                  <th scope="col" className="pr-3">Pillar / concept</th>
                  <th scope="col" className="pr-3">Score / 100</th>
                  <th scope="col" className="pr-3">Scored days</th>
                  <th scope="col" className="pr-3">Last answer</th>
                  <th scope="col" className="pr-3">Suggestion rank</th>
                  <th scope="col">Selection reason</th>
                </tr>
              </thead>
              <tbody>
                {report.candidates.map((concept) => (
                  <tr key={`${concept.pillar_key}:${concept.concept_key}`} className="border-b border-[#efe7db] align-top">
                    <td className="py-3 pr-3 tabular-nums">{concept.score_rank ?? "—"}</td>
                    <td className="py-3 pr-3">
                      <p className="font-medium">{concept.label}</p>
                      <p className="mt-1 text-xs text-[#6b6257]">{concept.pillar_label}{concept.is_historical ? " · Earlier question" : ""}</p>
                      {concept.target_label ? <p className="mt-1 text-xs text-[#6b6257]">Target: {concept.target_label}</p> : null}
                    </td>
                    <td className="py-3 pr-3 tabular-nums">{concept.score ?? "—"}</td>
                    <td className="py-3 pr-3 tabular-nums">{concept.scored_days_count} of {concept.elapsed_days}</td>
                    <td className="py-3 pr-3 whitespace-nowrap">{dateLabel(concept.evidence_end_date)}</td>
                    <td className="py-3 pr-3 tabular-nums">{concept.suggestion_rank ?? "—"}</td>
                    <td className="py-3">
                      <p className="font-medium">{concept.selection_reason}</p>
                      {concept.days?.some((day) => day.recorded_value != null || day.value_label != null) ? (
                        <details className="mt-2 text-xs font-normal">
                          <summary className="cursor-pointer underline underline-offset-4">Saved answers</summary>
                          <ul className="mt-2 min-w-[15rem] space-y-3 text-[#6b6257]">
                            {concept.days.filter((day) => day.recorded_value != null || day.value_label != null).map((day) => (
                              <li key={day.date}>
                                <p className="font-medium text-[#1e1b16]">{dateLabel(day.date)} · {day.recorded_value_label || day.value_label || "Recorded"}</p>
                                <p>Saved value: {day.recorded_value ?? "—"} · Score: {day.score == null ? "Not scored" : `${day.score}/100`}</p>
                                <p>Interpreted answer: {day.value_label || "—"} · Check-in: {day.daily_status === "success" ? "Green" : day.daily_status || "Not scored"}</p>
                                <p>Daily target reached: {day.target_reached == null ? "—" : day.target_reached ? "Yes" : "No"} · Target met: {day.target_met == null ? "—" : day.target_met ? "Yes" : "No"}</p>
                                <p>Question version: {day.question_set_version || "—"}</p>
                              </li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {!report.candidates.length ? <tr><td colSpan={7} className="py-4 text-[#6b6257]">No concepts are available for the current week.</td></tr> : null}
              </tbody>
            </table>
          </div>
          {report.not_selected_pillars.length ? <p className="mt-4 text-sm text-[#6b6257]">Not selected: {report.not_selected_pillars.map((pillar) => pillar.label).join(", ")}. Their concepts are outside this member’s active selection pool.</p> : null}
          <details className="mt-5 border-t border-[#e7e1d6] pt-4 text-sm">
            <summary className="cursor-pointer font-medium">Saved selection check</summary>
            <p className="mt-2 text-[#6b6257]">{report.cache.status === "current" ? "The saved app selection matches this report’s current scores and ranking." : report.cache.status === "stale" ? "The saved selection is out of date. The app will rebuild it when Insight is refreshed." : "No saved selection exists. The app will build it when Insight is opened."}</p>
            {report.cache.generated_at ? <p className="mt-1 text-[#6b6257]">Saved {dateLabel(report.cache.generated_at, true)}</p> : null}
          </details>
        </>
      )}
    </section>
  );
}
