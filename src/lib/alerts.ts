// Alert engine. Phase 2: evaluates entries and records in-app alerts (deduped).
// Phase 3 extends sendAlert() to also deliver to Google Chat + email and adds
// scheduled pace/missing-entry checks.
import { db } from "./db";
import { APP_URL } from "@/lib/site";
import { getActiveReps, getSettings, resolveGoal, getAllTargets, resolveGoalWith } from "./data";
import { navAllowlist, tracksSpeedTest } from "./auth";
import { shiftStartHour } from "./shift";
import { monthOf, paceFraction, todayStr } from "./date";
import { formatValue, type Unit } from "./format";
import { alertSeverity, statusVsGoal, statusVsPace } from "./kpi";
import { dailyGap, buildCoaching } from "./gap";
import { dealsNeedingAttention } from "./deals";
import { sendWeeklyTeamEmail, sendDailyTeamReview } from "./weekly";
import { recordWeeklyAwards } from "./awards";
import { sendEosPulse } from "./eos-pulse";
import { SPEED_CHECKS_CATEGORY, parseSpeedChecks, hasAfternoonCheck, afternoonCheckRequired } from "./speed-checks";
import {
  alertEmailHtml,
  getChannelConfig,
  sendEmail,
  sendEmailTo,
  sendGoogleChat,
} from "./notify";
import type { Kpi } from "@prisma/client";

export interface NewAlert {
  kpiId: string;
  userId: string | null;
  date: string;
  severity: "hard" | "soft";
  expected: number;
  actual: number;
  message: string;
  // coaching context (so dispatch can build a gap assessment + training plan)
  kpiKey: string;
  kpiName: string;
  unit: string;
  cadence: string;
  goalKind: string;
  goal: number; // resolved goal value
  userName: string | null;
}

// Dispositions developer/luxury day: dialer KPIs don't count; on a traditional
// day, the developer-outreach KPIs don't count. A rep's focus lives on Standup.
const DEV_KEYS = new Set(["dev_instagram", "dev_linkedin", "dev_website", "dev_wordofmouth", "dev_conversations"]);
const DIALER_KEYS = new Set(["buyers_contacted", "ds_talk_time"]);

/** Map of userId → today's focus ("developer" | "traditional"). */
async function getFocusMap(date: string): Promise<Map<string, string>> {
  const rows = await db.standup.findMany({ where: { date }, select: { userId: true, focus: true } });
  return new Map(rows.map((r) => [r.userId, r.focus]));
}

/** A KPI a rep shouldn't be judged on today, given their day focus. */
function exemptForFocus(kpiKey: string, focus: string | undefined): boolean {
  return (focus === "developer" ? DIALER_KEYS : DEV_KEYS).has(kpiKey);
}

// KPIs that should NOT raise daily miss-alerts — they're milestone/activity metrics, not
// daily mandatory targets, so nagging about them every day just trains the team to tune out.
// Deals comped = tracked activity, not mandatory. Signed-contract types = celebrated when
// they happen (positive), never alerted for "didn't sign one today."
const ALERT_EXCLUDE = new Set([
  "deals_comped",
  "buy_boxes_captured", // merged into "Buyers Vetted" (Jon 2026-11-30) — no separate flag

  "acq_signed_assignment", "acq_signed_novation", "acq_signed_listing", "acq_signed_creative",
  // Contracts sent + signed are lumpy outcome KPIs — don't nag them daily.
  "acq_contracts_sent", "contracts_sent", "contracts_signed",
]);

/**
 * Evaluate the given KPIs for `date`. Records new alerts for misses and
 * resolves open alerts that have recovered. Returns the alerts newly created
 * (so callers can dispatch them to external channels).
 */
