"use client";

import { useEffect, useRef, useState } from "react";
import type { CoachInsightConcept, CoachInsightResponse, PillarProgressGuidance } from "@/lib/api";
import { progressWeekLabel, requestConceptGuidance } from "@/lib/pillarProgress";
import ConceptGuidanceCard from "@/components/ConceptGuidanceCard";
import ConceptGuidanceSections from "@/components/ConceptGuidanceSections";
import { insightStepKey, readInsightSteps, readInsightNavigation, validInsightStep, writeInsightNavigation, writeInsightSteps } from "@/lib/insightGuidanceCache";
import type { InsightStepCache } from "@/lib/insightGuidanceCache";
import InsightConversationCard from "@/components/InsightConversationCard";
import { primeInsightAudio, type InsightAudioChannel } from "@/lib/insightAudio";

const MAX_FOCUS_CONCEPTS = 6;
const conceptId = (concept: CoachInsightConcept) => `${concept.pillar_key}:${concept.concept_key}`;
type ConversationStep = { pillarKey: string; conceptKey: string; guidanceGeneratedAt: string; label: string };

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
  if (concept.saved_guidance != null && !validInsightStep(concept.saved_guidance, concept)) return false;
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
  if ((review.working_on_count ?? workingOn.length) !== workingOn.length) return false;
  const concepts = [...payload.available_concepts, ...workingOn];
  if (new Set(concepts.map(conceptId)).size !== concepts.length) return false;
  if (focusCount + workingOn.filter((concept) => !concept.saved_guidance && concept.status === "off_track").length > review.off_track_count) return false;
  if (concepts.length && (!evidenceDate(review.week_start_date) || !evidenceDate(review.through_date) || review.week_start_date! > review.through_date!)) return false;
  return review.status === "off_track" ? review.off_track_count > 0 && (focusCount > 0 || workingOn.some((concept) => concept.status === "off_track")) :
    review.status === "on_track" ? review.off_track_count === 0 && review.on_track_count > 0 && review.unlogged_count === 0 : review.off_track_count === 0;
}

function focusConcepts(concepts: CoachInsightConcept[]): CoachInsightConcept[] {
  return concepts.filter((concept) => concept.status === "off_track" && !concept.is_working_on)
    .sort((left, right) => (left.score ?? 100) - (right.score ?? 100))
    .slice(0, MAX_FOCUS_CONCEPTS);
}

