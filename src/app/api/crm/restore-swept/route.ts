// ↩️ Owner/admin restore for leads the daily sweeps moved (Jon 2026-11-23). Admin-session
// gated (NO cron secret needed — Jon never pastes secrets). Dry-run by default; &commit=1
// applies. ?days=7 window, ?find=Name to locate a specific lead. Returns JSON.
import { NextResponse } from "next/server";
import { getCurrentUser, isAdmin } from "@/lib/auth";
import { restoreSwept } from "@/lib/crm-nurture";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) {
    return NextResponse.json({ error: "forbidden — restore is admin only" }, { status: 403 });
  }
  const url = new URL(request.url);
  const commit = url.searchParams.get("commit") === "1";
  const days = Math.max(1, Math.min(60, Number(url.searchParams.get("days") || "7") || 7));
  const findName = url.searchParams.get("find") || undefined;
  const res = await restoreSwept({ commit, days, findName });
  return NextResponse.json(res);
}
