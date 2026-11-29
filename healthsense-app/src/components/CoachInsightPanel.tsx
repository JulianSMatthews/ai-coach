"use client";

import { useEffect, useRef, useState } from "react";
import type { CoachInsightConcept, CoachInsightResponse, PillarProgressGuidance } from "@/lib/api";
import { requestConceptGuidance } from "@/lib/pillarProgress";
import { getPillarPalette } from "@/lib/pillars";
import PillarIcon from "@/components/PillarIcon";
import ConceptGuidanceSections from "@/components/ConceptGuidanceSections";

const MAX_FOCUS_CONCEPTS = 6;

function evidenceDate(value?: string | null): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T12:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date.toLocaleDateString("en-GB", {
    day: "numeric", month: "short", timeZone: "UTC",
  });
}

function reviewIsValid(payload: CoachInsightResponse | null, userId: string): payload is CoachInsightResponse {
  const review = payload?.review;
  if (
    !payload || String(payload.user_id) !== userId || !review ||
    !["off_track", "on_track", "insufficient_data"].includes(review.status) ||
    !Array.isArray(payload.available_concepts)
  ) return false;
  const counts = [review.off_track_count, review.on_track_count, review.unlogged_count, review.not_applicable_count];
  if (![review.reviewed_count, ...counts].every((count) => Number.isInteger(count) && count >= 0)) return false;
  if (counts.reduce((total, count) => total + count, 0) !== review.reviewed_count) return false;
  if (payload.available_concepts.some((concept) => !concept || typeof concept !== "object")) return false;
  const offTrack = payload.available_concepts.filter((concept) => concept.status === "off_track");
  const focusCount = review.focus_count ?? review.off_track_count;
  if (!Number.isInteger(focusCount) || focusCount < 0 || focusCount > review.off_track_count) return false;
  if (offTrack.length !== focusCount) return false;
  if (new Set(offTrack.map((concept) => `${concept.pillar_key}:${concept.concept_key}`)).size !== offTrack.length) return false;
  if (!offTrack.every((concept) =>
    typeof concept.concept_key === "string" && Boolean(concept.concept_key.trim()) &&
    typeof concept.pillar_key === "string" && Boolean(concept.pillar_key.trim()) &&
    typeof concept.label === "string" && Boolean(concept.label.trim()) &&
    typeof concept.score === "number" && Number.isFinite(concept.score) && concept.score >= 0 && concept.score < 80
  )) return false;
  // AI responses must match the selection's reporting period before they can be shown.
  if (offTrack.length && (
    !evidenceDate(review.week_start_date) || !evidenceDate(review.through_date) ||
    review.week_start_date! > review.through_date!
  )) return false;
  return review.status === "off_track" ? review.off_track_count > 0 && focusCount > 0 :
    review.status === "on_track" ? review.off_track_count === 0 && review.on_track_count > 0 && review.unlogged_count === 0 :
    review.off_track_count === 0;
}

function focusConcepts(concepts: CoachInsightConcept[]): CoachInsightConcept[] {
  // Rank the complete selection before any guidance requests, including older
  // responses containing more than six concepts. Several can share a pillar.
  return concepts.filter((concept) => concept.status === "off_track")
    .sort((left, right) => left.score - right.score)
    .slice(0, MAX_FOCUS_CONCEPTS);
}

