"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, HTMLAttributes } from "react";
import type {
  PillarProgressConcept,
  PillarProgressGuidance,
  PillarProgressPillar,
  PillarProgressResponse,
  PillarProgressStatus,
} from "@/lib/api";
import {
  conceptProgressAriaLabel,
  progressDateOffset,
  progressPillarOverview,
  progressScoreLabel,
  progressStatusColor,
  progressStatusLabel,
  progressWeekLabel,
  requestConceptGuidance,
} from "@/lib/pillarProgress";
import { getPillarPalette } from "@/lib/pillars";
import PillarIcon from "@/components/PillarIcon";
import ConceptGuidanceCard from "@/components/ConceptGuidanceCard";
import ConceptGuidanceSections from "@/components/ConceptGuidanceSections";
import styles from "./PillarProgressPanel.module.css";

type PillarProgressPanelProps = {
  userId: string;
  initialPillarKey?: string | null;
  onBack: () => void;
  onEditGoals: () => void;
  onCheckin?: (pillarKey: string, date: string) => void;
};

type Selection = { pillar: PillarProgressPillar; concept: PillarProgressConcept };

function ProgressCircle({ score, status, context = false }: { score: number | null; status: PillarProgressStatus; context?: boolean }) {
  return (
    <span
      className={`${styles.scoreCircle} flex shrink-0 items-center justify-center rounded-full font-semibold tabular-nums ${context ? "h-12 w-12 border-[3px] text-[17px]" : "h-16 w-16 border-[4px] text-xl"}`}
      style={{ borderColor: progressStatusColor(status, score) }}
      aria-hidden="true"
    >
      <span className="leading-none">{progressScoreLabel(score)}</span>
    </span>
  );
}

function ForwardChevron() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5 shrink-0" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

function PillarScoreBreakdown({ pillar }: { pillar: PillarProgressPillar }) {
  return (
    <div className="text-sm leading-6 text-[var(--text-secondary)]">
      <p>{pillar.score_explanation}</p>
      <ul className="mt-3 space-y-2">
        {pillar.concepts.map((concept) => (
          <li key={concept.concept_key} className="flex justify-between gap-4">
            <span>{concept.label}</span>
            <span className="shrink-0 tabular-nums">{concept.contribution_points == null ? "Not scored" : `${Number(concept.contribution_points.toFixed(2))} points`}</span>
          </li>
        ))}
        {pillar.rounding_adjustment != null && pillar.rounding_adjustment !== 0 ? (
          <li className="flex justify-between gap-4">
            <span>Rounding</span>
            <span className="shrink-0 tabular-nums">{pillar.rounding_adjustment > 0 ? "+" : ""}{Number(pillar.rounding_adjustment.toFixed(2))} points</span>
          </li>
        ) : null}
        <li className="flex justify-between gap-4 border-t border-[var(--border)] pt-2 font-semibold text-[var(--text-primary)]">
          <span>Pillar total</span>
          <span className="shrink-0 tabular-nums">{progressScoreLabel(pillar.score)}{pillar.score == null ? "" : " / 100"}</span>
        </li>
      </ul>
    </div>
  );
}

function Coverage({ concept }: { concept: PillarProgressConcept }) {
  return (
    <p className="mt-1 text-xs leading-5 text-[var(--text-secondary)]">
      {concept.answered_days_count} of {concept.elapsed_days} days answered
      {concept.not_applicable_days_count > 0 ? ` · ${concept.not_applicable_days_count} not scored` : ""}
    </p>
  );
}

