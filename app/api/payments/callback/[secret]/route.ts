import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/server";
import { parseCallback } from "@/lib/mpesa/callback";
import { friendlyReason } from "@/lib/mpesa/messages";
import { notifyPaid, notifyPaymentFailed } from "@/lib/email/orderEmails";

export const dynamic = "force-dynamic";

const ACK = { ResultCode: 0, ResultDesc: "Accepted" };

const expectedSecret = () =>
  (process.env.MPESA_CALLBACK_SECRET ?? "").trim().replace(/^["']|["']$/g, "");

function secretOk(given: string | null | undefined) {
  const expected = expectedSecret();
  if (!given || !expected) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ secret: string }> }
) {
  console.log("[callback] received");

  // Not behind login (Safaricom calls it), so it carries its own shared secret in the path
  const { secret } = await params;
  if (!secretOk(secret)) {
    console.error(
      `[callback] REJECTED 403: secret mismatch (given length=${secret?.length ?? 0}, expected length=${expectedSecret().length})`
    );
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const payload = await req.json().catch(() => null);
  const cb = parseCallback(payload);
  if (!cb) {
    const keys = payload && typeof payload === "object" ? Object.keys(payload as object).join(",") : "not-json";
    console.error(`[callback] REJECTED 400: parseCallback failed (top-level keys: ${keys})`);
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }
  console.log(`[callback] parsed checkout=${cb.checkoutRequestId} resultCode=${cb.resultCode} receipt=${cb.receipt ? "yes" : "no"}`);

  const { data, error } = await createAdminClient().rpc("apply_mpesa_result", {
    p_checkout_id: cb.checkoutRequestId,
    p_result_code: cb.resultCode,
    p_result_desc: cb.resultDesc,
    p_receipt: cb.receipt,
    p_amount: cb.amount,
    p_tx_date: cb.transactionDate,
    p_payload: payload,
  });
  if (error) {
    console.error("[callback] apply_mpesa_result FAILED:", error.message);
    return NextResponse.json({ error: "Processing error" }, { status: 500 });
  }

  const r = data as {
    outcome: string; order_id?: string; amount?: number; receipt?: string;
    transaction_date?: string; amount_due?: number; result_desc?: string;
    result_code?: number;
  };
  console.log(`[callback] applied outcome=${r.outcome} order=${r.order_id ?? "none"} checkout=${cb.checkoutRequestId}`);
  if (r.outcome === "unknown") {
    console.error(`[callback] UNKNOWN checkout id ${cb.checkoutRequestId}: no matching mpesa_transactions row, nothing was updated`);
  }

  // 'duplicate' and 'unknown' send nothing (BR-11). Emails never block the acknowledgement.
  try {
    if ((r.outcome === "paid" || r.outcome === "partial") && r.order_id)
      await notifyPaid(r.order_id, r.receipt ?? null, Number(r.amount), r.transaction_date ?? null, Number(r.amount_due ?? 0));
    else if (r.outcome === "failed" && r.order_id)
      await notifyPaymentFailed(r.order_id, friendlyReason(r.result_code, r.result_desc));
    else if (r.outcome === "paid_after_cancel")
      console.warn("[callback] payment after cancellation flagged refund_due", r.order_id);
  } catch (err) {
    console.error("[callback] notification failed:", err);
  }

  return NextResponse.json(ACK);
}