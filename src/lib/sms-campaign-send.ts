import "server-only";
import { sendRawSms } from "@/lib/sms-send";
import {
  readCampaigns, updateCampaign, readShard, recomputeStats,
  readCampaignPool, campaignSteps,
} from "@/lib/sms-campaigns";
import type { Campaign, CampaignLead, CampaignStep } from "@/lib/sms-campaigns-types";

// 🌊 Campaign wave sender — copies DirectREI's model and improves it. Rotates across a DEDICATED pool
// of numbers, STICKS each lead to its number (so a lead always sees the same sender), runs a MULTI-STEP
// drip (SMS 1..N over days, any reply stops it), optionally SPINS the wording so no two texts are
// identical, and gates every send with the same compliance the Seller-CRM drips use. Logs to campaign
// shards, never the CRM. Called by ?smsblast=1 (scheduled) and the "Send now" owner action.

const CAMP_SEND_CAP = Math.max(1, Number(process.env.CAMP_SEND_CAP) || 50); // sends per wave
const DAY = 86_400_000;

type WaveResult = { sent: number; failed: number; skippedQuiet: number; campaigns: string[]; reason?: string };

// 🎲 Spintax — "{Hi|Hey|Hello} {first}" picks one alternate per contact. Free, deterministic enough to
// look human, and avoids the identical-message pattern carriers flag (our version of DirectREI's paid
// "Vary wording"). Supports nested braces.
function spin(t: string): string {
  let s = t, guard = 0;
  const re = /\{([^{}]*)\}/;
  while (re.test(s) && guard++ < 50) {
    s = s.replace(re, (_m, inner: string) => { const opts = inner.split("|"); return opts[Math.floor(Math.random() * opts.length)] ?? ""; });
  }
  return s;
}

function fillTemplate(tpl: string, lead: CampaignLead, vary: boolean): string {
  const base = vary ? spin(tpl) : tpl;
  const first = (lead.n || "").trim().split(/\s+/)[0] || "there";
  return base
    .replace(/\{first\}/gi, first)
    .replace(/\{name\}/gi, (lead.n || "there").trim())
    .replace(/\{address\}/gi, (lead.a || "your property").trim());
}

const ensureStopFooter = (t: string): string => (/\bstop\b/i.test(t) ? t : `${t.trimEnd()} Reply STOP to opt out.`);

/** weekday + PT hour window */
function inWindow(c: Campaign, now: Date): boolean {
  const pt = new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "2-digit", hour12: false }).formatToParts(now);
  const wdName = pt.find((x) => x.type === "weekday")?.value ?? "";
  const hour = Number(pt.find((x) => x.type === "hour")?.value ?? "0");
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(wdName);
  if (wd < 0 || !c.schedule.days.includes(wd)) return false;
  return hour >= c.schedule.startHour && hour < c.schedule.endHour;
}

