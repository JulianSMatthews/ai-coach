import type { ReactNode, Ref } from "react";
import { getPillarPalette } from "@/lib/pillars";
import PillarIcon from "@/components/PillarIcon";

type ConceptGuidanceCardProps = {
  pillarKey: string;
  pillarLabel?: string | null;
  conceptLabel: string;
  ariaLabel: string;
  headingRef?: Ref<HTMLHeadingElement>;
  loading?: boolean;
  slide?: boolean;
  footer?: ReactNode;
  children: ReactNode;
};

export default function ConceptGuidanceCard({ pillarKey, pillarLabel, conceptLabel, ariaLabel, headingRef, loading = false, slide = false, footer, children }: ConceptGuidanceCardProps) {
  const palette = getPillarPalette(pillarKey);
  return (
    <article className="flex min-h-0 min-w-0 w-full shrink-0 snap-center snap-always flex-col rounded-[30px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm sm:p-6" aria-label={ariaLabel} aria-roledescription={slide ? "slide" : undefined}>
      <div className="flex shrink-0 items-center gap-3 border-b border-[var(--border)] pb-5">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full" style={{ color: palette.accent, backgroundColor: palette.bg }}>
          <PillarIcon pillarKey={pillarKey} className="h-6 w-6" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs text-[var(--text-secondary)]">{pillarLabel || palette.label}</p>
          <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="mt-0.5 break-words text-xl font-semibold leading-snug text-[var(--text-primary)] focus:outline-none">{conceptLabel}</h2>
        </div>
      </div>
      <div className="coach-scrollbar mt-5 min-h-0 flex-1 overflow-y-auto overscroll-y-contain rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2" role="region" aria-label={`${conceptLabel} guidance`} tabIndex={0} aria-live="polite" aria-busy={loading}>
        {children}
      </div>
      {footer ? <div className="mt-3 shrink-0 border-t border-[var(--border)] pt-3">{footer}</div> : null}
    </article>
  );
}
