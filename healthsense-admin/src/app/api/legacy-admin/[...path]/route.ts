import {
  AdminAccessError, AdminSessionError, fetchLegacyAdminResponse,
} from "@/lib/api";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type Context = { params: Promise<{ path: string[] }> };
const PREFIX = "/api/legacy-admin/";
const GET_PATHS = new Set([
  "education-programmes", "education-programmes/edit", "education-programmes/order",
  "education-programmes/simulate", "education-programmes/avatar/job-status",
]);
const POST_PATHS = new Set([
  "education-programmes/save", "education-programmes/delete", "education-programmes/release",
  "education-programmes/order", "education-programmes/summaries/rationalise",
  "education-programmes/summaries/apply-preview", "education-programmes/avatar/approve-daily-minutes",
  "education-programmes/avatar/generate-all", "education-programmes/avatar/refresh-all",
  "education-programmes/marketing-video/regenerate-all", "education-programmes/programme/llm-regenerate",
  "education-programmes/programme/llm-generate-insights", "education-programmes/day/llm-generate",
  "education-programmes/day/llm-generate-questions",
]);
const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "Pragma": "no-cache",
  "X-Content-Type-Options": "nosniff",
  // Keep Origin on same-origin HTML form POSTs for the CSRF check below.
  // no-referrer serializes Origin as null for navigation/non-CORS requests.
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "SAMEORIGIN",
  "Content-Security-Policy": "frame-ancestors 'self'; base-uri 'self'; form-action 'self'",
};

function allowed(path: string, method: string): boolean {
  if (method === "GET") return GET_PATHS.has(path);
  return POST_PATHS.has(path) || /^education-programmes\/[1-9]\d*\/(?:avatar\/(?:generate|refresh)|marketing-video\/generate)$/.test(path)
    || /^education-programmes\/lesson-variants\/[1-9]\d*\/avatar\/(?:generate|refresh)$/.test(path);
}

function safePath(segments: unknown): string | null {
  if (!Array.isArray(segments) || !segments.length || segments.some(segment =>
    typeof segment !== "string" || !/^[a-zA-Z0-9_-]+$/.test(segment))) return null;
  // Next has already decoded params. Reject all further encoding, slashes,
  // backslashes and dot segments rather than decoding a second time upstream.
  return segments.join("/");
}

function failure(status: number, message: string): Response {
  return Response.json({ error: message }, { status, headers: PRIVATE_HEADERS });
}

