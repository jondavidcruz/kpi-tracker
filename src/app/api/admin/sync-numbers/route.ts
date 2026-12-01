import { NextResponse } from "next/server";
import { getCurrentUser, isManager } from "@/lib/auth";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// 🔄 Sync numbers from Telnyx (Jon 2026-12-01). Force-refreshes the shared number cache and busts the
// SMS from-pool so the app uses EXACTLY the numbers currently assigned to each connection / messaging
// profile — a number you moved from War Room to Direct REI (or added/deleted) takes effect immediately.
// Click it after changing numbers in the Telnyx portal. Owner/manager only.
export async function POST() {
  const me = await getCurrentUser();
  if (!isManager(me)) return NextResponse.json({ error: "no access" }, { status: 403 });
  if (!process.env.TELNYX_API_KEY) return NextResponse.json({ error: "Telnyx not configured" }, { status: 500 });
  try {
    const { partitionNumbers } = await import("@/lib/telnyx-numbers");
    const { live, porting } = await partitionNumbers(true); // force a fresh pull → refreshes the shared cache
    await db.resource.deleteMany({ where: { category: "__sms_pool__" } }).catch(() => {}); // next SMS send re-pools
    const grp = (c: string) => (/war ?room/i.test(c) ? "warRoom" : /direct ?rei|\bdrei\b/i.test(c) ? "directRei" : "other");
    const counts = { warRoom: 0, directRei: 0, other: 0 };
    for (const n of live) counts[grp(n.connection) as keyof typeof counts]++;
    return NextResponse.json({ ok: true, live: live.length, porting: porting.length, counts, at: new Date().toISOString() });
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
