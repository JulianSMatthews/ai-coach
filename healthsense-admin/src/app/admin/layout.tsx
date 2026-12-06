import { redirect } from "next/navigation";
import { AdminAccessError, AdminSessionError, getAdminProfile } from "@/lib/api";

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  let failure: "expired" | "denied" | "unavailable" | null = null;
  try {
    await getAdminProfile();
  } catch (error) {
    failure = error instanceof AdminSessionError ? "expired" : error instanceof AdminAccessError ? "denied" : "unavailable";
  }
  // Keep routing outside the catch: a redirect must reach Next's router.
  if (failure === "expired") redirect("/login?reason=session-expired");
  if (failure) return <main className="min-h-screen bg-[#f7f4ee] px-6 py-10 text-[#1e1b16]">
    <section role="alert" className="mx-auto max-w-xl rounded-3xl border border-[#e7e1d6] bg-white p-6">
      <h1 className="text-2xl font-semibold">{failure === "denied" ? "Admin access denied" : "Admin access is temporarily unavailable"}</h1>
      <p className="mt-3 text-sm leading-6 text-[#6b6257]">{failure === "denied"
        ? "Your signed-in account does not have access to administration."
        : "We could not verify access right now. Your saved session has been kept. Please try again."}</p>
      <a href={failure === "denied" ? "/login" : "/admin"} className="mt-5 inline-block rounded-full border border-[#1d6a4f] px-5 py-2 text-sm font-semibold text-[#1d6a4f]">{failure === "denied" ? "Sign in with another account" : "Try again"}</a>
    </section>
  </main>;
  return children;
}
