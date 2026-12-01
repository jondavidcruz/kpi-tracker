import { NextRequest, NextResponse } from "next/server";
import { getCurrentUser, isManager } from "@/lib/auth";
import { appendLeads } from "@/lib/sms-campaigns";
import { loadInternalDncSet } from "@/lib/dnc-registry";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// 📥 Upload leads into a text CAMPAIGN (Jon 2026-12-01). The client parses the CSV and POSTs rows in
// chunks with the campaignId. Each chunk is deduped within the campaign, dropped if invalid or on our
// internal DNC, and written ONLY to campaign shards — NEVER to CrmContact/CrmOpportunity. This is the
// DirectREI-replacement intake (no 5k cap, no CRM pollution).
export async function POST(req: NextRequest) {
  const me = await getCurrentUser();
  if (!isManager(me)) return NextResponse.json({ error: "no access" }, { status: 403 });

  let body: { campaignId?: string; rows?: { phone?: string; name?: string; address?: string }[] };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "bad json" }, { status: 400 }); }
  const campaignId = (body.campaignId || "").trim();
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!campaignId) return NextResponse.json({ error: "missing campaignId" }, { status: 400 });
  if (!rows.length) return NextResponse.json({ error: "no rows" }, { status: 400 });
  if (rows.length > 500) return NextResponse.json({ error: "chunk too large (max 500 rows)" }, { status: 400 });

  const dnc = await loadInternalDncSet();
  const clean = rows
    .map((r) => ({ phone: String(r.phone ?? ""), name: String(r.name ?? ""), address: String(r.address ?? "") }))
    .filter((r) => r.phone);
  const res = await appendLeads(campaignId, clean, dnc);
  return NextResponse.json({ ok: true, ...res });
}
