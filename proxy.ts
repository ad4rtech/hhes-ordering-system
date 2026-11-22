import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { FLAG_MODE, FLAG_SEEN, REMEMBER_SECONDS, idleSeconds } from "@/lib/auth/flags";

const PUBLIC = [
  "/", "/login", "/register", "/forgot-password", "/reset-password", "/set-password",
  "/auth/callback", "/auth/confirm", "/admin/login",
  "/ordering-guide", "/contact", "/faqs", "/return-policy", "/help", "/privacy", "/terms",
];

const DEBUG = process.env.AUTH_DEBUG === "1";

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Safaricom calls this unauthenticated; the route validates the payload itself.
  if (pathname.startsWith("/api/payments/callback")) return NextResponse.next();

  let response = NextResponse.next({ request });
  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll: () => request.cookies.getAll(),
        setAll: (list) => {
          list.forEach(({ name, value }) => request.cookies.set(name, value));
          response = NextResponse.next({ request });
          list.forEach(({ name, value, options }) => response.cookies.set(name, value, options));
        },
      },
    }
  );

  const cookieNames = request.cookies.getAll().map((c) => c.name);
  const hasSbCookie = cookieNames.some((n) => n.startsWith("sb-"));
  const flagMode = request.cookies.get(FLAG_MODE)?.value; // "remember" | "session"
  const seenRaw = request.cookies.get(FLAG_SEEN)?.value;
  const flagSeen = seenRaw ? Number(seenRaw) : NaN;       // seconds since epoch of last page visit

  let { data: { user }, error: getUserError } = await supabase.auth.getUser(); // also refreshes the session

  const debugInfo = (extra = "") =>
    `path=${pathname} sbCookie=${hasSbCookie} flagMode=${flagMode ?? "none"} flagSeen=${Number.isFinite(flagSeen) ? flagSeen : "none"} ` +
    `user=${user ? "yes" : "no"} role=${user?.app_metadata?.role ?? "none"} ` +
    `getUserError=${getUserError?.message ?? "none"} ${extra}`.trim();

  // API routes enforce their own auth; the proxy only keeps cookies fresh.
  if (pathname.startsWith("/api/")) return response;

  // "Remember me" and idle timeout.
  // - no mode cookie: browser was closed without "remember me" (or the 30 days passed)
  // - idle too long: remember = REMEMBER_SECONDS, session = idleSeconds()
  const now = Math.floor(Date.now() / 1000);
  let signedOutReason: string | null = null;
  if (user && pathname !== "/auth/callback") {
    if (!flagMode) {
      signedOutReason = "no-mode-cookie";
    } else if (Number.isFinite(flagSeen) && flagSeen > 0) {
      const limit = flagMode === "remember" ? REMEMBER_SECONDS : idleSeconds();
      if (now - flagSeen > limit) signedOutReason = `idle-timeout-${flagMode}`;
    }
    if (signedOutReason) {
      await supabase.auth.signOut();
      user = null;
    }
  }

  // Record this visit. Skip router prefetches so they don't count as activity.
  const isPrefetch =
    request.headers.get("next-router-prefetch") === "1" || request.headers.get("purpose") === "prefetch";
  if (user && flagMode && !isPrefetch) {
    response.cookies.set(FLAG_SEEN, String(now), {
      path: "/",
      sameSite: "lax",
      secure: request.nextUrl.protocol === "https:",
      ...(flagMode === "remember" ? { maxAge: REMEMBER_SECONDS } : {}), // session mode: no maxAge
    });
  }

  const go = (path: string, reason: string, params?: Record<string, string>) => {
    const url = request.nextUrl.clone();
    url.pathname = path;
    url.search = params ? new URLSearchParams(params).toString() : "";
    const redirect = NextResponse.redirect(url);
    response.cookies.getAll().forEach((c) => redirect.cookies.set(c)); // keep refreshed or cleared auth cookies
    if (DEBUG) {
      redirect.headers.set("x-hhes-reason", reason);
      console.log(`[proxy] REDIRECT -> ${path} reason=${reason} | ${debugInfo(`signedOutReason=${signedOutReason ?? "none"}`)}`);
    }
    return redirect;
  };

  const loginFor = pathname.startsWith("/admin") ? "/admin/login" : "/login";
  if (!user) {
    if (PUBLIC.includes(pathname)) return response;
    const reason = signedOutReason
      ? `signed-out-${signedOutReason}`
      : hasSbCookie
        ? "sb-cookie-present-but-getUser-failed"
        : "no-sb-auth-cookie-on-request";
    return go(loginFor, reason);
  }

  const role = user.app_metadata?.role as "admin" | "org_rep" | undefined;
  const home = role === "admin" ? "/admin/dashboard" : "/rep/dashboard";

  if (pathname === "/") return go(home, "root-to-home");

  if (role === "admin") {
    if (pathname.startsWith("/rep") || pathname === "/admin/login") return go("/admin/dashboard", "admin-redirected-to-dashboard");
    return response;
  }

  // org_rep (or a user with no role yet)
  if (pathname.startsWith("/admin") && pathname !== "/admin/login") return go("/rep/dashboard", "non-admin-on-admin-route");

  if (pathname.startsWith("/rep")) {
    const { data: org, error: orgError } = await supabase
      .from("organisations").select("status").eq("user_id", user.id).maybeSingle();
    if (!org) return go("/register/complete", `no-organisation-row (queryError=${orgError?.message ?? "none"})`); // signed in with Google, not registered yet
    if (org.status !== "approved") return go("/login", `org-status-${org.status}`, { reason: org.status });  // BR-09
  }

  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|woff2?)$).*)"],
};