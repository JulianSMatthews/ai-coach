import AdminNav from "@/components/AdminNav";
import { AdminAccessError, AdminSessionError, fetchLegacyAdminResponse } from "@/lib/api";

export const dynamic = "force-dynamic";

type EditorProbe =
  | { ok: true }
  | { ok: false; message: string };

async function probeEditor(): Promise<EditorProbe> {
  try {
    const response = await fetchLegacyAdminResponse("education-programmes", {
      method: "GET",
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    });
    if (response.ok) return { ok: true };
    return {
      ok: false,
      message: "The education editor is temporarily unavailable. Please try again shortly.",
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof AdminAccessError
        ? "Education programmes are shared across all clubs. A global admin account is required to edit them."
        : error instanceof AdminSessionError
          ? "Sign in again to access the education editor."
          : "The education editor is temporarily unavailable. Please try again shortly.",
    };
  }
}

export default async function EducationPage() {
  const editorUrl = "/api/legacy-admin/education-programmes";
  const createUrl = "/api/legacy-admin/education-programmes/edit";
  const editorProbe = await probeEditor();

  return (
    <main className="min-h-screen bg-[#f7f4ee] px-6 py-10 text-[#1e1b16]">
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <AdminNav
          title="Education"
          subtitle="Configure concept-based education programmes, lesson variants, quizzes, and takeaways."
        />

        <section className="rounded-3xl border border-[#e7e1d6] bg-white p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-3xl">
              <p className="text-xs uppercase tracking-[0.2em] text-[#6b6257]">Programme editor</p>
              <h2 className="mt-2 text-xl font-semibold">Education programmes</h2>
              <p className="mt-2 text-sm text-[#6b6257]">
                Build concept-based learning modules, assign levelled video variants, and configure the 3-question quiz
                and coach takeaway shown after completion.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {editorProbe.ok ? (
                <a
                  href={editorUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-full border border-[#efe7db] px-4 py-2 text-xs uppercase tracking-[0.2em]"
                >
                  Open full page
                </a>
              ) : null}
              {editorProbe.ok ? (
                <a
                  href={createUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="rounded-full border border-[var(--accent)] bg-[var(--accent)] px-4 py-2 text-xs uppercase tracking-[0.2em] text-white"
                >
                  New programme
                </a>
              ) : null}
            </div>
          </div>
        </section>

        {!editorProbe.ok ? (
          <section className="rounded-3xl border border-[#e7e1d6] bg-white p-6">
            <p className="text-sm text-[#6b6257]">
              The education editor could not be opened.
            </p>
            <p className="mt-3 text-sm text-red-600">{editorProbe.message}</p>
          </section>
        ) : (
          <section className="overflow-hidden rounded-3xl border border-[#e7e1d6] bg-white shadow-[0_20px_60px_-40px_rgba(30,27,22,0.4)]">
            <iframe
              src={editorUrl}
              title="Education programme editor"
              className="h-[calc(100vh-15rem)] min-h-[980px] w-full border-0"
            />
          </section>
        )}
      </div>
    </main>
  );
}
