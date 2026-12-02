import "server-only";
import { db } from "@/lib/db";
import {
  Campaign, CampaignLead, CampaignSchedule, CampaignStats, CampaignStep, LeadStatus, ReplyClass,
  NumberHealth, TextingHealth,
  CAMP_SHARD_SIZE, DEFAULT_SCHEDULE, emptyStats, campaignSteps,
} from "@/lib/sms-campaigns-types";

export type { Campaign, CampaignLead, CampaignSchedule, CampaignStats, CampaignStep, LeadStatus, ReplyClass, NumberHealth, TextingHealth };
export { CAMP_SHARD_SIZE, DEFAULT_SCHEDULE, emptyStats, campaignSteps };

// 📣 Mass-texting CAMPAIGN engine. ALL state lives in the generic Resource table (category/JSON) so
// this ships code-only with NO Prisma migration (migrations are the thing that took the site down —
// DIRECT_URL is unreachable from Vercel). Three row shapes:
//   __sms_campaigns__        one row, description = JSON Campaign[]
//   __sms_campaign_leads__   many rows, title "<id>#<shard>", description = JSON CampaignLead[]
//   __sms_campaign_index__   one row, description = JSON { [phone10]: "<id>#<shard>" } for inbound lookup
//   __sms_campaign_pool__    one row, description = JSON { numbers: string[] (last-10) } — campaign-only lines
// None of this is ever a CrmContact/CrmOpportunity, so it can never sync into the Seller CRM.

const CAMPAIGNS_CAT = "__sms_campaigns__";
const LEADS_CAT = "__sms_campaign_leads__";
const INDEX_CAT = "__sms_campaign_index__";
const POOL_CAT = "__sms_campaign_pool__";
const OPTOUT_CAT = "__sms_optout__"; // campaign STOP opt-outs — honored forever by dnc-registry

export const d10 = (s?: string | null) => (s || "").replace(/\D/g, "").slice(-10);
const isValidNanp = (p: string) => p.length === 10 && /[2-9]/.test(p[0]) && /[2-9]/.test(p[3]);

// ───────────────────────── campaigns list ─────────────────────────

export async function readCampaigns(): Promise<Campaign[]> {
  try {
    const row = await db.resource.findFirst({ where: { category: CAMPAIGNS_CAT } });
    if (!row?.description) return [];
    const list = JSON.parse(row.description);
    return Array.isArray(list) ? (list as Campaign[]) : [];
  } catch { return []; }
}

async function writeCampaigns(list: Campaign[]): Promise<void> {
  const description = JSON.stringify(list);
  const row = await db.resource.findFirst({ where: { category: CAMPAIGNS_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "sms-campaigns", category: CAMPAIGNS_CAT, url: "", description } });
}

export async function getCampaign(id: string): Promise<Campaign | null> {
  return (await readCampaigns()).find((c) => c.id === id) ?? null;
}

