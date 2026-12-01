"use client";

import { useEffect, useRef, useState } from "react";
import type { CoachInsightConcept, CoachInsightResponse, PillarProgressGuidance } from "@/lib/api";
import { progressScoreLabel, progressWeekLabel, requestConceptGuidance } from "@/lib/pillarProgress";
import ConceptGuidanceCard from "@/components/ConceptGuidanceCard";
import ConceptGuidanceSections from "@/components/ConceptGuidanceSections";

const MAX_FOCUS_CONCEPTS = 6;
const conceptId = (concept: CoachInsightConcept) => `${concept.pillar_key}:${concept.concept_key}`;

function evidenceDate(value?: string | null): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function conceptIsValid(concept: CoachInsightConcept, workingOn: boolean): boolean {
  if (!concept || typeof concept !== "object") return false;
  if (![concept.pillar_key, concept.concept_key, concept.label].every((value) => typeof value === "string" && value.trim())) return false;
  if (!["off_track", "on_track", "unlogged", "not_applicable"].includes(concept.status)) return false;
  if (concept.score !== null && (typeof concept.score !== "number" || !Number.isFinite(concept.score) || concept.score < 0 || concept.score > 100)) return false;
  if (!workingOn && (concept.status !== "off_track" || concept.score == null || concept.score >= 80 || concept.is_working_on)) return false;
  if (workingOn && concept.is_working_on !== true) return false;
  return [concept.scored_days_count, concept.answered_days_count, concept.elapsed_days]
    .every((count) => count == null || (Number.isInteger(count) && count >= 0));
}

function reviewIsValid(payload: CoachInsightResponse | null, userId: string): payload is CoachInsightResponse {
  const review = payload?.review;
  if (!payload || String(payload.user_id) !== userId || !review ||
    !["off_track", "on_track", "insufficient_data"].includes(review.status) || !Array.isArray(payload.available_concepts)) return false;
  const counts = [review.off_track_count, review.on_track_count, review.unlogged_count, review.not_applicable_count];
  if (![review.reviewed_count, ...counts].every((count) => Number.isInteger(count) && count >= 0)) return false;
  if (counts.reduce((total, count) => total + count, 0) !== review.reviewed_count) return false;
  const workingOn = payload.working_on_concepts ?? [];
  if (!Array.isArray(workingOn) || !payload.available_concepts.every((concept) => conceptIsValid(concept, false)) ||
    !workingOn.every((concept) => conceptIsValid(concept, true))) return false;
  const focusCount = review.focus_count ?? review.off_track_count;
  if (!Number.isInteger(focusCount) || focusCount < 0 || focusCount > review.off_track_count || payload.available_concepts.length !== focusCount) return false;
  if ((review.working_on_count ?? workingOn.length) !== workingOn.length || workingOn.length > review.reviewed_count) return false;
  const concepts = [...payload.available_concepts, ...workingOn];
  if (new Set(concepts.map(conceptId)).size !== concepts.length) return false;
  if (focusCount + workingOn.filter((concept) => concept.status === "off_track").length > review.off_track_count) return false;
  if (concepts.length && (!evidenceDate(review.week_start_date) || !evidenceDate(review.through_date) || review.week_start_date! > review.through_date!)) return false;
  return review.status === "off_track" ? review.off_track_count > 0 && (focusCount > 0 || workingOn.some((concept) => concept.status === "off_track")) :
    review.status === "on_track" ? review.off_track_count === 0 && review.on_track_count > 0 && review.unlogged_count === 0 : review.off_track_count === 0;
}

function focusConcepts(concepts: CoachInsightConcept[]): CoachInsightConcept[] {
  return concepts.filter((concept) => concept.status === "off_track" && !concept.is_working_on)
    .sort((left, right) => (left.score ?? 100) - (right.score ?? 100))
    .slice(0, MAX_FOCUS_CONCEPTS);
}

