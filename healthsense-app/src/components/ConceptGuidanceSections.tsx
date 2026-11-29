import type { PillarProgressGuidance } from "@/lib/api";
import GuidanceIcon from "@/components/GuidanceIcon";
import styles from "./PillarProgressPanel.module.css";

export default function ConceptGuidanceSections({ guidance, embedded = false }: { guidance: PillarProgressGuidance; embedded?: boolean }) {
  return (
    <div key={`${guidance.pillar_key}:${guidance.concept_key}`} className={`${styles.guidanceReveal}${embedded ? "" : " rounded-3xl border border-[var(--border)] bg-[var(--surface)] p-5 sm:p-6"}`}>
      <h3 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
        <GuidanceIcon kind="step" />
        <span>One small step</span>
      </h3>
      <p className="mt-2 whitespace-pre-line text-base leading-7 text-[var(--text-secondary)]">{guidance.action}</p>
    </div>
  );
}