function CheckinWeek({ pillars, week, onCheckin }: { pillars: PillarProgressPillar[]; week: PillarProgressResponse["week"]; onCheckin?: PillarProgressPanelProps["onCheckin"] }) {
  const recordedPillars = pillars.filter((pillar) => Array.isArray(pillar.days) && pillar.days.length > 0);
  if (!recordedPillars.length) return null;
  const dates = Array.from({ length: 7 }, (_, index) => progressDateOffset(week.start, index));
  const year = week.start.slice(0, 4) === week.end.slice(0, 4) ? week.start.slice(0, 4) : `${week.start.slice(0, 4)} / ${week.end.slice(0, 4)}`;
  const format = (value: string, options: Intl.DateTimeFormatOptions) => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-GB", { ...options, timeZone: "UTC" });
  const fullDate = (value: string) => format(value, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const statusLabels = { complete: "Check-in complete", partial: "Partly checked in", missing: "No check-in", future: "Upcoming", unknown: "Completion unavailable" };
  const statusMarks = { complete: "✓", partial: "◐", missing: "–", future: "·", unknown: "?" };
  return (
    <div className={styles.checkinWeek}>
      <table className={styles.checkinTable}>
        <caption className={styles.checkinCaption}>Daily check-ins <span>{year}</span></caption>
        <thead>
          <tr>
            <th scope="col" className={styles.checkinPillarHeading}>Pillar</th>
            {dates.map((value) => (
              <th scope="col" key={value} className={styles.checkinDateHeading}>
                <span>{format(value, { weekday: "short" })}</span>
                <time dateTime={value} title={fullDate(value)} aria-label={fullDate(value)}>
                  <span>{format(value, { day: "numeric" })}</span>
                  <span>{format(value, { month: "short" })}</span>
                </time>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {recordedPillars.map((pillar) => (
            <tr key={pillar.pillar_key}>
              <th scope="row" className={styles.checkinPillarLabel}>
                <span>{pillar.label}</span>
                <span className={styles.checkinCount}>{pillar.completed_days_count} / {pillar.elapsed_days} days</span>
              </th>
              {dates.map((value) => {
                const day = pillar.days?.find((item) => item.date === value);
                const status = value > week.through || day?.is_future ? "future" : !day ? "unknown" : day.complete ? "complete" : day.has_entries ? "partial" : "missing";
                const canCheckin = onCheckin && (status === "missing" || status === "partial");
                return (
                  <td key={value} className={styles.checkinCell} data-checkin-date={value} data-checkin-pillar={pillar.pillar_key} data-checkin-state={status} aria-label={`${pillar.label}, ${fullDate(value)}: ${statusLabels[status]}`} title={`${fullDate(value)} · ${statusLabels[status]}`}>
                    {canCheckin ? (
                      <button
                        type="button"
                        className={styles.checkinMarker}
                        onClick={() => onCheckin(pillar.pillar_key, value)}
                        aria-label={`${pillar.label}, ${fullDate(value)}: ${statusLabels[status]}. Complete check-in`}
                      >
                        <span aria-hidden="true">{statusMarks[status]}</span>
                      </button>
                    ) : <span className={styles.checkinMarker} aria-hidden="true">{statusMarks[status]}</span>}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className={styles.checkinLegend}><span>✓ Complete</span><span>◐ Partial</span><span>– No check-in</span>{dates.some((value) => value > week.through) ? <span>· Upcoming</span> : null}</p>
    </div>
  );
}

export default function PillarProgressPanel({ userId, initialPillarKey = null, onBack, onEditGoals, onCheckin }: PillarProgressPanelProps) {
  const [progress, setProgress] = useState<PillarProgressResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [selectedWeek, setSelectedWeek] = useState<{ userId: string; initialPillarKey: string | null; anchor: string | null; pillarKey: string | null } | null>(null);
  const [currentWeek, setCurrentWeek] = useState<{ userId: string; start: string; through: string } | null>(null);
  const weekWasSelected = selectedWeek?.userId === userId && selectedWeek.initialPillarKey === initialPillarKey;
  const weekAnchor = weekWasSelected ? selectedWeek.anchor : null;
  const requestedPillarKey = weekWasSelected ? selectedWeek.pillarKey : String(initialPillarKey || "").trim().toLowerCase();
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pillarDetail, setPillarDetail] = useState<PillarProgressPillar | null>(null);
  const [guidance, setGuidance] = useState<PillarProgressGuidance | null>(null);
  const [guidanceLoading, setGuidanceLoading] = useState(false);
  const [guidanceError, setGuidanceError] = useState<string | null>(null);
  const guidanceRequestRef = useRef<AbortController | null>(null);
  const guidanceVersionRef = useRef(0);
  const guidanceHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const conceptButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const swipeClickUntilRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const loadProgress = async () => {
      guidanceVersionRef.current += 1;
      guidanceRequestRef.current?.abort();
      setSelection(null);
      setPillarDetail(null);
      setGuidance(null);
      setGuidanceError(null);
      setGuidanceLoading(false);
      setLoading(true);
      setError(null);
      setProgress(null);
      try {
        const params = new URLSearchParams({ userId });
        if (weekAnchor) params.set("anchorDate", weekAnchor);
        const response = await fetch(`/api/pillar-progress?${params}`, {
          cache: "no-store", signal: controller.signal,
        });
        const payload = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof payload?.error === "string" ? payload.error : "Could not load your progress.");
        if (String(payload?.user_id) !== userId || !Array.isArray(payload?.pillars) || !payload?.week?.start || !payload?.week?.through) {
          throw new Error("Could not load your progress. Please try again.");
        }
        if (!controller.signal.aborted) {
          const nextProgress = payload as PillarProgressResponse;
          if (!weekAnchor) setCurrentWeek({ userId, start: nextProgress.week.start, through: nextProgress.week.through });
          setProgress(nextProgress);
          setPillarDetail(nextProgress.pillars.find((pillar) => pillar.pillar_key === requestedPillarKey) ?? null);
        }
      } catch (loadError) {
        if (!controller.signal.aborted) setError(loadError instanceof Error ? loadError.message : "Could not load your progress.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void loadProgress();
    return () => controller.abort();
  }, [initialPillarKey, reload, userId, weekAnchor, requestedPillarKey]);

  useEffect(() => () => {
    guidanceVersionRef.current += 1;
    guidanceRequestRef.current?.abort();
  }, []);

  useEffect(() => {
    if (selection || pillarDetail) guidanceHeadingRef.current?.focus();
  }, [selection, pillarDetail]);

  const closeGuidance = useCallback(() => {
    const returnKey = selection
      ? `${selection.pillar.pillar_key}:${selection.concept.concept_key}`
      : pillarDetail ? `pillar:${pillarDetail.pillar_key}` : null;
    guidanceVersionRef.current += 1;
    guidanceRequestRef.current?.abort();
    setSelection(null);
    setPillarDetail(selection?.pillar ?? null);
    setGuidance(null);
    setGuidanceError(null);
    setGuidanceLoading(false);
    requestAnimationFrame(() => {
      if (returnKey) conceptButtonRefs.current.get(returnKey)?.focus();
    });
  }, [pillarDetail, selection]);

  const loadGuidance = useCallback(async (next: Selection) => {
    if (!progress) return;
    guidanceRequestRef.current?.abort();
    const controller = new AbortController();
    guidanceRequestRef.current = controller;
    const version = ++guidanceVersionRef.current;
    setSelection(next);
    setPillarDetail(next.pillar);
    setGuidance(null);
    setGuidanceError(null);
    setGuidanceLoading(next.concept.scored_days_count > 0);
    if (next.concept.scored_days_count === 0) return;
    try {
      const payload = await requestConceptGuidance({
        userId,
        pillarKey: next.pillar.pillar_key,
        conceptKey: next.concept.concept_key,
        weekStart: progress.week.start,
        through: progress.week.through,
        signal: controller.signal,
      });
      if (!controller.signal.aborted && guidanceVersionRef.current === version) setGuidance(payload);
    } catch (loadError) {
      if (!controller.signal.aborted && guidanceVersionRef.current === version) {
        setGuidanceError(loadError instanceof Error ? loadError.message : "Could not load this guidance.");
      }
    } finally {
      if (!controller.signal.aborted && guidanceVersionRef.current === version) setGuidanceLoading(false);
    }
  }, [progress, userId]);

  const openPillarDetail = useCallback((pillar: PillarProgressPillar) => {
    guidanceVersionRef.current += 1;
    guidanceRequestRef.current?.abort();
    setSelection(null);
    setPillarDetail(pillar);
    setGuidance(null);
    setGuidanceError(null);
    setGuidanceLoading(false);
  }, []);

  const detailOpen = Boolean(selection || pillarDetail);
  const selectionHasScoredAnswers = Boolean(selection && selection.concept.scored_days_count > 0);
  const overviewPillars = progress ? progressPillarOverview(progress.pillars) : [];
  const knownCurrentWeek = currentWeek?.userId === userId ? currentWeek : null;
  const displayedStart = weekAnchor ? progressDateOffset(weekAnchor, -6) : knownCurrentWeek?.start;
  const displayedThrough = weekAnchor || knownCurrentWeek?.through;
  const selectWeek = (anchor: string | null) => {
    setSelectedWeek({ userId, initialPillarKey, anchor, pillarKey: pillarDetail?.pillar_key ?? null });
  };
  const changeWeek = (direction: -1 | 1) => {
    if (loading || !displayedStart || !knownCurrentWeek || (direction === 1 && !weekAnchor)) return;
    const nextStart = progressDateOffset(displayedStart, direction * 7);
    selectWeek(nextStart >= knownCurrentWeek.start ? null : progressDateOffset(nextStart, 6));
  };
  const weekSwipeProps: HTMLAttributes<HTMLElement> = {
    style: { touchAction: "pan-y pinch-zoom" },
    onPointerDown: (event) => {
      swipeStartRef.current = event.pointerType === "touch" && event.isPrimary
        ? { x: event.clientX, y: event.clientY } : null;
    },
    onPointerCancel: () => { swipeStartRef.current = null; },
    onPointerUp: (event) => {
      const start = swipeStartRef.current;
      swipeStartRef.current = null;
      if (!start || loading) return;
      const horizontal = event.clientX - start.x;
      const vertical = event.clientY - start.y;
      if (Math.abs(horizontal) < 60 || Math.abs(horizontal) <= Math.abs(vertical) * 1.5) return;
      swipeClickUntilRef.current = Date.now() + 350;
      changeWeek(horizontal > 0 ? -1 : 1);
    },
    onClickCapture: (event) => {
      if (Date.now() < swipeClickUntilRef.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
  };
  const weekNavigation = displayedStart && displayedThrough ? (
    <nav aria-label="Progress weeks" className="mt-2">
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={() => changeWeek(-1)} disabled={loading} aria-label="Previous week" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-2xl text-[var(--text-primary)] disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-2">‹</button>
        <p aria-live="polite" aria-atomic="true" className="text-center text-[12px] leading-5 text-[var(--text-secondary)]">
          <span className="block font-semibold text-[var(--text-primary)]">{progressWeekLabel(displayedStart, displayedThrough)}</span>
          {weekAnchor ? "Full week" : "Week to date"}
        </p>
        <button type="button" onClick={() => changeWeek(1)} disabled={loading || !weekAnchor} aria-label="Next week" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-[var(--border)] text-2xl text-[var(--text-primary)] disabled:opacity-30 focus-visible:outline-2 focus-visible:outline-offset-2">›</button>
      </div>
      <div className="mt-1 flex min-h-8 items-center justify-center text-[11px] text-[var(--text-secondary)]">
        {weekAnchor ? <button type="button" disabled={loading} onClick={() => selectWeek(null)} className="min-h-11 px-3 font-semibold underline underline-offset-4 disabled:opacity-30">This week</button> : <span>Swipe to view previous weeks</span>}
      </div>
    </nav>
  ) : null;

  return (
    <section className={`flex h-full min-h-0 flex-col ${detailOpen ? "pb-[calc(7rem+env(safe-area-inset-bottom))] pt-4 sm:pb-[calc(8rem+env(safe-area-inset-bottom))] sm:pt-6" : "pb-[calc(6rem+env(safe-area-inset-bottom))] pt-4 sm:pt-6"}`} aria-label="Pillar progress">
      <div className="shrink-0 px-4 pb-3 sm:px-5">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <button
            type="button"
            onClick={detailOpen ? closeGuidance : onBack}
            className={`flex shrink-0 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)] shadow-[0_10px_26px_-22px_rgba(30,27,22,0.45)] focus-visible:outline-2 focus-visible:outline-offset-2 ${detailOpen ? "min-h-11 gap-2 px-4 py-2" : "h-10 w-10"}`}
            aria-label={selection ? "Back to concepts" : pillarDetail ? "Back to pillars" : "Back to check-ins"}
          >
            <span className="text-3xl leading-none" aria-hidden="true">‹</span>
            {detailOpen ? <span className="text-[14px] font-semibold">{selection ? "Back to concepts" : "Back to pillars"}</span> : null}
          </button>
        </div>
      </div>

      <div className={`min-h-0 flex-1 px-4 pb-8 sm:px-5 ${selection ? "overflow-hidden" : "coach-scrollbar overflow-y-auto overscroll-contain"}`}>
        {selection ? (
          <div className="mx-auto flex h-full min-h-0 w-full max-w-[27rem] sm:max-w-[26.5rem]">
            <ConceptGuidanceCard
              pillarKey={selection.pillar.pillar_key}
              pillarLabel={`${selection.pillar.label}${selection.concept.is_historical ? " · Earlier question" : ""}`}
              conceptLabel={selection.concept.label}
              ariaLabel={`${selection.concept.label} guidance`}
              headingRef={guidanceHeadingRef}
              loading={guidanceLoading}
            >
              {!selectionHasScoredAnswers ? (
                <div>
                  <p className="text-base leading-7 text-[var(--text-primary)]">{selection.concept.helper}</p>
                  <Coverage concept={selection.concept} />
                  <div className="mt-3 space-y-2 text-sm leading-6 text-[var(--text-secondary)]">
                    <p>{selection.concept.concept_key === "adaptability" && selection.concept.not_applicable_days_count > 0 ? "No challenges reported in your answered check-ins." : "No scored check-ins yet."}</p>
                    <p>{selection.concept.not_applicable_days_count > 0 ? "Answers marked not applicable do not affect your score. " : ""}Guidance will be available once you have a scored check-in for this question.</p>
                  </div>
                </div>
              ) : null}

              {guidanceLoading ? <p role="status" className="px-1 text-base leading-7 text-[var(--text-secondary)]">Preparing guidance for {selection.concept.label.toLowerCase()}…</p> : null}
              {guidanceError ? (
                <div>
                  <p role="alert" className="text-sm leading-6 text-[var(--text-primary)]">{guidanceError}</p>
                  <div className="mt-4 flex flex-wrap gap-3">
                    <button type="button" onClick={() => void loadGuidance(selection)} className="min-h-11 rounded-full border border-[var(--border-strong)] px-5 py-2 text-sm font-semibold">Try again</button>
                    <button type="button" onClick={() => { closeGuidance(); setReload((value) => value + 1); }} className="min-h-11 px-2 text-sm font-semibold underline underline-offset-4">Refresh progress</button>
                  </div>
                </div>
              ) : null}
              {guidance ? <ConceptGuidanceSections guidance={guidance} embedded /> : null}

              {!selectionHasScoredAnswers ? <details className="mt-5 border-t border-[var(--border)] pt-5">
                <summary className="cursor-pointer text-sm font-semibold text-[var(--text-primary)]">Your check-ins this week</summary>
                <ul className="mt-3 divide-y divide-[var(--border)]">
                  {selection.concept.days.map((day) => (
                    <li key={day.date} className="flex items-center justify-between gap-4 py-3 text-sm text-[var(--text-secondary)]">
                      <span>{day.label}</span>
                      <span className="text-right">{day.value_label || (day.not_applicable ? "Not scored" : "No check-in")}</span>
                    </li>
                  ))}
                </ul>
              </details> : null}
            </ConceptGuidanceCard>
          </div>
        ) : pillarDetail ? (
          <article {...weekSwipeProps} aria-label={`${pillarDetail.label} concept scores`} className="mx-auto w-full min-w-0 max-w-[29rem] rounded-[30px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm sm:p-6">
            <div className="border-b border-[var(--border)] pb-5">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-3">
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full" style={{ color: getPillarPalette(pillarDetail.pillar_key).accent, backgroundColor: getPillarPalette(pillarDetail.pillar_key).bg }}><PillarIcon pillarKey={pillarDetail.pillar_key} className="h-6 w-6" /></span>
                    <h2 ref={guidanceHeadingRef} tabIndex={-1} className="min-w-0 break-words text-xl font-semibold leading-tight text-[var(--text-primary)] focus:outline-none sm:text-[1.8rem]">{pillarDetail.label}</h2>
                  </div>
                  <p className="mt-2 text-[14px] leading-6 text-[var(--text-secondary)]">{pillarDetail.completed_days_count} of {pillarDetail.elapsed_days} daily check-ins complete</p>
                  <p className="mt-1 text-[12px] font-semibold text-[var(--text-primary)]">{progressStatusLabel(pillarDetail.status, pillarDetail.score)}</p>
                </div>
                <span role="img" aria-label={`${pillarDetail.label}: ${pillarDetail.score == null ? "not scored" : `${progressScoreLabel(pillarDetail.score)} out of 100`}`}><ProgressCircle score={pillarDetail.score} status={pillarDetail.status} /></span>
              </div>
              {weekNavigation}
            </div>
            {progress ? <CheckinWeek pillars={[pillarDetail]} week={progress.week} onCheckin={onCheckin} /> : null}
            <section aria-label={`${pillarDetail.label} concepts`} className="mt-5 space-y-3">
              <div>
                <h3 className="text-base font-semibold text-[var(--text-primary)]">Concept scores</h3>
                <p className="mt-1 text-[13px] leading-5 text-[var(--text-secondary)]">Choose a concept for guidance or your check-ins.</p>
              </div>
              <div className="divide-y divide-[var(--border)]">
                {pillarDetail.concepts.map((concept) => (
                  <button
                    key={concept.concept_key}
                    type="button"
                    ref={(node) => {
                      const key = `${pillarDetail.pillar_key}:${concept.concept_key}`;
                      if (node) conceptButtonRefs.current.set(key, node);
                      else conceptButtonRefs.current.delete(key);
                    }}
                    onClick={() => void loadGuidance({ pillar: pillarDetail, concept })}
                    className="flex min-h-20 w-full items-center gap-3 py-4 text-left text-[var(--text-primary)] transition active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2"
                    aria-label={conceptProgressAriaLabel(concept)}
                  >
                    <ProgressCircle score={concept.score} status={concept.status} context />
                    <span className="min-w-0 flex-1">
                      <span className="block break-words text-[16px] font-semibold leading-snug">{concept.label}</span>
                      <span className="mt-1 block text-[11px] leading-4 text-[var(--text-secondary)]">{progressStatusLabel(concept.status, concept.score)}{concept.is_historical ? " · Earlier question" : ""}</span>
                      <span className="mt-1 block text-[11px] font-semibold sm:hidden">{concept.scored_days_count > 0 ? "Get guidance" : "View check-ins"}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1 text-[11px] font-semibold">
                      <span className="hidden leading-tight sm:block">{concept.scored_days_count > 0 ? "Get guidance" : "View check-ins"}</span>
                      <ForwardChevron />
                    </span>
                  </button>
                ))}
                {!pillarDetail.concepts.length ? <p className="py-4 text-sm text-[var(--text-secondary)]">No concepts are available for this pillar yet.</p> : null}
              </div>
            </section>
            <details className="mt-5 border-t border-[var(--border)] pt-5">
              <summary className="cursor-pointer text-sm font-semibold text-[var(--text-primary)]">How this score is made</summary>
              <div className="mt-3"><PillarScoreBreakdown pillar={pillarDetail} /></div>
            </details>
            {progress?.rag_explanation ? <p className="mt-4 text-xs leading-6 text-[var(--text-secondary)]">{progress.rag_explanation}</p> : null}
          </article>
        ) : (
          <article
            {...weekSwipeProps}
            aria-label="Pillar progress overview"
            aria-busy={loading}
            className={`mx-auto w-full min-w-0 max-w-[48rem] rounded-[30px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm sm:p-6 ${styles.overview}`}
          >
            <div className="border-b border-[var(--border)] pb-4">
              <div className="flex items-center justify-between gap-3">
                <h2 className="min-w-0 flex-1 text-[22px] font-semibold leading-7 text-[var(--text-primary)]">Pillar progress</h2>
                <button type="button" onClick={onEditGoals} className="min-h-11 shrink-0 text-[11px] font-semibold text-[var(--text-secondary)] underline underline-offset-4">Edit goals</button>
              </div>
              {weekNavigation}
            </div>
            {loading ? <p role="status" className="py-4 text-sm text-[var(--text-secondary)]">Loading your progress…</p> : null}
            {error ? (
              <div className="py-4">
                <p role="alert" className="text-sm text-[var(--text-primary)]">{error}</p>
                <button type="button" onClick={() => setReload((value) => value + 1)} className="mt-4 min-h-11 rounded-full border border-[var(--border-strong)] px-5 py-2 text-sm font-semibold">Try again</button>
              </div>
            ) : null}
            {progress ? (
              <div>
                <div className={styles.chartCaption}>
                  <span>Scores out of 100</span>
                  <span>Choose a pillar</span>
                </div>
                <div className={styles.pillarGrid} role="group" aria-label="Pillar scores on a zero to one hundred scale">
                  {overviewPillars.map((entry) => {
                    const pillar = entry.progress;
                    const rawScore = pillar?.score;
                    const score = typeof rawScore === "number" && Number.isFinite(rawScore) && pillar?.status !== "grey"
                      ? Math.max(0, Math.min(100, rawScore)) : null;
                    const scoreState = !pillar ? "not-selected" : score == null ? "unscored" : "scored";
                    const content = (
                      <>
                        <span className={styles.pillarScore} aria-hidden="true">{progressScoreLabel(score)}</span>
                        <span className={styles.pillarMark} aria-hidden="true">
                          <span className={styles.pillarCapital} />
                          <span className={styles.pillarTrack}>
                            {score != null ? <span className={styles.pillarFill} style={{ height: `${score}%` }} /> : null}
                          </span>
                          <span className={styles.pillarBase} />
                        </span>
                        <span className={styles.pillarLabel}>{entry.label}</span>
                        <span className={styles.pillarStatus} data-status={score == null ? "grey" : pillar?.status}>
                          {pillar ? progressStatusLabel(pillar.status, score) : "Not selected"}
                        </span>
                      </>
                    );
                    const markProps = {
                      className: styles.pillarColumn,
                      "data-pillar-key": entry.pillar_key,
                      "data-score-state": scoreState,
                      style: { "--pillar-accent": getPillarPalette(entry.pillar_key).accent } as CSSProperties,
                    };
                    return pillar ? (
                      <button
                        {...markProps}
                        key={entry.pillar_key}
                        type="button"
                        ref={(node) => {
                          const key = `pillar:${entry.pillar_key}`;
                          if (node) conceptButtonRefs.current.set(key, node);
                          else conceptButtonRefs.current.delete(key);
                        }}
                        onClick={() => openPillarDetail(pillar)}
                        aria-label={`${entry.label}: ${score == null ? "not scored" : `${progressScoreLabel(score)} out of 100`}, ${progressStatusLabel(pillar.status, score)}. View concepts`}
                      >
                        {content}
                      </button>
                    ) : (
                      <div {...markProps} key={entry.pillar_key} role="img" aria-label={`${entry.label}: Not selected`}>
                        {content}
                      </div>
                    );
                  })}
                </div>
                <CheckinWeek pillars={progress.pillars} week={progress.week} onCheckin={onCheckin} />
                <p className={styles.chartNote}>Scores reflect recorded check-ins. Missing and not-applicable answers are excluded.</p>
                {overviewPillars.some((entry) => !entry.progress) ? (
                  <p className={styles.chartNote}>Choose your pillars in Preferences. Unselected pillars are not scored.</p>
                ) : null}
              </div>
            ) : null}
          </article>
        )}
      </div>
    </section>
  );
}
