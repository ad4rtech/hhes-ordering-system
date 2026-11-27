import { NextResponse, type NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const clean = (v: string | undefined) => (v ?? "").trim().replace(/^["']|["']$/g, "");
const inspect = (v: string | undefined) => ({
  set: !!v,
  length: (v ?? "").length,
  hasQuotes: /^["']|["']$/.test(v ?? ""),
  hasWhitespaceAtEdges: (v ?? "") !== (v ?? "").trim(),
  hasInnerWhitespace: /\s/.test((v ?? "").trim()),
});

export async function GET(request: NextRequest) {
  if (!process.env.CRON_SECRET || request.nextUrl.searchParams.get("key") !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const env = clean(process.env.MPESA_ENV);
  const base = env === "production" ? "https://api.safaricom.co.ke" : "https://sandbox.safaricom.co.ke";
  const key = clean(process.env.MPESA_CONSUMER_KEY);
  const secret = clean(process.env.MPESA_CONSUMER_SECRET);

  const report: Record<string, unknown> = {
    mpesaEnvRaw: process.env.MPESA_ENV ?? null,
    baseUrlUsed: base,
    consumerKey: inspect(process.env.MPESA_CONSUMER_KEY),
    consumerSecret: inspect(process.env.MPESA_CONSUMER_SECRET),
    shortcode: process.env.MPESA_SHORTCODE ?? null,
    passkey: inspect(process.env.MPESA_PASSKEY),
    transactionType: process.env.MPESA_TRANSACTION_TYPE ?? null,
  };

  try {
    const res = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, {
      headers: { Authorization: "Basic " + Buffer.from(`${key}:${secret}`).toString("base64") },
      cache: "no-store",
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      const j = JSON.parse(text);
      body = j.access_token ? { ...j, access_token: "***hidden***" } : j;
    } catch {}
    report.tokenRequest = { status: res.status, ok: res.ok, body };
  } catch (e) {
    report.tokenRequest = { error: e instanceof Error ? e.message : String(e) };
  }

  return NextResponse.json(report);
}