export async function evaluateAndRecordAlerts(
  date: string,
  kpiIds?: string[],
): Promise<NewAlert[]> {
  const month = monthOf(date);
  const fraction = paceFraction(date);
  const reps = await getActiveReps();
  const focusMap = await getFocusMap(date);

  const kpis = await db.kpi.findMany({
    where: {
      active: true,
      computed: false,
      ...(kpiIds && kpiIds.length ? { id: { in: kpiIds } } : {}),
    },
  });

  const created: NewAlert[] = [];

  for (const kpi of kpis) {
    const severity = alertSeverity(kpi);
    if (!severity) continue; // yellow / red never alert
    if (ALERT_EXCLUDE.has(kpi.key)) continue; // milestone/activity KPIs — not daily-alerted

    const subjects: { userId: string | null; userName: string | null }[] =
      kpi.scope === "per_rep"
        ? reps
            .filter((r) => r.role !== "admin") // the owner manages the team; no KPI alerts on their own lane
            .filter((r) => !navAllowlist(r)) // restricted/part-time reps (Ethan) aren't on the daily scorecard
            .filter((r) => (kpi.roleKey === "internet" ? tracksSpeedTest(r) : r.position === kpi.roleKey))
            .map((r) => ({ userId: r.id, userName: r.name }))
        : [{ userId: null, userName: null }];

    for (const subj of subjects) {
      if (subj.userId && exemptForFocus(kpi.key, focusMap.get(subj.userId))) continue;
      const result = await evaluateOne(kpi, subj.userId, date, month, fraction);
      if (!result) continue; // no entry yet -> nothing to judge here

      const key = { kpiId: kpi.id, userId: subj.userId, date, severity };
      const existing = await db.alert.findFirst({ where: key });

      if (result.status === "miss") {
        const message = buildMessage(kpi, subj.userName, result);
        const enriched: NewAlert = {
          ...key,
          expected: result.expected,
          actual: result.actual,
          message,
          kpiKey: kpi.key,
          kpiName: kpi.name,
          unit: kpi.unit,
          cadence: kpi.cadence,
          goalKind: kpi.goalKind,
          goal: result.goal,
          userName: subj.userName,
        };
        if (!existing) {
          // Is this newly starting, or the same miss continuing from earlier days? Only
          // dispatch (Chat) NEW misses — a continuing miss already alerted; re-pinging it
          // daily is the noise we're killing. (Still recorded in-app for the scorecard.)
          const priorOpen = await db.alert.findFirst({
            where: { kpiId: kpi.id, userId: subj.userId, date: { lt: date }, status: { in: ["open", "ack"] } },
            select: { id: true },
          });
          await db.alert.create({
            data: {
              ...key,
              expected: result.expected,
              actual: result.actual,
              message,
              status: "open",
            },
          });
          if (!priorOpen) created.push(enriched);
        } else if (existing.status === "resolved") {
          // Only AUTO-recovered alerts reopen when the number slips again. A
          // manually justified/resolved miss stays resolved — the number is still
          // a miss (Marie documented WHY); reopening would erase her resolution.
          const autoRecovered = existing.resolvedBy === "auto" || existing.resolutionCategory === "recovered";
          if (autoRecovered) {
            await db.alert.update({
              where: { id: existing.id },
              data: { status: "open", expected: result.expected, actual: result.actual, message },
            });
            created.push(enriched);
          } else {
            // Keep it resolved; just refresh the current numbers for display.
            await db.alert.update({
              where: { id: existing.id },
              data: { expected: result.expected, actual: result.actual, message },
            });
          }
        } else {
          // Still open/ack — keep the numbers and message current.
          await db.alert.update({
            where: { id: existing.id },
            data: { expected: result.expected, actual: result.actual, message },
          });
        }
      } else {
        // Recovered to goal/pace — auto-resolve this rep's open alerts for this
        // KPI: today's AND any still-open from earlier days, tagged "recovered".
        await db.alert.updateMany({
          where: { kpiId: kpi.id, userId: subj.userId, date: { lte: date }, status: { in: ["open", "ack"] } },
          data: { status: "resolved", resolutionCategory: "recovered", resolvedBy: "auto", resolvedAt: new Date() },
        });
      }
    }
  }

  // 🪜 Funnel root-cause suppression (Jon 2026-11-30): if a rep's UPSTREAM calling effort already
  // missed today (dials / connections / talk time), their DOWNSTREAM output misses (offers, contracts)
  // are ALREADY explained by it — so don't make them answer 5 flags with the same excuse. Auto-resolve
  // the downstream ones as "upstream_explained" (off the rep's list, off leadership escalation), leaving
  // only the real bottleneck. If effort was THERE but output lagged, the output flags stand (it's a
  // conversion problem, not an effort one). Each position has its own funnel, matched by name.
  const suppressed = await suppressDownstreamByFunnel(date);
  return created.filter((a) => !(a.userId && suppressed.has(`${a.kpiId}|${a.userId}`)));
}

/** Where a KPI sits in the calling funnel: upstream effort vs the output it drives (Jon's chain:
 *  dials → connections → talk time → offers → contracts sent → contracts signed). */
function funnelTier(key?: string | null, name?: string | null): "activity" | "output" | null {
  const s = `${key ?? ""} ${name ?? ""}`.toLowerCase();
  // OUTPUT first (it depends on the effort above it): offers, contracts, deals sent/sold/won/assigned.
  if (/\boffer|contract|assigned|\bclosed|\bsigned|deal.?(s)?.?(sent|sold|won|assigned|closed)|sent to buyer/.test(s)) return "output";
  // ACTIVITY = the calling/texting effort: dials, connects/answered, contacts, conversations, talk time.
  if (/dial|\bcall|connect|answered|contact|conversation|talk.?time|\btext|\bsms|reach/.test(s)) return "activity";
  return null; // unclassified KPIs (comps, tracking, etc.) are independent — never suppressed
}

/** Resolve each rep's downstream OUTPUT misses for `date` when an upstream ACTIVITY miss already
 *  explains them. Returns the set of `${kpiId}|${userId}` suppressed, so they don't Chat-dispatch. */
async function suppressDownstreamByFunnel(date: string): Promise<Set<string>> {
  const suppressed = new Set<string>();
  const open = await db.alert.findMany({
    where: { date, status: { in: ["open", "ack"] }, userId: { not: null } },
    include: { kpi: { select: { key: true, name: true } } },
  });
  const byUser = new Map<string, typeof open>();
  for (const a of open) { if (!a.userId) continue; const arr = byUser.get(a.userId) ?? []; arr.push(a); byUser.set(a.userId, arr); }
  for (const [, alerts] of byUser) {
    const hasActivityMiss = alerts.some((a) => funnelTier(a.kpi?.key, a.kpi?.name) === "activity");
    if (!hasActivityMiss) continue; // effort was there → let the output flags stand (conversion issue)
    const downstream = alerts.filter((a) => funnelTier(a.kpi?.key, a.kpi?.name) === "output");
    if (!downstream.length) continue;
    await db.alert.updateMany({
      where: { id: { in: downstream.map((a) => a.id) } },
      data: { status: "resolved", resolutionCategory: "upstream_explained", resolvedBy: "funnel", resolvedAt: new Date() },
    });
    for (const a of downstream) if (a.userId) suppressed.add(`${a.kpiId}|${a.userId}`);
  }
  return suppressed;
}

