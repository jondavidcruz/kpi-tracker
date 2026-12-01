import "server-only";
import { sendRawSms } from "@/lib/sms-send";
import {
  readCampaigns, updateCampaign, readShard, recomputeStats,
  readCampaignPool,
} from "@/lib/sms-campaigns";
import type { Campaign, CampaignLead } from "@/lib/sms-campaigns-types";

// 🌊 Campaign wave sender. Throttled, number-rotated, compliance-gated — the same guardrails as the
// Seller-CRM drips, but sending ONLY from the campaign number pool and logging to campaign shards
// (never the CRM). Called by the ?smsblast=1 cron (scheduled) and by the "Send now" owner action.
//
// Every send passes: owner-anonymity scrub → quiet-hours block (lead TZ) → internal-DNC suppression →
// per-line daily cap → STOP footer. A big list drains over many waves so we never blast all at once.

const CAMP_SEND_CAP = Math.max(1, Number(process.env.CAMP_SEND_CAP) || 50); // sends per wave

type WaveResult = { sent: number; failed: number; skippedQuiet: number; campaigns: string[]; reason?: string };

const fillTemplate = (tpl: string, lead: CampaignLead): string => {
  const first = (lead.n || "").trim().split(/\s+/)[0] || "there";
  return tpl
    .replace(/\{first\}/gi, first)
    .replace(/\{name\}/gi, (lead.n || "there").trim())
    .replace(/\{address\}/gi, (lead.a || "your property").trim());
};

const ensureStopFooter = (t: string): string =>
  /\bstop\b/i.test(t) ? t : `${t.trimEnd()} Reply STOP to opt out.`;

/** Is this campaign allowed to send right now? (weekday + PT hour window). */
function inWindow(c: Campaign, now: Date): boolean {
  const pt = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "2-digit", hour12: false }).formatToParts(now);
  const wdName = pt.find((p) => p.type === "weekday")?.value ?? "";
  const hour = Number(pt.find((p) => p.type === "hour")?.value ?? "0");
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wdName);
  if (wd < 0 || !c.schedule.days.includes(wd)) return false;
  return hour >= c.schedule.startHour && hour < c.schedule.endHour;
}