function backendUrl(path: string, search: string): URL | null {
  const configured = (process.env.API_BASE_URL || process.env.NEXT_PUBLIC_API_BASE_URL || "").trim().replace(/\/+$/, "");
  try {
    const url = new URL(`${configured}/admin/${path}${search}`);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch { return null; }
}

function redirectTarget(location: string, upstream: URL): string | null {
  if (!location || /[\\\r\n]/.test(location) || location.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(location)) return null;
  // Reject encoded traversal before URL normalisation can erase it.
  const rawPath = location.split(/[?#]/)[0];
  let decoded: string;
  try { decoded = decodeURIComponent(rawPath); } catch { return null; }
  if (decoded.includes("\\") || decoded.includes("%") || decoded.split("/").some(segment => segment === "." || segment === "..")) return null;
  const target = new URL(location, upstream);
  const marker = "/admin/";
  if (target.origin !== upstream.origin || !target.pathname.startsWith(marker)) return null;
  const path = safePath(target.pathname.slice(marker.length).split("/"));
  return path && allowed(path, "GET") ? `${PREFIX}${path}${target.search}${target.hash}` : null;
}

function rewriteString(value: string, upstream: URL): string {
  // All catalogue HTML uses root-relative URLs, including inline fetch calls.
  // Only the explicitly allowed Education namespace becomes authenticated.
  const rewritten = value.replace(/(^|["'`\s=(])\/admin\/education-programmes(?=[/\s?\x23"'`<]|$)/g, `$1${PREFIX}education-programmes`);
  // Generated education media remains public and is served by the API origin.
  return rewritten.replace(/(["'`])\/reports\/content\/education\//g, `$1${upstream.origin}/reports/content/education/`);
}

function rewriteJson(value: unknown, upstream: URL): unknown {
  if (typeof value === "string") {
    if (value.startsWith("/reports/content/education/")) return `${upstream.origin}${value}`;
    return rewriteString(value, upstream);
  }
  if (Array.isArray(value)) return value.map(item => rewriteJson(item, upstream));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteJson(item, upstream)]));
  return value;
}

function rewriteHtml(html: string, upstream: URL): string {
  // The legacy toolbar links to global diagnostics that this bridge does not
  // expose (some legacy GETs can generate paid content or write reports).
  const menu = "<nav class='admin-menu'><a href='/admin/education' target='_top'>Admin education</a><a href='/api/legacy-admin/education-programmes'>Education editor</a></nav>";
  return rewriteString(html.replace(/<nav\b[^>]*class=["']admin-menu["'][^>]*>[\s\S]*?<\/nav>/gi, menu), upstream);
}

function sameOriginPost(request: Request): boolean {
  if (request.headers.get("Sec-Fetch-Site") === "cross-site") return false;
  const rawOrigin = request.headers.get("Origin");
  if (!rawOrigin) return false;
  try {
    const origin = new URL(rawOrigin);
    if (!["http:", "https:"].includes(origin.protocol) || rawOrigin !== origin.origin) return false;
    // Like Next's Server Action CSRF check, compare the browser-facing host,
    // not Request.url: Next/Render can construct that URL with localhost.
    // A browser cannot set Host independently of the request destination.
    const internal = new URL(request.url);
    const host = request.headers.get("Host") || internal.host;
    if (!host || /[\\/\s,@]/.test(host)) return false;
    const forwardedProtocol = request.headers.get("X-Forwarded-Proto");
    if (forwardedProtocol && !/^(?:http|https)$/i.test(forwardedProtocol)) return false;
    const protocol = forwardedProtocol ? `${forwardedProtocol.toLowerCase()}:` : internal.protocol;
    const expected = new URL(`${protocol}//${host}`);
    if (origin.origin === expected.origin) return true;
    // Never trust an arbitrary client-supplied forwarded host. If the proxy
    // replaces Host with loopback, require an explicitly configured public
    // origin as well as a matching forwarded host before accepting it.
    if (!["localhost", "127.0.0.1", "0.0.0.0", "[::1]"].includes(expected.hostname)) return false;
    const forwardedHost = request.headers.get("X-Forwarded-Host");
    if (!forwardedHost || /[\\/\s,@]/.test(forwardedHost)) return false;
    return [process.env.ADMIN_PUBLIC_URL, process.env.RENDER_EXTERNAL_URL].some(value => {
      if (!value) return false;
      const trusted = new URL(value);
      return !trusted.username && !trusted.password && trusted.origin === origin.origin
        && new URL(`${trusted.protocol}//${forwardedHost}`).origin === trusted.origin;
    });
  } catch { return false; }
}

async function proxy(request: Request, context: Context, method: "GET" | "POST"): Promise<Response> {
  const path = safePath((await context.params).path);
  if (!path || !allowed(path, method)) return failure(404, "Choose a supported education editor page.");
  if (method === "POST" && !sameOriginPost(request)) {
    return failure(403, "Open the education editor in this admin app before submitting changes.");
  }
  const search = new URL(request.url).search;
  const upstreamUrl = backendUrl(path, search);
  if (!upstreamUrl) return failure(503, "The education editor is temporarily unavailable.");
  try {
    const headers = new Headers();
    if (method === "POST" && request.headers.has("Content-Type")) headers.set("Content-Type", request.headers.get("Content-Type")!);
    const upstream = await fetchLegacyAdminResponse(`${path}${search}`, {
      method, headers, signal: request.signal,
      ...(method === "POST" ? { body: await request.arrayBuffer() } : {}),
    });
    const outgoing = new Headers(PRIVATE_HEADERS);
    const contentType = upstream.headers.get("Content-Type") || "application/octet-stream";
    outgoing.set("Content-Type", contentType);
    if (upstream.status === 204 || upstream.status === 205) return new Response(null, { status: upstream.status, headers: outgoing });
    if (upstream.status >= 300 && upstream.status < 400) {
      const location = redirectTarget(upstream.headers.get("Location") || "", upstreamUrl);
      if (!location) return failure(502, "The education editor returned an unsupported redirect.");
      outgoing.set("Location", location);
      return new Response(null, { status: upstream.status, headers: outgoing });
    }
    if (contentType.toLowerCase().includes("text/html")) {
      return new Response(rewriteHtml(await upstream.text(), upstreamUrl), { status: upstream.status, headers: outgoing });
    }
    if (contentType.toLowerCase().includes("application/json")) {
      return new Response(JSON.stringify(rewriteJson(await upstream.json(), upstreamUrl)), { status: upstream.status, headers: outgoing });
    }
    return new Response(upstream.body, { status: upstream.status, headers: outgoing });
  } catch (error) {
    if (error instanceof AdminSessionError) return failure(401, "Sign in to access the education editor.");
    if (error instanceof AdminAccessError) return failure(403, "Global admin access is required for the education editor.");
    return failure(503, "The education editor is temporarily unavailable. Please try again shortly.");
  }
}

export const GET = (request: Request, context: Context) => proxy(request, context, "GET");
export const POST = (request: Request, context: Context) => proxy(request, context, "POST");