async function evaluateOne(
  kpi: Kpi,
  userId: string | null,
  date: string,
  month: string,
  fraction: number,
): Promise<{ status: ReturnType<typeof statusVsGoal>; expected: number; actual: number; goal: number } | null> {
  const goal = await resolveGoal(kpi, kpi.scope === "per_rep" ? userId : null, month);
  if (goal === null) return null;

  if (kpi.cadence === "daily") {
    const entry = await db.entry.findFirst({ where: { kpiId: kpi.id, userId, date } });
    if (!entry) return null; // missing-entry handled by scheduled check (Phase 3)
    return { status: statusVsGoal(kpi.goalKind, entry.value, goal), expected: goal, actual: entry.value, goal };
  }

  // monthly: month-to-date sum vs expected pace
  const { start } = monthBoundsLite(date);
  const entries = await db.entry.findMany({ where: { kpiId: kpi.id, date: { gte: start, lte: date } } });
  if (entries.length === 0) return null;
  const mtd = entries.reduce((s, e) => s + e.value, 0);
  return { status: statusVsPace(kpi.goalKind, mtd, goal, fraction), expected: goal * fraction, actual: mtd, goal };
}

function monthBoundsLite(date: string) {
  return { start: `${date.slice(0, 7)}-01` };
}

function buildMessage(
  kpi: Kpi,
  userName: string | null,
  r: { expected: number; actual: number },
): string {
  const who = userName ? `${userName}'s ` : "";
  const unit = kpi.unit as Unit;
  const cadenceWord = kpi.cadence === "monthly" ? " (month-to-date pace)" : "";
  return `${who}${kpi.name} is behind: ${formatValue(unit, r.actual)} vs ${formatValue(
    unit,
    r.expected,
  )} expected${cadenceWord}.`;
}

// --- Channel dispatch --------------------------------------------------------

/** Mark which channels delivered an alert. */
async function recordChannels(a: NewAlert, channels: string[]) {
  await db.alert.updateMany({
    where: { kpiId: a.kpiId, userId: a.userId, date: a.date, severity: a.severity },
    data: { channelsSent: JSON.stringify(channels) },
  });
}

/**
 * Deliver hard (green money) alerts immediately to Google Chat + email.
 * Soft alerts are saved in-app and batched into the daily digest instead.
 */
export async function dispatchHardAlerts(created: NewAlert[]): Promise<void> {
  const hard = created.filter((a) => a.severity === "hard");
  if (hard.length === 0) return;

  // Team works Mon–Fri only — never push external alerts on the weekend.
  const settings = await getSettings();
  if (isWeekend(settings.orgTimezone)) return;

  const cfg = await getChannelConfig();

  // Build a coaching block (gap + why + training plan) for each hard miss.
  const blocks = hard.map((a) => {
    const g = dailyGap(a.goalKind, a.actual, a.goal); // hard alerts are daily money KPIs
    const gap = g ?? { short: Math.max(0, a.goal - a.actual), goal: a.goal, value: a.actual };
    return {
      alert: a,
      coaching: buildCoaching({
        kpiKey: a.kpiKey, kpiName: a.kpiName, unit: a.unit as Unit, gap, who: a.userName,
      }),
    };
  });

  // Google Chat: title + per-KPI gap assessment + training plan.
  const noun = hard.length === 1 ? "money KPI is" : "money KPIs are";
  const chatText =
    `🔴 *KPI ALERT*: ${hard.length} ${noun} behind target right now:\n\n` +
    blocks
      .map((b) => {
        const who = b.alert.userName ? `*${b.alert.userName}* · ` : "";
        return (
          `${who}${b.alert.kpiName}\n` +
          `⚠️ ${b.coaching.headline}\n` +
          `🔍 Why: ${b.coaching.diagnose}\n` +
          `✅ Training plan:\n` +
          b.coaching.plan.map((p) => `   • ${p}`).join("\n")
        );
      })
      .join("\n\n");

  // Jon 2026-10-08: no real-time chat pings — the KPI room only gets the
  // compact EOD scoreboard from the daily digest. Email + in-app still fire.
  const chatOk = false; void chatText;
  const emailOk = await sendEmail(
    `🔴 ${hard.length} money KPI alert${hard.length === 1 ? "" : "s"}: gap + training plan`,
    coachingEmailHtml(blocks),
    cfg,
  );

  const channels = ["in_app"];
  if (chatOk) channels.push("google_chat");
  if (emailOk) channels.push("email");
  for (const a of hard) await recordChannels(a, channels);
}

/** Rich HTML email with a gap assessment + training plan per KPI. */
function coachingEmailHtml(
  blocks: { alert: NewAlert; coaching: { headline: string; diagnose: string; plan: string[] } }[],
): string {
  const cards = blocks
    .map((b) => {
      const who = b.alert.userName ? `${b.alert.userName} · ` : "";
      const steps = b.coaching.plan.map((p) => `<li style="margin:3px 0;">${escapeHtmlLocal(p)}</li>`).join("");
      return `<div style="margin:0 0 14px;padding:14px 16px;background:#fff7f7;border:1px solid #fecaca;border-radius:10px;">
        <div style="font-weight:700;color:#0b1f3a;font-size:15px;">${escapeHtmlLocal(who + b.alert.kpiName)}</div>
        <div style="color:#b91c1c;font-weight:600;margin:4px 0;">⚠️ ${escapeHtmlLocal(b.coaching.headline)}</div>
        <div style="color:#475569;margin:4px 0;"><strong>Why:</strong> ${escapeHtmlLocal(b.coaching.diagnose)}</div>
        <div style="color:#0b1f3a;margin-top:6px;"><strong>Training plan:</strong></div>
        <ul style="margin:4px 0 0;padding-left:20px;color:#334155;">${steps}</ul>
      </div>`;
    })
    .join("");
  return `<div style="font-family:system-ui,Arial,sans-serif;max-width:600px;margin:0 auto;">
    <h2 style="color:#0b1f3a;">🔴 KPI alert: action needed</h2>
    <p style="color:#64748b;">A money KPI is behind target. Here's the gap and how to close it:</p>
    ${cards}
    <p style="color:#94a3b8;font-size:13px;">Freedom Offers War Room · open the dashboard to acknowledge.</p>
  </div>`;
}