export async function createCampaign(input: { name: string; purpose?: string; goal?: string; template?: string; steps?: CampaignStep[]; varyWording?: boolean; perNumberCap?: number; schedule?: Partial<CampaignSchedule>; createdBy: string }): Promise<Campaign> {
  const list = await readCampaigns();
  const steps = (input.steps && input.steps.length ? input.steps : [{ sms: input.template || "", delayDays: 0 }])
    .map((s, i) => ({ sms: (s.sms || "").slice(0, 900), delayDays: i === 0 ? 0 : Math.max(0, Math.floor(s.delayDays || 0)) }));
  const c: Campaign = {
    id: `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name: (input.name || "Untitled campaign").trim().slice(0, 120),
    purpose: input.purpose || undefined,
    goal: (input.goal || "").trim().slice(0, 240) || undefined,
    template: steps[0].sms,
    steps,
    varyWording: !!input.varyWording,
    perNumberCap: Math.max(0, Math.floor(input.perNumberCap || 0)),
    status: "draft",
    schedule: { ...DEFAULT_SCHEDULE, ...(input.schedule || {}) },
    shards: 0,
    stats: emptyStats(),
    createdAt: new Date().toISOString(),
    createdBy: input.createdBy || "owner",
  };
  list.unshift(c);
  await writeCampaigns(list);
  return c;
}

export async function updateCampaign(id: string, patch: Partial<Omit<Campaign, "id">>): Promise<Campaign | null> {
  const list = await readCampaigns();
  const i = list.findIndex((c) => c.id === id);
  if (i < 0) return null;
  list[i] = { ...list[i], ...patch, id };
  await writeCampaigns(list);
  return list[i];
}

export async function deleteCampaign(id: string): Promise<void> {
  const list = await readCampaigns();
  await writeCampaigns(list.filter((c) => c.id !== id));
  // drop its lead shards + index entries so nothing lingers
  await db.resource.deleteMany({ where: { category: LEADS_CAT, title: { startsWith: `${id}#` } } }).catch(() => {});
  await removeCampaignFromIndex(id);
}

// ───────────────────────── lead shards ─────────────────────────

const shardTitle = (id: string, idx: number) => `${id}#${idx}`;

export async function readShard(id: string, idx: number): Promise<CampaignLead[]> {
  try {
    const row = await db.resource.findFirst({ where: { category: LEADS_CAT, title: shardTitle(id, idx) } });
    if (!row?.description) return [];
    const list = JSON.parse(row.description);
    return Array.isArray(list) ? (list as CampaignLead[]) : [];
  } catch { return []; }
}

async function writeShard(id: string, idx: number, leads: CampaignLead[]): Promise<void> {
  const description = JSON.stringify(leads);
  const row = await db.resource.findFirst({ where: { category: LEADS_CAT, title: shardTitle(id, idx) } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: shardTitle(id, idx), category: LEADS_CAT, url: "", description } });
}

/** All leads across every shard of a campaign. Use for stats / inbox / sending — bounded by shard count. */
export async function readAllLeads(id: string, shardCount: number): Promise<{ shard: number; leads: CampaignLead[] }[]> {
  const out: { shard: number; leads: CampaignLead[] }[] = [];
  for (let i = 0; i < shardCount; i++) out.push({ shard: i, leads: await readShard(id, i) });
  return out;
}

/** Leads in given statuses (for the campaign inbox). Newest replies first; capped. */
export async function readLeadsByStatus(id: string, shardCount: number, statuses: LeadStatus[], limit = 200): Promise<CampaignLead[]> {
  const want = new Set(statuses);
  const hits: CampaignLead[] = [];
  for (let i = 0; i < shardCount; i++) for (const l of await readShard(id, i)) if (want.has(l.s)) hits.push(l);
  hits.sort((a, b) => (b.rat ?? b.at ?? 0) - (a.rat ?? a.at ?? 0));
  return hits.slice(0, limit);
}

/** Append uploaded rows to a campaign. Dedups within the campaign, drops invalid numbers and anything
 *  on our internal DNC (opt-out + litigators). Writes ONLY to campaign shards + the phone index — never
 *  to the CRM. Returns the counts so the importer can report them. */
export async function appendLeads(
  id: string,
  rows: { phone: string; name?: string; address?: string }[],
  internalDnc: Set<string>,
): Promise<{ added: number; dupes: number; suppressed: number; invalid: number; total: number }> {
  const camp = await getCampaign(id);
  if (!camp) return { added: 0, dupes: 0, suppressed: 0, invalid: 0, total: 0 };

  // existing phones across shards (dedupe within this campaign)
  const existing = new Set<string>();
  for (let i = 0; i < camp.shards; i++) for (const l of await readShard(id, i)) existing.add(l.p);

  let added = 0, dupes = 0, suppressed = 0, invalid = 0;
  const fresh: CampaignLead[] = [];
  const seenThisUpload = new Set<string>();
  for (const r of rows) {
    const p = d10(r.phone);
    if (!isValidNanp(p)) { invalid++; continue; }
    if (existing.has(p) || seenThisUpload.has(p)) { dupes++; continue; }
    seenThisUpload.add(p);
    if (internalDnc.has(p)) { suppressed++; continue; }
    fresh.push({ p, n: (r.name || "").trim().slice(0, 80) || undefined, a: (r.address || "").trim().slice(0, 120) || undefined, s: "queued" });
    added++;
  }

  // pack fresh leads into shards of CAMP_SHARD_SIZE, filling the last partial shard first
  let shardIdx = Math.max(0, camp.shards - 1);
  let current = camp.shards ? await readShard(id, shardIdx) : [];
  if (current.length >= CAMP_SHARD_SIZE) { shardIdx++; current = []; }
  const indexAdds: Record<string, string> = {};
  for (const lead of fresh) {
    if (current.length >= CAMP_SHARD_SIZE) { await writeShard(id, shardIdx, current); shardIdx++; current = []; }
    current.push(lead);
    indexAdds[lead.p] = shardTitle(id, shardIdx);
  }
  if (current.length) await writeShard(id, shardIdx, current);
  if (added) await addToIndex(indexAdds);

  const newShardCount = fresh.length ? shardIdx + 1 : camp.shards;
  await updateCampaign(id, { shards: newShardCount });
  await recomputeStats(id);
  const finalCamp = await getCampaign(id);
  return { added, dupes, suppressed, invalid, total: finalCamp?.stats.total ?? 0 };
}