async function sentTodayCount(id: string, shards: number): Promise<number> {
  const start = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date())}T00:00:00-08:00`).getTime();
  let n = 0;
  for (let i = 0; i < shards; i++) for (const l of await readShard(id, i)) if ((l.at ?? 0) >= start && (l.s === "sent" || l.s === "replied" || l.s === "optout" || l.s === "promoted")) n++;
  return n;
}

// a lead that still has a step due right now
function stepDue(lead: CampaignLead, total: number, now: number): boolean {
  if (lead.s !== "queued" && lead.s !== "sent") return false; // replied/optout/promoted/failed/suppressed = done
  const step = lead.step ?? 0;
  if (step >= total) return false;
  return (lead.nextAt ?? 0) <= now;
}

export async function runCampaignWave(opts: { campaignId?: string; ignoreWindow?: boolean; max?: number } = {}): Promise<WaveResult> {
  const result: WaveResult = { sent: 0, failed: 0, skippedQuiet: 0, campaigns: [] };
  if (!process.env.TELNYX_API_KEY) return { ...result, reason: "Telnyx not configured" };

  const poolD10 = new Set(await readCampaignPool());
  if (!poolD10.size) return { ...result, reason: "No campaign number pool set — pick campaign-only numbers first." };
  const { partitionNumbers, digits } = await import("@/lib/telnyx-numbers");
  const { live } = await partitionNumbers();
  const poolLines = live.filter((n) => n.msgProfile && poolD10.has(digits(n.number)));
  if (!poolLines.length) return { ...result, reason: "No live SMS line in the campaign pool right now." };

  const { lineUsageToday } = await import("@/lib/line-usage");
  const usage = await lineUsageToday(poolLines.map((n) => n.number));
  const waveCount: Record<string, number> = {};
  const { loadInternalDncSet } = await import("@/lib/dnc-registry");
  const dnc = await loadInternalDncSet();
  const { quietHoursWarning } = await import("@/lib/npa-tz");
  const { scrubOwnerIdentity } = await import("@/lib/scrub-identity");

  const now = new Date();
  const nowMs = now.getTime();
  const all = await readCampaigns();
  const targets = opts.campaignId
    ? all.filter((c) => c.id === opts.campaignId)
    : all.filter((c) => (c.status === "scheduled" || c.status === "sending") && inWindow(c, now));
  const cap = Math.max(1, opts.max ?? CAMP_SEND_CAP);
  let rotate = 0;

  for (const camp of targets) {
    if (result.sent >= cap) break;
    if (!opts.ignoreWindow && opts.campaignId && !inWindow(camp, now)) { result.reason = "Outside this campaign's send window."; continue; }
    const steps = campaignSteps(camp);
    const effCap = camp.perNumberCap && camp.perNumberCap > 0 ? camp.perNumberCap : (usage[digits(poolLines[0].number)]?.textCap ?? 150);
    const underCap = (lineD10: string) => (usage[lineD10]?.texts ?? 0) + (waveCount[lineD10] ?? 0) < effCap;

    let campDaySent = await sentTodayCount(camp.id, camp.shards);
    let touched = false;

    for (let i = 0; i < camp.shards && result.sent < cap; i++) {
      const leads = await readShard(camp.id, i);
      let shardDirty = false;
      for (const lead of leads) {
        if (result.sent >= cap) break;
        if (camp.schedule.dailyCap > 0 && campDaySent >= camp.schedule.dailyCap) break;
        if (!stepDue(lead, steps.length, nowMs)) continue;
        if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(lead.p)) { lead.s = "failed"; shardDirty = true; continue; }
        if (dnc.has(lead.p)) { lead.s = "suppressed"; shardDirty = true; continue; }
        const to = `+1${lead.p}`;
        if (quietHoursWarning(to, lead.a || "")) { result.skippedQuiet++; continue; } // stays due for a daytime wave

        const stepIdx = lead.step ?? 0;
        const stepDef: CampaignStep = steps[stepIdx];

        // STICKY line: reuse the number this lead was first texted from (if it's live + under cap),
        // else pick a local-area-code match, else rotate across the under-cap pool.
        let line = lead.ln ? poolLines.find((n) => digits(n.number) === lead.ln && underCap(lead.ln)) : undefined;
        if (!line) {
          const avail = poolLines.filter((n) => underCap(digits(n.number)));
          if (!avail.length) { result.reason = "All campaign lines hit today's safe text cap."; break; }
          const npa = lead.p.slice(0, 3);
          const exact = avail.filter((n) => digits(n.number).slice(0, 3) === npa);
          const cands = exact.length ? exact : avail;
          line = cands[((rotate++ % cands.length) + cands.length) % cands.length];
        }
        const lineD10 = digits(line.number);

        let body = fillTemplate(stepDef.sms, lead, !!camp.varyWording);
        if (stepIdx === 0) body = ensureStopFooter(scrubOwnerIdentity(body).slice(0, 870)); // footer + scrub on first touch
        else body = scrubOwnerIdentity(body).slice(0, 900);
        if (!body.trim()) { lead.step = stepIdx + 1; shardDirty = true; continue; } // empty step → skip forward

        const res = await sendRawSms(line.number, to, body);
        if (res.ok) {
          const enrolledAt = lead.e ?? nowMs;
          const nextStep = stepIdx + 1;
          lead.s = "sent"; lead.at = nowMs; lead.ln = lineD10; lead.e = enrolledAt;
          lead.step = nextStep;
          lead.nextAt = nextStep < steps.length ? enrolledAt + steps[nextStep].delayDays * DAY : undefined;
          result.sent++; campDaySent++; waveCount[lineD10] = (waveCount[lineD10] ?? 0) + 1;
        } else { lead.s = "failed"; result.failed++; }
        shardDirty = true;
      }
      if (shardDirty) { await writeShardPatched(camp.id, i, leads); touched = true; }
    }

    if (touched) {
      const stats = await recomputeStats(camp.id);
      await updateCampaign(camp.id, { status: stats.active === 0 ? "done" : "sending", lastRunAt: now.toISOString() });
      result.campaigns.push(camp.name);
    }
  }
  return result;
}

// single shard write (writeShard isn't exported from sms-campaigns to keep its surface small)
async function writeShardPatched(id: string, idx: number, leads: CampaignLead[]): Promise<void> {
  const { db } = await import("@/lib/db");
  const title = `${id}#${idx}`;
  const description = JSON.stringify(leads);
  const row = await db.resource.findFirst({ where: { category: "__sms_campaign_leads__", title } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title, category: "__sms_campaign_leads__", url: "", description } });
}