function escapeHtmlLocal(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// --- Missing-entry detection (scheduled) -------------------------------------

/** Reps who haven't logged a goal-bearing per-rep daily KPI raise a soft flag. */
export async function generateMissingEntryAlerts(date: string): Promise<NewAlert[]> {
  // No one works weekends — never flag missing entries for a Sat/Sun date.
  const dow = new Date(date + "T12:00:00Z").getUTCDay(); // 0=Sun..6=Sat
  if (dow === 0 || dow === 6) return [];
  const [reps, focusMap, targets, kpis] = await Promise.all([
    getActiveReps(),
    getFocusMap(date),
    getAllTargets(),
    db.kpi.findMany({
      where: {
        active: true,
        computed: false,
        scope: "per_rep",
        cadence: "daily",
        goalKind: { not: "tracked" },
      },
    }),
  ]);
  const month = monthOf(date);

  // 🚫 Don't nag reps who weren't working today. A rep who never clocked in is on
  // leave / absent (Sharyn on sick leave, or any no-show) — flagging their KPIs as
  // "missed" and asking for a justification is noise (Jon 2026-10-23). This also
  // backstops the schedule check for part-timers (Kyle Tue/Thu).
  const inPunches = await db.punch.findMany({ where: { date, kind: "in" }, select: { userId: true } }).catch(() => []);
  const checkedIn = new Set(inPunches.map((p) => p.userId));

  const created: NewAlert[] = [];
  for (const kpi of kpis) {
    const severity = alertSeverity(kpi);
    if (!severity) continue;
    for (const rep of reps.filter((r) => (kpi.roleKey === "internet" ? tracksSpeedTest(r) : r.position === kpi.roleKey))) {
      if (rep.role === "admin") continue; // the owner manages the team; no missing-entry nags
      if (rep.irregularSchedule) continue; // no set schedule, don't nag on off days
      if (shiftStartHour(date, rep.name) === null) continue; // scheduled off day (Kyle Tue/Thu)
      if (!checkedIn.has(rep.id)) continue; // never clocked in today — on leave/absent, don't nag
      if (navAllowlist(rep)) continue; // restricted/part-time reps (Ethan) — not on the daily scorecard
      if (exemptForFocus(kpi.key, focusMap.get(rep.id))) continue; // off-focus KPI today
      const entry = await db.entry.findFirst({ where: { kpiId: kpi.id, userId: rep.id, date } });
      if (entry) continue; // they logged something, nothing missing
      const existing = await db.alert.findFirst({
        where: { kpiId: kpi.id, userId: rep.id, date, severity },
      });
      if (existing) continue; // already flagged (missing or behind)
      const message = `${rep.name} hasn't logged ${kpi.name} today.`;
      // The rep's OWN goal (per-user/period Target override), not the team default —
      // Nick's 0.8× dials were showing as "0/<team goal>" in the EOD summary.
      const goal = resolveGoalWith(targets, kpi, rep.id, month) ?? kpi.goalValue ?? 0;
      await db.alert.create({
        data: { kpiId: kpi.id, userId: rep.id, date, severity, expected: goal, actual: 0, message, status: "open" },
      });
      created.push({
        kpiId: kpi.id, userId: rep.id, date, severity, expected: goal, actual: 0, message,
        kpiKey: kpi.key, kpiName: kpi.name, unit: kpi.unit, cadence: kpi.cadence,
        goalKind: kpi.goalKind, goal, userName: rep.name,
      });
    }
  }
  return created;
}

// --- Missing-KPI email to the manager (Marie) --------------------------------

/**
 * EOD email to the managers (Marie + Jon): who hasn't logged their KPIs today,
 * or whose data isn't recording. Lists each rep and the KPIs still blank so
 * Marie can chase before end of day. Weekdays only.
 */
export async function sendMissingKpiEmail(date: string): Promise<boolean> {
  const dow = new Date(date + "T12:00:00Z").getUTCDay();
  if (dow === 0 || dow === 6) return false; // no weekends

  const [reps, dailyKpis, entries, focusMap] = await Promise.all([
    getActiveReps(),
    db.kpi.findMany({ where: { active: true, computed: false, scope: "per_rep", cadence: "daily", goalKind: { not: "tracked" } } }),
    db.entry.findMany({ where: { date, userId: { not: null } }, select: { kpiId: true, userId: true } }),
    getFocusMap(date),
  ]);
  const have = new Set(entries.map((e) => `${e.kpiId}|${e.userId}`));

  const missingByRep: { name: string; detail: string }[] = [];
  for (const rep of reps) {
    if (rep.role === "admin") continue; // owner isn't nagged
    if (rep.irregularSchedule) continue; // no set schedule (e.g. part-time) — don't nag
    if (shiftStartHour(date, rep.name) === null) continue; // scheduled off day (Kyle Tue/Thu)
    if (navAllowlist(rep)) continue; // restricted/part-time reps (Ethan) — off the scorecard
    const roleKpis = dailyKpis
      .filter((k) => (k.roleKey === "internet" ? tracksSpeedTest(rep) : k.roleKey === rep.position))
      .filter((k) => !exemptForFocus(k.key, focusMap.get(rep.id)));
    if (roleKpis.length === 0) continue;
    const missing = roleKpis.filter((k) => !have.has(`${k.id}|${rep.id}`));
    if (missing.length === roleKpis.length) {
      missingByRep.push({ name: rep.name, detail: "nothing recorded today" });
    } else if (missing.length > 0) {
      missingByRep.push({ name: rep.name, detail: `missing: ${missing.map((k) => k.name).join(", ")}` });
    }
  }
  if (missingByRep.length === 0) return false;

  const managers = await db.user.findMany({ where: { active: true, role: { in: ["manager", "admin"] } }, select: { email: true } });
  const to = managers.map((m) => m.email).filter(Boolean);
  if (to.length === 0) return false;

  const html = alertEmailHtml(`KPIs not logged — ${date}`, [
    `${missingByRep.length} ${missingByRep.length === 1 ? "person hasn't" : "people haven't"} fully logged their KPIs today:`,
    ...missingByRep.map((r) => `• ${r.name} — ${r.detail}`),
    "Follow up before end of day. If someone is sure they logged it, check the entry actually saved (it isn't recording).",
  ]);
  return sendEmailTo(to, `📋 EOD: ${missingByRep.length} not fully logged (${date})`, html);
}

// Fixed team shift-start hours (America/Los_Angeles local), matched by first
// name. Each rep gets the speed-test email at the hour their shift begins.
// Edit here if hours change. Ethan is intentionally absent (supervised in person).
//   dow: 0=Sun … 6=Sat. Returns the local start hour for that weekday, or null (off).
export const SHIFT_START_HOURS: { match: string; startHour: (dow: number) => number | null }[] = [
  { match: "michelle", startHour: (d) => (d >= 1 && d <= 5 ? 8 : null) },  // Mon–Fri 8am
  { match: "sharyn", startHour: (d) => (d >= 1 && d <= 5 ? 8 : null) },     // Mon–Fri 8am
  { match: "marie", startHour: (d) => (d >= 1 && d <= 4 ? 12 : d === 5 ? 8 : null) }, // Mon–Thu 12pm, Fri 8am
];

/** Start-of-shift nudge: email scheduled reps whose shift starts in this `slot`
 *  ("am" = before noon, "pm" = noon or later) today and who haven't run their
 *  speed test yet. Two once-daily crons (Hobby-plan friendly) cover am/pm. */
export async function sendShiftStartSpeedReminders(date: string, slot: "am" | "pm", laDow: number): Promise<number> {
  if (laDow === 0 || laDow === 6) return 0; // no weekends

  const kpi = await db.kpi.findFirst({ where: { roleKey: "internet" } });
  if (!kpi) return 0;

  const [reps, entries] = await Promise.all([
    getActiveReps(),
    db.entry.findMany({ where: { kpiId: kpi.id, date }, select: { userId: true } }),
  ]);
  const tested = new Set(entries.map((e) => e.userId));

  let sent = 0;
  for (const rep of reps) {
    if (!tracksSpeedTest(rep)) continue;
    const cfg = SHIFT_START_HOURS.find((s) => rep.name.toLowerCase().includes(s.match));
    const start = cfg?.startHour(laDow);
    if (start == null) continue; // not scheduled / off today
    if ((slot === "am") !== (start < 12)) continue; // not this slot's shift start
    if (tested.has(rep.id) || !rep.email) continue;
    const html = alertEmailHtml("📡 Run your internet speed test", [
      `Hi ${rep.name.split(" ")[0]} — quick start-of-shift task.`,
      "Open the War Room and run your internet speed test. It records to your KPIs automatically and takes about 10 seconds.",
      "Goal: 50+ Mbps for a smooth dialer, calls, and CRM. If you're below, restart your router and re-test before you start dialing.",
    ]);
    if (await sendEmailTo([rep.email], "📡 Run your internet speed test", html)) sent++;
  }
  return sent;
}

/** Post-lunch re-check nudge (Mon–Thu, ~1:30pm PT cron): the morning crew works
 *  through the 12–1 lunch, so anyone without a speed test since 12:30 PM gets a
 *  "back from lunch — re-test" email. Marie starts at noon Mon–Thu, so her
 *  start-of-shift test already covers the afternoon (no double nag). Friday has
 *  no lunch break (team releases at 2pm) — no afternoon check that day. */
export async function sendPostLunchSpeedReminders(date: string, laDow: number): Promise<number> {
  if (!afternoonCheckRequired(laDow)) return 0;

  const kpi = await db.kpi.findFirst({ where: { roleKey: "internet" } });
  if (!kpi) return 0;

  const settings = await getSettings();
  const [reps, logs] = await Promise.all([
    getActiveReps(),
    db.resource.findMany({ where: { category: SPEED_CHECKS_CATEGORY, title: { endsWith: `|${date}` } } }),
  ]);
  const checksByUser = new Map(logs.map((l) => [l.title.split("|")[0], parseSpeedChecks(l.description)]));

  let sent = 0;
  for (const rep of reps) {
    if (!tracksSpeedTest(rep) || !rep.email) continue;
    // Known schedules: respect off-days and skip afternoon-start shifts.
    // Reps without a schedule entry are assumed on the standard morning shift.
    const cfg = SHIFT_START_HOURS.find((s) => rep.name.toLowerCase().includes(s.match));
    const start = cfg ? cfg.startHour(laDow) : 8;
    if (start == null || start >= 12) continue;
    if (hasAfternoonCheck(checksByUser.get(rep.id) ?? [], settings.orgTimezone)) continue;
    const html = alertEmailHtml("🍽 Back from lunch — run your speed check", [
      `Hi ${rep.name.split(" ")[0]} — welcome back from lunch.`,
      "Run your internet speed test again on the Enter KPIs screen. Connections drift during the day, so a second check after lunch (~1:00 PM) is part of the routine — it takes about 10 seconds and logs the time automatically.",
      "Goal: 50+ Mbps. If you're below, restart your router and re-test before you get back on the dialer.",
    ]);
    if (await sendEmailTo([rep.email], "🍽 Post-lunch internet speed check", html)) sent++;
  }
  return sent;
}

/** EOD check: any alerts still open (un-justified) today → remind Marie + Jon to
 *  justify & resolve them before wrapping up. Marie should have these done by 7pm. */
export async function sendAlertJustificationReminder(date: string): Promise<boolean> {
  const open = await db.alert.findMany({
    where: { status: "open", date },
    include: { kpi: true, user: true },
    orderBy: { createdAt: "asc" },
  });
  if (open.length === 0) return false;

  const managers = await db.user.findMany({ where: { active: true, role: { in: ["manager", "admin"] } }, select: { email: true } });
  const to = managers.map((m) => m.email).filter(Boolean);
  if (to.length === 0) return false;

  const html = alertEmailHtml(`Alerts still need justification — ${date}`, [
    `${open.length} alert${open.length === 1 ? "" : "s"} still need a justification before end of day (target 7pm):`,
    ...open.slice(0, 25).map((a) => `• ${a.user?.name ?? "Team"} — ${a.kpi.emoji} ${a.message}`),
    "Open Alerts → Justify & Resolve each one so the day is fully closed out.",
  ]);
  return sendEmailTo(to, `📝 ${open.length} alert${open.length === 1 ? "" : "s"} to justify before 7pm (${date})`, html);
}

// --- Daily digest ------------------------------------------------------------

/** Send a single Chat + email digest of all open alerts for the date.
 *  Money (hard) flags include a gap + training plan; activity/missing are listed. */
export async function sendDailyDigest(date: string, opts?: { chat?: boolean; email?: boolean }): Promise<boolean> {
  const sendChat = opts?.chat ?? true;
  const sendEmailFlag = opts?.email ?? true;
  const [open, resolvedAll] = await Promise.all([
    db.alert.findMany({ where: { status: "open", date }, orderBy: [{ severity: "asc" }], include: { kpi: true, user: true } }),
    db.alert.findMany({ where: { status: "resolved", date }, include: { kpi: true, user: true } }),
  ]);
  // Resolved alerts with a written justification (what Marie entered at EOD).
  const justified = resolvedAll.filter((a) => a.resolutionNote || a.correctiveAction);
  if (open.length === 0 && justified.length === 0) return false;

  const cfg = await getChannelConfig();
  const hard = open.filter((a) => a.severity === "hard");
  const soft = open.filter((a) => a.severity === "soft");

  // Coaching blocks for the money misses (skip missing-entry rows: actual 0 & no real gap value yet).
  const hardBlocks = hard.map((a) => {
    const g = dailyGap(a.kpi.goalKind, a.actual, a.expected);
    const gap = g ?? { short: Math.max(0, a.expected - a.actual), goal: a.expected, value: a.actual };
    return {
      who: a.user?.name ?? null,
      name: a.kpi.name,
      coaching: buildCoaching({ kpiKey: a.kpi.key, kpiName: a.kpi.name, unit: a.kpi.unit as Unit, gap, who: a.user?.name ?? null }),
    };
  });

  // ---- Google Chat ----
  const moneySection = hardBlocks
    .map((b) => {
      const who = b.who ? `*${b.who}* · ` : "";
      return `🔴 ${who}${b.name}\n   ⚠️ ${b.coaching.headline}\n   🔍 ${b.coaching.diagnose}\n   ✅ ${b.coaching.plan.map((p) => p).join("  •  ")}`;
    })
    .join("\n\n");
  const softSection = soft.map((a) => `🔵 ${a.message}`).join("\n");
  const justifiedChat = justified
    .map((a) => {
      const who = a.user?.name ? `*${a.user.name}* · ` : "";
      const note = a.resolutionNote || a.correctiveAction || "";
      return `✅ ${who}${a.kpi.emoji} ${a.kpi.name}\n   _${a.resolutionCategory ?? "resolved"}:_ ${note}${a.resolvedBy ? `  — ${a.resolvedBy}` : ""}`;
    })
    .join("\n\n");
  // Jon 2026-10-08: the KPI room gets ONE compact end-of-day scoreboard —
  // one line per person, numbers only. Coaching walls live in the email.
  void moneySection; void softSection; void justifiedChat; // email still uses the rich blocks
  const fmtNum = (u: string, n: number) => (u === "duration" ? `${Math.floor(n / 3600)}:${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}` : String(Math.round(n)));
  const byWho = new Map<string, string[]>();
  for (const a of open) {
    const who = a.user?.name?.split(" ")[0] ?? "Team";
    const arr = byWho.get(who) ?? [];
    arr.push(`${a.kpi.emoji ?? ""}${a.kpi.name} ${fmtNum(a.kpi.unit, a.actual)}/${fmtNum(a.kpi.unit, a.expected)}`);
    byWho.set(who, arr);
  }
  const chatText =
    `📊 *EOD KPIs — ${date}*\n` +
    [...byWho.entries()].map(([who, misses]) => `• *${who}*: behind on ${misses.join(" · ")}`).join("\n") +
    (justified.length ? `\n✅ ${justified.length} miss${justified.length === 1 ? "" : "es"} justified with reasons` : "") +
    `\n📈 Full picture: ${APP_URL.replace(/^https?:\/\//, "")}/report`;

  // Only post to Google Chat when the CRUCIAL (money / hard) alert set actually CHANGED
  // vs the previous weekday — otherwise the same digest spams the channel every day. If a
  // rep has been behind on the same money KPI all week with no change, we stay quiet. Email
  // still goes daily. (New miss appears → posts; everything clears → posts once; unchanged → silent.)
  const alertSig = (rows: { userId: string | null; kpiId: string }[]) =>
    rows.map((r) => `${r.userId ?? ""}:${r.kpiId}`).sort().join("|");
  const prevWeekday = (d: string): string => {
    const [y, m, dd] = d.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, dd));
    const back = dt.getUTCDay() === 1 ? 3 : dt.getUTCDay() === 0 ? 2 : 1; // Mon→Fri, Sun→Fri, else prior day
    dt.setUTCDate(dt.getUTCDate() - back);
    return dt.toISOString().slice(0, 10);
  };
  const todayHardSig = alertSig(hard);
  const priorHardSig = alertSig(
    await db.alert.findMany({ where: { status: "open", severity: "hard", date: prevWeekday(date) }, select: { userId: true, kpiId: true } }),
  );
  const crucialChanged = todayHardSig !== priorHardSig;
  // Jon 2026-10-09: the daily 6pm ?kpipost=1 cron owns the KPI-room image —
  // the digest no longer double-posts there (two photos = noise). Email only.
  const chatOk = false;
  void crucialChanged; void chatText; void sendChat;

  // ---- Email (rich coaching cards for money, plain list for the rest) ----
  const emailHtml =
    coachingEmailHtml(
      hardBlocks.map((b) => ({
        alert: { userName: b.who, kpiName: b.name } as NewAlert,
        coaching: b.coaching,
      })),
    ) +
    (soft.length
      ? alertEmailHtml(`Activity / missing: ${date}`, soft.map((a) => a.message))
      : "") +
    (justified.length
      ? alertEmailHtml(
          `✅ Justifications logged: ${date}`,
          justified.map((a) => `${a.user?.name ?? "Team"} — ${a.kpi.name}: ${(a.resolutionNote || a.correctiveAction || "").trim()}${a.resolvedBy ? ` (— ${a.resolvedBy})` : ""}`),
        )
      : "");
  const emailOk = sendEmailFlag
    ? await sendEmail(
        `📊 KPI Digest (${date}): ${open.length} open · ${justified.length} justified`,
        emailHtml,
        cfg,
      )
    : false;
  return chatOk || emailOk;
}

