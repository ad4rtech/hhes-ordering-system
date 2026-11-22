import { NextResponse } from "next/server";
import { createClient, createAdminClient } from "@/lib/supabase/server";
import { ensureProfile } from "@/lib/auth/org";
import { FLAG_MODE, FLAG_SEEN, REMEMBER_SECONDS } from "@/lib/auth/flags";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  const fail = () => NextResponse.redirect(`${origin}/login?error=oauth`);
  if (!code || searchParams.get("error")) return fail();

  const supabase = await createClient();
  const { error } = await supabase.auth.exchangeCodeForSession(code);
  if (error) return fail();

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return fail();

  const go = (path: string) => {
    const res = NextResponse.redirect(`${origin}${path}`);
    const opts = {
      path: "/",
      maxAge: REMEMBER_SECONDS,
      sameSite: "lax" as const,
      secure: origin.startsWith("https"),
    };
    res.cookies.set(FLAG_MODE, "remember", opts);
    res.cookies.set(FLAG_SEEN, String(Math.floor(Date.now() / 1000)), opts);
    res.cookies.delete("hhes_remember"); // legacy cookie from the old scheme
    return res;
  };

  const admin = createAdminClient();
  const role = await ensureProfile(admin, user);
  if (role === "admin") return go("/admin/dashboard");

  const { data: org } = await admin.from("organisations").select("status").eq("user_id", user.id).maybeSingle();
  if (!org) return go("/register/complete");
  if (org.status === "approved") return go("/rep/dashboard");

  await supabase.auth.signOut();
  return go(`/login?reason=${org.status}`);
}