"use client";

export default function AdminError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <main className="min-h-screen bg-[#f7f4ee] px-6 py-10 text-[#1e1b16]">
    <section role="alert" className="mx-auto max-w-xl rounded-3xl border border-[#e7e1d6] bg-white p-6">
      <h1 className="text-2xl font-semibold">Admin page could not be loaded</h1>
      <p className="mt-3 text-sm leading-6 text-[#6b6257]">Your saved session has been kept. Try again, return to the Dashboard, or sign in with another account.</p>
      <div className="mt-5 flex flex-wrap gap-3 text-sm font-semibold text-[#1d6a4f]">
        <button type="button" onClick={reset} className="rounded-full border border-[#1d6a4f] px-5 py-2">Try again</button>
        <a href="/admin" className="rounded-full border border-[#e7e1d6] px-5 py-2">Dashboard</a>
        <a href="/login" className="rounded-full border border-[#e7e1d6] px-5 py-2">Sign in</a>
      </div>
    </section>
  </main>;
}