// --- Deal aging alerts -------------------------------------------------------

/** Post a digest of dispo deals sitting too long / nearing expiration. */
export async function sendDealAgingAlerts(today: string, opts?: { chat?: boolean }): Promise<boolean> {
  const sendChat = opts?.chat ?? true;
  const deals = await db.deal.findMany({ where: { active: true } });
  const flagged = dealsNeedingAttention(deals, today);
  if (flagged.length === 0) return false;

  const cfg = await getChannelConfig();

  const chatLines = flagged.map((x) => {
    const icon = x.aging.level === "stale" ? "🔴" : x.aging.level === "reduce" ? "🟠" : "🟡";
    const who = x.deal.assignedTo ? ` (${x.deal.assignedTo})` : "";
    return `${icon} *${x.deal.address}*${who}\n   ${x.aging.recommendation}${x.deal.nextSteps ? `\n   _Next:_ ${x.deal.nextSteps}` : ""}`;
  });
  const chatText = `🏠 *Dispo Deal Watch*: ${flagged.length} deal${flagged.length === 1 ? "" : "s"} need attention:\n\n` + chatLines.join("\n\n");
  const chatOk = sendChat ? await sendGoogleChat(chatText, cfg) : false;

  const cards = flagged
    .map((x) => {
      const tone = x.aging.level === "stale" ? "#b91c1c" : x.aging.level === "reduce" ? "#b45309" : "#0369a1";
      return `<div style="margin:0 0 12px;padding:12px 14px;background:#fafafa;border-left:4px solid ${tone};border-radius:8px;">
        <div style="font-weight:700;color:#0b1f3a;">${escapeHtmlLocal(x.deal.address)}${x.deal.assignedTo ? ` · ${escapeHtmlLocal(x.deal.assignedTo)}` : ""}</div>
        <div style="color:${tone};font-weight:600;margin:4px 0;">${escapeHtmlLocal(x.aging.recommendation)}</div>
        ${x.deal.nextSteps ? `<div style="color:#475569;"><strong>Next steps:</strong> ${escapeHtmlLocal(x.deal.nextSteps)}</div>` : ""}
      </div>`;
    })
    .join("");
  const html = `<div style="font-family:system-ui,Arial,sans-serif;max-width:600px;margin:0 auto;">
    <h2 style="color:#0b1f3a;">🏠 Dispo Deal Watch</h2>
    <p style="color:#64748b;">Deals on market too long or nearing expiration. Act to keep them moving.</p>
    ${cards}
  </div>`;
  const emailOk = await sendEmail(`🏠 Dispo Deal Watch: ${flagged.length} need attention`, html, cfg);
  return chatOk || emailOk;
}