// ───────────────────────── phone → campaign index ─────────────────────────

export async function readIndex(): Promise<Record<string, string>> {
  try {
    const row = await db.resource.findFirst({ where: { category: INDEX_CAT } });
    if (!row?.description) return {};
    const m = JSON.parse(row.description);
    return m && typeof m === "object" ? (m as Record<string, string>) : {};
  } catch { return {}; }
}

async function writeIndex(map: Record<string, string>): Promise<void> {
  const description = JSON.stringify(map);
  const row = await db.resource.findFirst({ where: { category: INDEX_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "sms-campaign-index", category: INDEX_CAT, url: "", description } });
}

async function addToIndex(entries: Record<string, string>): Promise<void> {
  const map = await readIndex();
  Object.assign(map, entries);
  await writeIndex(map);
}

async function removeCampaignFromIndex(id: string): Promise<void> {
  const map = await readIndex();
  let changed = false;
  for (const [phone, loc] of Object.entries(map)) if (loc.startsWith(`${id}#`)) { delete map[phone]; changed = true; }
  if (changed) await writeIndex(map);
}

/** Which campaign+shard (if any) a phone belongs to. Used by the inbound webhook to route a reply to
 *  the campaign inbox INSTEAD of creating a Seller-CRM contact. */
export function indexLookup(map: Record<string, string>, phone: string): { id: string; shard: number } | null {
  const loc = map[d10(phone)];
  if (!loc) return null;
  const [id, sh] = loc.split("#");
  return { id, shard: Number(sh) || 0 };
}

// ───────────────────────── campaign-only number pool ─────────────────────────

export async function readCampaignPool(): Promise<string[]> {
  try {
    const row = await db.resource.findFirst({ where: { category: POOL_CAT } });
    if (!row?.description) return [];
    const j = JSON.parse(row.description);
    const nums = Array.isArray(j?.numbers) ? j.numbers : [];
    return nums.map((n: string) => d10(n)).filter((n: string) => n.length === 10);
  } catch { return []; }
}

export async function writeCampaignPool(numbers: string[]): Promise<void> {
  const clean = [...new Set(numbers.map((n) => d10(n)).filter((n) => n.length === 10))];
  const description = JSON.stringify({ numbers: clean });
  const row = await db.resource.findFirst({ where: { category: POOL_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "sms-campaign-pool", category: POOL_CAT, url: "", description } });
}

/** True if a line (any format) is reserved for campaigns — the Seller-CRM drip sender excludes these
 *  so a mass blast can never spam-flag a number used for live seller conversations. */
export async function campaignPoolSet(): Promise<Set<string>> {
  return new Set(await readCampaignPool());
}

// ───────────────────────── STOP opt-outs ─────────────────────────

export async function readCampaignOptOuts(): Promise<string[]> {
  try {
    const row = await db.resource.findFirst({ where: { category: OPTOUT_CAT } });
    if (!row?.description) return [];
    const list = JSON.parse(row.description);
    return Array.isArray(list) ? (list as string[]) : [];
  } catch { return []; }
}

/** Permanently opt a number out of all mass texting (STOP). dnc-registry unions this list, so the
 *  number is suppressed on every future campaign import AND send. */
export async function addCampaignOptOut(phone: string): Promise<void> {
  const p = d10(phone);
  if (p.length !== 10) return;
  const list = await readCampaignOptOuts();
  if (list.includes(p)) return;
  list.push(p);
  const description = JSON.stringify(list);
  const row = await db.resource.findFirst({ where: { category: OPTOUT_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "sms-optout", category: OPTOUT_CAT, url: "", description } });
}