function ConceptGuidance({ userId, concept, weekStart, through, selected, onSelect, onRefresh, onWorkingOn, saving }: {
  userId: string;
  concept: CoachInsightConcept;
  weekStart: string;
  through: string;
  selected: boolean;
  onSelect: () => void;
  onRefresh: () => void;
  onWorkingOn: () => void;
  saving: boolean;
}) {
  const [guidance, setGuidance] = useState<PillarProgressGuidance | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const { pillar_key: pillarKey, concept_key: conceptKey } = concept;
  const scored = typeof concept.score === "number" && Number.isFinite(concept.score);

  useEffect(() => {
    if (!selected || !scored || guidance) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        const payload = await requestConceptGuidance({ userId, pillarKey, conceptKey, weekStart, through, signal: controller.signal });
        if (!controller.signal.aborted) setGuidance(payload);
      } catch (loadError) {
        if (!controller.signal.aborted) setError(loadError instanceof Error ? loadError.message : "Could not load this step.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [userId, pillarKey, conceptKey, weekStart, through, selected, scored, guidance, retry]);

  return (
    <ConceptGuidanceCard
      pillarKey={pillarKey}
      pillarLabel={`${concept.pillar_label || pillarKey}${concept.is_historical ? " · Earlier question" : ""}`}
      conceptLabel={concept.label}
      ariaLabel={`${concept.label}: ${concept.is_working_on ? "working on this" : "off track"}`}
      loading={loading}
      slide
      footer={(
        <button type="button" onClick={onWorkingOn} disabled={saving} aria-pressed={Boolean(concept.is_working_on)} className="min-h-11 w-full rounded-full border border-[var(--border-strong)] px-4 py-2 text-sm font-semibold text-[var(--text-primary)] disabled:opacity-50">
          {concept.is_working_on ? "Stop working on this" : "Working on this"}
        </button>
      )}
    >
      <div className="mb-3 text-[12px] leading-5 text-[var(--text-secondary)]">
        <p className="text-[14px] font-semibold tabular-nums text-[var(--text-primary)]">{scored ? `${progressScoreLabel(concept.score)} / 100` : "Not scored this week"}</p>
        {concept.scored_days_count != null && concept.elapsed_days != null ? <p>{concept.scored_days_count} of {concept.elapsed_days} days scored</p> : null}
      </div>
      {!scored ? <p className="text-base leading-7 text-[var(--text-secondary)]">Record a scored check-in for this concept to get a small step.</p> : null}
      {scored && !guidance && !loading && !error ? <button type="button" onClick={onSelect} className="min-h-11 rounded-full bg-[var(--action-primary-bg)] px-5 py-3 text-sm font-semibold text-[var(--action-primary-text)]">Get small step</button> : null}
      {loading ? <p role="status" className="text-base leading-7 text-[var(--text-secondary)]">Preparing a small step for {concept.label.toLowerCase()}…</p> : null}
      {error ? (
        <div>
          <p role="alert" className="text-sm leading-6 text-[var(--text-primary)]">{error}</p>
          <div className="mt-4 flex flex-wrap gap-3">
            <button type="button" onClick={() => { onSelect(); setRetry((value) => value + 1); }} className="min-h-11 rounded-full border border-[var(--border-strong)] px-5 py-2 text-sm font-semibold">Try again</button>
            <button type="button" onClick={onRefresh} className="min-h-11 px-2 text-sm font-semibold underline underline-offset-4">Refresh insights</button>
          </div>
        </div>
      ) : null}
      {guidance ? <ConceptGuidanceSections guidance={guidance} embedded /> : null}
    </ConceptGuidanceCard>
  );
}

export default function CoachInsightPanel({ userId }: { userId: string }) {
  const [result, setResult] = useState<CoachInsightResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const [view, setView] = useState<"suggested" | "working">("suggested");
  const [activeIndex, setActiveIndex] = useState(0);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [workingError, setWorkingError] = useState<string | null>(null);
  const [workingNotice, setWorkingNotice] = useState("");
  const carouselRef = useRef<HTMLDivElement | null>(null);
  const suggestedButtonRef = useRef<HTMLButtonElement | null>(null);
  const workingButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollIntentRef = useRef(false);
  const workingRequestRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    workingRequestRef.current?.abort();
    if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    scrollIntentRef.current = false;
    setLoading(true);
    setError(false);
    setResult(null);
    setActiveIndex(0);
    setSelectedKey(null);
    setSavingKey(null);
    setWorkingError(null);
    setWorkingNotice("");
    setView("suggested");
    const load = async () => {
      try {
        const params = new URLSearchParams({ userId });
        const response = await fetch(`/api/coach-insight?${params}`, { cache: "no-store", signal: controller.signal });
        const payload: CoachInsightResponse | null = await response.json().catch(() => null);
        if (!response.ok || !reviewIsValid(payload, userId)) throw new Error("Insight unavailable");
        if (!controller.signal.aborted) setResult(payload);
      } catch {
        if (!controller.signal.aborted) setError(true);
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => {
      controller.abort();
      workingRequestRef.current?.abort();
      if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    };
  }, [reload, userId]);

  const saveWorkingOn = async (concept: CoachInsightConcept) => {
    workingRequestRef.current?.abort();
    const controller = new AbortController();
    workingRequestRef.current = controller;
    setSavingKey(conceptId(concept));
    setWorkingError(null);
    try {
      const response = await fetch("/api/coach-insight/working-on", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
        body: JSON.stringify({ userId, pillarKey: concept.pillar_key, conceptKey: concept.concept_key, workingOn: !concept.is_working_on }),
      });
      const payload: CoachInsightResponse | null = await response.json().catch(() => null);
      if (!response.ok || !reviewIsValid(payload, userId)) throw new Error("Could not save your focus. Please try again.");
      if (!controller.signal.aborted) {
        if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
        scrollIntentRef.current = false;
        setResult(payload);
        setActiveIndex(0);
        setSelectedKey(null);
        carouselRef.current?.scrollTo({ left: 0, behavior: "auto" });
        setWorkingNotice(concept.is_working_on ? `${concept.label} returned to suggestions.` : `${concept.label} saved in Working on.`);
        requestAnimationFrame(() => (concept.is_working_on ? suggestedButtonRef : workingButtonRef).current?.focus());
      }
    } catch {
      if (!controller.signal.aborted) setWorkingError("Could not save your focus. Please try again.");
    } finally {
      if (!controller.signal.aborted) setSavingKey(null);
    }
  };

  if (loading || (!error && String(result?.user_id) !== userId)) {
    return <p role="status" className="mx-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] px-5 py-8 text-sm text-[var(--text-secondary)]">Reviewing all your concepts…</p>;
  }
  if (error || !result?.review) {
    return <div role="alert" className="mx-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5"><p className="text-sm leading-6 text-[var(--text-secondary)]">Could not load your insights. Please try again.</p><button type="button" className="mt-4 min-h-11 rounded-full bg-[var(--action-primary-bg)] px-5 py-3 text-sm font-semibold text-[var(--action-primary-text)]" onClick={() => setReload((value) => value + 1)}>Try again</button></div>;
  }

  const review = result.review;
  const suggested = focusConcepts(result.available_concepts || []);
  const workingOn = result.working_on_concepts || [];
  const concepts = view === "working" ? workingOn : suggested;
  const allNotApplicable = review.not_applicable_count > 0 && review.unlogged_count === 0 && review.on_track_count === 0 && review.off_track_count === 0;
  const changeView = (next: "suggested" | "working") => {
    if (next === view) return;
    if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    scrollIntentRef.current = false;
    setView(next);
    setActiveIndex(0);
    setSelectedKey(null);
  };
  const showConcept = (index: number) => {
    const nextIndex = Math.max(0, Math.min(concepts.length - 1, index));
    const node = carouselRef.current;
    const card = node?.children.item(nextIndex) as HTMLElement | null;
    if (!node || !card) return;
    if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    scrollIntentRef.current = false;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollTo({ left: card.offsetLeft, behavior: reducedMotion ? "auto" : "smooth" });
    setActiveIndex(nextIndex);
    setSelectedKey(conceptId(concepts[nextIndex]));
  };

  return (
    <section aria-label="Concept insights" aria-roledescription={concepts.length ? "carousel" : undefined} className="mx-auto flex h-full min-h-0 min-w-0 w-full max-w-[29rem] flex-col gap-3 px-4 pb-[calc(7rem+env(safe-area-inset-bottom))] sm:px-5 sm:pb-[calc(10rem+env(safe-area-inset-bottom))]">
      <div className="shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <nav aria-label="Insight lists" className="flex gap-2">
            <button ref={suggestedButtonRef} type="button" aria-label="Suggested" aria-pressed={view === "suggested"} onClick={() => changeView("suggested")} className={`min-h-11 rounded-full px-3 py-2 text-[13px] font-semibold ${view === "suggested" ? "bg-[var(--action-primary-bg)] text-[var(--action-primary-text)]" : "text-[var(--text-primary)]"}`}>Suggested {suggested.length}</button>
            <button ref={workingButtonRef} type="button" aria-label="Working on" aria-pressed={view === "working"} onClick={() => changeView("working")} className={`min-h-11 rounded-full px-3 py-2 text-[13px] font-semibold ${view === "working" ? "bg-[var(--action-primary-bg)] text-[var(--action-primary-text)]" : "text-[var(--text-primary)]"}`}>Working on {workingOn.length}</button>
          </nav>
          <button type="button" onClick={() => setReload((value) => value + 1)} className="min-h-11 text-[12px] font-semibold text-[var(--text-secondary)] underline underline-offset-4">Refresh insights</button>
        </div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-secondary)]">{progressWeekLabel(review.week_start_date || "", review.through_date || "")} · {view === "working" ? "Your saved focus" : "Lowest scores first"}</p>
      </div>
      {workingError ? <p role="alert" className="shrink-0 text-sm text-[var(--text-primary)]">{workingError}</p> : null}
      <span role="status" className="sr-only">{workingNotice}</span>
      {!concepts.length ? (
        <div role="status" className="rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5">
          <h2 className="text-xl font-semibold text-[var(--text-primary)]">{view === "working" ? "Nothing marked yet" : review.off_track_count > 0 && workingOn.length ? "You're working on these" : review.status === "on_track" ? "You're on track" : allNotApplicable ? "No guidance needed" : "More data needed"}</h2>
          <p className="mt-2 text-sm leading-6 text-[var(--text-secondary)]">{view === "working" ? "Choose Working on this on a suggestion to save your focus here." : review.off_track_count > 0 && workingOn.length ? "Your lowest-scoring concepts are saved in Working on. You can revisit them there." : review.status === "on_track" ? "Your recorded concepts are on track so far this week. Keep your current rhythm." : allNotApplicable ? "Your answers this week mark these concepts as not applicable. No guidance is needed." : review.on_track_count > 0 ? "Your scored concepts are on track. Some concepts do not yet have scored data to assess." : "There isn't enough scored check-in data this week to identify concepts needing support yet."}</p>
        </div>
      ) : (
        <div
          key={view}
          ref={carouselRef}
          role="group"
          aria-label="Concept cards"
          tabIndex={0}
          className="relative flex min-h-0 flex-1 snap-x snap-mandatory gap-4 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-[30px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden focus-visible:outline-2 focus-visible:outline-offset-4"
          style={{ WebkitOverflowScrolling: "touch", touchAction: "pan-x pan-y" }}
          onPointerDown={() => { scrollIntentRef.current = true; }}
          onWheel={(event) => { if (event.deltaX !== 0 || event.shiftKey) scrollIntentRef.current = true; }}
          onScroll={(event) => {
            const node = event.currentTarget;
            const cards = Array.from(node.children) as HTMLElement[];
            let nearest = 0;
            cards.forEach((card, index) => {
              if (Math.abs(card.offsetLeft - node.scrollLeft) < Math.abs(cards[nearest].offsetLeft - node.scrollLeft)) nearest = index;
            });
            setActiveIndex(nearest);
            if (!scrollIntentRef.current) return;
            if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
            scrollTimerRef.current = setTimeout(() => {
              scrollIntentRef.current = false;
              if (concepts[nearest]) setSelectedKey(conceptId(concepts[nearest]));
            }, 200);
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            showConcept(event.key === "Home" ? 0 : event.key === "End" ? concepts.length - 1 : activeIndex + (event.key === "ArrowRight" ? 1 : -1));
          }}
        >
          {concepts.map((concept) => (
            <ConceptGuidance
              key={`${userId}:${review.week_start_date}:${review.through_date}:${conceptId(concept)}:${concept.score}`}
              userId={userId} concept={concept} weekStart={review.week_start_date!} through={review.through_date!}
              selected={selectedKey === conceptId(concept)} onSelect={() => setSelectedKey(conceptId(concept))}
              onRefresh={() => setReload((value) => value + 1)} onWorkingOn={() => void saveWorkingOn(concept)} saving={savingKey != null}
            />
          ))}
        </div>
      )}
      {concepts.length > 1 ? (
        <nav aria-label="Insight cards" className="flex shrink-0 items-center justify-center gap-2 sm:gap-5">
          <button type="button" onClick={() => showConcept(activeIndex - 1)} disabled={activeIndex === 0} aria-label="Previous concept" className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl text-[var(--text-primary)] disabled:opacity-30">‹</button>
          <div className="flex max-w-[12rem] flex-wrap justify-center gap-1">
            {concepts.map((concept, index) => <button key={conceptId(concept)} type="button" onClick={() => showConcept(index)} aria-label={`Show ${concept.label}`} aria-current={index === activeIndex ? "true" : undefined} className="flex h-11 w-6 items-center justify-center"><span aria-hidden="true" className={`h-2 w-2 rounded-full ${index === activeIndex ? "bg-[var(--text-primary)]" : "bg-[var(--border-strong)]"}`} /></button>)}
          </div>
          <button type="button" onClick={() => showConcept(activeIndex + 1)} disabled={activeIndex === concepts.length - 1} aria-label="Next concept" className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl text-[var(--text-primary)] disabled:opacity-30">›</button>
        </nav>
      ) : null}
    </section>
  );
}