function ConceptGuidance({ userId, concept, weekStart, through, selected, initialGuidance, onStepReady, onSelect, onRefresh, onWorkingOn, saving }: {
  userId: string;
  concept: CoachInsightConcept;
  weekStart: string;
  through: string;
  selected: boolean;
  initialGuidance: PillarProgressGuidance | null;
  onStepReady: (step: PillarProgressGuidance) => void;
  onSelect: () => void;
  onRefresh: () => void;
  onWorkingOn: (step: PillarProgressGuidance | null) => void;
  saving: boolean;
}) {
  const [guidance, setGuidance] = useState<PillarProgressGuidance | null>(initialGuidance);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const { pillar_key: pillarKey, concept_key: conceptKey } = concept;
  const scored = typeof concept.score === "number" && Number.isFinite(concept.score);
  const stepReadyRef = useRef(onStepReady);
  const upgradedRef = useRef(false);

  useEffect(() => { stepReadyRef.current = onStepReady; }, [onStepReady]);
  useEffect(() => { if (initialGuidance) setGuidance(initialGuidance); }, [initialGuidance]);
  useEffect(() => {
    if (selected && guidance && concept.is_working_on && !concept.saved_guidance && !upgradedRef.current) {
      upgradedRef.current = true;
      stepReadyRef.current(guidance);
    }
  }, [selected, guidance, concept.is_working_on, concept.saved_guidance]);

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
        if (!controller.signal.aborted) {
          setGuidance(payload);
          stepReadyRef.current(payload);
        }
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
      ariaLabel={`${concept.label}: ${concept.is_working_on ? "tagged" : "off track"}`}
      loading={loading || saving}
      slide
      compact
      score={concept.score}
      headerAction={(
        <button type="button" onClick={() => onWorkingOn(guidance)} disabled={saving || loading} aria-label={`${concept.is_working_on ? "Remove" : "Save"} ${concept.label} ${concept.is_working_on ? "from" : "to"} Tagged`} aria-pressed={Boolean(concept.is_working_on)} className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full border focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 ${concept.is_working_on ? "border-[var(--action-primary-bg)] bg-[var(--action-primary-bg)] text-[var(--action-primary-text)]" : "border-[var(--border)] bg-[var(--surface)] text-[var(--text-primary)]"}`}>
          <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden="true" fill={concept.is_working_on ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-4-6 4V4.5Z" /></svg>
        </button>
      )}
    >
      {!scored && !guidance ? <p className="text-base leading-7 text-[var(--text-secondary)]">Record a scored check-in for this concept to get a small step.</p> : null}
      {scored && !guidance && !loading && !saving && !error ? <button type="button" onClick={onSelect} className="min-h-11 rounded-full bg-[var(--action-primary-bg)] px-5 py-3 text-sm font-semibold text-[var(--action-primary-text)]">Get small step</button> : null}
      {loading || (saving && !guidance) ? <p role="status" className="text-base leading-7 text-[var(--text-secondary)]">Preparing a small step for {concept.label.toLowerCase()}…</p> : null}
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
  const [steps, setSteps] = useState<InsightStepCache>(() => readInsightSteps(userId));
  const [conversation, setConversation] = useState<{ userId: string; steps: ConversationStep[]; audioChannel: InsightAudioChannel | null } | null>(null);
  const carouselRef = useRef<HTMLDivElement | null>(null);
  const voiceButtonRef = useRef<HTMLButtonElement | null>(null);
  const suggestedButtonRef = useRef<HTMLButtonElement | null>(null);
  const workingButtonRef = useRef<HTMLButtonElement | null>(null);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollIntentRef = useRef(false);
  const workingRequestRef = useRef<AbortController | null>(null);
  const viewRef = useRef<"suggested" | "working">("suggested");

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
    setConversation(null);
    setSteps(readInsightSteps(userId));
    const load = async () => {
      try {
        const params = new URLSearchParams({ userId });
        const response = await fetch(`/api/coach-insight?${params}`, { cache: "no-store", signal: controller.signal });
        const payload: CoachInsightResponse | null = await response.json().catch(() => null);
        if (!response.ok || !reviewIsValid(payload, userId)) throw new Error("Insight unavailable");
        if (!controller.signal.aborted) {
          const navigation = readInsightNavigation(userId);
          const list = navigation.view === "working" ? payload.working_on_concepts || [] : focusConcepts(payload.available_concepts || []);
          const index = Math.max(0, list.findIndex((concept) => conceptId(concept) === navigation.concept));
          viewRef.current = navigation.view;
          setView(navigation.view);
          setActiveIndex(index);
          setResult(payload);
          requestAnimationFrame(() => {
            if (!controller.signal.aborted) {
              const card = carouselRef.current?.children.item(index) as HTMLElement | null;
              if (card) carouselRef.current?.scrollTo({ left: card.offsetLeft, behavior: "auto" });
            }
          });
        }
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

  const rememberStep = (concept: CoachInsightConcept, step: PillarProgressGuidance) => {
    const key = insightStepKey(userId, concept, step.week_start, step.through);
    setSteps((previous) => {
      const next = { ...previous, [key]: step };
      writeInsightSteps(userId, next);
      return next;
    });
  };

  const saveWorkingOn = async (concept: CoachInsightConcept, visibleStep: PillarProgressGuidance | null, workingOn = !concept.is_working_on) => {
    workingRequestRef.current?.abort();
    const controller = new AbortController();
    workingRequestRef.current = controller;
    setSavingKey(conceptId(concept));
    setWorkingError(null);
    try {
      let step = visibleStep;
      if (workingOn && !validInsightStep(step, concept)) {
        const review = result?.review;
        if (!review?.week_start_date || !review.through_date) throw new Error("No scored period");
        step = await requestConceptGuidance({ userId, pillarKey: concept.pillar_key, conceptKey: concept.concept_key,
          weekStart: review.week_start_date, through: review.through_date, signal: controller.signal });
        if (controller.signal.aborted) return;
        rememberStep(concept, step);
      }
      const response = await fetch("/api/coach-insight/working-on", {
        method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", signal: controller.signal,
        body: JSON.stringify({ userId, pillarKey: concept.pillar_key, conceptKey: concept.concept_key, workingOn,
          ...(workingOn && step ? { guidanceGeneratedAt: step.generated_at } : {}) }),
      });
      const payload: CoachInsightResponse | null = await response.json().catch(() => null);
      if (!response.ok || !reviewIsValid(payload, userId)) throw new Error("Could not save this small step. Please try again.");
      if (!controller.signal.aborted) {
        if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
        scrollIntentRef.current = false;
        setResult(payload);
        setActiveIndex(0);
        setSelectedKey(null);
        carouselRef.current?.scrollTo({ left: 0, behavior: "auto" });
        const currentView = viewRef.current;
        const list = currentView === "working" ? payload.working_on_concepts || [] : focusConcepts(payload.available_concepts || []);
        writeInsightNavigation(userId, currentView, list[0] ? conceptId(list[0]) : null);
        setWorkingNotice(workingOn ? `${concept.label} saved in Tagged.` : `${concept.label} removed from Tagged.`);
        requestAnimationFrame(() => (workingOn ? workingButtonRef : suggestedButtonRef).current?.focus());
      }
    } catch {
      if (!controller.signal.aborted) setWorkingError("Could not save this small step. Please try again.");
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
  const voiceOpen = conversation?.userId === userId;
  const conversationSteps: ConversationStep[] = [];
  for (const concept of [...workingOn, ...suggested]) {
    const step = validInsightStep(concept.saved_guidance, concept) ? concept.saved_guidance :
      steps[insightStepKey(userId, concept, review.week_start_date!, review.through_date!)];
    if (validInsightStep(step, concept) && !conversationSteps.some((item) => item.pillarKey === concept.pillar_key && item.conceptKey === concept.concept_key)) {
      conversationSteps.push({ pillarKey: concept.pillar_key, conceptKey: concept.concept_key, guidanceGeneratedAt: step.generated_at, label: concept.label });
    }
    if (conversationSteps.length === 12) break;
  }
  const allNotApplicable = review.not_applicable_count > 0 && review.unlogged_count === 0 && review.on_track_count === 0 && review.off_track_count === 0;
  const restoreConceptPosition = (index: number) => {
    scrollIntentRef.current = false;
    requestAnimationFrame(() => {
      const node = carouselRef.current;
      const card = node?.children.item(index) as HTMLElement | null;
      if (node && card) node.scrollTo({ left: card.offsetLeft, behavior: "auto" });
    });
  };
  const closeConversation = () => {
    setConversation(null);
    restoreConceptPosition(activeIndex);
    requestAnimationFrame(() => voiceButtonRef.current?.focus());
  };
  const toggleConversation = () => {
    if (voiceOpen) { closeConversation(); return; }
    if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    scrollIntentRef.current = false;
    setSelectedKey(null);
    setConversation({ userId, steps: conversationSteps, audioChannel: primeInsightAudio() });
  };
  const changeView = (next: "suggested" | "working") => {
    if (voiceOpen) {
      setConversation(null);
      if (next === view) restoreConceptPosition(activeIndex);
    }
    if (next === view) return;
    if (scrollTimerRef.current != null) clearTimeout(scrollTimerRef.current);
    scrollIntentRef.current = false;
    viewRef.current = next;
    setView(next);
    setActiveIndex(0);
    setSelectedKey(null);
    const nextConcepts = next === "working" ? workingOn : suggested;
    writeInsightNavigation(userId, next, nextConcepts[0] ? conceptId(nextConcepts[0]) : null);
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
    writeInsightNavigation(userId, view, conceptId(concepts[nextIndex]));
  };

  return (
    <section aria-label="Concept insights" aria-roledescription={!voiceOpen && concepts.length ? "carousel" : undefined} className="mx-auto flex h-full min-h-0 min-w-0 w-full max-w-[29rem] flex-col gap-3 px-4 pb-[calc(7rem+env(safe-area-inset-bottom))] sm:px-5 sm:pb-[calc(10rem+env(safe-area-inset-bottom))]">
      <div className="shrink-0">
        <div className="flex items-center justify-between gap-1">
          <nav aria-label="Insight lists" className="flex gap-1">
            <button ref={suggestedButtonRef} type="button" aria-label="Suggested" aria-pressed={view === "suggested"} onClick={() => changeView("suggested")} className={`min-h-11 rounded-full px-2 py-2 text-[12px] font-semibold sm:px-3 sm:text-[13px] ${view === "suggested" ? "bg-[var(--action-primary-bg)] text-[var(--action-primary-text)]" : "text-[var(--text-primary)]"}`}>Suggested {suggested.length}</button>
            <button ref={workingButtonRef} type="button" aria-label="Tagged" aria-pressed={view === "working"} onClick={() => changeView("working")} className={`min-h-11 rounded-full px-2 py-2 text-[12px] font-semibold sm:px-3 sm:text-[13px] ${view === "working" ? "bg-[var(--action-primary-bg)] text-[var(--action-primary-text)]" : "text-[var(--text-primary)]"}`}>Tagged {workingOn.length}</button>
          </nav>
          <div className="flex shrink-0 gap-1">
            <button ref={voiceButtonRef} type="button" aria-label="Talk through small steps" title="Talk through your small steps" aria-controls="coach-insight-voice-card" aria-pressed={voiceOpen} onClick={toggleConversation} className="flex h-11 w-11 items-center justify-center rounded-full bg-[#2563eb] text-white shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563eb]">
              <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 10v4m4-7v10m4-13v16m4-13v10m4-7v4" /></svg>
            </button>
            <button type="button" aria-label="Refresh insights" title="Refresh insights" onClick={() => setReload((value) => value + 1)} className="flex h-11 w-11 items-center justify-center rounded-full text-[var(--text-secondary)] focus-visible:outline-2 focus-visible:outline-offset-2">
              <svg viewBox="0 0 24 24" className="h-[18px] w-[18px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5" /><path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17" /></svg>
            </button>
          </div>
        </div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-secondary)]">{voiceOpen ? "\u00a0" : view === "working" ? "Your saved small steps" : `${progressWeekLabel(review.week_start_date || "", review.through_date || "")} · Lowest scores first`}</p>
      </div>
      {workingError && !voiceOpen ? <p role="alert" className="shrink-0 text-sm text-[var(--text-primary)]">{workingError}</p> : null}
      <span role="status" className="sr-only">{workingNotice}</span>
      {voiceOpen ? <InsightConversationCard key={userId} userId={userId} steps={conversation.steps} audioChannel={conversation.audioChannel} onClose={closeConversation} /> : !concepts.length ? (
        <div role="status" className="rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5">
          <h2 className="text-xl font-semibold text-[var(--text-primary)]">{view === "working" ? "Nothing tagged yet" : review.off_track_count > 0 && workingOn.length ? "Your small steps are saved" : review.status === "on_track" ? "You're on track" : allNotApplicable ? "No guidance needed" : "More data needed"}</h2>
          <p className="mt-2 text-sm leading-6 text-[var(--text-secondary)]">{view === "working" ? "Use the bookmark on a concept to save its small step here." : review.off_track_count > 0 && workingOn.length ? "Open Tagged to revisit your saved concepts and small steps." : review.status === "on_track" ? "Your recorded concepts are on track so far this week. Keep your current rhythm." : allNotApplicable ? "Your answers this week mark these concepts as not applicable. No guidance is needed." : review.on_track_count > 0 ? "Your scored concepts are on track. Some concepts do not yet have scored data to assess." : "There isn't enough scored check-in data this week to identify concepts needing support yet."}</p>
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
              if (concepts[nearest]) {
                setSelectedKey(conceptId(concepts[nearest]));
                writeInsightNavigation(userId, view, conceptId(concepts[nearest]));
              }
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
              key={insightStepKey(userId, concept, review.week_start_date!, review.through_date!)}
              userId={userId} concept={concept} weekStart={review.week_start_date!} through={review.through_date!}
              initialGuidance={validInsightStep(concept.saved_guidance, concept) ? concept.saved_guidance : validInsightStep(steps[insightStepKey(userId, concept, review.week_start_date!, review.through_date!)], concept, review.week_start_date!, review.through_date!) ? steps[insightStepKey(userId, concept, review.week_start_date!, review.through_date!)] : null}
              selected={selectedKey === conceptId(concept)} onSelect={() => { setSelectedKey(conceptId(concept)); writeInsightNavigation(userId, view, conceptId(concept)); }}
              onStepReady={(step) => { rememberStep(concept, step); if (concept.is_working_on && !concept.saved_guidance && savingKey == null) void saveWorkingOn(concept, step, true); }}
              onRefresh={() => setReload((value) => value + 1)} onWorkingOn={(step) => void saveWorkingOn(concept, step)} saving={savingKey != null}
            />
          ))}
        </div>
      )}
      {!voiceOpen && concepts.length > 1 ? (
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
