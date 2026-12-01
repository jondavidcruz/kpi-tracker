import "server-only";
import { db } from "@/lib/db";

// 🔎 10DLC registration status, live from Telnyx (Jon 2026-11-30). A number is "registered" only when
// it's attached to a 10DLC campaign — the `messaging_campaign_id` field on the phone-number record.
// (Telnyx's /phone_number_campaigns endpoint 404s on this account; the per-number field is the source.)
// We cross-reference the CRM outbound log so we can flag numbers that are SENDING while unregistered —
// those are the ones bleeding the AT&T/T-Mobile/Verizon "Unregistered 10DLC" carrier surcharge (~$100/mo).

export type TenDlcNumber = { number: string; profile: string; group: string; registered: boolean; sent30d: number; status: string };
export type TenDlcReport = {
  ok: boolean;
  totalNumbers: number;
  registered: number;
  unregistered: number;
  unregisteredAndSending: number;
  byProfile: Record<string, { total: number; registered: number }>;
  leak: TenDlcNumber[]; // unregistered AND sending, worst first — the fix list
  all: TenDlcNumber[];
};

type Rec = Record<string, unknown>;
const str = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));
const digits = (s: string): string => s.replace(/\D/g, "").slice(-10);
export const groupOf = (profile: string): string => (/war ?room/i.test(profile) ? "War Room" : /direct ?rei|\bdrei\b/i.test(profile) ? "Direct REI" : profile);

/** Page through a Telnyx v2 list endpoint (up to 10 pages of 250). */
export async function telnyxAll(key: string, path: string): Promise<Rec[]> {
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

export async function check10dlc(): Promise<TenDlcReport> {
  const empty: TenDlcReport = { ok: false, totalNumbers: 0, registered: 0, unregistered: 0, unregisteredAndSending: 0, byProfile: {}, leak: [], all: [] };
  const key = process.env.TELNYX_API_KEY;
  if (!key) return empty;

  const numsRaw = await telnyxAll(key, "/phone_numbers");
  if (!numsRaw.length) return empty;
  const base = numsRaw
    .map((n) => ({
      number: str(n.phone_number),
      d: digits(str(n.phone_number)),
      profile: str(n.messaging_profile_name) || "(no SMS profile)",
      msgProfile: Boolean(n.messaging_profile_id),
      campaignId: str(n.messaging_campaign_id),
      status: str(n.status) || "?",
    }))
    .filter((n) => n.number);

  // who actually sent a text in the last 30 days (CRM outbound log stores the from-line in meta.line)
  const since = new Date(Date.now() - 30 * 86_400_000);
  const sentRows = await db.crmEvent
    .findMany({ where: { kind: "sms", at: { gte: since }, body: { startsWith: "➡️ Us:" } }, select: { meta: true }, take: 20000 })
    .catch(() => [] as Array<{ meta: unknown }>);
  const sending = new Map<string, number>();
  for (const e of sentRows) {
    const d = digits(str((e.meta as { line?: unknown } | null)?.line));
    if (d.length === 10) sending.set(d, (sending.get(d) ?? 0) + 1);
  }

  const all: TenDlcNumber[] = base.map((n) => ({
    number: n.number, profile: n.profile, group: groupOf(n.profile),
    registered: !!n.campaignId, sent30d: sending.get(n.d) ?? 0, status: n.status,
  }));
  const leak = all.filter((n) => !n.registered && n.sent30d > 0).sort((a, b) => b.sent30d - a.sent30d);
  const byProfile: Record<string, { total: number; registered: number }> = {};
  for (const p of new Set(all.map((n) => n.profile))) byProfile[p] = { total: all.filter((n) => n.profile === p).length, registered: all.filter((n) => n.profile === p && n.registered).length };

  return {
    ok: true,
    totalNumbers: all.length,
    registered: all.filter((n) => n.registered).length,
    unregistered: all.filter((n) => !n.registered).length,
    unregisteredAndSending: leak.length,
    byProfile,
    leak,
    all: all.sort((a, b) => b.sent30d - a.sent30d),
  };
}