// --- Orchestrator (called by the cron route) ---------------------------------

/** Current weekday short-name in the org timezone, e.g. "Mon". */
function weekdayName(tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date());
}

/** True on Saturday/Sunday in the org timezone (team works Mon–Fri only). */
function isWeekend(tz: string): boolean {
  const day = weekdayName(tz);
  return day === "Sat" || day === "Sun";
}

/** True if today (org tz) is the given weekday short-name. */
function isWeekday(tz: string, name: string): boolean {
  return weekdayName(tz) === name;
}

function pastCutoff(cutoff: string, tz: string): boolean {
  const now = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date()); // "HH:MM"
  return now >= cutoff;
}

export interface ScheduledResult {
  date: string;
  newAlerts: number;
  missing: number;
  digestSent: boolean;
  dealAlertsSent: boolean;
  weeklySent: boolean;
  dailyReviewSent: boolean;
  missingKpiEmailSent: boolean;
  justifyReminderSent: boolean;
}

/**
 * Full scheduled pass: re-evaluate today, flag missing entries (after the
 * workday cutoff), dispatch any new hard alerts, then send the daily digest.
 */
export async function runScheduledChecks(opts?: {
  date?: string;
  force?: boolean;
  weekly?: boolean; // force-send the weekly team email regardless of weekday
  review?: boolean; // force-send the daily end-of-day team review
}): Promise<ScheduledResult> {
  const settings = await getSettings();
  const tz = settings.orgTimezone;
  const date = opts?.date ?? todayStr(tz);

  // Friday is a short day — the whole team releases at 2pm, so EOD (team review,
  // missing-KPI email, missing-entry flags) runs after 14:00 on Fridays instead
  // of the normal end-of-day cutoff. Mon–Thu use the standard cutoff.
  const cutoff = isWeekday(tz, "Fri") ? "14:00" : settings.workdayCutoff;
  // Past the end-of-day cutoff = the evening/EOD run. Google Chat gets the digest
  // ONLY then (once a day, ~6:30pm); the morning run stays email-only.
  const postCutoff = opts?.force || pastCutoff(cutoff, tz);

  // Re-evaluate today's entries and record alerts in-app.
  const created = await evaluateAndRecordAlerts(date);

  // Missing-entry flags only after the workday cutoff — so the morning (8:30am
  // pre-shift) digest doesn't nag about a day that just started, but the
  // evening (6:30pm post-shift) one catches anyone who didn't log by 6pm.
  // Weekends are off — skip missing-entry nags (and the digest below) unless forced.
  const weekdayOrForce = opts?.force || !isWeekend(tz);
  let missing: NewAlert[] = [];
  if (weekdayOrForce && (opts?.force || pastCutoff(cutoff, tz))) {
    missing = await generateMissingEntryAlerts(date);
    // 🪜 Funnel suppression again after missing-entry flags, so a downstream "hasn't logged Contracts
    // Sent" is also cleared when the upstream calling miss already explains it (Jon 2026-11-30).
    if (missing.length) {
      const sup = await suppressDownstreamByFunnel(date);
      missing = missing.filter((a) => !(a.userId && sup.has(`${a.kpiId}|${a.userId}`)));
    }
  }

  // KPI digest to the team's Google Chat — WEEKLY now (Monday evening only), not daily.
  // Daily miss-pings (both the real-time "behind target right now" ones and a nightly
  // digest) had become nagging noise — it read like the team never hits its numbers.
  // Awareness is now: in-app Alerts (live, no push) + the single end-of-day "Daily
  // Results" email + this once-a-week team Chat pulse. The digest EMAIL stays retired.
  const isMonday = isWeekday(tz, "Mon");
  const digestSent = opts?.force || (isMonday && postCutoff) ? await sendDailyDigest(date, { chat: true, email: false }) : false;
  // Weekly team KPI email — Monday morning only (or any forced run with ?weekly=1).
  const isMondayMorning = isWeekday(tz, "Mon") && !pastCutoff("12:00", tz);
  // Dispo Deal Watch — WEEKLY now (Monday morning only), per Jon. Was daily; too noisy.
  const dealAlertsSent = (opts?.force || isMondayMorning) ? await sendDealAgingAlerts(date, { chat: true }) : false;
  const weeklySent =
    opts?.weekly || isMondayMorning ? await sendWeeklyTeamEmail(date) : false;
  // Record last week's top-performer wins for the gamified leaderboard (Mondays).
  if (opts?.weekly || isMondayMorning) await recordWeeklyAwards(date).catch(() => {});
  // Weekly EOS pulse to managers — off-track Rocks, To-Dos, open-issue counts.
  if (opts?.weekly || isMondayMorning) await sendEosPulse(date).catch(() => {});

  // THE single end-of-day email — "Daily Results": did we hit the numbers, why the
  // misses happened (justifications), and the day's end results (deals). Runs once on
  // the post-cutoff (~6:30pm; Fri 2pm) weekday run. Force with ?review=1. This replaces
  // the separate justification-reminder and missing-KPI emails (now folded in here), so
  // Jon gets ONE awareness email a day instead of a stream he'd learn to ignore.
  const dailyReviewSent =
    opts?.review || (weekdayOrForce && postCutoff)
      ? await sendDailyTeamReview(date)
      : false;

  return { date, newAlerts: created.length, missing: missing.length, digestSent, dealAlertsSent, weeklySent, dailyReviewSent, missingKpiEmailSent: false, justifyReminderSent: false };
}
