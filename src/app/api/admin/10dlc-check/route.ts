import { NextResponse } from "next/server";
import { getCurrentUser, isAdmin } from "@/lib/auth";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

// 🔎 10DLC registration diagnostic (Jon 2026-11-30). The Telnyx invoices show ~$100/mo of UNREGISTERED
// 10DLC carrier fees (AT&T/T-Mobile/Verizon surcharges on traffic not on a registered campaign). This
// pulls every number + its 10DLC campaign assignment, cross-references which numbers are actually SENDING
// texts (from our CRM outbound log, last 30d), and flags the ones sending while NOT registered — the
// exact numbers bleeding the surcharge. Read-only; owner-only. Reads TELNYX_API_KEY (server, Vercel).

type Rec = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const digits = (s: string): string => s.replace(/\D/g, "").slice(-10);

/** Page through a Telnyx v2 list endpoint (up to 10 pages of 250). */
async function telnyxAll(key: string, path: string): Promise<Rec[]> {
  const out: Rec[] = [];
  for (let page = 1; page <= 10; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const r = await fetch(`https://api.telnyx.com/v2${path}${sep}page[size]=250&page[number]=${page}`, {
      headers: { Authorization: `Bearer ${key}` }, cache: "no-store", signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    if (!r || !r.ok) break;
    const j = (await r.json().catch(() => ({}))) as { data?: Rec[]; meta?: { total_pages?: number } };
    const data = Array.isArray(j.data) ? j.data : [];
    out.push(...data);
    const totalPages = j.meta?.total_pages ?? 1;
    if (data.length === 0 || page >= totalPages) break;
  }
  return out;
}

/** Probe a Telnyx endpoint and return its HTTP status + first-page sample (debug only). */
async function probe(key: string, path: string): Promise<Rec> {
  const r = await fetch(`https://api.telnyx.com/v2${path}`, { headers: { Authorization: `Bearer ${key}` }, cache: "no-store", signal: AbortSignal.timeout(15000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ fetchError: String(e) }) } as unknown as Response));
  const status = (r as Response).status;
  let body: Rec = {};
  try { body = (await (r as Response).json()) as Rec; } catch { body = {}; }
  const data = Array.isArray((body as { data?: unknown }).data) ? (body as { data?: Rec[] }).data! : [];
  return { path, status, count: data.length, sample: data[0] ?? null, meta: (body as { meta?: unknown }).meta ?? null, errors: (body as { errors?: unknown }).errors ?? null };
}

export async function GET(req: Request) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return NextResponse.json({ error: "owner only" }, { status: 403 });
  const key = process.env.TELNYX_API_KEY;
  if (!key) return NextResponse.json({ error: "no TELNYX_API_KEY on the server" }, { status: 500 });

  // 🔧 ?raw=1 — probe candidate Telnyx endpoints so we can see how THIS account stores 10DLC
  // registration (per-number vs messaging-profile-level) and fix the detection accordingly.
  if (new URL(req.url).searchParams.get("raw") === "1") {
    const probes = await Promise.all([
      probe(key, "/phone_number_campaigns?page[size]=3"),
      probe(key, "/messaging_profiles?page[size]=3"),
      probe(key, "/campaigns?page[size]=3"),
      probe(key, "/campaign?page[size]=3"),
      probe(key, "/10dlc/phone_number_campaigns?page[size]=3"),
      probe(key, "/phone_numbers?page[size]=1"),
    ]);
    return NextResponse.json({ probes });
  }

  // 1) every number on the account + its connection + whether it's SMS-capable (on a messaging profile)
  const numsRaw = await telnyxAll(key, "/phone_numbers");
  const numbers = numsRaw
    .map((n) => ({
      number: str(n.phone_number),
      d: digits(str(n.phone_number)),
      connection: str(n.connection_name) || "—",
      msgProfile: Boolean(n.messaging_profile_id),
      status: str(n.status) || "?",
    }))
    .filter((n) => n.number);

  // 2) 10DLC campaign assignments (The Campaign Registry). A number in here = registered.
  const assignRaw = await telnyxAll(key, "/phone_number_campaigns");
  const registered = new Map<string, string>(); // 10-digit → campaignId
  for (const a of assignRaw) {
    const pn = str(a.phoneNumber) || str(a.phone_number);
    const camp = str(a.telnyxCampaignId) || str(a.campaignId) || str(a.tcrCampaignId) || "yes";
    if (pn) registered.set(digits(pn), camp);
  }

  // 3) which numbers actually SENT a text in the last 30 days (our CRM outbound log stores the from-line)
  const since = new Date(Date.now() - 30 * 86_400_000);
  const sentRows = await db.crmEvent
    .findMany({ where: { kind: "sms", at: { gte: since }, body: { startsWith: "➡️ Us:" } }, select: { meta: true }, take: 20000 })
    .catch(() => [] as Array<{ meta: unknown }>);
  const sending = new Map<string, number>(); // 10-digit → # sent (30d)
  for (const e of sentRows) {
    const line = str((e.meta as { line?: unknown } | null)?.line);
    const d = digits(line);
    if (d.length === 10) sending.set(d, (sending.get(d) ?? 0) + 1);
  }

  const all = numbers.map((n) => ({ ...n, registered: registered.has(n.d), sent30d: sending.get(n.d) ?? 0 }));
  const isWarRoom = (c: string) => /war ?room/i.test(c);
  const isDrei = (c: string) => /direct ?rei|\bdrei\b/i.test(c);

  // 🔴 the cost leak: numbers SENDING texts but NOT on a registered campaign, worst first
  const leak = all.filter((n) => !n.registered && n.sent30d > 0).sort((a, b) => b.sent30d - a.sent30d);

  return NextResponse.json({
    summary: {
      totalNumbers: numbers.length,
      smsCapable: all.filter((n) => n.msgProfile).length,
      registered: all.filter((n) => n.registered).length,
      registeredAssignmentsFromTelnyx: registered.size, // sanity vs Jon's "23 registered"
      unregistered: all.filter((n) => !n.registered).length,
      unregisteredAndSending: leak.length,
      warRoomNumbers: all.filter((n) => isWarRoom(n.connection)).length,
      directReiNumbers: all.filter((n) => isDrei(n.connection)).length,
    },
    cost_leak_numbers: leak.map((n) => ({ number: n.number, connection: n.connection, group: isWarRoom(n.connection) ? "War Room" : isDrei(n.connection) ? "Direct REI" : n.connection, sent30d: n.sent30d, smsCapable: n.msgProfile, status: n.status })),
    all_numbers: all.map((n) => ({ number: n.number, connection: n.connection, registered: n.registered, smsCapable: n.msgProfile, sent30d: n.sent30d, status: n.status })),
  });
}