async function sentTodayCount(id: string, shards: number): Promise<number> {
  const start = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())}T00:00:00-08:00`).getTime();
  let n = 0;
  for (let i = 0; i < shards; i++) for (const l of await readShard(id, i)) if ((l.s === "sent" || l.s === "replied" || l.s === "optout" || l.s === "promoted") && (l.at ?? 0) >= start) n++;
  return n;
}

export async function runCampaignWave(opts: { campaignId?: string; ignoreWindow?: boolean; max?: number } = {}): Promise<WaveResult> {
  const result: WaveResult = { sent: 0, failed: 0, skippedQuiet: 0, campaigns: [] };
  if (!process.env.TELNYX_API_KEY) return { ...result, reason: "Telnyx not configured" };

  // Resolve the campaign-only line pool → live, SMS-capable E.164 numbers.
  const poolD10 = new Set(await readCampaignPool());
  if (!poolD10.size) return { ...result, reason: "No campaign number pool set — pick campaign-only numbers first (Phone Health → campaign pool)." };
  const { partitionNumbers, digits } = await import("@/lib/telnyx-numbers");
  const { live } = await partitionNumbers();
  const poolLines = live.filter((n) => n.msgProfile && poolD10.has(digits(n.number))); // E.164 numbers we may send from
  if (!poolLines.length) return { ...result, reason: "No live SMS line in the campaign pool right now." };

  // Per-line daily text caps (so a campaign line never gets over-texted into a spam flag).
  const { lineUsageToday, lineAtCap } = await import("@/lib/line-usage");
  const usage = await lineUsageToday(poolLines.map((n) => n.number));
  const waveCount: Record<string, number> = {}; // in-wave sends per line (on top of today's usage)
  const underCap = (lineD10: string) => !lineAtCap(usage[lineD10], "sms") && (usage[lineD10]?.texts ?? 0) + (waveCount[lineD10] ?? 0) < (usage[lineD10]?.textCap ?? 150);

  const { loadInternalDncSet } = await import("@/lib/dnc-registry");
  const dnc = await loadInternalDncSet();
  const { quietHoursWarning } = await import("@/lib/npa-tz");
  const { scrubOwnerIdentity } = await import("@/lib/scrub-identity");

  const now = new Date();
  const all = await readCampaigns();
  const targets = opts.campaignId
    ? all.filter((c) => c.id === opts.campaignId)
    : all.filter((c) => (c.status === "scheduled" || c.status === "sending") && inWindow(c, now));

  const cap = Math.max(1, opts.max ?? CAMP_SEND_CAP);
  let rotate = 0;

  for (const camp of targets) {
    if (result.sent >= cap) break;
    if (!opts.ignoreWindow && opts.campaignId && !inWindow(camp, now)) { result.reason = "Outside this campaign's send window."; continue; }
    const body = ensureStopFooter(scrubOwnerIdentity(camp.template).slice(0, 870));
    const todaySent = await sentTodayCount(camp.id, camp.shards);
    let campDaySent = todaySent;
    let touched = false;

    for (let i = 0; i < camp.shards && result.sent < cap; i++) {
      const leads = await readShard(camp.id, i);
      let shardDirty = false;
      for (const lead of leads) {
        if (result.sent >= cap) break;
        if (camp.schedule.dailyCap > 0 && campDaySent >= camp.schedule.dailyCap) break;
        if (lead.s !== "queued") continue;
        if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(lead.p)) { lead.s = "failed"; shardDirty = true; continue; }
        if (dnc.has(lead.p)) { lead.s = "suppressed"; shardDirty = true; continue; }
        const to = `+1${lead.p}`;
        if (quietHoursWarning(to, lead.a || "")) { result.skippedQuiet++; continue; } // stays queued for a daytime wave

        // pick an under-cap line, preferring same area code
        const npa = lead.p.slice(0, 3);
        const avail = poolLines.filter((n) => underCap(digits(n.number)));
        if (!avail.length) { result.reason = "All campaign lines hit today's safe text cap."; break; }
        const exact = avail.filter((n) => digits(n.number).slice(0, 3) === npa);
        const cands = exact.length ? exact : avail;
        const line = cands[((rotate++ % cands.length) + cands.length) % cands.length];
        const lineD10 = digits(line.number);

        const res = await sendRawSms(line.number, to, fillTemplate(body, lead));
        if (res.ok) { lead.s = "sent"; lead.at = Date.now(); lead.ln = lineD10; result.sent++; campDaySent++; waveCount[lineD10] = (waveCount[lineD10] ?? 0) + 1; }
        else { lead.s = "failed"; result.failed++; }
        shardDirty = true;
      }
      if (shardDirty) { await writeShardPatched(camp.id, i, leads); touched = true; }
    }

    if (touched) {
      const stats = await recomputeStats(camp.id);
      const done = stats.queued === 0;
      await updateCampaign(camp.id, { status: done ? "done" : "sending", lastRunAt: now.toISOString() });
      result.campaigns.push(camp.name);
    }
  }
  return result;
}

// writeShard is not exported from sms-campaigns (internal); re-implement the single write here to keep
// that module's surface small. Same row shape (category __sms_campaign_leads__, title "<id>#<shard>").
async function writeShardPatched(id: string, idx: number, leads: CampaignLead[]): Promise<void> {
  const { db } = await import("@/lib/db");
  const title = `${id}#${idx}`;
  const description = JSON.stringify(leads);
  const row = await db.resource.findFirst({ where: { category: "__sms_campaign_leads__", title } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title, category: "__sms_campaign_leads__", url: "", description } });
}