function ConceptGuidance({ userId, concept, weekStart, through, onRefresh }: {
  userId: string;
  concept: CoachInsightConcept;
  weekStart: string;
  through: string;
  onRefresh: () => void;
}) {
  const [guidance, setGuidance] = useState<PillarProgressGuidance | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const { pillar_key: pillarKey, concept_key: conceptKey } = concept;
  const palette = getPillarPalette(pillarKey);

  useEffect(() => {
    const controller = new AbortController();
    setGuidance(null);
    setLoading(true);
    setError(null);
    const load = async () => {
      try {
        const payload = await requestConceptGuidance({
          userId, pillarKey, conceptKey, weekStart, through, signal: controller.signal,
        });
        if (!controller.signal.aborted) setGuidance(payload);
      } catch (loadError) {
        if (!controller.signal.aborted) {
          setError(loadError instanceof Error ? loadError.message : "Could not load this guidance.");
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    return () => controller.abort();
  }, [userId, pillarKey, conceptKey, weekStart, through, retry]);

  return (
    <article className="flex min-h-0 min-w-0 w-full shrink-0 snap-center snap-always flex-col rounded-[30px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm sm:p-6" aria-label={`${concept.label}: off track`} aria-roledescription="slide">
      <div className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] pb-5">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full" style={{ color: palette.accent, backgroundColor: palette.bg }}>
          <PillarIcon pillarKey={pillarKey} className="h-6 w-6" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-[var(--text-secondary)]">{concept.pillar_label || palette.label}</p>
          <h2 className="mt-0.5 text-xl font-semibold leading-snug text-[var(--text-primary)]">{concept.label}</h2>
        </div>
      </div>
      <div className="coach-scrollbar mt-5 min-h-0 flex-1 overflow-y-auto overscroll-y-contain rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2" role="region" aria-label={`${concept.label} guidance`} tabIndex={0} aria-live="polite" aria-busy={loading}>
        {loading ? <p role="status" className="px-1 text-base leading-7 text-[var(--text-secondary)]">Preparing guidance for {concept.label.toLowerCase()}…</p> : null}
        {error ? (
          <div>
            <p role="alert" className="text-sm leading-6 text-[var(--text-primary)]">{error}</p>
            <div className="mt-4 flex flex-wrap gap-3">
              <button type="button" onClick={() => setRetry((value) => value + 1)} className="min-h-11 rounded-full border border-[var(--border-strong)] px-5 py-2 text-sm font-semibold">Try again</button>
              <button type="button" onClick={onRefresh} className="min-h-11 px-2 text-sm font-semibold underline underline-offset-4">Refresh insights</button>
            </div>
          </div>
        ) : null}
        {guidance ? <ConceptGuidanceSections guidance={guidance} embedded /> : null}
      </div>
    </article>
  );
}

export default function CoachInsightPanel({ userId }: { userId: string }) {
  const [result, setResult] = useState<CoachInsightResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const carouselRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    setResult(null);
    setActiveIndex(0);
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
    return () => controller.abort();
  }, [reload, userId]);

  if (loading || (!error && String(result?.user_id) !== userId)) {
    return <p role="status" className="mx-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] px-5 py-8 text-sm text-[var(--text-secondary)] sm:mx-5">Reviewing all your concepts…</p>;
  }
  if (error || !result?.review) {
    return (
      <div role="alert" className="mx-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5 sm:mx-5">
        <p className="text-sm leading-6 text-[var(--text-secondary)]">Could not load your insights. Please try again.</p>
        <button type="button" className="mt-4 rounded-full bg-[var(--action-primary-bg)] px-5 py-3 text-sm font-semibold text-[var(--action-primary-text)]" onClick={() => setReload((value) => value + 1)}>Try again</button>
      </div>
    );
  }

  const review = result.review;
  const offTrack = focusConcepts(result.available_concepts || []);
  const allNotApplicable = review.not_applicable_count > 0 && review.unlogged_count === 0 && review.on_track_count === 0 && review.off_track_count === 0;
  if (!offTrack.length) {
    return (
      <div role="status" className="mx-4 rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5 sm:mx-5">
        <h2 className="text-xl font-semibold text-[var(--text-primary)]">
          {review.status === "on_track" ? "You're on track" : allNotApplicable ? "No guidance needed" : "More data needed"}
        </h2>
        <p className="mt-2 text-sm leading-6 text-[var(--text-secondary)]">
          {review.status === "on_track"
            ? "Your recorded concepts are on track so far this week. Keep your current rhythm."
            : allNotApplicable
              ? "Your answers this week mark these concepts as not applicable. No guidance is needed."
              : review.on_track_count > 0
                ? "Your scored concepts are on track. Some concepts do not yet have scored data to assess."
                : "There isn't enough scored check-in data this week to identify concepts needing support yet."}
        </p>
      </div>
    );
  }

  const showConcept = (index: number) => {
    const nextIndex = Math.max(0, Math.min(offTrack.length - 1, index));
    const node = carouselRef.current;
    const card = node?.children.item(nextIndex) as HTMLElement | null;
    if (!node || !card) return;
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollTo({ left: card.offsetLeft, behavior: reducedMotion ? "auto" : "smooth" });
    setActiveIndex(nextIndex);
  };

  return (
    <section aria-label="Concept insights" aria-roledescription="carousel" className="mx-auto flex h-full min-h-0 min-w-0 w-full max-w-[29rem] flex-col gap-4 px-4 pb-[calc(7rem+env(safe-area-inset-bottom))] sm:px-5 sm:pb-[calc(10rem+env(safe-area-inset-bottom))]">
      <div
        ref={carouselRef}
        role="group"
        aria-label="Concept cards"
        tabIndex={0}
        className="relative flex min-h-0 flex-1 snap-x snap-mandatory gap-4 overflow-x-auto overflow-y-hidden overscroll-x-contain rounded-[30px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden focus-visible:outline-2 focus-visible:outline-offset-4"
        style={{ WebkitOverflowScrolling: "touch", touchAction: "pan-x pan-y" }}
        onScroll={(event) => {
          const node = event.currentTarget;
          const cards = Array.from(node.children) as HTMLElement[];
          let nearest = 0;
          cards.forEach((card, index) => {
            if (Math.abs(card.offsetLeft - node.scrollLeft) < Math.abs(cards[nearest].offsetLeft - node.scrollLeft)) nearest = index;
          });
          setActiveIndex(nearest);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          showConcept(event.key === "Home" ? 0 : event.key === "End" ? offTrack.length - 1 : activeIndex + (event.key === "ArrowRight" ? 1 : -1));
        }}
      >
        {offTrack.map((concept) => (
          <ConceptGuidance
            key={`${userId}:${review.week_start_date}:${review.through_date}:${concept.pillar_key}:${concept.concept_key}`}
            userId={userId}
            concept={concept}
            weekStart={review.week_start_date!}
            through={review.through_date!}
            onRefresh={() => setReload((value) => value + 1)}
          />
        ))}
      </div>
      {offTrack.length > 1 ? (
        <nav aria-label="Insight cards" className="flex shrink-0 items-center justify-center gap-2 sm:gap-5">
          <button type="button" onClick={() => showConcept(activeIndex - 1)} disabled={activeIndex === 0} aria-label="Previous concept" className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl text-[var(--text-primary)] disabled:opacity-30">‹</button>
          <div className="flex items-center gap-1">
            {offTrack.map((concept, index) => (
              <button key={`${concept.pillar_key}:${concept.concept_key}`} type="button" onClick={() => showConcept(index)} aria-label={`Show ${concept.label}`} aria-current={index === activeIndex ? "true" : undefined} className="flex h-11 w-6 items-center justify-center">
                <span aria-hidden="true" className={`h-2 w-2 rounded-full ${index === activeIndex ? "bg-[var(--text-primary)]" : "bg-[var(--border-strong)]"}`} />
              </button>
            ))}
          </div>
          <button type="button" onClick={() => showConcept(activeIndex + 1)} disabled={activeIndex === offTrack.length - 1} aria-label="Next concept" className="flex h-11 w-11 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] text-2xl text-[var(--text-primary)] disabled:opacity-30">›</button>
        </nav>
      ) : null}
    </section>
  );
}