// ───────────────────────── stats ─────────────────────────

export async function recomputeStats(id: string): Promise<CampaignStats> {
  const camp = await getCampaign(id);
  const stats = emptyStats();
  if (!camp) return stats;
  const totalSteps = campaignSteps(camp).length;
  for (let i = 0; i < camp.shards; i++) {
    for (const l of await readShard(id, i)) {
      stats.total++;
      if (l.s === "queued") { stats.queued++; stats.active++; }
      else if (l.s === "sent") { stats.sent++; if ((l.step ?? 0) < totalSteps) stats.active++; } // more steps to go
      else if (l.s === "failed") stats.failed++;
      else if (l.s === "replied") { stats.replied++; if (l.rc === "hot") stats.hot++; }
      else if (l.s === "optout") stats.optout++;
      else if (l.s === "promoted") stats.promoted++;
      else if (l.s === "suppressed") stats.suppressed++;
    }
  }
  await updateCampaign(id, { stats });
  return stats;
}

// ───────────────────────── reply handling ─────────────────────────

const STOP_RE = /\b(stop|stopall|unsubscribe|cancel|end|quit|remove me|opt\s?out|take me off|do not (text|contact|call))\b/i;
const HOT_RE = /\b(yes|yeah|yep|sure|interested|how much|what.?s your offer|offer|cash|sell|selling|call me|price|quote|tell me more|more info|ok(ay)?|sounds good)\b/i;
const NO_RE = /\b(no|not interested|nope|wrong number|already sold|not for sale|don'?t own|pass|leave me alone)\b/i;

export function classifyReply(text: string): ReplyClass {
  const t = (text || "").trim();
  if (!t) return "neutral";
  if (STOP_RE.test(t)) return "stop";
  if (NO_RE.test(t)) return "no";
  if (HOT_RE.test(t)) return "hot";
  return "neutral";
}

/** Record an inbound reply against a campaign lead (never touches the CRM). Returns context for the
 *  push notification, plus whether it was a STOP (so the caller can add the number to internal DNC). */
export async function recordCampaignReply(
  loc: { id: string; shard: number },
  phone: string, text: string,
): Promise<{ campaignName: string; cls: ReplyClass; firstTime: boolean } | null> {
  const camp = await getCampaign(loc.id);
  if (!camp) return null;
  const leads = await readShard(loc.id, loc.shard);
  const p = d10(phone);
  const lead = leads.find((l) => l.p === p);
  if (!lead) return null;
  const cls = classifyReply(text);
  const firstTime = lead.s !== "replied" && lead.s !== "optout";
  lead.r = (text || "").slice(0, 300);
  lead.rc = cls;
  lead.rat = Date.now();
  lead.s = cls === "stop" ? "optout" : "replied";
  await writeShard(loc.id, loc.shard, leads);
  if (cls === "stop") await addCampaignOptOut(p); // never text this number again, on any campaign
  await recomputeStats(loc.id);
  return { campaignName: camp.name, cls, firstTime };
}

// ───────────────────────── texting health ─────────────────────────

/** Live health of the mass-texting operation — DirectREI's numbers table, plus reply/delivery rates.
 *  Per campaign-pool number: today's sends vs its carrier-safe cap and a tone; then the aggregate. */
export async function campaignTextingHealth(): Promise<TextingHealth> {
  const pool = await readCampaignPool();
  let lines: { number: string; d10: string; label: string; live: boolean }[] = [];
  try {
    const { partitionNumbers, digits } = await import("@/lib/telnyx-numbers");
    const { live } = await partitionNumbers();
    const liveMap = new Map(live.filter((n) => n.msgProfile).map((n) => [digits(n.number), n.connection]));
    lines = pool.map((d) => ({ number: `+1${d}`, d10: d, label: liveMap.get(d) ?? "—", live: liveMap.has(d) }));
  } catch { lines = pool.map((d) => ({ number: `+1${d}`, d10: d, label: "—", live: false })); }

  let usage: Awaited<ReturnType<typeof import("@/lib/line-usage").lineUsageToday>> = {};
  try { const { lineUsageToday } = await import("@/lib/line-usage"); usage = await lineUsageToday(lines.map((l) => l.number)); } catch { /* best-effort */ }

  const numbers: NumberHealth[] = lines.map((l) => {
    const u = usage[l.d10];
    const sentToday = u?.texts ?? 0;
    const cap = u?.textCap ?? 150;
    const r = cap > 0 ? sentToday / cap : 0;
    return { d10: l.d10, label: l.label, sentToday, cap, tone: !l.live ? "bad" : r >= 1 ? "bad" : r >= 0.7 ? "warn" : "good", live: l.live };
  });

  const camps = await readCampaigns();
  const agg = camps.reduce((a, c) => {
    a.sentLifetime += c.stats.sent; a.replied += c.stats.replied; a.hot += c.stats.hot;
    a.optout += c.stats.optout; a.failed += c.stats.failed; a.active += c.stats.active;
    return a;
  }, { sentLifetime: 0, replied: 0, hot: 0, optout: 0, failed: 0, active: 0 });
  const sentToday = numbers.reduce((s, n) => s + n.sentToday, 0);
  const capToday = numbers.filter((n) => n.live).reduce((s, n) => s + n.cap, 0);
  const attempts = agg.sentLifetime + agg.failed;

  return {
    numbers,
    totals: {
      poolSize: pool.length, liveLines: numbers.filter((n) => n.live).length,
      sentToday, capToday, campaigns: camps.length, active: agg.active,
      sentLifetime: agg.sentLifetime, replied: agg.replied, hot: agg.hot, optout: agg.optout, failed: agg.failed,
      replyRate: agg.sentLifetime > 0 ? agg.replied / agg.sentLifetime : 0,
      deliveredRate: attempts > 0 ? agg.sentLifetime / attempts : 1,
    },
  };
}

// ───────────────────────── promote to Seller CRM ─────────────────────────

/** Copy a campaign lead into the Seller CRM as a real interested lead — the ONLY bridge between the two
 *  systems, and only ever triggered by a human clicking "Promote". Creates a CrmContact + CrmOpportunity
 *  (dedupe-safe) and flips the campaign lead to "promoted". */
export async function promoteLeadToCrm(id: string, phone: string, opts: { assignedTo?: string; by?: string } = {}): Promise<{ ok: boolean; contactId?: string; reason?: string }> {
  const map = await readIndex();
  const loc = indexLookup(map, phone);
  if (!loc || loc.id !== id) return { ok: false, reason: "not in this campaign" };
  const leads = await readShard(id, loc.shard);
  const p = d10(phone);
  const lead = leads.find((l) => l.p === p);
  if (!lead) return { ok: false, reason: "lead not found" };

  const phoneE164 = `+1${p}`;
  const { logCrmEvent } = await import("@/lib/crm");
  // dedupe: if a CRM contact already exists on this phone, reuse it
  let contact = await db.crmContact.findFirst({ where: { archivedAt: null, phone: { contains: p } }, select: { id: true } }).catch(() => null);
  if (!contact) {
    contact = await db.crmContact.create({
      data: {
        name: lead.n || phoneE164,
        phone: phoneE164,
        address: lead.a || "",
        source: `Text campaign — ${(await getCampaign(id))?.name ?? id}`,
        assignedTo: opts.assignedTo || "",
        tags: "📣 From campaign",
      },
      select: { id: true },
    });
    await db.crmOpportunity.create({
      data: {
        contactId: contact.id,
        title: lead.a || phoneE164,
        pipeline: "War Room",
        stage: "new",
        assignedTo: opts.assignedTo || "",
        tags: "📣 From text campaign",
        formData: { __leadSource: "Text campaign", __campaign: id } as object,
      },
    }).catch(() => {});
  }
  // carry the reply over so the rep sees the conversation that earned the promote
  if (lead.r) {
    await logCrmEvent({ contactId: contact.id, oppId: "", kind: "sms", body: `⬅️ Seller: ${lead.r}`, meta: { dir: "inbound", via: "campaign-promote", line: lead.ln || "" }, actor: "campaign" }).catch(() => {});
  }
  lead.s = "promoted";
  await writeShard(id, loc.shard, leads);
  await recomputeStats(id);
  return { ok: true, contactId: contact.id };
}
