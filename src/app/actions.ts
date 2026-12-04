"use server";

import { revalidatePath } from "next/cache";
import { APP_URL } from "@/lib/site";
import { redirect } from "next/navigation";
import { randomUUID } from "crypto";
import { db } from "@/lib/db";
import { fromInput, type Unit } from "@/lib/format";
import { evaluateAndRecordAlerts } from "@/lib/alerts";
import { buildPipDraft } from "@/lib/pip";
import { getChannelConfig, sendEmail, sendEmailTo, alertEmailHtml, sendTeamChat, sendTimecardChat, sendCallAuditChat, postChatWebhook } from "@/lib/notify";
import { createClient } from "@/lib/supabase/server";
import { getCurrentUser, isManager, isAdmin, isOwner, isCSuitePerson, canCurateSoftware, canAccessMarketing, canAccessPayroll, canTrackTime } from "@/lib/auth";
import { isExcusedReason } from "@/lib/alert-resolution";
import type { DealLand } from "@/lib/deal-land";
import type { BuyerLand } from "@/lib/buyer-land";
import type { UwRec } from "@/lib/underwrite-history";
import { CLOSING_ACTUALS_CAT, type ClosingActual } from "@/lib/closing-actuals";
import { NAV_ORDER_CAT, parseNavOrder, moveInList, type NavOrder } from "@/lib/nav-order";
import { NAV_GROUPS, defaultNewRepNavHidden } from "@/lib/navItems";
import { scoreTranscript } from "@/lib/score";
import { reportWeek, kpiPace, saveReport } from "@/lib/stoplight";
import { callTypeLabel } from "@/lib/call-types";
import { getSettings } from "@/lib/data";
import { DECK_SECTION_KEYS, resolveOrder, DECK_LAYOUT_CAT } from "@/lib/deck-sections";
import { rollupResearchKpis, orgToday } from "@/lib/research-kpis";
import { migrateScoreById } from "@/lib/recording-migrate";
import { zonedTime } from "@/lib/shift";
import { writeDay as crmWriteDay, writeOpps as crmWriteOpps, writeActivity as crmWriteActivity } from "@/lib/crm-sync";
import { SPEED_CHECKS_CATEGORY, speedChecksTitle, parseSpeedChecks } from "@/lib/speed-checks";
import { updateBuyer, archiveBuyer, restoreBuyer, logTouch } from "@/lib/buyers/write";
import { after } from "next/server";

/** Pull today's CRM numbers (calls + offers/contracts) on demand so the scorecard
 *  is live right now. Managers only. */
/** Owner sends themselves a test email to confirm Resend is wired correctly. */
export async function sendTestEmail() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const ok = await sendEmailTo([me!.email], "✅ War Room — Resend test", "<p>If you're reading this, your email alerts (Resend) are working. 🎉</p><p>— The War Room</p>");
  redirect(`/system-check?email=${ok ? "ok" : "fail"}`);
}

export async function refreshCrmToday() {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const settings = await getSettings();
  const tz = settings.orgTimezone;
  const today = todayStr(tz);
  const calls = await crmWriteDay(today, tz);
  const opps = await crmWriteOpps(today, tz);
  await crmWriteActivity(today, calls.wrote, opps);
  revalidatePath("/report");
  revalidatePath("/dashboard");
  // No redirect — refresh in place so it works from either page.
}
import { todayStr } from "@/lib/date";
import { quarterOf, quarterEnd } from "@/lib/eos";
import { encryptSecret, vaultConfigured } from "@/lib/crypto";
import { adminConfigured, createAdminClient, findAuthUserByEmail } from "@/lib/supabase/admin";
import { createTimeOffEvent, deleteTimeOffEvent } from "@/lib/gcal";

// --- Email + password auth management ---------------------------------------

/** Owner sets/creates a team member's password (no email needed). Admin only. */
export async function setTeamPassword(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  if (!adminConfigured()) redirect("/admin?pwerr=nokey#access");
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  if (!email || password.length < 8) redirect("/admin?pwerr=short#access");
  const admin = createAdminClient();
  const authId = await findAuthUserByEmail(email);
  const res = authId
    ? await admin.auth.admin.updateUserById(authId, { password, email_confirm: true })
    : await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (res.error) redirect("/admin?pwerr=1#access");
  revalidatePath("/admin");
  redirect(`/admin?pwok=${encodeURIComponent(email)}#access`);
}

/** Owner: create a brand-new login (User row + Supabase password) in one step. */
export async function createTeamLogin(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  if (!adminConfigured()) redirect("/admin?pwerr=nokey#access");
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const role = ["rep", "manager", "admin"].includes(String(formData.get("role"))) ? String(formData.get("role")) : "rep";
  const password = String(formData.get("password") ?? "");
  if (!name || !email) redirect("/admin?pwerr=1#access");
  if (password.length < 8) redirect("/admin?pwerr=short#access");
  // Create or update the app User row so they're recognized after sign-in.
  await db.user.upsert({ where: { email }, update: { name, role, active: true }, create: { name, email, role } });
  // Create or update the Supabase auth user with the password.
  const admin = createAdminClient();
  const authId = await findAuthUserByEmail(email);
  const res = authId
    ? await admin.auth.admin.updateUserById(authId, { password, email_confirm: true })
    : await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (res.error) redirect("/admin?pwerr=1#access");
  revalidatePath("/admin");
  redirect(`/admin?pwok=${encodeURIComponent(email)}#access`);
}

/** Any signed-in user sets their own password (uses their session). */
export async function setMyPassword(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const password = String(formData.get("password") ?? "");
  const to = String(formData.get("to") ?? "/account") === "/admin" ? "/admin" : "/account";
  const anchor = to === "/admin" ? "#access" : "";
  if (password.length < 8) redirect(`${to}?pwerr=short${anchor}`);
  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({ password });
  if (error) redirect(`${to}?pwerr=1${anchor}`);
  redirect(`${to}?pwok=you${anchor}`);
}

/** Admin: set a person's editable access toggles (C-Suite, pay, marketing). */
export async function saveUserAccess(formData: FormData) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return;
  const userId = String(formData.get("userId") ?? "");
  if (!userId) return;
  // Per-section menu access: anything offered but not checked becomes hidden for them.
  let navHidden = "";
  const shown = new Set(formData.getAll("navShow").map(String));
  try {
    const available: string[] = JSON.parse(String(formData.get("navAvailable") ?? "[]")) || [];
    navHidden = JSON.stringify(available.filter((h) => !shown.has(h)));
  } catch { navHidden = ""; }
  // Markets & Buyers: granted by the toggle OR by checking any marketing-gated
  // section (Vetted Buyers / Buyer Research / Lead Sourcing) — so ticking the
  // sections just works, no separate toggle hunt (Jon's Michelle report).
  const marketingHrefs = new Set(NAV_GROUPS.flatMap((g) => g.items.filter((i) => i.gate === "marketing").map((i) => i.href)));
  const accessMarketing = formData.get("accessMarketing") === "on" || [...shown].some((h) => marketingHrefs.has(h));
  await db.user.update({
    where: { id: userId },
    data: {
      // C-Suite & pay access are no longer toggle-driven — they're hard-limited to
      // Jon/Enrico/Viktoriia by name in auth.ts, so we leave those stored flags untouched.
      accessMarketing,
      navHidden,
      // Configuring a rep's real access takes them OFF the onboarding lock —
      // otherwise onboarding forces ONBOARDING_NAV and silently ignores the
      // grant (Jon 2026-10-19: "I give access + save but they still can't see it").
      onboarding: false,
    },
  });
  revalidatePath("/admin/access-preview");
  redirect(`/admin/access-preview?as=${userId}&saved=1`);
}

/** One-click department access preset (Jon 2026-10-19: "choose by department — give
 *  Kyle & Nick everything in Acquisitions"). Grants that department's nav group +
 *  the universal sections, hides the rest. Dispositions also gets Markets & Buyers. */
// Department access presets (Jon 2026-11-10 — tightened by department):
//  • Acquisitions = ONLY their own work. NO Dispositions, NO Marketing/Buyers, NO Business Heartbeat
//    (Compliance/Phone/Email/Comms), NO C-Suite, NO EOS leadership. Keeps Conversations (reps now
//    read threads; texting is gated separately by comms caps).
//  • Dispositions = trusted → their own pages + ALL of Acquisitions + Marketing/Buyers; still NO
//    Business Heartbeat / C-Suite.
//  • master = trusted/all-access (nothing hidden). C-Suite & pay stays NAME-locked regardless.
const DEPT_ACCESS_GROUPS: Record<string, string[]> = {
  acquisitions: ["Team Overview", "Acquisitions", "Performance", "Coaching", "Requests & Support", "Settings"],
  dispositions: ["Team Overview", "Acquisitions", "Dispositions", "Marketing", "Performance", "Coaching", "Requests & Support", "Settings"],
};
export async function applyDeptAccessAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const dept = String(formData.get("dept") ?? "");
  if (!userId) return;
  if (dept === "master") {
    // 👑 Trusted / all-access — nothing hidden. C-Suite & pay pages are still hard name-locked to
    // Jon/Enrico/Viktoriia, so this can never leak financials to a non-C-suite person.
    await db.user.update({ where: { id: userId }, data: { navHidden: "[]", accessMarketing: true, onboarding: false } });
    revalidatePath("/admin/access-preview");
    redirect(`/admin/access-preview?as=${userId}&saved=master`);
  }
  const groups = DEPT_ACCESS_GROUPS[dept];
  if (!groups) return;
  const allow = new Set(NAV_GROUPS.filter((g) => groups.includes(g.group)).flatMap((g) => g.items.map((i) => i.href)));
  const allHrefs = NAV_GROUPS.flatMap((g) => g.items.map((i) => i.href));
  const navHidden = JSON.stringify(allHrefs.filter((h) => !allow.has(h)));
  const accessMarketing = dept === "dispositions";
  // Clear the onboarding lock so the granted pages actually show (ONBOARDING_NAV would override).
  await db.user.update({ where: { id: userId }, data: { navHidden, accessMarketing, onboarding: false } });
  revalidatePath("/admin/access-preview");
  redirect(`/admin/access-preview?as=${userId}&saved=${dept}`);
}

/** Owner-only: set who receives the nightly backup email (comma-separated).
 *  Stored in a Resource, independent of login emails. Empty = all active admins. */
export async function saveBackupRecipients(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const { writeBackupRecipients } = await import("@/lib/backup");
  await writeBackupRecipients(String(formData.get("emails") ?? ""));
  revalidatePath("/admin");
}

/** Save (or clear) the rep's own Gemini API key for call transcription (BYOK), so
 *  their uploads run on their quota instead of the shared key. */
export async function saveGeminiKey(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const key = String(formData.get("geminiKey") ?? "").trim().slice(0, 200);
  await db.user.update({ where: { id: me.id }, data: { geminiKey: key } });
  redirect("/account?gemini=" + (key ? "saved" : "cleared"));
}

/** Sign the current user out and return to the login screen. */
export async function signOut() {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/login");
}

/**
 * Save a day's entries. Form fields are named `v|<kpiId>|<userId>` where an
 * empty userId means a team-scope KPI. Duration inputs arrive in minutes.
 */
/** Find the entry for (kpi, user, date) — and if the team-scope race (autosave vs
 *  Save day; null userId isn't covered by the unique index) left duplicates, keep the
 *  newest and remove the extras so month totals stop double-counting. */
async function findEntryCollapsed(kpiId: string, userId: string | null, date: string) {
  const rows = await db.entry.findMany({ where: { kpiId, userId, date }, orderBy: { enteredAt: "desc" } });
  if (rows.length > 1) await db.entry.deleteMany({ where: { id: { in: rows.slice(1).map((r) => r.id) } } }).catch(() => {});
  return rows[0] ?? null;
}

export async function saveDay(formData: FormData) {
  const date = String(formData.get("date") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error("Invalid date");
  }
  // Who's saving comes from the session, not the form (2026-10-15): a rep can
  // only write their own card (or team-scope rows); managers can write anyone's.
  // Mirrors the /entry page gate (canEditOthers = isManager).
  const me = await getCurrentUser();
  if (!me) return;
  const enteredBy = me.name || String(formData.get("enteredBy") ?? "");
  const canWriteFor = (userId: string | null) => isManager(me) || userId === null || userId === me.id;

  const kpis = await db.kpi.findMany({ where: { active: true } });
  const unitById = new Map(kpis.map((k) => [k.id, k.unit as Unit]));
  const keyById = new Map(kpis.map((k) => [k.id, k.key]));
  const SIGNED_KEYS = new Set(["acq_signed_assignment", "acq_signed_novation", "acq_signed_listing", "acq_signed_creative"]);
  const wins: { key: string; n: number; userId: string | null }[] = []; // newly-signed contracts to celebrate

  const touchedKpiIds = new Set<string>();

  for (const [name, raw] of formData.entries()) {
    if (!name.startsWith("v|")) continue;
    const [, kpiId, userIdRaw] = name.split("|");
    const unit = unitById.get(kpiId);
    if (!unit) continue;
    const userId = userIdRaw ? userIdRaw : null;
    if (!canWriteFor(userId)) continue;
    const value = fromInput(unit, String(raw));

    const existing = await findEntryCollapsed(kpiId, userId, date);
    if (value === null) {
      // Blank clears an existing entry.
      if (existing) await db.entry.delete({ where: { id: existing.id } });
      continue;
    }
    if (existing) {
      await db.entry.update({
        where: { id: existing.id },
        data: { value, enteredBy, enteredAt: new Date() },
      });
    } else {
      await db.entry.create({
        data: { kpiId, userId, date, value, enteredBy },
      });
    }
    touchedKpiIds.add(kpiId);
    // A signed-contract count that went UP = a fresh win worth celebrating.
    const k = keyById.get(kpiId);
    if (k && SIGNED_KEYS.has(k) && value > (existing?.value ?? 0)) wins.push({ key: k, n: value - (existing?.value ?? 0), userId });
  }

  // 🎉 Positive ping: celebrate newly-signed contracts in the team Google Chat.
  for (const w of wins) {
    const u = w.userId ? await db.user.findUnique({ where: { id: w.userId }, select: { name: true } }) : null;
    const who = u?.name?.split(" ")[0] ?? "The team";
    const type = w.key.replace("acq_signed_", "");
    await sendTeamChat(`🎉 *Contract signed!* ${who} just locked up ${w.n > 1 ? `${w.n} ${type} contracts` : `a ${type} contract`} — let's go! 🔥`).catch(() => {});
  }

  // Record alerts in-app immediately (dashboard + Alerts inbox stay truthful),
  // but DON'T fire a Google Chat / email ping on every save. The real-time
  // "behind target right now" pings were daily noise — especially mid-day on a
  // KPI the team is chronically behind on. Awareness now comes from ONE place:
  // the end-of-day "Daily Results" email (met/missed + why + results). No nag.
  await evaluateAndRecordAlerts(date, [...touchedKpiIds]);

  revalidateKpiViews();
  revalidatePath("/alerts");
}

/** Every route whose numbers derive from KPI entries — so a save/import shows up
 *  everywhere (incl. the Monday meeting deck, KPI reports, and wall display) without
 *  needing a hard reload to bust Next's router cache. */
function revalidateKpiViews() {
  for (const p of ["/dashboard", "/entry", "/monthly", "/report", "/meeting", "/leadership", "/tv"]) revalidatePath(p);
}

/** Auto-save ONE KPI value as the user types (no click needed). Persists to the DB so the
 *  number survives leaving the screen — but skips the wins-chat + alert dispatch, which only
 *  fire on the explicit "Save day" finalize so they don't spam on every keystroke. */
export async function autoSaveEntry(formData: FormData) {
  const date = String(formData.get("date") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const kpiId = String(formData.get("kpiId") ?? "");
  const userId = String(formData.get("userId") ?? "") || null;
  if (!kpiId) return;
  // Same ownership rule as saveDay: session decides who you can write for.
  const me = await getCurrentUser();
  if (!me) return;
  if (!(isManager(me) || userId === null || userId === me.id)) return;
  const enteredBy = me.name || String(formData.get("enteredBy") ?? "");
  const kpi = await db.kpi.findUnique({ where: { id: kpiId }, select: { unit: true } });
  if (!kpi) return;
  const value = fromInput(kpi.unit as Unit, String(formData.get("value") ?? ""));
  const noteRaw = formData.get("note");
  const note = noteRaw == null ? undefined : String(noteRaw).trim().slice(0, 200);
  const existing = await findEntryCollapsed(kpiId, userId, date);
  if (value === null) {
    if (existing) await db.entry.delete({ where: { id: existing.id } }); // blank clears it
  } else if (existing) {
    await db.entry.update({ where: { id: existing.id }, data: { value, enteredBy, enteredAt: new Date(), ...(note !== undefined ? { note } : {}) } });
  } else {
    await db.entry.create({ data: { kpiId, userId, date, value, enteredBy, ...(note !== undefined ? { note } : {}) } });
  }
  revalidateKpiViews();
}

/** Owner/manager bulk lead import — records a TEAM lead KPI (e.g. PPL Leads) for any date
 *  without opening a rep's card. For batches we uploaded ourselves instead of buying through
 *  the provider (e.g. "we uploaded 215 PPL leads on Jul 10"). Writes the same team Entry the
 *  Lead-sources card would, so dashboards/reports/monthly rollups all pick it up. */
export async function importTeamLeads(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const date = String(formData.get("date") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) redirect("/entry?err=Pick+a+valid+date");
  const kpiKey = String(formData.get("kpiKey") ?? "ppl_leads");
  const mode = String(formData.get("mode") ?? "set"); // "set" (replace) | "add" (to existing)
  const count = Number(String(formData.get("count") ?? "").trim());
  if (!Number.isFinite(count) || count < 0) redirect("/entry?err=Enter+a+valid+number");
  const kpi = await db.kpi.findFirst({ where: { key: kpiKey, scope: "team" }, select: { id: true, name: true } });
  if (!kpi) redirect("/entry?err=Unknown+lead+type");
  const existing = await db.entry.findFirst({ where: { kpiId: kpi.id, userId: null, date } });
  const newValue = mode === "add" && existing ? existing.value + count : count;
  const enteredBy = `${me?.name ?? "import"} · bulk import`;
  if (existing) {
    await db.entry.update({ where: { id: existing.id }, data: { value: newValue, enteredBy, enteredAt: new Date() } });
  } else {
    await db.entry.create({ data: { kpiId: kpi.id, userId: null, date, value: newValue, enteredBy } });
  }
  revalidateKpiViews();
  redirect(`/entry?saved=${encodeURIComponent(`${kpi.name} = ${newValue} on ${date}`)}`);
}

function revalidateAlerts() {
  revalidatePath("/alerts");
  revalidatePath("/dashboard");
  revalidatePath("/entry");
}

/** Lightweight status flips: acknowledge, reopen. (Resolve has its own action.) */
export async function setAlertStatus(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!id || !["open", "ack", "resolved"].includes(status)) return;
  // Reopening clears any prior resolution so it's a clean slate again.
  const data =
    status === "open"
      ? { status, resolvedBy: null, resolvedAt: null, resolutionCategory: null, excused: false }
      : { status };
  await db.alert.update({ where: { id }, data });
  revalidateAlerts();
}

/**
 * Resolve an alert WITH accountability: a reason category, what happened, and a
 * corrective action (pre-filled from the gap coaching). Records who/when. An
 * "excused" reason marks it as a legitimate non-miss (kept out of PIP + trends).
 */
export async function resolveAlert(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const resolutionCategory = String(formData.get("resolutionCategory") ?? "").trim() || null;
  const resolutionNote = String(formData.get("resolutionNote") ?? "").trim() || null;
  const correctiveAction = String(formData.get("correctiveAction") ?? "").trim() || null;
  const excused = isExcusedReason(resolutionCategory);
  const me = await getCurrentUser();
  await db.alert.update({
    where: { id },
    data: {
      status: "resolved",
      resolutionCategory,
      resolutionNote,
      correctiveAction,
      excused,
      resolvedBy: me?.name ?? "manager",
      resolvedAt: new Date(),
    },
  });
  revalidateAlerts();
}

/**
 * Bulk-resolve open/ack alerts: either a list of ids, every alert on a given
 * date, or everything older than today. A quick way to keep the inbox useful.
 */
export async function bulkResolveAlerts(formData: FormData) {
  const mode = String(formData.get("mode") ?? "ids");
  const me = await getCurrentUser();
  const base = { status: "resolved" as const, resolvedBy: me?.name ?? "manager", resolvedAt: new Date(), resolutionCategory: "process" };

  if (mode === "ids") {
    const ids = String(formData.get("ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length) await db.alert.updateMany({ where: { id: { in: ids } }, data: base });
  } else if (mode === "date") {
    const date = String(formData.get("date") ?? "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      await db.alert.updateMany({ where: { date, status: { in: ["open", "ack"] } }, data: base });
    }
  } else if (mode === "older") {
    const before = String(formData.get("before") ?? "");
    if (/^\d{4}-\d{2}-\d{2}$/.test(before)) {
      await db.alert.updateMany({ where: { date: { lt: before }, status: { in: ["open", "ack"] } }, data: base });
    }
  }
  revalidateAlerts();
}

/** A rep adds their own context to one of their open alerts (doesn't resolve it). */
export async function addRepReason(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const repReason = String(formData.get("repReason") ?? "").trim();
  if (!id || !repReason) return;
  // keep the 🤖 AI-context line (if the watchdog wrote one) BELOW the human
  // answer — the human's honest words always lead (Jon 2026-10-08)
  const cur = await db.alert.findUnique({ where: { id }, select: { repReason: true } });
  const aiLine = (cur?.repReason ?? "").split("\n").find((l) => l.startsWith("🤖"));
  await db.alert.update({ where: { id }, data: { repReason: aiLine ? `${repReason}\n${aiLine}` : repReason } });
  revalidateAlerts();
}

/**
 * One honest root-cause clears a whole SYSTEMIC streak (Jon 2026-12-04: "shorten
 * this so it's not noise everyday"). When the same KPI is flagged day after day,
 * the rep's /entry screen now shows ONE card per KPI instead of one per day —
 * this writes their reason to EVERY still-unanswered open/ack alert for that
 * (rep, KPI), so the streak stops re-prompting them daily and the flag is handed
 * up to leadership (it stays open/ack for the manager's /kpi-flags view, which
 * already de-dupes to one living flag per person & KPI). Each alert keeps its own
 * 🤖 machine-context line; the human answer always leads.
 */
export async function addRepReasonForKpi(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const kpiId = String(formData.get("kpiId") ?? "");
  const userId = String(formData.get("userId") ?? "");
  const repReason = String(formData.get("repReason") ?? "").trim();
  if (!kpiId || !userId || !repReason) return;
  // Only the rep themselves or a manager may answer a rep's flags.
  if (userId !== me.id && !isManager(me)) return;
  const open = await db.alert.findMany({
    where: { kpiId, userId, status: { in: ["open", "ack"] } },
    select: { id: true, repReason: true },
  });
  for (const a of open) {
    const lines = (a.repReason ?? "").split("\n").filter(Boolean);
    const hasHuman = lines.some((l) => !l.startsWith("🤖"));
    if (hasHuman) continue; // already answered — don't overwrite an earlier honest note
    const aiLine = lines.find((l) => l.startsWith("🤖"));
    await db.alert.update({ where: { id: a.id }, data: { repReason: aiLine ? `${repReason}\n${aiLine}` : repReason } });
  }
  revalidateAlerts();
}

// --- Support tickets ---------------------------------------------------------
// A ticket is inert data: filing one stores text and notifies admins. It NEVER
// triggers a system change. Only an admin moving it past "new" (setTicketStatus,
// which is role-gated below) puts it into the work queue. The team cannot alter
// the app by filing tickets.

/** Anyone signed in can file a ticket about something broken in the tracker. */
export async function submitTicket(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return; // must be signed in
  const rawTitle = String(formData.get("title") ?? "").trim();
  let body = String(formData.get("body") ?? "").trim();
  const area = String(formData.get("area") ?? "").trim();
  const severity = String(formData.get("severity") ?? "normal").trim();
  // Forgiving: if they typed everything into Details and left the summary blank,
  // use the first line of the details as the title. Only bail if BOTH are empty.
  const title = rawTitle || body.split("\n")[0].slice(0, 80);
  if (!title) {
    redirect("/tickets?empty=1");
  }

  // 📎 Optional screenshot (Jon 2026-10-16: "let them upload a screenshot to show
  // the issue"). Store it in Drive (Tickets folder, link-readable) and append the
  // link to the body as a [[screenshot:URL]] marker the ticket card renders.
  const shot = formData.get("screenshot");
  if (shot instanceof File && shot.size > 0 && shot.size <= 15 * 1024 * 1024) {
    try {
      const { gdriveConfigured, ensureSubfolder, uploadToFolder, rootFolderId } = await import("@/lib/gdrive");
      if (gdriveConfigured() && rootFolderId()) {
        const folderId = await ensureSubfolder(rootFolderId(), "Tickets");
        const bytes = new Uint8Array(await shot.arrayBuffer());
        const up = await uploadToFolder(folderId, `ticket ${Date.now()} - ${shot.name}`.slice(0, 120), bytes, shot.type || "image/png", true);
        body = `${body}\n\n[[screenshot:${up.link}]]`.trim();
      }
    } catch { /* screenshot is best-effort — never block the ticket */ }
  }

  const ticket = await db.ticket.create({
    data: { submittedBy: me.name, userId: me.id, title, body, area, severity, status: "new" },
  });
  // instant auto-acknowledgement in the ticket's chat thread (iSpeed-style)
  try {
    const { appendTicketMsg, AUTO_ACK } = await import("@/lib/ticket-chat");
    await appendTicketMsg(ticket.id, { ...AUTO_ACK, at: new Date().toISOString() });
  } catch { /* chat is best-effort */ }

  // Ping the admins so the queue gets watched. Best-effort; never blocks the save.
  try {
    const cfg = await getChannelConfig();
    const settings = await db.settings.findUnique({ where: { id: 1 } });
    const list = (settings?.weeklyEmailRecipients || cfg.emailRecipients.join(","))
      .split(/[,;\s]+/).map((x: string) => x.trim()).filter(Boolean);
    const sevTag = severity === "blocking" ? "🔴 BLOCKING " : "";
    await sendEmail(
      `🎫 ${sevTag}New tracker ticket from ${me.name}: ${title}`,
      `<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;color:#0f172a;">
        <p><strong>${escapeForEmail(me.name)}</strong> reported an issue with the War Room.</p>
        <p><strong>Area:</strong> ${escapeForEmail(area || "—")} &nbsp;·&nbsp; <strong>Severity:</strong> ${escapeForEmail(severity)}</p>
        <p><strong>${escapeForEmail(title)}</strong></p>
        <p style="white-space:pre-line;">${escapeForEmail(body)}</p>
        <hr style="border:none;border-top:1px solid #e2e8f0;margin:14px 0;">
        <p style="font-size:12px;color:#94a3b8;">This is a report only. Nothing changes until you approve it in the Tickets queue.</p>
      </div>`,
      list.length ? { ...cfg, emailRecipients: list } : cfg,
    );
  } catch {
    // notification failure shouldn't lose the ticket
  }

  revalidatePath("/tickets");
  redirect("/tickets?sent=1");
}

/**
 * Triage a ticket: approve, decline, start, or resolve, with an optional note.
 * MANAGER/ADMIN ONLY — this is the approval gate. A rep filing a ticket can never
 * reach this; only an approver moves a ticket out of "new".
 */
export async function setTicketStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return; // hard gate: reps cannot triage
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  const adminNote = String(formData.get("adminNote") ?? "").trim();
  if (!id || !["new", "approved", "in_progress", "resolved", "declined"].includes(status)) return;
  await db.ticket.update({
    where: { id },
    data: { status, ...(adminNote ? { adminNote } : {}) },
  });
  revalidatePath("/tickets");
}

/** Reply inside a ticket's chat thread (iSpeed-style). Owner of the ticket or a manager. */
export async function ticketReplyAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  const text = String(formData.get("text") ?? "").trim().slice(0, 1500);
  if (!id || !text) return;
  const t = await db.ticket.findUnique({ where: { id }, select: { userId: true } });
  if (!t || (t.userId !== me.id && !isManager(me))) return;
  const { appendTicketMsg } = await import("@/lib/ticket-chat");
  await appendTicketMsg(id, { by: me.name, at: new Date().toISOString(), text });
  revalidatePath("/tickets");
}

/** Escalate a ticket for senior review (max 3 times) — pings the admin chat. */
export async function ticketEscalateAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  const reason = String(formData.get("reason") ?? "").trim().slice(0, 300);
  if (!id || !reason) return;
  const t = await db.ticket.findUnique({ where: { id }, select: { userId: true, title: true } });
  if (!t || (t.userId !== me.id && !isManager(me))) return;
  const { appendTicketMsg, readTicketChats, escalationCount } = await import("@/lib/ticket-chat");
  const msgs = (await readTicketChats())[id] ?? [];
  if (escalationCount(msgs) >= 3) return;
  await appendTicketMsg(id, { by: me.name, at: new Date().toISOString(), text: `⚠️ ESCALATED: ${reason}`, kind: "escalation" });
  try { await sendEmail(`⚠️ Ticket ESCALATED by ${me.name}: ${t.title}`, `<p><strong>${me.name}</strong> escalated their ticket for senior review.</p><p><strong>Reason:</strong> ${reason}</p><p>Open the triage queue: ${APP_URL}/tickets</p>`); } catch { /* best-effort */ }
  revalidatePath("/tickets");
}

/** Permanently delete a ticket. MANAGER/ADMIN ONLY — for clearing duplicates/spam. */
export async function deleteTicket(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return; // hard gate
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.ticket.delete({ where: { id } });
  revalidatePath("/tickets");
}

/** Score a pasted call transcript and save the result. Any signed-in user. */
export async function scoreCall(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const transcript = String(formData.get("transcript") ?? "").trim();
  const repName = String(formData.get("repName") ?? "").trim();
  // One recording can hold several calls — score against each selected type.
  const callTypes = Array.from(new Set(formData.getAll("callType").map((v) => String(v).trim()).filter(Boolean)));
  if (callTypes.length === 0) callTypes.push(""); // no type chosen → generic score
  if (transcript.length < 40) redirect("/call-scoring?err=short");

  const audioUrl = String(formData.get("audioUrl") ?? "").trim().slice(0, 500);
  // The recording itself is required — a transcript alone isn't enough to verify the call.
  if (!audioUrl) redirect("/call-scoring?err=noaudio");
  const address = String(formData.get("address") ?? "").trim().slice(0, 200);
  const sellerName = String(formData.get("sellerName") ?? "").trim().slice(0, 120);
  const sellerPhone = String(formData.get("sellerPhone") ?? "").trim().slice(0, 40);
  const direction = String(formData.get("direction") ?? "").trim(); // inbound | outbound

  for (const callType of callTypes) {
    const script = callType ? await db.callScript.findUnique({ where: { callType } }) : null;
    const result = await scoreTranscript(transcript, {
      label: callType ? callTypeLabel(callType) : undefined,
      script: script?.script || undefined,
    });
    if (!result.configured) redirect("/call-scoring?setup=1");
    if (result.error) redirect(`/call-scoring?err=${encodeURIComponent(result.error)}`);

    const created = await db.callScore.create({
      data: {
        repName: repName || "(unspecified)", callType, direction, address, sellerName, sellerPhone,
        scoredBy: me.name,
        overall: result.overall,
        breakdown: JSON.stringify(result.breakdown),
        summary: result.summary,
        transcript: transcript.slice(0, 20000),
        audioUrl,
      },
    });
    // Post each score (+ a link to the recording) to the Call Audit Google Chat space.
    if (audioUrl) {
      const label = callType ? callTypeLabel(callType) : "Call";
      await sendCallAuditChat(`🎧 *Call scored — ${repName || "rep"}* · ${label} · *${result.overall}/100*\n▶️ Listen: ${audioUrl}`).catch(() => {});
      after(() => migrateScoreById(created.id).catch(() => {}));
    }
  }
  revalidatePath("/call-scoring");
  redirect("/call-scoring?scored=1");
}

/** Delete a scored call + its recording from storage (frees Supabase space).
 *  The scorer or a manager can delete (handy for duplicate uploads). */
export async function deleteCallScore(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const score = await db.callScore.findUnique({ where: { id }, select: { audioUrl: true, scoredBy: true } });
  if (!score) return;
  if (!isManager(me) && me.name !== score.scoredBy) return; // own calls or managers
  // Remove the audio file from Supabase Storage so it doesn't keep costing space.
  const marker = "/call-recordings/";
  const idx = score.audioUrl ? score.audioUrl.indexOf(marker) : -1;
  if (idx >= 0 && adminConfigured()) {
    const path = score.audioUrl.slice(idx + marker.length);
    try { await createAdminClient().storage.from("call-recordings").remove([path]); } catch {}
  }
  await db.callScore.delete({ where: { id } });
  revalidatePath("/call-scoring");
  redirect("/call-scoring");
}

/** Save/update the approved script for a call type. Managers only. */
export async function saveCallScript(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const callType = String(formData.get("callType") ?? "").trim();
  if (!callType) return;
  const script = String(formData.get("script") ?? "").trim();
  await db.callScript.upsert({
    where: { callType },
    update: { script },
    create: { callType, script },
  });
  revalidatePath("/call-scoring");
  redirect("/call-scoring?saved=Script#scripts");
}

/** Add/edit an Operations-hub link. OWNER (admin) ONLY. */
export async function saveResource(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  const title = String(formData.get("title") ?? "").trim();
  let url = String(formData.get("url") ?? "").trim();
  const category = String(formData.get("category") ?? "General").trim() || "General";
  const description = String(formData.get("description") ?? "").trim();
  if (!title || !url) return;
  if (!/^https?:\/\//i.test(url)) url = "https://" + url; // tolerate pasted bare domains
  const data = { title, url, category, description };
  if (id) await db.resource.update({ where: { id }, data });
  else await db.resource.create({ data });
  revalidatePath("/operations");
  redirect("/operations?saved=1");
}

/** Delete an Operations-hub link. OWNER (admin) ONLY. */
export async function deleteResource(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.resource.delete({ where: { id } });
  revalidatePath("/operations");
}

/** Accept / decline / mark-done an AI suggestion. OWNER (admin/Jon) ONLY. */
export async function setSuggestionStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return; // AI Updates is Jon-only
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  const note = String(formData.get("note") ?? "").trim();
  if (!id || !["proposed", "accepted", "declined", "done"].includes(status)) return;
  await db.suggestion.update({ where: { id }, data: { status, ...(note ? { note } : {}) } });
  revalidatePath("/ai-updates");
}

function escapeForEmail(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// --- Admin actions -----------------------------------------------------------

export async function saveSettings(formData: FormData) {
  const data = {
    googleChatWebhook: String(formData.get("googleChatWebhook") ?? "").trim(),
    timecardChatWebhook: String(formData.get("timecardChatWebhook") ?? "").trim(),
    callAuditChatWebhook: String(formData.get("callAuditChatWebhook") ?? "").trim(),
    alertEmailRecipients: String(formData.get("alertEmailRecipients") ?? "").trim(),
    emailFromAddress: String(formData.get("emailFromAddress") ?? "").trim(),
    workdayCutoff: String(formData.get("workdayCutoff") ?? "18:00").trim(),
    orgTimezone: String(formData.get("orgTimezone") ?? "America/Los_Angeles").trim(),
    annualRevenueGoal: numOrNull(formData.get("annualRevenueGoal")) ?? 0,
    weeklyEmailRecipients: String(formData.get("weeklyEmailRecipients") ?? "").trim(),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/admin");
  redirect("/admin?saved=Settings");
}

/** Save the Monday-Meeting deck content (annual goal + editorial slides). Managers only. */
export async function saveMeetingSettings(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  // Annual goal is intentionally NOT editable here — it stays fixed all year. Only the
  // editorial slides + meet links are saved, so the goal values in Settings are never
  // touched (frozen at their current values).
  const data = {
    mtgAnnouncements: String(formData.get("mtgAnnouncements") ?? "").trim(),
    mtgComingSoon: String(formData.get("mtgComingSoon") ?? "").trim(),
    teamMeetLink: String(formData.get("teamMeetLink") ?? "").trim(),
    huddleMeetLink: String(formData.get("huddleMeetLink") ?? "").trim(),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Deck+content#edit");
}

/** 🏆/🗣 Owner-only: manual Person-of-the-Week pick + closing talking-point slide (Jon 2026-11-02).
 *  Stored in Resource (no schema migration). potwWeek binds the pick to the current recognition
 *  week so it auto-expires; a blank name reverts to the auto pick. */
export async function saveMeetingOverrides(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const { writeMeetingOverrides } = await import("@/lib/meeting-overrides");
  await writeMeetingOverrides({
    potwName: String(formData.get("potwName") ?? "").trim().slice(0, 80),
    potwNote: String(formData.get("potwNote") ?? "").trim().slice(0, 160),
    potwWeek: String(formData.get("potwWeek") ?? "").trim().slice(0, 10),
    closingTitle: String(formData.get("closingTitle") ?? "").trim().slice(0, 80),
    closingBody: String(formData.get("closingBody") ?? "").trim().slice(0, 800),
  });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Deck+overrides#edit");
}

// ===== Monday deck editor (owner-editable slides) =====

/** Save the uploaded Title + Team slide images (blank = revert to built-in). Managers only. */
export async function saveDeckImages(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const data = {
    titleSlideUrl: String(formData.get("titleSlideUrl") ?? "").trim().slice(0, 600),
    teamSlideUrl: String(formData.get("teamSlideUrl") ?? "").trim().slice(0, 600),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Slide+images#slides");
}

/** Add a custom slide (uploaded image, or a title + text). Managers only. */
export async function addDeckSlide(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const kind = String(formData.get("kind") ?? "image") === "text" ? "text" : "image";
  const title = String(formData.get("title") ?? "").trim().slice(0, 120);
  const body = String(formData.get("body") ?? "").trim().slice(0, 1200);
  const imageUrl = String(formData.get("imageUrl") ?? "").trim().slice(0, 600);
  if (kind === "image" && !imageUrl) redirect("/meeting?err=noimage#slides");
  if (kind === "text" && !title && !body) redirect("/meeting?err=notext#slides");
  const max = await db.deckSlide.aggregate({ _max: { sortOrder: true } });
  await db.deckSlide.create({ data: { kind, title, body, imageUrl, sortOrder: (max._max.sortOrder ?? 0) + 1 } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Slide+added#slides");
}

/** Reorder (up/down) or show/hide a custom slide. Managers only. */
export async function updateDeckSlide(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const op = String(formData.get("op") ?? "");
  const row = id ? await db.deckSlide.findUnique({ where: { id } }) : null;
  if (!row) return;
  if (op === "toggle") {
    await db.deckSlide.update({ where: { id }, data: { active: !row.active } });
  } else if (op === "up" || op === "down") {
    const all = await db.deckSlide.findMany({ orderBy: { sortOrder: "asc" } });
    const i = all.findIndex((s) => s.id === id);
    const j = op === "up" ? i - 1 : i + 1;
    if (j >= 0 && j < all.length) {
      await db.deckSlide.update({ where: { id: all[i].id }, data: { sortOrder: all[j].sortOrder } });
      await db.deckSlide.update({ where: { id: all[j].id }, data: { sortOrder: all[i].sortOrder } });
    }
  }
  revalidatePath("/meeting");
}

/** Delete a custom slide. Managers only. */
export async function deleteDeckSlide(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.deckSlide.delete({ where: { id } }).catch(() => {});
  revalidatePath("/meeting");
}

/** Reorder (up/down) or show/hide a BUILT-IN Monday-deck section — the slide
 *  manager that lets the owner rearrange the deck with no code. Stored as
 *  reserved Resource JSON (no migration). Managers only. */
export async function saveDeckSection(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const key = String(formData.get("key") ?? "");
  const op = String(formData.get("op") ?? "");
  if (!DECK_SECTION_KEYS.includes(key)) return;
  const row = await db.resource.findFirst({ where: { category: DECK_LAYOUT_CAT } });
  let order: string[] = [];
  const hidden = new Set<string>();
  if (row) {
    try {
      const j = JSON.parse(row.description || "{}");
      if (Array.isArray(j.order)) order = j.order;
      if (Array.isArray(j.hidden)) for (const h of j.hidden) hidden.add(String(h));
    } catch {}
  }
  const full = resolveOrder(order);
  if (op === "toggle") {
    if (hidden.has(key)) hidden.delete(key); else hidden.add(key);
  } else if (op === "up" || op === "down") {
    const i = full.indexOf(key);
    const j = op === "up" ? i - 1 : i + 1;
    if (i >= 0 && j >= 0 && j < full.length) { const t = full[i]; full[i] = full[j]; full[j] = t; }
  }
  const data = JSON.stringify({ order: full, hidden: [...hidden] });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: data } });
  else await db.resource.create({ data: { title: "layout", url: "", category: DECK_LAYOUT_CAT, description: data } });
  revalidatePath("/meeting");
}

/** Edit an existing custom slide in place (title / body / image). Managers only. */
export async function editDeckSlide(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const row = id ? await db.deckSlide.findUnique({ where: { id } }) : null;
  if (!row) return;
  const kind = String(formData.get("kind") ?? row.kind) === "text" ? "text" : "image";
  const title = String(formData.get("title") ?? "").trim().slice(0, 120);
  const body = String(formData.get("body") ?? "").trim().slice(0, 1200);
  // A blank upload keeps the current image; a new upload replaces it.
  const newImage = String(formData.get("imageUrl") ?? "").trim().slice(0, 600);
  const imageUrl = newImage || row.imageUrl;
  if (kind === "image" && !imageUrl) redirect("/meeting?err=noimage#slides");
  if (kind === "text" && !title && !body) redirect("/meeting?err=notext#slides");
  await db.deckSlide.update({ where: { id }, data: { kind, title, body, imageUrl } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Slide+updated#slides");
}

/** Save the Leadership-meeting deck content (agenda, talking points, action items). Managers only. */
export async function saveLeadershipSettings(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const data = {
    leadAgenda: String(formData.get("leadAgenda") ?? "").trim(),
    mtgTalkingPoints: String(formData.get("mtgTalkingPoints") ?? "").trim(),
    leadActionItems: String(formData.get("leadActionItems") ?? "").trim(),
    leadershipMeetLink: String(formData.get("leadershipMeetLink") ?? "").trim(),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/leadership");
  redirect("/leadership?saved=Deck+content#edit");
}

// 🎥 Owner-editable Google Meet links for the three sidebar meeting tiles (Office / Monday /
// Leadership), updatable right from where they show in the sidebar (Jon 2026-11-16). Owner-only.
// huddleMeetLink = Office, teamMeetLink = Monday, leadershipMeetLink = Leadership.
export async function saveMeetLinksAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const clean = (v: FormDataEntryValue | null) => {
    const s = String(v ?? "").trim();
    return s && !/^https?:\/\//i.test(s) ? `https://${s}` : s; // tolerate a pasted bare meet.google.com/… link
  };
  const data = {
    huddleMeetLink: clean(formData.get("huddleMeetLink")),
    teamMeetLink: clean(formData.get("teamMeetLink")),
    leadershipMeetLink: clean(formData.get("leadershipMeetLink")),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/", "layout"); // the sidebar (meeting tiles) lives in the app shell on every page
}

/** Capture a feedback note during a meeting. Managers only. */
export async function addMeetingNote(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const text = String(formData.get("text") ?? "").trim();
  const meeting = String(formData.get("meeting") ?? "monday") === "leadership" ? "leadership" : "monday";
  if (!text) return;
  await db.meetingNote.create({ data: { text, author: me!.name, meeting } });
  const path = meeting === "leadership" ? "/leadership" : "/meeting";
  revalidatePath(path);
  redirect(`${path}?saved=Note#notes`);
}

/** Delete a meeting note. Managers only. */
export async function deleteMeetingNote(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const meeting = String(formData.get("meeting") ?? "monday") === "leadership" ? "leadership" : "monday";
  if (id) await db.meetingNote.delete({ where: { id } });
  const path = meeting === "leadership" ? "/leadership" : "/meeting";
  revalidatePath(path);
  redirect(`${path}?saved=Note#notes`);
}

// --- Meeting recordings (Fathom links) --------------------------------------

/** File a Fathom recording link for a meeting; optionally post it to Google Chat. */
export async function addRecording(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const meeting = String(formData.get("meeting") ?? "monday") === "leadership" ? "leadership" : "monday";
  const title = String(formData.get("title") ?? "").trim();
  const url = String(formData.get("url") ?? "").trim();
  if (!title || !url) redirect(`/${meeting === "leadership" ? "leadership" : "meeting"}?err=rec#recordings`);
  const meetingDate = String(formData.get("meetingDate") ?? "").trim();
  const post = formData.get("postToChat") === "on";
  let posted = false;
  if (post) {
    posted = await sendTeamChat(`🎥 *${meeting === "leadership" ? "Leadership" : "Team"} meeting recording* — ${title}\n${url}`);
  }
  await db.meetingRecording.create({ data: { meeting, title, url, meetingDate, postedToChat: posted } });
  const path = meeting === "leadership" ? "/leadership" : "/meeting";
  revalidatePath(path);
  redirect(`${path}?saved=Recording#recordings`);
}

export async function deleteRecording(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const meeting = String(formData.get("meeting") ?? "monday") === "leadership" ? "leadership" : "monday";
  if (id) await db.meetingRecording.delete({ where: { id } });
  const path = meeting === "leadership" ? "/leadership" : "/meeting";
  revalidatePath(path);
  redirect(`${path}#recordings`);
}

// --- Change / Improvement Portal --------------------------------------------

/** Anyone signed in can request a business change (script, schedule, process…). */
export async function submitChangeRequest(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const title = String(formData.get("title") ?? "").trim();
  if (!title) redirect("/change-portal?empty=1");
  const category = String(formData.get("category") ?? "other").trim() || "other";
  const body = String(formData.get("body") ?? "").trim();
  await db.changeRequest.create({ data: { submittedBy: me.name, submitterEmail: me.email, title, body, category } });
  await sendEmail(`💡 Change request from ${me.name}: ${title}`,
    alertEmailHtml(`Change request: ${title}`, [`Category: ${category}`, body || "(no details)", "Review it in the Change Portal."]));
  revalidatePath("/change-portal");
  redirect("/change-portal?sent=1");
}

/** Two-way thread: submitter or leadership adds a comment to a request. */
export async function addChangeComment(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const requestId = String(formData.get("requestId") ?? "");
  const body = String(formData.get("body") ?? "").trim();
  if (!requestId || !body) redirect("/change-portal");
  const req = await db.changeRequest.findUnique({ where: { id: requestId } });
  if (!req) redirect("/change-portal");
  const leader = isManager(me);
  if (!leader && req!.submittedBy !== me.name) return; // only your own thread
  await db.changeComment.create({ data: { requestId, author: me.name, body, byLeadership: leader } });
  if (leader && req!.submitterEmail) {
    await sendEmailTo([req!.submitterEmail], `Re: ${req!.title}`,
      alertEmailHtml(`Update on your request: ${req!.title}`, [`${me.name}: ${body}`, "Open the Change Portal to reply."]));
  } else if (!leader) {
    // rep replied — loop in leadership
    await sendEmail(`💬 Reply on “${req!.title}” from ${me.name}`,
      alertEmailHtml(`Reply: ${req!.title}`, [`${me.name}: ${body}`, "Open the Change Portal to respond."]));
  }
  revalidatePath("/change-portal");
  redirect(`/change-portal#req-${requestId}`);
}

/** Leadership sets a request's status + review note. */
export async function setChangeStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "").trim();
  if (!id || !status) redirect("/change-portal");
  const note = String(formData.get("reviewNote") ?? "").trim();
  const req = await db.changeRequest.update({ where: { id }, data: { status, ...(note ? { reviewNote: note } : {}) } });
  if (req.submitterEmail) {
    await sendEmailTo([req.submitterEmail], `Your request is now “${status}”: ${req.title}`,
      alertEmailHtml(`${req.title} → ${status}`, [note || `Status updated to ${status}.`, "Open the Change Portal for details."]));
  }
  revalidatePath("/change-portal");
  redirect(`/change-portal#req-${id}`);
}

export async function deleteChangeRequest(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.changeRequest.delete({ where: { id } });
  revalidatePath("/change-portal");
  redirect("/change-portal");
}

// --- AI Champion ------------------------------------------------------------

/** Anyone signed in can submit an AI process they built. */
export async function submitAiIdea(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const title = String(formData.get("title") ?? "").trim();
  if (!title) redirect("/ai-champion?empty=1");
  const tool = String(formData.get("tool") ?? "").trim();
  const description = String(formData.get("description") ?? "").trim();
  await db.aiSubmission.create({ data: {
    submittedBy: me.name, submitterEmail: me.email, title, description, tool,
    hoursSaved: numOrNull(formData.get("hoursSaved")),
    proofUrl: String(formData.get("proofUrl") ?? "").trim(),
  } });
  await sendEmail(`🤖 AI Champion submission from ${me.name}: ${title}`,
    alertEmailHtml(`AI submission: ${title}`, [`Tool: ${tool || "—"}`, description || "(no description)", "Review it in AI Champion."]));
  revalidatePath("/ai-champion");
  redirect("/ai-champion?sent=1");
}

/** Leadership reviews a submission: status + reward + note. */
export async function reviewAiSubmission(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "").trim();
  if (!id || !status) redirect("/ai-champion");
  const sub = await db.aiSubmission.update({ where: { id }, data: {
    status,
    rewardAmount: numOrNull(formData.get("rewardAmount")),
    reviewNote: String(formData.get("reviewNote") ?? "").trim(),
  } });
  if (sub.submitterEmail) {
    const reward = sub.rewardAmount ? ` Bonus: $${Math.round(sub.rewardAmount)}.` : "";
    await sendEmailTo([sub.submitterEmail], `AI Champion: “${sub.title}” → ${status}`,
      alertEmailHtml(`${sub.title} → ${status}`, [(sub.reviewNote || `Status: ${status}.`) + reward, "Open AI Champion for details."]));
  }
  revalidatePath("/ai-champion");
  redirect(`/ai-champion#sub-${id}`);
}

export async function deleteAiSubmission(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.aiSubmission.delete({ where: { id } });
  revalidatePath("/ai-champion");
  redirect("/ai-champion");
}

// --- Team Roster (private HR) — OWNER ONLY ----------------------------------

/** Any team member saves their OWN mailing address (for shipping reward gifts).
 *  Writes to the same TeamProfile.address the owner sees on the roster — no new table. */
export async function saveMyAddress(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const address = String(formData.get("address") ?? "").trim().slice(0, 300);
  const phone = String(formData.get("phone") ?? "").trim().slice(0, 30);
  await db.teamProfile.upsert({
    where: { userId: me.id },
    update: { address, ...(phone ? { phone } : {}) },
    create: { userId: me.id, name: me.name, address, phone },
  });
  revalidatePath("/account");
  revalidatePath("/team-roster");
  redirect("/account?addr=1");
}

/** 🏢 Business Profile (C-suite): saves every b_* field into __biz_profile__. */
export async function saveBizProfileAction(formData: FormData) {
  const me = await getCurrentUser();
  const { canAccessCSuite } = await import("@/lib/auth");
  if (!canAccessCSuite(me)) return;
  const vals: Record<string, string> = {};
  for (const [k, v] of formData.entries()) if (k.startsWith("b_") && typeof v === "string") vals[k.slice(2)] = v.trim().slice(0, 300);
  const row = await db.resource.findFirst({ where: { category: "__biz_profile__" } });
  const description = JSON.stringify(vals);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "business-profile", category: "__biz_profile__", url: "", description } });
  revalidatePath("/settings/business");
  revalidatePath("/admin");
  // Settings now live in the Admin hub (Jon 2026-11-03) — land back on the Business tab.
  redirect("/admin?saved=Business+profile#business");
}

// ── Phone health tracker ─────────────────────────────────────────────────────
// Stored in the existing Resource table under a reserved category (no migration).
const PHONE_LINE_CAT = "__phone_line__";
export async function savePhoneLine(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "").trim();
  const number = String(formData.get("number") ?? "").trim().slice(0, 40);
  if (!number) redirect("/phone-health?err=Enter+a+phone+number#tracker");
  const rateRaw = Number(String(formData.get("answerRate") ?? "").trim());
  const meta = {
    provider: String(formData.get("provider") ?? "telnyx") === "twilio" ? "twilio" : "telnyx",
    label: String(formData.get("label") ?? "").trim().slice(0, 60),
    registered: formData.get("registered") === "on",
    lastTested: String(formData.get("lastTested") ?? "").slice(0, 10),
    att: String(formData.get("att") ?? "unknown"),
    verizon: String(formData.get("verizon") ?? "unknown"),
    tmobile: String(formData.get("tmobile") ?? "unknown"),
    answerRate: Number.isFinite(rateRaw) && rateRaw >= 0 ? rateRaw : null,
    notes: String(formData.get("notes") ?? "").trim().slice(0, 400),
  };
  const data = { title: number, category: PHONE_LINE_CAT, url: meta.provider, description: JSON.stringify(meta) };
  if (id) await db.resource.update({ where: { id }, data });
  else {
    const max = await db.resource.aggregate({ where: { category: PHONE_LINE_CAT }, _max: { sortOrder: true } });
    await db.resource.create({ data: { ...data, sortOrder: (max._max.sortOrder ?? 0) + 1 } });
  }
  // Alert the moment a number is logged flagged or with a low answer rate.
  const flagged = [meta.att, meta.verizon, meta.tmobile].includes("flagged");
  const lowRate = meta.answerRate != null && meta.answerRate < 5;
  if (flagged || lowRate) {
    const url = await getPhoneAlertWebhook();
    if (url) {
      const why = flagged ? "🚩 flagged by a carrier" : `📉 answer rate ${meta.answerRate}% (under 5%)`;
      await postChatWebhook(url, `📞 *Phone health alert* — ${number}${meta.label ? ` (${meta.label})` : ""} on ${meta.provider}: ${why}. Test it today and dispute if needed. → War Room → Phone Health`).catch(() => {});
    }
  }
  revalidatePath("/phone-health");
  redirect("/phone-health?saved=1#tracker");
}
export async function deletePhoneLine(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.resource.deleteMany({ where: { id, category: PHONE_LINE_CAT } });
  revalidatePath("/phone-health");
  redirect("/phone-health?saved=1#tracker");
}

// Foundational setup checklist status (Trust Hub, monitoring, 10DLC, etc.) — one JSON
// row of { taskKey: "todo"|"doing"|"done" } in Resource (no migration).
const PHONE_SETUP_CAT = "__phone_setup__";
export async function savePhoneSetup(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const key = String(formData.get("key") ?? "").trim().slice(0, 40);
  const status = String(formData.get("status") ?? "");
  if (!key || !["todo", "doing", "done"].includes(status)) return;
  const row = await db.resource.findFirst({ where: { category: PHONE_SETUP_CAT } });
  let map: Record<string, string> = {};
  if (row) { try { map = JSON.parse(row.description || "{}"); } catch {} }
  map[key] = status;
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(map) } });
  else await db.resource.create({ data: { title: "phone-setup", category: PHONE_SETUP_CAT, url: "", description: JSON.stringify(map) } });
  revalidatePath("/phone-health");
  redirect("/phone-health?saved=1#setup");
}

// Phone-health Google Chat alert channel — its OWN space (NOT the KPI webhook). The
// secret webhook URL is stored in the DB (Supabase), never committed to the repo.
const PHONE_CONFIG_CAT = "__phone_config__";
export async function getPhoneAlertWebhook(): Promise<string> {
  const row = await db.resource.findFirst({ where: { category: PHONE_CONFIG_CAT } }).catch(() => null);
  return row?.url ?? "";
}
export async function savePhoneAlertConfig(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const webhook = String(formData.get("webhook") ?? "").trim().slice(0, 500);
  if (webhook && !/^https:\/\/chat\.googleapis\.com\//i.test(webhook)) redirect("/phone-health?err=That+doesn%27t+look+like+a+Google+Chat+webhook#alerts");
  const row = await db.resource.findFirst({ where: { category: PHONE_CONFIG_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { url: webhook } });
  else await db.resource.create({ data: { title: "phone-alerts", category: PHONE_CONFIG_CAT, url: webhook, description: "" } });
  revalidatePath("/phone-health");
  redirect("/phone-health?saved=1#alerts");
}
export async function testPhoneAlert() {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const url = await getPhoneAlertWebhook();
  if (!url) redirect("/phone-health?err=Add+the+webhook+first#alerts");
  const ok = await postChatWebhook(url, "📞 *Phone Health test alert* — this channel is wired up. Flagged numbers and answer-rate drops will post here.");
  redirect(`/phone-health?${ok ? "saved=1" : "err=Test+failed+%E2%80%94+check+the+webhook+URL"}#alerts`);
}

// ── Buyer cascade (ping-tree) send tracking ──────────────────────────────────
// Per-deal {buyerId: "sent"|"passed"} stored as one JSON row in Resource (no migration).
const CASCADE_CAT = "__cascade__";
type CascadeMap = Record<string, Record<string, string>>;
export async function readCascade(): Promise<CascadeMap> {
  const row = await db.resource.findFirst({ where: { category: CASCADE_CAT } }).catch(() => null);
  if (!row) return {};
  try { return JSON.parse(row.description || "{}"); } catch { return {}; }
}
async function writeCascade(map: CascadeMap) {
  const row = await db.resource.findFirst({ where: { category: CASCADE_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(map) } });
  else await db.resource.create({ data: { title: "cascade", category: CASCADE_CAT, url: "", description: JSON.stringify(map) } });
}
export async function markCascade(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  const buyerId = String(formData.get("buyerId") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!dealId || !buyerId) return;
  const map = await readCascade();
  map[dealId] = map[dealId] || {};
  if (status === "clear") delete map[dealId][buyerId];
  else if (status === "sent" || status === "passed") map[dealId][buyerId] = status;
  await writeCascade(map);
  // One send ledger (AI Update 2026-10-19): hand-marked sends/passes are DealSend
  // rows too, so the heat %, first-send clock, lowballer/tire-kicker flags and the
  // auto-cascade's "already contacted" check all see them.
  try {
    const { logDealSendOnce, setDealSendOutcome, undoFreshDealSend } = await import("@/lib/buyers/feedback");
    const actor = me?.name ?? "";
    if (status === "sent" || status === "passed") {
      const deal = await db.deal.findUnique({ where: { id: dealId }, select: { contractPrice: true, askingPrice: true } });
      // logDealSendOnce returns the buyer's OPEN row for this deal if one exists, else a new one.
      const { id } = await logDealSendOnce({ dealId, buyerId, channel: "manual", floorPrice: deal?.contractPrice ?? null, askPrice: deal?.askingPrice ?? null, actor });
      if (status === "passed") await setDealSendOutcome(id, { outcome: "pass" }, actor);
    } else if (status === "clear") {
      await undoFreshDealSend(dealId, buyerId);
    }
  } catch (e) { console.error("[cascade] DealSend ledger write failed", e); }
  revalidatePath("/deals");
}
function offerEmail(deal: { address: string; contractPrice: number | null; askingPrice: number | null; nextSteps: string }, buyerName: string, from: string): string {
  const price = deal.contractPrice ?? deal.askingPrice;
  const priceLine = price ? `Asking: $${Math.round(price).toLocaleString()}` : "Price: call for details";
  return `<p>Hi ${escapeForEmail(buyerName.split(" ")[0] || "there")},</p>
<p>We have an off-market deal that fits your buy box:</p>
<p><b>${escapeForEmail(deal.address)}</b><br>${priceLine}</p>
${deal.nextSteps ? `<p>${escapeForEmail(deal.nextSteps)}</p>` : ""}
<p>You're first in line on this one. Reply or call if you want the full package (comps, photos, terms) — first to commit gets it.</p>
<p>— ${escapeForEmail((from || "").trim().split(/\s+/)[0] || "")}</p>`;
}
/** Manager-initiated: email the drafted offer to a cascade buyer + mark them "sent". */
export async function sendCascadeOffer(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  const buyerId = String(formData.get("buyerId") ?? "");
  if (!dealId || !buyerId) redirect("/deals?cascade=err");
  const [deal, buyer] = await Promise.all([
    db.deal.findUnique({ where: { id: dealId }, select: { address: true, contractPrice: true, askingPrice: true, nextSteps: true } }),
    db.marketContact.findUnique({ where: { id: buyerId }, select: { name: true, email: true } }),
  ]);
  if (!deal || !buyer) redirect("/deals?cascade=err");
  let sent = false;
  if (buyer.email) {
    const { scrubOwnerIdentity } = await import("@/lib/scrub-identity");
    sent = await sendEmailTo([buyer.email], scrubOwnerIdentity(`Off-market deal — ${deal.address}`), scrubOwnerIdentity(offerEmail(deal, buyer.name, (me?.name ?? "").split(" ")[0] || "Sales")));
  }
  // Only record a send that actually left (it used to mark "sent" even on
  // "nomail", so the buyer looked contacted when nobody had reached them).
  if (sent) {
    const map = await readCascade();
    map[dealId] = map[dealId] || {};
    map[dealId][buyerId] = "sent";
    await writeCascade(map);
    // One send ledger: the hand-sent offer is a DealSend row like the robot's.
    const { logDealSendOnce } = await import("@/lib/buyers/feedback");
    await logDealSendOnce({ dealId, buyerId, channel: "email", floorPrice: deal.contractPrice, askPrice: deal.askingPrice, actor: me?.name ?? "" }).catch((e) => console.error("[cascade] DealSend ledger write failed", e));
  }
  revalidatePath("/deals");
  redirect(`/deals?cascade=${sent ? "sent" : "nomail"}`);
}

// ── Per-buyer terms: proof of funds + max offer % (no migration; Resource JSON) ──
const BUYER_TERMS_CAT = "__buyer_terms__";
type BuyerTerms = Record<string, { pof?: boolean; maxOfferPct?: number; whatTheyPay?: string }>;
export async function readBuyerTerms(): Promise<BuyerTerms> {
  const row = await db.resource.findFirst({ where: { category: BUYER_TERMS_CAT } }).catch(() => null);
  if (!row) return {};
  try { return JSON.parse(row.description || "{}"); } catch { return {}; }
}
export async function saveBuyerTerms(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const buyerId = String(formData.get("buyerId") ?? "");
  if (!buyerId) return;
  const pof = formData.get("pof") === "on";
  const pctRaw = Number(String(formData.get("maxOfferPct") ?? "").replace(/[^0-9.]/g, ""));
  const maxOfferPct = Number.isFinite(pctRaw) && pctRaw > 0 ? Math.min(120, pctRaw) : undefined;
  const whatTheyPay = String(formData.get("whatTheyPay") ?? "").trim().slice(0, 400) || undefined;
  const map = await readBuyerTerms();
  map[buyerId] = { ...(pof ? { pof: true } : {}), ...(maxOfferPct ? { maxOfferPct } : {}), ...(whatTheyPay ? { whatTheyPay } : {}) };
  if (!pof && !maxOfferPct && !whatTheyPay) delete map[buyerId];
  const row = await db.resource.findFirst({ where: { category: BUYER_TERMS_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(map) } });
  else await db.resource.create({ data: { title: "buyer-terms", category: BUYER_TERMS_CAT, url: "", description: JSON.stringify(map) } });
  revalidatePath("/marketing");
  revalidatePath("/deals");
  redirect("/marketing?saved=1#terms");
}

// ── Underwrite history (calibration loop) — JSON side-store __underwrites__ ───
// Every exported offer is snapshotted here; /admin/calibration matches them to
// closed deals by address and scores predicted fee vs actual profit over time.
const UW_CAT = "__underwrites__";
export async function readUnderwrites(): Promise<UwRec[]> {
  const row = await db.resource.findFirst({ where: { category: UW_CAT } }).catch(() => null);
  if (!row) return [];
  try { const a = JSON.parse(row.description || "[]"); return Array.isArray(a) ? a : []; } catch { return []; }
}
export async function saveUnderwrite(snap: { tab: string; market: string; address: string; mao: number; fee: number; confidence: number; seconds: number | null; oppId?: string }) {
  const me = await getCurrentUser();
  if (!me) return;
  const clean = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x) : 0);
  const rec: UwRec = {
    id: `uw_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    at: new Date().toISOString(),
    by: me.name,
    tab: String(snap.tab).slice(0, 24),
    market: String(snap.market).slice(0, 8),
    address: String(snap.address).slice(0, 120),
    mao: clean(snap.mao),
    fee: clean(snap.fee),
    confidence: Math.min(100, Math.max(0, clean(snap.confidence))),
    seconds: snap.seconds != null && Number.isFinite(snap.seconds) ? Math.round(snap.seconds) : null,
    ...(snap.oppId ? { oppId: String(snap.oppId).slice(0, 40) } : {}),
  };
  const list = await readUnderwrites();
  list.unshift(rec);
  const capped = list.slice(0, 250);
  const row = await db.resource.findFirst({ where: { category: UW_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(capped) } });
  else await db.resource.create({ data: { title: "underwrite-history", category: UW_CAT, url: "", description: JSON.stringify(capped) } });
}

// ── Sidebar order (owner reorders tabs for the whole team — __nav_order__) ───
async function readNavOrderRow() {
  const row = await db.resource.findFirst({ where: { category: NAV_ORDER_CAT } });
  return { row, order: parseNavOrder(row?.description) ?? { groups: [], items: {} } };
}
async function writeNavOrder(order: NavOrder, rowId?: string) {
  const desc = JSON.stringify(order);
  if (rowId) await db.resource.update({ where: { id: rowId }, data: { description: desc } });
  else await db.resource.create({ data: { title: "nav-order", category: NAV_ORDER_CAT, url: "", description: desc } });
  revalidatePath("/admin");
  redirect("/admin?saved=Sidebar%20order#sidebar-order");
}
/** Drag-and-drop save: replaces a whole order list in one write (owner only). */
export async function saveNavOrderAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const kind = String(formData.get("kind") ?? "");
  let order: string[] = [];
  try { order = JSON.parse(String(formData.get("order") ?? "[]")); } catch { return; }
  if (!Array.isArray(order) || order.some((x) => typeof x !== "string") || order.length > 100) return;
  const { row, order: current } = await readNavOrderRow();
  if (kind === "groups") current.groups = order;
  else if (kind === "items") {
    const group = String(formData.get("group") ?? "");
    if (!group) return;
    current.items[group] = order;
  } else if (kind === "move") {
    // A tab dragged into ANOTHER group: record the membership move + the target
    // group's new order, and scrub the href from every other group's order list.
    const href = String(formData.get("href") ?? "");
    const toGroup = String(formData.get("group") ?? "");
    if (!href || !toGroup) return;
    const { NAV_GROUPS } = await import("@/lib/navItems");
    const codedGroup = NAV_GROUPS.find((g) => g.items.some((i) => i.href === href))?.group;
    current.moves = current.moves ?? {};
    if (toGroup === codedGroup) delete current.moves[href]; // dragged home again
    else current.moves[href] = toGroup;
    current.items[toGroup] = order;
    for (const g of Object.keys(current.items)) {
      if (g !== toGroup) current.items[g] = current.items[g].filter((h) => h !== href);
    }
  } else if (kind === "rename") {
    // Display-only rename of a tab (key = href) or a group (key = coded label).
    // Empty label resets to the coded name.
    const scope = String(formData.get("scope") ?? "");
    const key = String(formData.get("key") ?? "").trim();
    const label = String(formData.get("label") ?? "").trim().slice(0, 40);
    if (!key) return;
    if (scope === "group") {
      current.groupLabels = current.groupLabels ?? {};
      if (label && label !== key) current.groupLabels[key] = label; else delete current.groupLabels[key];
    } else if (scope === "item") {
      current.labels = current.labels ?? {};
      if (label) current.labels[key] = label; else delete current.labels[key];
    } else return;
  } else return;
  await writeNavOrder(current, row?.id);
  revalidatePath("/admin");
}

export async function moveNavGroup(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const label = String(formData.get("group") ?? "");
  const dir = formData.get("dir") === "up" ? -1 : 1;
  const canonical = NAV_GROUPS.map((g) => g.group);
  const { row, order } = await readNavOrderRow();
  order.groups = moveInList(canonical, order.groups, label, dir as -1 | 1);
  await writeNavOrder(order, row?.id);
}
export async function moveNavItem(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const group = String(formData.get("group") ?? "");
  const href = String(formData.get("href") ?? "");
  const dir = formData.get("dir") === "up" ? -1 : 1;
  const g = NAV_GROUPS.find((x) => x.group === group);
  if (!g) return;
  const canonical = g.items.map((i) => i.href);
  const { row, order } = await readNavOrderRow();
  order.items[group] = moveInList(canonical, order.items[group], href, dir as -1 | 1);
  await writeNavOrder(order, row?.id);
}

// ── Closing Calculator actuals (JSON side-store __closing_actuals__) ─────────
export async function readClosingActuals(): Promise<ClosingActual[]> {
  const row = await db.resource.findFirst({ where: { category: CLOSING_ACTUALS_CAT } }).catch(() => null);
  if (!row) return [];
  try { const a = JSON.parse(row.description || "[]"); return Array.isArray(a) ? a : []; } catch { return []; }
}
async function writeClosingActuals(list: ClosingActual[]) {
  const capped = list.slice(0, 200);
  const row = await db.resource.findFirst({ where: { category: CLOSING_ACTUALS_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(capped) } });
  else await db.resource.create({ data: { title: "closing-actuals", category: CLOSING_ACTUALS_CAT, url: "", description: JSON.stringify(capped) } });
}
export async function saveClosingActual(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const numF = (k: string) => { const x = Number(String(formData.get(k) ?? "").replace(/[^0-9.-]/g, "")); return Number.isFinite(x) && x !== 0 ? x : undefined; };
  const strF = (k: string) => { const x = String(formData.get(k) ?? "").trim(); return x || undefined; };
  const id = String(formData.get("id") ?? "").trim();
  const rec: ClosingActual = {
    id: id || `ca_${Date.now()}`,
    at: new Date().toISOString(),
    by: me?.name ?? "",
    address: String(formData.get("address") ?? "").trim(),
    exit: String(formData.get("exit") ?? "assignment"),
    askPrice: numF("askPrice"), contractPrice: numF("contractPrice"), salePrice: numF("salePrice"),
    titleEscrow: numF("titleEscrow"), transferTax: numF("transferTax"), recording: numF("recording"),
    backTaxes: numF("backTaxes"), liens: numF("liens"), commissions: numF("commissions"),
    concessions: numF("concessions"), txnFunding: numF("txnFunding"), other: numF("other"),
    otherNote: strF("otherNote"), netFee: numF("netFee"), notes: strF("notes"),
  };
  if (!rec.address) { redirect("/closing-calc?err=address"); }
  const list = await readClosingActuals();
  const i = list.findIndex((x) => x.id === rec.id);
  if (i >= 0) list[i] = { ...list[i], ...rec, at: list[i].at };
  else list.unshift(rec);
  await writeClosingActuals(list);
  revalidatePath("/closing-calc");
  redirect("/closing-calc?saved=1");
}
export async function deleteClosingActual(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  await writeClosingActuals((await readClosingActuals()).filter((x) => x.id !== id));
  revalidatePath("/closing-calc");
  redirect("/closing-calc?saved=1");
}

// ── Land KPI pack — one-click owner installer (idempotent; runtime write) ─────
// Adds the land-pivot activity KPIs as team-scoped TRACKED counters (no goals →
// no alert nags, no disruption to existing per-rep scorecards). Jon can convert
// any of them to per-rep + goals later in Admin. Safe to run more than once.
const LAND_KPI_PACK: { key: string; name: string; emoji: string; unit: string; cadence: string }[] = [
  { key: "land_mailers_sent", name: "Mailers Sent", emoji: "✉️", unit: "count", cadence: "daily" },
  { key: "land_mail_responses", name: "Mail Responses", emoji: "📬", unit: "count", cadence: "daily" },
  { key: "land_sms_convos", name: "SMS Conversations (Land)", emoji: "💬", unit: "count", cadence: "daily" },
  { key: "land_offers_made", name: "Land Offers Made", emoji: "📝", unit: "count", cadence: "daily" },
  { key: "land_contracts_signed", name: "Land Contracts Signed", emoji: "✍️", unit: "count", cadence: "daily" },
  { key: "land_assignments_closed", name: "Land Assignments Closed", emoji: "🏆", unit: "count", cadence: "monthly" },
  { key: "land_avg_assignment_fee", name: "Avg Assignment Fee (Land)", emoji: "💰", unit: "currency", cadence: "monthly" },
];
export async function installLandKpis() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const agg = await db.kpi.aggregate({ _max: { sortOrder: true } });
  let order = (agg._max.sortOrder ?? 0) + 1;
  let created = 0;
  for (const k of LAND_KPI_PACK) {
    const exists = await db.kpi.findUnique({ where: { key: k.key } });
    if (exists) continue; // don't clobber anything Jon has edited
    await db.kpi.create({
      data: {
        key: k.key, name: k.name, emoji: k.emoji, category: "blue", unit: k.unit,
        scope: "team", roleKey: "", cadence: k.cadence, goalKind: "tracked", goalValue: null,
        computed: false, definition: "Land-pivot KPI (installed pack). Convert to per-rep + a goal in Admin when ready.",
        sortOrder: order++,
      },
    });
    created++;
  }
  revalidateKpiViews();
  revalidatePath("/admin");
  redirect(`/admin?landkpis=${created}`);
}

/** One-click installer: "Leads Generated" KPI for Michelle (Jon 2026-09-28).
 *  ACQUISITIONS role (her primary card); hidden for every other rep via the
 *  per-rep swap map in lib/kpi.ts. Tracked (no goal) — set a goal when ready. */
export async function installLeadsGeneratedKpi() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const exists = await db.kpi.findUnique({ where: { key: "leads_generated" } });
  if (!exists) {
    const agg = await db.kpi.aggregate({ _max: { sortOrder: true } });
    await db.kpi.create({
      data: {
        key: "leads_generated", name: "Leads Generated", emoji: "🧲", category: "blue",
        unit: "count", scope: "per_rep", roleKey: "acquisitions", cadence: "daily",
        goalKind: "tracked", goalValue: null, computed: false,
        definition: "Leads Michelle generated today (Jon 2026-09-28). Michelle-only — hidden for every other rep. Convert to a goal in Admin when ready.",
        sortOrder: (agg._max.sortOrder ?? 0) + 1,
      },
    });
  }
  revalidateKpiViews();
  revalidatePath("/admin");
  redirect("/admin?leadsgen=1");
}

// ── Land markets + builder buy-boxes installer (owner, idempotent, runtime) ───
// Adds the vacant-land (infill) + recreational markets from the course research
// (John Duong / Hunter P. pack) to Target Markets, and the named builder buy
// boxes into Buyer Research as to_vet rows. Dedupes by name — safe to re-run.
export async function installLandMarkets() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;

  const MARKETS_PACK = [
    { name: "🏘️ Nashville, TN — Infill", region: "TN", tier: "1", sortOrder: 20, lat: 36.1627, lng: -86.7816,
      summary: "Infill priority #1 (John's system). Volume: 37013 Antioch / 37115 Madison. Sniper: 37027 Brentwood / 37220 Oak Hill — six-figure fees, comp by price history like Lux. Fast permits, deep builder pool.",
      neighborhoods: "37013 — Antioch (volume)\n37115 — Madison (volume)\n37138 · 37086 · 37167 — secondary\n37027 — Brentwood (sniper)\n37220 — Oak Hill (sniper)",
      developers: "Dalamar — <$120k/lot, 0.2 ac+, buys 10–40 lot packages\nGoodall — ~$50k/acre, 15+ ac, within 50 mi of Nashville\nDrees (Nick Moran) — money-call list" },
    { name: "🏘️ Houston, TX — Infill", region: "TX", tier: "1", sortOrder: 21, lat: 29.7604, lng: -95.3698,
      summary: "Volume: 77016 / 77026 / 77051 (+77028/77033). Gentrifying: 77004/77020/77021. Acreage: 77433/77429/77327. TX is NON-DISCLOSURE — judge demand by new-construction counts + builder calls, not Zillow solds.",
      neighborhoods: "77016 · 77026 · 77051 — volume\n77028 · 77033 — secondary\n77004 · 77020 · 77021 — gentrifying\n77433 · 77429 · 77327 — acreage",
      developers: "DR Horton (Kade) — tract builder\nPulte — tracts\nBuild the Houston list on pull day — buyers first, always" },
    { name: "🏘️ Atlanta, GA — Infill", region: "GA", tier: "2", sortOrder: 22, lat: 33.849, lng: -84.4277,
      summary: "30327 Tuxedo Park / Mt. Paran + 30305/30342 — the Goodwin buy box; overlaps our luxury teardown pocket, so infill + teardown pulls share the list.",
      neighborhoods: "30327 — Tuxedo Park / Mt. Paran\n30305 · 30342 — Buckhead-adjacent",
      developers: "Goodwin — $600k–1.4M, ≥0.5 ac, CASH, <14-day close" },
    { name: "🏘️ Charlotte, NC — Infill (Phase 2)", region: "NC", tier: "3", sortOrder: 23, lat: 35.2271, lng: -80.8431,
      summary: "Phase 2 — BUYERS FIRST, then pull. Do not mail until the builder list exists.",
      neighborhoods: "28205 · 28206 · 28208 · 28216\n28209 · 28211",
      developers: "(build the builder list before pulling)" },
    { name: "🌲 Hot Springs, AR — Rec Land", region: "AR", tier: "1", sortOrder: 24, lat: 34.5037, lng: -93.0552,
      summary: "Garland County — lake draw, 1–3 hrs from Little Rock (the metro we SELL to). Run Hunter's 4-question zoning call before any mail; 71909 POA pockets need the HOA check. Filters: ≤5 ac · assessed ≤$10k · Zillow floor <$50k.",
      neighborhoods: "Garland County — Hot Springs\n71909 — Hot Springs Village (POA / HOA check!)\nSell metro: Little Rock",
      developers: "Buyers = CONSUMERS — FB Marketplace + Craigslist, listed in Little Rock\nExits: cash or CFD (~$1k down + ~$500/mo — see CFD Notes)" },
    { name: "🌲 Cherokee Village, AR — Rec Land", region: "AR", tier: "2", sortOrder: 25, lat: 36.2984, lng: -91.5157,
      summary: "Sharp / Fulton County. Zillow floor under $50k, sell-through near 1:1. Zoning call (camping / min build / mobile homes / STR) before pulling.",
      neighborhoods: "Sharp County · Fulton County\nSell metro: Little Rock / Memphis",
      developers: "Buyers = CONSUMERS — marketplace listings in the metro\nExits: cash or CFD" },
    { name: "🌲 Eufaula, OK — Rec Land", region: "OK", tier: "2", sortOrder: 26, lat: 35.2873, lng: -95.5825,
      summary: "McIntosh County — Lake Eufaula draw, ~1.5 hrs from Tulsa. Zoning call first; same rec filters (≤5 ac, assessed ≤$10k).",
      neighborhoods: "McIntosh County — Eufaula / Lake Eufaula\nSell metros: Tulsa · OKC",
      developers: "Buyers = CONSUMERS — marketplace listings in Tulsa/OKC\nExits: cash or CFD" },
  ];

  const BUILDERS_PACK = [
    { name: "Dalamar Homes", market: "Nashville, TN", region: "TN", buyBox: "Infill lots <$120k, 0.2 ac+, buys 10–40 lot packages", buyBoxAreas: "37013, 37115, 37138, 37086, 37167", companySize: "Regional", zips: "37013, 37115, 37138, 37086, 37167", pricePerLot: 120000 },
    { name: "Goodall Homes", market: "Nashville, TN", region: "TN", buyBox: "~$50k/acre, 15+ acres, within 50 miles of Nashville", buyBoxAreas: "Nashville 50-mile radius", companySize: "Regional", zips: "", pricePerLot: 0 },
    { name: "Goodwin Homes", market: "Atlanta, GA", region: "GA", buyBox: "Teardowns/lots $600k–1.4M, ≥0.5 ac, CASH, <14-day close", buyBoxAreas: "30327, 30305, 30342", companySize: "Regional", zips: "30327, 30305, 30342", pricePerLot: 1400000 },
    { name: "DR Horton (Austin)", market: "Austin, TX", region: "TX", buyBox: "Tract land — Austin metro", buyBoxAreas: "Austin metro", companySize: "National (DR Horton)", zips: "", pricePerLot: 0 },
    { name: "Pulte (Austin)", market: "Austin, TX", region: "TX", buyBox: "Tract land — Austin metro", buyBoxAreas: "Austin metro", companySize: "National", zips: "", pricePerLot: 0 },
  ];

  const [existingMarkets, existingContacts] = await Promise.all([
    db.targetMarket.findMany({ select: { name: true } }),
    db.marketContact.findMany({ select: { id: true, name: true } }),
  ]);
  const mNames = new Set(existingMarkets.map((m) => m.name.toLowerCase()));
  const firstToken = (s: string) => s.trim().split(/\s+/)[0].toLowerCase();
  const cTokens = new Set(existingContacts.map((c) => firstToken(c.name)));

  let markets = 0;
  for (const m of MARKETS_PACK) {
    if (mNames.has(m.name.toLowerCase())) continue;
    await db.targetMarket.create({ data: m });
    markets++;
  }

  let builders = 0;
  const landFlags = await readBuyerLand();
  for (const b of BUILDERS_PACK) {
    if (cTokens.has(firstToken(b.name))) continue; // likely already on the buyer list — don't duplicate
    const row = await db.marketContact.create({
      data: {
        name: b.name, category: "luxury", type: "developer", vetStage: "to_vet",
        market: b.market, region: b.region, buyBox: b.buyBox, buyBoxAreas: b.buyBoxAreas,
        companySize: b.companySize, status: "Buy Box (course research)",
      },
    });
    landFlags[row.id] = { isLandBuyer: true, ...(b.zips ? { targetZips: b.zips } : {}), ...(b.pricePerLot ? { pricePerLot: b.pricePerLot } : {}) };
    builders++;
  }
  if (builders > 0) {
    const row = await db.resource.findFirst({ where: { category: "__buyer_land__" } });
    if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(landFlags) } });
    else await db.resource.create({ data: { title: "buyer-land", category: "__buyer_land__", url: "", description: JSON.stringify(landFlags) } });
  }

  revalidatePath("/marketing");
  revalidatePath("/vetting");
  redirect(`/marketing?landpack=${markets}-${builders}`);
}

// ── Land buy-box per vetted buyer (JSON side-store; feeds cascade ranking) ────
const BUYER_LAND_CAT = "__buyer_land__";
export async function readBuyerLand(): Promise<Record<string, BuyerLand>> {
  const row = await db.resource.findFirst({ where: { category: BUYER_LAND_CAT } }).catch(() => null);
  if (!row) return {};
  try { return JSON.parse(row.description || "{}"); } catch { return {}; }
}
export async function saveBuyerLand(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const buyerId = String(formData.get("buyerId") ?? "");
  if (!buyerId) return;
  const num = (k: string) => { const n = Number(String(formData.get(k) ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(n) && n > 0 ? n : undefined; };
  const str = (k: string) => { const s = String(formData.get(k) ?? "").trim(); return s || undefined; };
  // Full standard-interview record (Jon 2026-09-21) — the form submits every
  // field, so a wholesale replace both saves and clears correctly.
  const landTypes = formData.getAll("landTypes").map(String).map((s) => s.trim()).filter(Boolean).join(", ") || undefined;
  const featuresWanted = formData.getAll("featuresWanted").map(String).map((s) => s.trim()).filter(Boolean).join(", ") || undefined;
  const rec: BuyerLand = {
    isLandBuyer: formData.get("isLandBuyer") === "on" ? true : undefined,
    buyStates: str("buyStates"), buyCounties: str("buyCounties"), buyCities: str("buyCities"), targetZips: str("targetZips"),
    landTypes, featuresWanted, lotMin: num("lotMin"), lotMax: num("lotMax"), acresTypical: str("acresTypical"),
    utilities: str("utilities"), zoningPref: str("zoningPref"),
    priceMin: num("priceMin"), priceMax: num("priceMax"), pricePerLot: num("pricePerLot"), closeSpeed: str("closeSpeed"),
    lotsPerYear: num("lotsPerYear"), permits12mo: num("permits12mo"),
    builderType: str("builderType"), dealBreakers: str("dealBreakers"), notes: str("notes"),
  };
  const cleaned = Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== undefined)) as BuyerLand;
  const map = await readBuyerLand();
  if (Object.keys(cleaned).length === 0) delete map[buyerId];
  else map[buyerId] = cleaned;
  const row = await db.resource.findFirst({ where: { category: BUYER_LAND_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(map) } });
  else await db.resource.create({ data: { title: "buyer-land", category: BUYER_LAND_CAT, url: "", description: JSON.stringify(map) } });
  // Keep the auto coverage map in sync with what was just saved (after the
  // response, so the save stays snappy — same pattern as recording moves).
  after(() => import("@/lib/geo/automaps").then(({ refreshAutoMaps }) => refreshAutoMaps({ onlyBuyerId: buyerId, limit: 1 })).catch(() => {}));
  revalidatePath("/marketing");
  revalidatePath("/deals");
  redirect("/marketing?saved=1#interviews");
}

// ── Land details on deals (no schema migration — JSON side-store keyed by deal id) ──
// The land pivot needs structured diligence fields the house deal record never had
// (APN, county, acreage, zoning, access, utilities, flood/wetlands, back taxes) plus
// land-specific fallout reasons. Stored as one JSON blob in Resource __deal_land__.
const DEAL_LAND_CAT = "__deal_land__";
export async function readDealLand(): Promise<Record<string, DealLand>> {
  const row = await db.resource.findFirst({ where: { category: DEAL_LAND_CAT } }).catch(() => null);
  if (!row) return {};
  try { return JSON.parse(row.description || "{}"); } catch { return {}; }
}
export async function saveDealLand(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !(isManager(me) || me.position === "dispositions" || me.position === "acquisitions")) return;
  const dealId = String(formData.get("dealId") ?? "");
  if (!dealId) return;
  const g = (k: string) => String(formData.get(k) ?? "").trim();
  const rec: DealLand = {
    apn: g("apn"), county: g("county"), acreage: g("acreage"), lotSqFt: g("lotSqFt"), zoning: g("zoning"),
    legalAccess: g("legalAccess"), physicalAccess: g("physicalAccess"), water: g("water"), sewer: g("sewer"), power: g("power"),
    floodZone: g("floodZone"), wetlandsPct: g("wetlandsPct"), slope: g("slope"), hoa: g("hoa"), backTaxes: g("backTaxes"),
    occupied: g("occupied"), species: g("species"), preComped: g("preComped"), priced: g("priced"),
    falloutReason: g("falloutReason"),
  };
  // Drop empty fields so the blob stays lean; delete the key entirely if all blank.
  const cleaned: DealLand = Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== "")) as DealLand;
  const map = await readDealLand();
  if (Object.keys(cleaned).length === 0) delete map[dealId];
  else map[dealId] = cleaned;
  const row = await db.resource.findFirst({ where: { category: DEAL_LAND_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(map) } });
  else await db.resource.create({ data: { title: "deal-land", category: DEAL_LAND_CAT, url: "", description: JSON.stringify(map) } });
  revalidatePath("/deals");
  redirect("/deals?saved=1");
}

// ── Automated cascade: arm / stop a deal's auto-send waterfall ────────────────
export async function armCascade(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  if (!dealId) return;
  const { armDeal } = await import("@/lib/cascade");
  const r = await armDeal(dealId, me?.name ?? "manager");
  revalidatePath("/deals");
  redirect(`/deals?cascade=${r.sent > 0 ? "armed" : "noone"}`);
}
export async function stopCascade(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  if (!dealId) return;
  const { stopDeal } = await import("@/lib/cascade");
  await stopDeal(dealId);
  revalidatePath("/deals");
  redirect("/deals?cascade=stopped");
}

export async function saveTeamProfile(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return; // Jon only
  const userId = String(formData.get("userId") ?? "") || null;
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return;
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const data = {
    name,
    birthday: str("birthday"), phone: str("phone"), address: str("address"),
    startDate: str("startDate"), lastPromotion: str("lastPromotion"),
    payScale: str("payScale"), payPeriod: str("payPeriod"),
    payMethod: str("payMethod") || "Wise", payDetails: str("payDetails"),
    about: str("about"), performance: str("performance"),
  };
  if (userId) await db.teamProfile.upsert({ where: { userId }, update: data, create: { userId, ...data } });
  else await db.teamProfile.create({ data });
  revalidatePath("/team-roster");
  redirect("/team-roster?saved=1");
}

// --- EOS Rocks (quarterly priorities) ---------------------------------------

/** Add a Rock. Anyone signed in can add one they own; managers can add company
 *  rocks or assign to anyone. Quarter/due default to the current quarter. */
export async function addRock(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const title = String(formData.get("title") ?? "").trim();
  if (!title) redirect("/rocks?empty=1");
  const leader = isManager(me);
  const settings = await getSettings();
  const today = todayStr(settings.orgTimezone);
  const isCompany = leader && String(formData.get("isCompany") ?? "") === "on";
  const owner = isCompany ? "" : (leader ? String(formData.get("owner") ?? "").trim() || me.name : me.name);
  const quarter = String(formData.get("quarter") ?? "").trim() || quarterOf(today);
  const dueDate = String(formData.get("dueDate") ?? "").trim() || quarterEnd(today);
  const milestones = String(formData.get("milestones") ?? "").trim();
  await db.rock.create({ data: { title, owner, isCompany, quarter, dueDate, milestones } });
  revalidatePath("/rocks");
  redirect("/rocks?saved=1");
}

/** Update a Rock's status + progress. The owner or any manager can do this. */
export async function updateRockStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const rock = await db.rock.findUnique({ where: { id } });
  if (!rock) return;
  if (!isManager(me) && rock.owner !== me.name) return; // only your rock (or leadership)
  const status = String(formData.get("status") ?? rock.status).trim();
  const progressRaw = formData.get("progress");
  const progress = progressRaw != null ? Math.max(0, Math.min(100, Number(progressRaw) || 0)) : rock.progress;
  await db.rock.update({ where: { id }, data: { status, progress: status === "done" ? 100 : progress } });
  revalidatePath("/rocks");
  redirect("/rocks");
}

/** Edit a Rock's core fields — managers only. */
export async function editRock(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const isCompany = str("isCompany") === "on";
  await db.rock.update({ where: { id }, data: {
    title: str("title"), owner: isCompany ? "" : str("owner"), isCompany,
    quarter: str("quarter"), dueDate: str("dueDate"),
    milestones: str("milestones"), notes: str("notes"),
  } });
  revalidatePath("/rocks");
  redirect("/rocks");
}

/** Delete a Rock — managers only. */
export async function deleteRock(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.rock.delete({ where: { id } });
  revalidatePath("/rocks");
  redirect("/rocks");
}

// --- Software & logins directory — OWNER curates, team reads ----------------
// NOTE: there is deliberately no password field. Secrets live in the team
// password manager; this only stores where to find them.

export async function saveSoftware(formData: FormData) {
  const me = await getCurrentUser();
  if (!canCurateSoftware(me)) return;
  const id = String(formData.get("id") ?? "");
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const name = str("name");
  if (!name) return;
  const data: Record<string, unknown> = {
    name, category: str("category") || "Other", url: str("url"), loginEmail: str("loginEmail"),
    vaultRef: str("vaultRef"), vaultUrl: str("vaultUrl"), mfa: str("mfa"),
    owner: str("owner"), accessList: str("accessList"), plan: str("plan"),
    monthlyCost: str("monthlyCost"), billingCycle: str("billingCycle"), renewalDate: str("renewalDate"),
    notes: str("notes"), sortOrder: Number(formData.get("sortOrder")) || 0,
  };

  // Encrypt the password only if a new one was typed; blank leaves it unchanged.
  const secretPlain = String(formData.get("secret") ?? "");
  if (secretPlain.trim()) {
    if (!vaultConfigured()) redirect("/software?novault=1");
    data.secret = encryptSecret(secretPlain.trim());
  }

  if (id) await db.software.update({ where: { id }, data });
  else await db.software.create({ data: data as Parameters<typeof db.software.create>[0]["data"] });
  revalidatePath("/software");
  redirect("/software?saved=1");
}

/** Remove the stored password for a tool (keep the rest of the entry). */
export async function clearSecret(formData: FormData) {
  const me = await getCurrentUser();
  if (!canCurateSoftware(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.software.update({ where: { id }, data: { secret: "" } });
  revalidatePath("/software");
  redirect("/software");
}

export async function deleteSoftware(formData: FormData) {
  const me = await getCurrentUser();
  if (!canCurateSoftware(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.software.delete({ where: { id } });
  revalidatePath("/software");
  redirect("/software");
}

// --- EOS Accountability Chart (Seats + GWC) — OWNER ONLY --------------------

export async function saveSeat(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const title = str("title");
  if (!title) return;
  const parentId = str("parentId") || null;
  const sortOrder = Number(formData.get("sortOrder")) || 0;
  const data = {
    title, holder: str("holder"), roles: str("roles"), parentId, sortOrder,
    gwcGet: str("gwcGet"), gwcWant: str("gwcWant"), gwcCapacity: str("gwcCapacity"), gwcNote: str("gwcNote"),
    piProfile: str("piProfile"), piTagline: str("piTagline"), piSummary: str("piSummary"),
    iq: str("iq"), ei: str("ei"), assessedOn: str("assessedOn"), roleFit: str("roleFit"),
  };
  if (id) await db.seat.update({ where: { id }, data });
  else await db.seat.create({ data });
  revalidatePath("/team-roster");
  redirect("/team-roster?saved=1#chart");
}

export async function deleteSeat(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) {
    await db.seat.updateMany({ where: { parentId: id }, data: { parentId: null } });
    await db.seat.delete({ where: { id } });
  }
  revalidatePath("/team-roster");
  redirect("/team-roster#chart");
}

// --- EOS V/TO (Vision/Traction Organizer) — OWNER edits, team reads ---------

export async function saveVto(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return; // owner-only edit
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const data = {
    coreValues: str("coreValues"), purpose: str("purpose"), niche: str("niche"),
    tenYearTarget: str("tenYearTarget"), targetMarket: str("targetMarket"),
    uniques: str("uniques"), provenProcess: str("provenProcess"), guarantee: str("guarantee"),
    threeYrDate: str("threeYrDate"), threeYrRevenue: str("threeYrRevenue"), threeYrProfit: str("threeYrProfit"),
    threeYrMeasurables: str("threeYrMeasurables"), threeYrPicture: str("threeYrPicture"),
    oneYrDate: str("oneYrDate"), oneYrRevenue: str("oneYrRevenue"), oneYrProfit: str("oneYrProfit"),
    oneYrMeasurables: str("oneYrMeasurables"), oneYrGoals: str("oneYrGoals"),
  };
  await db.vto.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/vto");
  redirect("/vto?saved=1");
}

// --- EOS Issues + To-Dos (IDS) ----------------------------------------------

/** Raise an issue — anyone signed in. */
export async function addIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const title = String(formData.get("title") ?? "").trim();
  if (!title) redirect("/issues?empty=1");
  const detail = String(formData.get("detail") ?? "").trim();
  const scope = String(formData.get("scope") ?? "leadership").trim() || "leadership";
  const owner = isManager(me) ? String(formData.get("owner") ?? "").trim() : "";
  await db.issue.create({ data: { title, detail, scope, owner, raisedBy: me.name } });
  revalidatePath("/issues");
  redirect("/issues?raised=1");
}

/** Bump an issue to the top of the priority order (leadership). */
export async function bumpIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const top = await db.issue.findFirst({ where: { status: "open" }, orderBy: { priority: "desc" } });
  await db.issue.update({ where: { id }, data: { priority: (top?.priority ?? 0) + 1 } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Solve an issue (IDS) — owner or leadership. Optionally spawns a To-Do. */
export async function solveIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const issue = await db.issue.findUnique({ where: { id } });
  if (!issue) return;
  if (!isManager(me) && issue.owner !== me.name && issue.raisedBy !== me.name) return;
  const solveNote = String(formData.get("solveNote") ?? "").trim();
  await db.issue.update({ where: { id }, data: { status: "solved", solveNote } });

  // Solving often produces a 7-day action item.
  const todoText = String(formData.get("todoText") ?? "").trim();
  if (todoText) {
    const settings = await getSettings();
    const today = todayStr(settings.orgTimezone);
    let due = String(formData.get("todoDue") ?? "").trim();
    if (!due) {
      const d = new Date(today + "T00:00:00");
      d.setDate(d.getDate() + 7);
      due = d.toISOString().slice(0, 10);
    }
    const todoOwner = String(formData.get("todoOwner") ?? "").trim() || issue.owner;
    await db.toDo.create({ data: { text: todoText, owner: todoOwner, dueDate: due, fromIssue: id } });
  }
  revalidatePath("/issues");
  redirect("/issues");
}

/** Drop an issue without solving (not worth it / out of scope). */
export async function dropIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const issue = await db.issue.findUnique({ where: { id } });
  if (!issue) return;
  if (!isManager(me) && issue.owner !== me.name && issue.raisedBy !== me.name) return;
  await db.issue.update({ where: { id }, data: { status: "dropped" } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Reopen a solved/dropped issue — leadership. */
export async function reopenIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.issue.update({ where: { id }, data: { status: "open" } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Delete an issue — leadership. */
export async function deleteIssue(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.issue.delete({ where: { id } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Add a standalone To-Do — anyone signed in. */
export async function addToDo(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const text = String(formData.get("text") ?? "").trim();
  if (!text) redirect("/issues");
  const owner = String(formData.get("owner") ?? "").trim() || me.name;
  const dueDate = String(formData.get("dueDate") ?? "").trim();
  await db.toDo.create({ data: { text, owner, dueDate } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Toggle a To-Do done/not-done — anyone signed in. */
export async function toggleToDo(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const todo = await db.toDo.findUnique({ where: { id } });
  if (todo) await db.toDo.update({ where: { id }, data: { done: !todo.done } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Delete a To-Do — leadership. */
export async function deleteToDo(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.toDo.delete({ where: { id } });
  revalidatePath("/issues");
  redirect("/issues");
}

/** Add a Monday-Meeting training tip to the backlog. Managers only. */
export async function saveTrainingTip(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const text = String(formData.get("text") ?? "").trim();
  if (!text) return;
  const kpiKey = String(formData.get("kpiKey") ?? "").trim();
  await db.trainingTip.create({ data: { text, kpiKey } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Tip#edit");
}

/** Delete a training tip. Managers only. */
export async function deleteTrainingTip(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.trainingTip.delete({ where: { id } });
  revalidatePath("/meeting");
  redirect("/meeting?saved=Tip#edit");
}

export async function saveUser(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const role = String(formData.get("role") ?? "rep");
  const position = String(formData.get("position") ?? "");
  const note = String(formData.get("note") ?? "").trim();
  const active = formData.get("active") === "on";
  const tracksInternet = formData.get("tracksInternet") === "on";
  // "off the time clock" = irregularSchedule: hidden from the availability board,
  // time card, break/outage inputs, presence, and payday (PH team only inputs
  // those — Jon 2026-09-25 for Nick).
  const irregularSchedule = formData.get("irregularSchedule") === "on";
  if (!name || !email) return;
  const data = { name, email, role, position, note, active, tracksInternet, irregularSchedule };
  if (id) {
    await db.user.update({ where: { id }, data });
  } else {
    // New reps start on the restricted default template (Jon's rule): only the
    // NEW_REP_ALLOWED sections visible, no Markets & Buyers, and C-Suite/pay is
    // name-locked anyway. The owner widens access in Access preview as they ramp.
    await db.user.create({ data: { ...data, navHidden: defaultNewRepNavHidden(), accessMarketing: false } });
  }
  revalidatePath("/admin");
  revalidatePath("/entry");
  revalidatePath("/dashboard");
  redirect(`/admin?saved=${encodeURIComponent(name)}`);
}

/**
 * Revoke a person's access NOW (offboarding / insider-threat kill switch).
 * Deactivates them in-app (signed out on next request) AND bans their Supabase
 * login so a saved password or live session can't get back in. Owner-only.
 */
export async function revokeTeamAccess(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id || id === me.id) return; // never lock yourself out
  const u = await db.user.findUnique({ where: { id } });
  if (!u) return;
  await db.user.update({ where: { id }, data: { active: false } });
  if (adminConfigured() && u.email) {
    const authId = await findAuthUserByEmail(u.email);
    if (authId) {
      const admin = createAdminClient();
      await admin.auth.admin.updateUserById(authId, { ban_duration: "876000h" }).catch(() => {});
    }
  }
  // 👥 Off-boarding trigger (Jon 2026-10-08): pull them out of every Google
  // Chat space automatically — fire-and-forget, never blocks the revoke.
  if (u.email) {
    (async () => {
      const { offboardFromAllChats, logChatRosterChange } = await import("@/lib/chat-members");
      const res = await offboardFromAllChats(u.email);
      await logChatRosterChange(`off-boarded ${u.email}: ${JSON.stringify(res)}`);
    })().catch(() => {});
  }

  // Spin up a mandatory offboarding checklist — fixed steps + every shared tool
  // this person had access to (so passwords get changed / access removed).
  const first = u.name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const software = await db.software.findMany({ select: { name: true, accessList: true } });
  const shared = software.filter((s) => (s.accessList || "").toLowerCase().includes(first) || (s.accessList || "").toLowerCase().includes(u.name.toLowerCase()));
  const fixed = [
    "✅ App (War Room) access revoked — confirm they're locked out",
    "Remove Google Workspace / Gmail account access (Admin console)",
    "Change the shared Gmail / email password",
    "Remove them from all Google Chat spaces",
    "Remove from shared Google Drive folders & Calendars",
    "Reassign their active deals & leads to another rep",
    "Collect any company devices / equipment",
  ];
  const fromTools = shared.map((s) => `Change password & remove access — ${s.name}`);
  // Always remind about the core shared tools even if not in the registry yet.
  const core = ["PropStream", "Batch Dialer", "CRM (REI Reply)"].filter((n) => !shared.some((s) => s.name.toLowerCase().includes(n.split(" ")[0].toLowerCase())));
  const coreTasks = core.map((n) => `Change password & remove access — ${n}`);
  const labels = [...fixed, ...fromTools, ...coreTasks];
  await db.offboarding.create({
    data: { userId: u.id, name: u.name, startedBy: me.name, tasks: { create: labels.map((label, i) => ({ label, sortOrder: i })) } },
  });

  revalidatePath("/admin");
  redirect("/admin?saved=Access%20revoked%20%E2%80%94%20complete%20the%20offboarding%20checklist#offboarding");
}

export async function toggleOffboardingTask(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const task = await db.offboardingTask.findUnique({ where: { id } });
  if (!task) return;
  const done = !task.done;
  await db.offboardingTask.update({ where: { id }, data: { done, doneAt: done ? new Date() : null } });
  // Mark the whole offboarding complete when nothing is left.
  const remaining = await db.offboardingTask.count({ where: { offboardingId: task.offboardingId, done: false } });
  await db.offboarding.update({ where: { id: task.offboardingId }, data: { completedAt: remaining === 0 ? new Date() : null } });
  revalidatePath("/admin");
}

/**
 * Permanently delete a person AND all their data (entries, targets, alerts,
 * PIPs, tickets). ADMIN-ONLY and destructive — guarded so it only works on an
 * already-deactivated account, never on yourself. Use to fully purge a name
 * after they've left; export their KPI report first if you want the record.
 */
export async function deleteUser(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return; // destructive → admin only
  const id = String(formData.get("id") ?? "");
  if (!id || id === me?.id) return; // never delete yourself
  const u = await db.user.findUnique({ where: { id } });
  if (!u || u.active) return; // must be deactivated first (safety)
  // Accident guard: the typed confirmation must match their first name exactly.
  const confirm = String(formData.get("confirm") ?? "").trim().toLowerCase();
  const first = u.name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!confirm || confirm !== first) { redirect("/admin?saved=" + encodeURIComponent("Type their first name to confirm the erase")); }

  const { purgeUser } = await import("@/lib/user-purge");
  await purgeUser(id); // full erasure: every table, like they were never there

  revalidatePath("/admin");
  revalidatePath("/dashboard");
  revalidatePath("/schedule");
  redirect(`/admin?saved=${encodeURIComponent(u.name + " erased — all records removed")}`);
}

export async function saveKpi(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const goalRaw = String(formData.get("goalValue") ?? "").trim();
  const unit = String(formData.get("unit") ?? "count") as Unit;
  // Goal is shown in display units; convert duration minutes back to seconds.
  let goalValue: number | null = null;
  if (goalRaw !== "") {
    const n = Number(goalRaw.replace(/[$,%\s]/g, ""));
    if (!Number.isNaN(n)) goalValue = unit === "duration" ? n * 60 : n;
  }
  const goalKind = String(formData.get("goalKind") ?? "at_least");
  const data = {
    category: String(formData.get("category") ?? "blue"),
    roleKey: String(formData.get("roleKey") ?? ""),
    goalKind,
    goalValue: goalKind === "tracked" ? null : goalValue,
    active: formData.get("active") === "on",
  };
  await db.kpi.update({ where: { id }, data });
  revalidatePath("/admin");
  revalidatePath("/dashboard");
  revalidatePath("/entry");
  redirect("/admin?saved=KPI");
}

export async function createKpi(formData: FormData) {
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return;
  const unit = String(formData.get("unit") ?? "count") as Unit;
  const scope = String(formData.get("scope") ?? "per_rep");
  const goalKind = String(formData.get("goalKind") ?? "at_least");
  const goalRaw = String(formData.get("goalValue") ?? "").trim();
  let goalValue: number | null = null;
  if (goalKind !== "tracked" && goalRaw !== "") {
    const n = Number(goalRaw.replace(/[$,%\s]/g, ""));
    if (!Number.isNaN(n)) goalValue = unit === "duration" ? n * 60 : n;
  }
  // Build a stable, unique key slug from the name.
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
  let key = base || `kpi_${Date.now()}`;
  if (await db.kpi.findUnique({ where: { key } })) key = `${base}_${Date.now()}`;
  const max = await db.kpi.aggregate({ _max: { sortOrder: true } });

  await db.kpi.create({
    data: {
      key,
      name,
      emoji: String(formData.get("emoji") ?? "").trim(),
      category: String(formData.get("category") ?? "blue"),
      unit,
      scope,
      roleKey: scope === "per_rep" ? String(formData.get("roleKey") ?? "") : "",
      cadence: String(formData.get("cadence") ?? "daily"),
      goalKind,
      goalValue,
      definition: String(formData.get("definition") ?? "").trim(),
      sortOrder: (max._max.sortOrder ?? 0) + 1,
    },
  });
  revalidatePath("/admin");
  revalidatePath("/dashboard");
  revalidatePath("/entry");
  redirect(`/admin?saved=${encodeURIComponent(name)}`);
}

// --- Deals (Dispositions board) ---------------------------------------------

function numOrNull(v: FormDataEntryValue | null): number | null {
  const s = String(v ?? "").replace(/[$,\s]/g, "").trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Create or update a deal. */
export async function saveDeal(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const address = String(formData.get("address") ?? "").trim();
  if (!address) return;
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const data = {
    address,
    status: str("status") || "under_contract",
    assignedTo: str("assignedTo"),
    buyerName: str("buyerName"),
    contractPrice: numOrNull(formData.get("contractPrice")),
    askingPrice: numOrNull(formData.get("askingPrice")),
    soldPrice: numOrNull(formData.get("soldPrice")),
    assignmentFee: numOrNull(formData.get("assignmentFee")),
    dealType: str("dealType"),
    source: str("source"),
    lmAq: str("lmAq"),
    contractDate: str("contractDate"),
    contractExpiration: str("contractExpiration"),
    onMarketSince: str("onMarketSince"),
    listingSignedDate: str("listingSignedDate"),
    listingExpiration: str("listingExpiration"),
    soldDate: str("soldDate"),
    nextSteps: str("nextSteps"),
    notes: str("notes"),
  };
  if (id) {
    await db.deal.update({ where: { id }, data });
  } else {
    await db.deal.create({ data });
  }
  revalidatePath("/deals");
  revalidatePath("/report");
  redirect("/deals?saved=1");
}

/** Kanban drag: move a deal to a new pipeline stage. */
export async function setDealStatusAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  const ALLOWED = ["under_contract", "marketing", "buyer_found", "in_escrow", "closed", "dead"];
  if (!id || !ALLOWED.includes(status)) return;
  await db.deal.update({ where: { id }, data: { status } });
  revalidatePath("/deals");
  revalidatePath("/report");
}

/** Archive a deal (soft-delete: hides from board, keeps history). */
export async function archiveDeal(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (id) await db.deal.update({ where: { id }, data: { active: false } });
  revalidatePath("/deals");
  revalidatePath("/report");
  redirect("/deals?saved=1");
}

/**
 * Mark a pipeline deal CLOSED — verified by a required HUD upload.
 * Dispo reps + managers + owner can run it. Creates the ClosedDeal ledger entry
 * (with the HUD stored as proof + lead source / acquisition cost), then pulls
 * the deal off the active board.
 */
export async function closeDeal(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !(isManager(me) || me.position === "dispositions")) return;

  const dealId = String(formData.get("dealId") ?? "");
  const deal = dealId ? await db.deal.findUnique({ where: { id: dealId } }) : null;
  if (!deal) redirect("/deals?err=missing");

  const closeDate = String(formData.get("closeDate") ?? "").trim(); // YYYY-MM-DD
  const profit = numOrNull(formData.get("profit"));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(closeDate) || profit === null) redirect("/deals?err=fields");

  // HUD upload is the authentication gate — no proof, no close.
  const hud = formData.get("hud");
  if (!(hud instanceof File) || hud.size === 0) redirect("/deals?err=hud");
  const file = hud as File;
  if (file.size > 4 * 1024 * 1024) redirect("/deals?err=size");
  const okType = /pdf|image\//.test(file.type);
  if (!okType) redirect("/deals?err=type");
  const hudData = Buffer.from(await file.arrayBuffer());

  const dt = closeDate as string;
  const year = Number(dt.slice(0, 4));
  const month = Number(dt.slice(5, 7));
  const dealType = String(formData.get("dealType") ?? "assignment").trim() || "assignment";
  const leadSource = String(formData.get("leadSource") ?? "").trim();
  const acquisitionCost = numOrNull(formData.get("acquisitionCost"));
  const notes = String(formData.get("notes") ?? "").trim();

  let created = true;
  try {
    await db.closedDeal.create({
      data: {
        address: deal!.address,
        closeDate: dt,
        year,
        month,
        dealType,
        profit: profit as number,
        leadSource,
        acquisitionCost,
        notes,
        closedBy: me.name,
        dealId: deal!.id,
        hudData,
        hudName: file.name,
        hudType: file.type,
      },
    });
  } catch {
    created = false; // most likely the (address, closeDate) unique guard
  }
  if (!created) redirect("/deals?err=dup");

  await db.deal.update({
    where: { id: deal!.id },
    data: { status: "closed", soldDate: dt, assignmentFee: profit, active: false },
  });
  revalidatePath("/deals");
  revalidatePath("/closed-deals");
  revalidatePath("/trends");
  redirect("/deals?closed=1");
}

/** Save a one-off internet speed-test result as today's internet_speed KPI. */
export async function saveSpeedTest(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  const mbps = Number(formData.get("mbps"));
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(mbps)) return;
  // Resolve the internet-speed KPI the same way the entry card binds to it — by
  // roleKey "internet" — falling back to the legacy "internet_speed" slug. The
  // card shows whenever a roleKey="internet" KPI exists, but the row's generated
  // key can differ (e.g. admin-created), which previously made saves silently no-op.
  const kpi =
    (await db.kpi.findFirst({ where: { roleKey: "internet" }, orderBy: { sortOrder: "asc" } })) ??
    (await db.kpi.findUnique({ where: { key: "internet_speed" } }));
  if (!kpi) return;
  const existing = await db.entry.findFirst({ where: { kpiId: kpi.id, userId, date } });
  if (existing) {
    await db.entry.update({ where: { id: existing.id }, data: { value: mbps, enteredBy: "speedtest" } });
  } else {
    await db.entry.create({ data: { kpiId: kpi.id, userId, date, value: mbps, enteredBy: "speedtest" } });
  }
  // Append to the day's timestamped check log (__speed_checks__) so EVERY test
  // shows with its completion time — the Entry above stays the headline number.
  const logTitle = speedChecksTitle(userId, date);
  const log = await db.resource.findFirst({ where: { category: SPEED_CHECKS_CATEGORY, title: logTitle } });
  const checks = [...parseSpeedChecks(log?.description), { t: new Date().toISOString(), mbps }].slice(-48);
  if (log) {
    await db.resource.update({ where: { id: log.id }, data: { description: JSON.stringify(checks) } });
  } else {
    await db.resource.create({ data: { title: logTitle, url: "", category: SPEED_CHECKS_CATEGORY, description: JSON.stringify(checks) } });
  }
  // Record the flag in-app if below goal (no Chat/email ping — see save handler above).
  await evaluateAndRecordAlerts(date, [kpi.id]);
  revalidatePath("/entry");
  revalidatePath("/dashboard");
}

// --- PIP (Performance Improvement Plan) -------------------------------------

/** Open a new PIP for a rep+KPI (typically from a flagged candidate). */
export async function openPip(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const kpiKey = String(formData.get("kpiKey") ?? "");
  const kpiName = String(formData.get("kpiName") ?? "").trim();
  if (!userId || !kpiKey) return;
  const reason = String(formData.get("reason") ?? "").trim();
  const goalNote = String(formData.get("goalNote") ?? "").trim();
  const plan = String(formData.get("plan") ?? "").trim();
  const support = String(formData.get("support") ?? "").trim();
  const startDate = String(formData.get("startDate") ?? "").trim();
  const reviewDate = String(formData.get("reviewDate") ?? "").trim();
  // Don't duplicate an open PIP for the same rep+KPI.
  const existing = await db.pip.findFirst({ where: { userId, kpiKey, status: "open" } });
  if (existing) { revalidatePath("/pip"); redirect("/pip?saved=1"); }
  await db.pip.create({
    data: { userId, kpiKey, kpiName, reason, goalNote, plan, support, startDate, reviewDate, stage: "coaching", status: "open" },
  });

  // Generate a SUPPORTIVE draft email addressed to the rep, and send it to the
  // admin recipients (you) to review/edit/send — NOT auto-sent to the rep.
  const rep = await db.user.findUnique({ where: { id: userId } });
  if (rep && String(formData.get("emailDraft")) === "on") {
    const draft = buildPipDraft({
      repName: rep.name,
      repEmail: rep.email,
      kpiName,
      goalNote,
      plan,
      support,
      reviewDate,
    });
    const cfg = await getChannelConfig();
    const settings = await db.settings.findUnique({ where: { id: 1 } });
    const list = (settings?.weeklyEmailRecipients || cfg.emailRecipients.join(","))
      .split(/[,;\s]+/).map((x: string) => x.trim()).filter(Boolean);
    await sendEmail(
      `📝 DRAFT for ${rep.name}: ${draft.subject}`,
      draft.html,
      list.length ? { ...cfg, emailRecipients: list } : cfg,
    );
  }

  revalidatePath("/pip");
  redirect("/pip?saved=1");
}

/** Update an existing PIP (plan text, consequence, dates). */
export async function updatePip(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.pip.update({
    where: { id },
    data: {
      goalNote: String(formData.get("goalNote") ?? "").trim(),
      plan: String(formData.get("plan") ?? "").trim(),
      support: String(formData.get("support") ?? "").trim(),
      consequence: String(formData.get("consequence") ?? "").trim(),
      reviewDate: String(formData.get("reviewDate") ?? "").trim(),
    },
  });
  revalidatePath("/pip");
  redirect("/pip?saved=1");
}

/** Add a dated check-in note to a PIP. */
export async function addPipCheckin(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const note = String(formData.get("note") ?? "").trim();
  const date = String(formData.get("date") ?? "").trim();
  if (!id || !note) return;
  const pip = await db.pip.findUnique({ where: { id } });
  if (!pip) return;
  const checkins = JSON.parse(pip.checkins || "[]");
  checkins.push({ date, note });
  await db.pip.update({ where: { id }, data: { checkins: JSON.stringify(checkins) } });
  revalidatePath("/pip");
  redirect("/pip?saved=1");
}

/** Advance a PIP to the next stage, or resolve/close it. */
export async function advancePip(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  const action = String(formData.get("action") ?? ""); // advance | resolve | close
  if (!id) return;
  const pip = await db.pip.findUnique({ where: { id } });
  if (!pip) return;
  if (action === "resolve") {
    await db.pip.update({ where: { id }, data: { status: "resolved", stage: "closed" } });
  } else if (action === "close") {
    await db.pip.update({ where: { id }, data: { status: "escalated", stage: "closed" } });
  } else {
    // advance to next stage
    const order = ["coaching", "pip", "final", "closed"];
    const i = order.indexOf(pip.stage);
    const next = i >= 0 && i < order.length - 1 ? order[i + 1] : "closed";
    await db.pip.update({ where: { id }, data: { stage: next } });
  }
  revalidatePath("/pip");
  redirect("/pip?saved=1");
}

// --- Marketing directory + research (manager-curated) -----------------------

export async function saveMarketContact(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const name = str("name");
  if (!name) return;
  const num = (k: string) => { const v = parseFloat(String(formData.get(k) ?? "")); return Number.isFinite(v) ? v : null; };
  const decisionMaker = str("decisionMaker");
  // Their CRM rule: a buyer who isn't the direct decision maker is a B-rated buyer.
  let status = str("status");
  if (!status && /not direct/i.test(decisionMaker)) status = "B-rated";
  const data = {
    name, category: str("category") === "luxury" ? "luxury" : "distressed",
    type: str("type"), region: str("region"), market: str("market"), status,
    vetStage: str("vetStage") || "to_vet",
    email: str("email"), phone: str("phone"), website: str("website"),
    buyBox: str("buyBox"), buyBoxAreas: str("buyBoxAreas"),
    igHandle: str("igHandle"), bestContact: str("bestContact"),
    lastContacted: str("lastContacted"), nextFollowUp: str("nextFollowUp"), outreachLog: str("outreachLog"),
    lat: num("lat"), lng: num("lng"), notes: str("notes"),
    // structured buy-box (shared)
    company: str("company"), title: str("title"), preferredContact: str("preferredContact"),
    decisionMaker, buyingFrequency: str("buyingFrequency"), priceRange: str("priceRange"), closingSpeed: str("closingSpeed"),
    // developer
    dealType: str("dealType"), buildType: str("buildType"), minLotSize: str("minLotSize"),
    // flipper
    marketDetails: str("marketDetails"), minBeds: str("minBeds"), maxBaths: str("maxBaths"),
    propertyType: str("propertyType"), conditionTolerance: str("conditionTolerance"), needsView: str("needsView"),
    sortOrder: Number(formData.get("sortOrder")) || 0,
  };
  if (id) {
    await db.marketContact.update({ where: { id }, data });
  } else {
    // New buyer added via the full form — credit the rep so "New Buyers Added"
    // (and "Buy Boxes Captured" if a box was filled) auto-tracks like the other paths.
    const today = orgToday((await getSettings()).orgTimezone);
    const hasBox = !!(data.buyBox || data.buyBoxAreas || data.priceRange || data.minLotSize);
    await db.marketContact.create({
      data: {
        ...data,
        addedById: me!.id, addedOn: today,
        ...(hasBox ? { boxById: me!.id, boxOn: today } : {}),
      },
    });
    await rollupResearchKpis(me!.id, today);
  }
  revalidatePath("/marketing");
  revalidatePath("/vetting");
  redirect("/marketing?saved=1");
}

export async function deleteMarketContact(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await archiveBuyer(id, "removed from markets page", me?.name); // rule zero: archive, never delete
  revalidatePath("/marketing");
  redirect("/marketing");
}

/** Move a vetting prospect to a new stage (vetted / to_vet / hold / dead).
 *  Promoting to "vetted" is what graduates them into Markets & Buyers. */
export async function setBuyerStage(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const stage = String(formData.get("stage") ?? "");
  if (!id || !["to_vet", "vetted", "active", "hold", "dead"].includes(stage)) return;
  const today = orgToday((await getSettings()).orgTimezone);
  const prev = await db.marketContact.findUnique({ where: { id }, select: { vetStage: true } });
  const data: { vetStage: string; vettedById?: string; vettedOn?: string } = { vetStage: stage };
  if (stage === "vetted" && prev?.vetStage !== "vetted") { data.vettedById = me!.id; data.vettedOn = today; }
  await db.marketContact.update({ where: { id }, data });
  await rollupResearchKpis(me!.id, today);
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** Single Status dropdown on the vetting spreadsheet. Working statuses keep them
 *  in the pipeline; "vetted" graduates them to Markets & Buyers; "not_interested"
 *  archives them. */
export async function setBuyerStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!id) return;
  const WORKING = ["to_contact", "contacted", "messaged", "following_up"];
  const today = orgToday((await getSettings()).orgTimezone);
  if (WORKING.includes(status)) {
    await updateBuyer(id, { vetStatus: status, vetStage: "to_vet" }, me?.name, { field: "status" });
  } else if (status === "vetted") {
    const prev = await db.marketContact.findUnique({ where: { id }, select: { vetStage: true } });
    await updateBuyer(id, { vetStage: "vetted", ...(prev?.vetStage !== "vetted" ? { vettedById: me!.id, vettedOn: today } : {}) }, me?.name, { field: "status" });
  } else if (status === "not_interested") {
    await updateBuyer(id, { vetStage: "dead" }, me?.name, { field: "status" });
  } else return;
  await rollupResearchKpis(me!.id, today);
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** ARCHIVE a buyer/prospect (rule zero: never delete — restorable any time). */
export async function deleteProspect(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await archiveBuyer(id, String(formData.get("reason") ?? "archived from research table"), me?.name);
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** Restore an archived buyer back into the lists. */
export async function restoreProspect(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await restoreBuyer(id, me?.name);
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** Inline single-cell autosave from the spreadsheet view. Revalidates without a
 *  redirect so editing feels live (no page jump). */
export async function saveProspectField(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const field = String(formData.get("field") ?? "");
  const value = String(formData.get("value") ?? "").slice(0, 4000);
  const ALLOWED = ["name", "phone", "phone2", "email", "website", "links", "buyBoxAreas", "outreachLog"];
  if (!id || !ALLOWED.includes(field)) return;
  if (field === "name" && !value.trim()) return;
  await updateBuyer(id, { [field]: value }, me?.name, { field });
  // NO revalidatePath here on purpose: this is an inline autosave and the field already
  // shows the typed value on the client. Revalidating re-renders the whole page, which
  // jumps the scroll back to the top and adds a visible lag on every keystroke-save.
}

/** Save the CRM buy-box detail for a Buyer Research row (the expandable panel):
 *  type (developer vs fix/flip) + the dropdown fields, matching the CRM form. */
export async function saveBuyerBox(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const g = (k: string) => String(formData.get(k) ?? "").slice(0, 300);
  const category = g("category") === "luxury" ? "luxury" : "distressed";
  // "Buy box captured" = at least one real buy-box field is filled. Stamp the first
  // time it happens so it counts once toward the rep's Buy Boxes Captured KPI.
  const hasBox = [g("dealType"), g("buildType"), g("priceRange"), g("minLotSize"), g("propertyType"), g("conditionTolerance"), g("buyingFrequency")].some((x) => x.trim());
  const prev = await db.marketContact.findUnique({ where: { id }, select: { boxOn: true } });
  const today = orgToday((await getSettings()).orgTimezone);
  await db.marketContact.update({
    where: { id },
    data: {
      category,
      type: category === "luxury" ? "developer" : "flipper",
      title: g("title"), company: g("company"), preferredContact: g("preferredContact"),
      dealType: g("dealType"), buildType: g("buildType"), closingSpeed: g("closingSpeed"),
      priceRange: g("priceRange"), minLotSize: g("minLotSize"),
      propertyType: g("propertyType"), minBeds: g("minBeds"), maxBaths: g("maxBaths"),
      conditionTolerance: g("conditionTolerance"), needsView: g("needsView"), marketDetails: g("marketDetails"),
      decisionMaker: g("decisionMaker"), buyingFrequency: g("buyingFrequency"), bestContact: g("bestContact"),
      companySize: g("companySize"),
      ...(hasBox && !prev?.boxOn ? { boxById: me!.id, boxOn: today } : {}),
    },
  });
  if (hasBox && !prev?.boxOn) await rollupResearchKpis(me!.id, today);
  // 🎯 Land-niche sniper tag (reserved Resource, no migration). Empty = no change (never blanks).
  if (formData.get("__nichefield")) {
    const { nicheIdForLabel } = await import("@/lib/land-niches");
    const { setBuyerNiches } = await import("@/lib/buyer-niches");
    const ids = String(formData.get("niches") ?? "").split(",").map((s) => nicheIdForLabel(s)).filter((x): x is string => !!x);
    if (ids.length) await setBuyerNiches(id, ids);
  }
  revalidatePath("/vetting");
  revalidatePath("/markets");
}

/** Inline-edit a prospect's core fields from the spreadsheet (name, contact, area). */
export async function saveProspect(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const data = {
    name: String(formData.get("name") ?? "").trim().slice(0, 200),
    phone: String(formData.get("phone") ?? "").trim().slice(0, 120),
    email: String(formData.get("email") ?? "").trim().slice(0, 200),
    website: String(formData.get("website") ?? "").trim().slice(0, 400),
    buyBoxAreas: String(formData.get("buyBoxAreas") ?? "").trim().slice(0, 400),
    nextFollowUp: String(formData.get("nextFollowUp") ?? "").trim().slice(0, 10),
  };
  if (!data.name) return;
  if (id) {
    await db.marketContact.update({ where: { id }, data });
  } else {
    // New row — needs a target area. Credit the rep who added it (auto KPI).
    const vetArea = String(formData.get("vetArea") ?? "").trim().slice(0, 200);
    const today = orgToday((await getSettings()).orgTimezone);
    await db.marketContact.create({ data: { ...data, vetArea, category: "luxury", type: "developer", vetStage: "to_vet", vetStatus: "to_contact", addedById: me!.id, addedOn: today } });
    await rollupResearchKpis(me!.id, today);
  }
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** Log an outreach touch on a prospect: stamps last-contacted = today, appends the
 *  note to the running log, and sets the next follow-up. Mirrors a KPI touch
 *  (Buyers Contacted) so the dispo effort is captured where they actually work. */
export async function logBuyerOutreach(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  const settings = await getSettings();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: settings.orgTimezone }).format(new Date());
  const next = new Date(); next.setDate(next.getDate() + 3);
  const nextStr = new Intl.DateTimeFormat("en-CA", { timeZone: settings.orgTimezone }).format(next);
  const existing = await db.marketContact.findUnique({ where: { id }, select: { outreachLog: true, touchOn: true } });
  // One touch per lead per day — pressing 📇 again on the same lead doesn't re-count or
  // re-log. Notes still autosave separately; this just protects Developers Contacted.
  if (existing?.touchOn === today) { revalidatePath("/vetting"); revalidatePath("/marketing"); return; }
  const stamped = note ? `${today}: ${note}` : `${today}: reached out`;
  const log = existing?.outreachLog ? `${stamped}\n${existing.outreachLog}` : stamped;
  await updateBuyer(id, { lastContacted: today, nextFollowUp: nextStr, outreachLog: log.slice(0, 4000), vetStatus: "contacted", touchById: me!.id, touchOn: today }, me?.name, { field: "touch" });
  await logTouch(id, { channel: "call", note: note || "reached out" }, me?.name); // structured touch log (Phase 1)
  await rollupResearchKpis(me!.id, today); // → Developers Contacted
  revalidatePath("/vetting");
  revalidatePath("/marketing");
}

/** RentCast pull — open to the WHOLE team (Jon 2026-10-06: RentCast is the
 *  comps engine, DealMachine credits are saved for pulling leads). Every call
 *  still burns one of the hard-capped 50/month — lib/rentcast refuses #51. */
export async function pullCompsAction(formData: FormData): Promise<{
  ok: boolean; error?: string; value?: number | null; low?: number | null; high?: number | null;
  comps?: Array<{ address: string; price: number | null; acres: number | null; dom: number | null }>;
  used?: number; cap?: number;
  cached?: boolean; cachedZip?: string; cachedAgeDays?: number; // served from the land-comps area cache (no RentCast call)
}> {
  const me = await getCurrentUser();
  if (!me) return { ok: false, error: "sign in first" };
  const address = String(formData.get("address") ?? "").trim();
  if (!address) return { ok: false, error: "Enter the subject address first." };
  const land = String(formData.get("land") ?? "") === "1";
  const fresh = String(formData.get("fresh") ?? "") === "1"; // force a new RentCast pull, bypass the area cache
  const toOut = (comps: import("@/lib/rentcast").RcComp[]) =>
    comps.map((c) => ({ address: c.address, price: c.price, acres: c.lotSize != null ? Math.round((c.lotSize / 43560) * 100) / 100 : null, dom: c.daysOnMarket }));
  try {
    const { rentcastValue, rentcastUsage } = await import("@/lib/rentcast");
    // LAND: reuse this ZIP's already-pulled comps for free (Jon 2026-11-05 — avoid RentCast
    // spend; land values move slowly so area comps stay good for ~90 days). Homes skip the
    // cache (sold-ARV is address-specific, not an area number).
    if (land && !fresh) {
      const { getCachedLandComps } = await import("@/lib/land-comps-cache");
      const hit = await getCachedLandComps(address);
      if (hit) {
        const u = await rentcastUsage();
        return {
          ok: true, value: hit.value, low: hit.low, high: hit.high, used: u.used, cap: u.cap,
          comps: toOut(hit.comps), cached: true, cachedZip: hit.zip, cachedAgeDays: Math.round(hit.ageDays),
        };
      }
    }
    const est = await rentcastValue(address, me!.name, land ? "Land" : undefined);
    if (land) {
      const { saveLandComps } = await import("@/lib/land-comps-cache");
      await saveLandComps(address, est).catch(() => {}); // cache for the next underwrite in this ZIP
    }
    const u = await rentcastUsage();
    return { ok: true, value: est.value, low: est.low, high: est.high, used: u.used, cap: u.cap, comps: toOut(est.comps) };
  } catch (e) { return { ok: false, error: String(e).slice(0, 220) }; }
}

/** Save the caller's personal dashboard widget layout (hidden + order). */
export async function saveDashLayoutAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  let hidden: string[] = [], order: string[] = [];
  try { hidden = JSON.parse(String(formData.get("hidden") ?? "[]")); order = JSON.parse(String(formData.get("order") ?? "[]")); } catch { return; }
  if (!Array.isArray(hidden) || !Array.isArray(order) || hidden.length > 40 || order.length > 40) return;
  const CAT = "__dash_layout__";
  const row = await db.resource.findFirst({ where: { category: CAT } });
  let map: Record<string, { hidden: string[]; order: string[] }> = {};
  try { map = JSON.parse(row?.description || "{}"); } catch { /* fresh */ }
  map[me.id] = { hidden: hidden.map(String), order: order.map(String) };
  const description = JSON.stringify(map);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "dash-layout", category: CAT, url: "", description } });
}

/** Refresh the Direct REI outreach pulse on demand (any signed-in teammate). */
export async function refreshDreiFeedAction() {
  const me = await getCurrentUser();
  if (!me) return;
  const settings = await getSettings();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: settings.orgTimezone }).format(new Date());
  const { refreshDreiFeed } = await import("@/lib/directrei-sync");
  await refreshDreiFeed(today).catch(() => {});
  revalidatePath("/dashboard");
}

/** Phase 8: generate a draft offering packet for a deal (APNs → diligence → PDF). */
export async function generatePacketAction(formData: FormData): Promise<import("@/lib/packet/build").BuildResult> {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return { ok: false, error: "no access" };
  const dealId = String(formData.get("dealId") ?? "");
  const apns = String(formData.get("apns") ?? "").split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const state = String(formData.get("state") ?? "").trim().toUpperCase().slice(0, 2);
  const county = String(formData.get("county") ?? "").trim();
  if (!dealId || !state || !county) return { ok: false, error: "deal, state, and county are required" };
  const manual = {
    utilitiesWater: String(formData.get("utilitiesWater") ?? ""), utilitiesSewer: String(formData.get("utilitiesSewer") ?? ""),
    electric: String(formData.get("electric") ?? ""), setbacks: String(formData.get("setbacks") ?? ""),
    species: String(formData.get("species") ?? ""), notes: String(formData.get("notes") ?? ""),
  };
  const { generatePacket } = await import("@/lib/packet/build");
  const engagement = String(formData.get("engagement") ?? "") === "seller" ? "seller" as const : "contract" as const;
  const res = await generatePacket({ dealId, apns, state, county, manual, engagement, generatedBy: me?.name ?? "" });
  revalidatePath("/deals");
  return res;
}

/** Owner: manual revenue adjustment on the roster (± lifetime credit). */
export async function saveRevAdjustAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const first = String(formData.get("first") ?? "").toLowerCase().trim();
  // OVERRIDE semantics (Jon 2026-10-15): a value — including 0 — REPLACES the
  // computed revenue so Jon can zero out or hand-set a rep. BLANK clears it back
  // to the auto-computed number.
  const raw = String(formData.get("amount") ?? "").replace(/[$,\s]/g, "").trim();
  if (!first) return;
  const row = await db.resource.findFirst({ where: { category: "__roster_rev_adjust__" } });
  let map: Record<string, number> = {};
  try { map = row?.description ? JSON.parse(row.description) : {}; } catch { /* fresh */ }
  if (raw === "") delete map[first];
  else { const n = Number(raw); if (!isNaN(n)) map[first] = n; }
  const description = JSON.stringify(map);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "roster-rev-adjust", category: "__roster_rev_adjust__", url: "", description } });
  revalidatePath("/team-roster");
  redirect("/team-roster?saved=1");
}

/** Google Sheet hybrid sync — the ↻ button on /deals. */
export async function syncDispoSheetAction() {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  try {
    const { syncDispoSheet } = await import("@/lib/gsheets");
    await syncDispoSheet();
  } catch (e) {
    console.error("[sheet] sync failed:", e);
    revalidatePath("/deals");
    redirect(`/deals?sheet=${String(e).includes("SHEETS_API_DISABLED") ? "disabled" : "err"}`);
  }
  revalidatePath("/deals");
  redirect("/deals?sheet=ok");
}

/** Phase 8: approve a packet version — this is the one the cascade sends. */
export async function approvePacketAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("packetId") ?? "");
  if (!id) return;
  await db.dealPacket.update({ where: { id }, data: { approvedAt: new Date(), approvedBy: me!.name } });
  revalidatePath("/deals");
}

/** Dispo marketing checklist: toggle a step on a deal (dispo/managers). */
export async function toggleDispoStepAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  const stepKey = String(formData.get("stepKey") ?? "");
  if (!dealId || !stepKey) return;
  const { toggleDispoStep } = await import("@/lib/dispo-checklist");
  await toggleDispoStep(dealId, stepKey, me!.name);
  revalidatePath("/deals");
}

// ── Manager time-card day editing (Jon 2026-10-06: "an easier method for
// editing the day") — fix a wrong clock-in/out, add a missed punch, remove a
// stray one. Timestamps are built in the org timezone for that date.
function orgTzDate(date: string, hhmm: string, tz: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const naive = Date.parse(`${date}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`);
  const dtf = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const parts: Record<string, string> = {};
  for (const pt of dtf.formatToParts(new Date(naive))) parts[pt.type] = pt.value;
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour === 24 ? 0 : +parts.hour, +parts.minute);
  return new Date(naive - (asUtc - naive));
}

// Non-C-suite time edits land here for Jon/Viktoriia to verify
// (Jon 2026-10-07: non-C-suite can edit, but edits need leader sign-off).
async function logTimecardEdit(me: { name: string } | null, action: string, detail: string) {
  const { TIMECARD_EDITS_CAT } = await import("@/lib/timecard-edits");
  type TimecardEdit = import("@/lib/timecard-edits").TimecardEdit;
  if (!me || isCSuitePerson(me as never)) return; // C-suite edits need no verification
  const row = await db.resource.findFirst({ where: { category: TIMECARD_EDITS_CAT } });
  let list: TimecardEdit[] = [];
  try { list = JSON.parse(row?.description || "[]"); } catch { /* fresh */ }
  list.unshift({ id: Math.random().toString(36).slice(2, 10), at: new Date().toISOString(), by: me.name, action, detail });
  const description = JSON.stringify(list.slice(0, 200));
  if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
  else await db.resource.create({ data: { title: "timecard-edits", category: TIMECARD_EDITS_CAT, url: "", description } });
}

/** C-suite: sign off on a logged time edit. */
export async function verifyTimecardEditAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isCSuitePerson(me)) return;
  const { TIMECARD_EDITS_CAT } = await import("@/lib/timecard-edits");
  type TimecardEdit = import("@/lib/timecard-edits").TimecardEdit;
  const id = String(formData.get("id") ?? "");
  const row = await db.resource.findFirst({ where: { category: TIMECARD_EDITS_CAT } });
  if (!row || !id) return;
  let list: TimecardEdit[] = [];
  try { list = JSON.parse(row.description || "[]"); } catch { return; }
  const e = list.find((x) => x.id === id);
  if (!e) return;
  e.verifiedBy = me.name;
  e.verifiedAt = new Date().toISOString();
  await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(list) } });
  revalidatePath("/timecard");
}

export async function editPunchAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const hhmm = String(formData.get("time") ?? "");
  if (!id || !/^\d{2}:\d{2}$/.test(hhmm)) return;
  const punch = await db.punch.findUnique({ where: { id } });
  if (!punch) return;
  const settings = await getSettings();
  await db.punch.update({ where: { id }, data: { at: orgTzDate(punch.date, hhmm, settings.orgTimezone) } });
  const who = await db.user.findUnique({ where: { id: punch.userId }, select: { name: true } });
  await logTimecardEdit(me, "edit punch", `${who?.name ?? punch.userId} · ${punch.date} · ${punch.kind} → ${hhmm}`);
  revalidatePath("/timecard");
}

export async function addPunchAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  const kind = String(formData.get("kind") ?? "");
  const hhmm = String(formData.get("time") ?? "");
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(hhmm)) return;
  if (!["in", "out", "break_start", "break_end", "lunch_start", "lunch_end"].includes(kind)) return;
  const settings = await getSettings();
  await db.punch.create({ data: { userId, date, kind, at: orgTzDate(date, hhmm, settings.orgTimezone) } });
  const addWho = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  await logTimecardEdit(me, "add punch", `${addWho?.name ?? userId} · ${date} · ${kind} @ ${hhmm}`);
  revalidatePath("/timecard");
}

export async function deletePunchAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const punch = await db.punch.findUnique({ where: { id } });
  await db.punch.delete({ where: { id } }).catch(() => {});
  if (punch) {
    const who = await db.user.findUnique({ where: { id: punch.userId }, select: { name: true } });
    await logTimecardEdit(me, "delete punch", `${who?.name ?? punch.userId} · ${punch.date} · ${punch.kind}`);
  }
  revalidatePath("/timecard");
}

/** Managers: remove a mistakenly logged outage (Jon 2026-10-06 — marked Sharyn
 *  out by accident with no way to undo; the deducted time comes back). */
export async function deleteOutageAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.outage.delete({ where: { id } }).catch(() => {});
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

/** Phase 7: log that a deal went to a buyer by hand (call/text/portal sends
 *  the cascade didn't make). Managers + marketing. */
export async function logDealSendAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const dealId = String(formData.get("dealId") ?? "");
  const buyerId = String(formData.get("buyerId") ?? "");
  if (!dealId || !buyerId) return;
  const deal = await db.deal.findUnique({ where: { id: dealId }, select: { contractPrice: true, askingPrice: true } });
  // One send ledger: dedupe against an OPEN row for this deal+buyer (a double
  // click or "I already marked it sent" no longer counts as two sends).
  const { logDealSendOnce } = await import("@/lib/buyers/feedback");
  await logDealSendOnce({
    dealId, buyerId, channel: String(formData.get("channel") ?? "email"),
    floorPrice: deal?.contractPrice ?? null, askPrice: deal?.askingPrice ?? null, actor: me?.name ?? "",
  });
  revalidatePath("/deals");
}

/** Phase 7: record a buyer's response to a send (outcome · offer $ · pass reason). */
export async function updateDealSendAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("sendId") ?? "");
  if (!id) return;
  const offerRaw = String(formData.get("offerAmount") ?? "").replace(/[^0-9.]/g, "");
  const { setDealSendOutcome } = await import("@/lib/buyers/feedback");
  await setDealSendOutcome(id, {
    outcome: String(formData.get("outcome") ?? ""),
    offerAmount: offerRaw ? Number(offerRaw) : null,
    passReason: String(formData.get("passReason") ?? ""),
    note: String(formData.get("note") ?? "").slice(0, 300),
  }, me?.name ?? "");
  revalidatePath("/deals");
  revalidatePath("/marketing");
}

/** Phase 7: blacklist / un-blacklist a buyer (managers only; archive-style — never deleted). */
export async function toggleBlacklistAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const buyerId = String(formData.get("buyerId") ?? "");
  if (!buyerId) return;
  const { setBlacklist, clearBlacklist } = await import("@/lib/buyers/feedback");
  if (String(formData.get("off") ?? "") === "1") await clearBlacklist(buyerId, me!.name);
  else await setBlacklist(buyerId, String(formData.get("reason") ?? "").trim(), me!.name);
  revalidatePath("/deals");
  revalidatePath("/marketing");
}

/** Phase 3 cascade: geocode a deal, rank every active buyer against it, and
 *  remember the search (last 20) for the demand board. Read-only on buyers. */
export async function cascadeRank(formData: FormData): Promise<{
  ok: boolean;
  error?: string;
  geocode?: { lat: number; lng: number; formatted: string; county: string; city: string; state: string; zip: string };
  ranked?: Array<{
    id: string; name: string; company: string; type: string; phone: string; email: string;
    score: number; tier: 1 | 2 | 3; grade: "A" | "B" | "C"; builderSize: "mompop" | "big"; why: Array<{ ok: boolean | "warn"; label: string }>; geoBasis: string;
    box: null | {
      priceMin: number | null; priceMax: number | null; priceUnit: string | null; priceNotes: string; priceText: string;
      discount: number | null; acresMin: number | null; acresMax: number | null; types: string[];
      closeDays: number | null; funding: string | null; where: string[]; volumeNote: string; buyingNow: boolean | null;
      details: Array<{ label: string; value: string }>;
    };
  }>;
  nearest?: { name: string; miles: number } | null;
  excluded?: Array<{ name: string; reason: string }>;
}> {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return { ok: false, error: "no access" };
  const address = String(formData.get("address") ?? "").trim();
  if (!address) return { ok: false, error: "enter an address, area, or ZIP" };
  const price = Number(formData.get("price")) || undefined;
  const acres = Number(formData.get("acres")) || undefined;
  const assetType = String(formData.get("assetType") ?? "").trim() || undefined;

  const { geocode } = await import("@/lib/geo/geocode");
  const g = await geocode(address);
  if (!g) return { ok: false, error: `Couldn't locate “${address}” — try “City, ST” or a ZIP.` };

  // 🧲 SINGLE SOURCE OF TRUTH = the KANBAN (Jon 2026-10-27: "it should be pulling all buyers
  // that are vetted in the Kanban"). Read vetted developers (✅ Vetted) + active agents
  // (🤝 Active partner) from the dispo network pipelines — NOT the old MarketContact table —
  // so the Vetted Buyers cascade shows the SAME buyers as a deal card's Smart Match. Each card
  // carries its structured buy-box + geo (preserved by the migration) for precise ranking, and
  // a text fallback covers cards that only have free-text areas.
  const { resolveNetworkPipelines } = await import("@/lib/dispo-network");
  const { isAgentNetworkName } = await import("@/lib/dispo-buyers");
  const net = await resolveNetworkPipelines();
  const opps = net.all.length ? await db.crmOpportunity.findMany({
    where: { archivedAt: null, pipeline: { in: net.all }, stage: { in: ["vetted", "active"] } },
    select: { id: true, title: true, pipeline: true, formData: true, updatedAt: true, contact: { select: { name: true, phone: true, email: true } } },
  }) : [];
  type BB = import("@/lib/buybox/types").BuyBox;
  const { devVetScore } = await import("@/lib/dev-vetting"); // 🅰🅱🅲 vetting grade per buyer
  const { classifyBuilderSize } = await import("@/lib/builder-size"); // 🏠🏢 builder size
  const STOP = new Set(["the", "and", "for", "llc", "inc", "county", "ave", "street", "road", "drive", "lane", "blvd", "court", "circle", "unit", "ste", "usa"]);
  const cards = opps.map((o) => {
    const fd = (o.formData ?? {}) as Record<string, unknown>;
    const bb = ((fd.__buyBoxStruct ?? null) as unknown as BB | null);
    const geoc = (fd.__geoCentroid ?? null) as { lat?: number; lng?: number } | null;
    const imp = (fd.__import ?? {}) as { market?: string; buyBox?: string };
    const src = (fd.__migratedSource ?? {}) as { buyBoxAreas?: string; market?: string; buyBox?: string; priceRange?: string; type?: string; company?: string };
    const form = (fd.dev_buybox ?? fd.agent_profile ?? {}) as Record<string, string>;
    const agent = isAgentNetworkName(o.pipeline);
    const geo = bb?.geo;
    const geoParts = geo ? [...(geo.counties ?? []), ...(geo.cities ?? []), ...(geo.states ?? []), ...(geo.regions ?? []), ...(geo.zips ?? [])] : [];
    const areaText = [imp.market, form.buyCounties, form.areas, imp.buyBox, src.buyBoxAreas, src.market, src.buyBox, ...geoParts].filter(Boolean).join(" ").toLowerCase();
    return {
      id: o.id, name: o.contact?.name || o.title, company: src.company || form.brokerage || "",
      type: agent ? "agent" : (src.type || "developer"), phone: o.contact?.phone ?? "", email: o.contact?.email ?? "",
      bb, geoPolygon: (fd.__geoPolygon ?? null) as never, geoCentroidLat: geoc?.lat ?? null, geoCentroidLng: geoc?.lng ?? null,
      priceText: (form.priceRange || src.priceRange || src.buyBox || "").trim(),
      // 🗂 everything the interview / Excel import captured, so the cascade can show the
      // FULL per-field detail Jon sees in the spreadsheet (Jon 2026-10-27), not a summary.
      importBuyBox: (src.buyBox || imp.buyBox || "").trim(),
      form, // raw dev_buybox / agent_profile answers (free text per field)
      grade: devVetScore(fd, agent ? "buyer_agent" : "developer").tier, // 🅰🅱🅲
      // 🏠🏢 mom-and-pop vs big builder (Jon 2026-10-28) — team override wins.
      builderSize: classifyBuilderSize({
        name: o.contact?.name || o.title,
        override: (fd.__builderSize as string | undefined) ?? null,
        nationwide: geo?.nationwide === true,
        statesCount: geo?.states?.length ?? 0,
        volumeText: bb?.status?.volume_note || form.volume || "",
        extraText: (src.buyBox || imp.buyBox || "") + " " + (form.brokerage || src.company || ""),
      }),
      areaText, nationwide: geo?.nationwide === true, lastTouchAt: o.updatedAt as Date,
    };
  });
  const cardById = new Map(cards.map((c) => [c.id, c]));
  const { rankBuyers, nearestMiss } = await import("@/lib/buybox/match");
  const buyers = cards.map((c) => ({
    id: c.id, name: c.name, buyBox: c.bb, geoPolygon: c.geoPolygon,
    geoCentroidLat: c.geoCentroidLat, geoCentroidLng: c.geoCentroidLng, lastTouchAt: c.lastTouchAt, flags: null, blacklistedAt: null,
  }));
  const excluded: Array<{ name: string; reason: string }> = [];
  const deal = { lat: g.lat, lng: g.lng, county: g.county || undefined, city: g.city || undefined, state: g.state || undefined, zip: g.zip || undefined, price, acres, assetType };
  const geoRanked = rankBuyers(deal, buyers);
  const rankedIds = new Set(geoRanked.map((r) => r.buyer.id));
  // 📍 Text fallback (mirrors a deal card's Smart Match): a vetted buyer whose area TEXT covers
  // the deal location but who has no structured geo polygon still shows, as a near-miss.
  const tokens = [...new Set([address, g.county, g.city, g.state, g.zip].filter(Boolean).join(" ").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOP.has(t)))];
  type RankRow = (typeof geoRanked)[number];
  const textRanked = cards.filter((c) => !rankedIds.has(c.id)).map((c): RankRow | null => {
    const buyer = { id: c.id, name: c.name, buyBox: c.bb, geoPolygon: c.geoPolygon, geoCentroidLat: c.geoCentroidLat, geoCentroidLng: c.geoCentroidLng, lastTouchAt: c.lastTouchAt, flags: null, blacklistedAt: null };
    if (c.nationwide) return { buyer, score: 52, tier: 2, why: [{ ok: true, label: "🌎 buys nationwide" }], geoBasis: "nationwide" };
    const hits = tokens.filter((t) => c.areaText.includes(t));
    if (!hits.length) return null;
    return { buyer, score: Math.min(60, 38 + hits.length * 4), tier: 2, why: hits.slice(0, 3).map((h) => ({ ok: "warn", label: `📍 ${h}` })), geoBasis: "area match" };
  }).filter((x): x is RankRow => !!x);
  // 🧹 Collapse duplicate buyers (migration twins) — one per phone, else name; keep best score.
  const ranked = (() => {
    const merged = [...geoRanked, ...textRanked].sort((a, b) => b.score - a.score);
    const seenB = new Set<string>();
    return merged.filter((r) => {
      const cc = cardById.get(r.buyer.id);
      const key = (cc?.phone || "").replace(/\D/g, "").slice(-10) || (r.buyer.name || "").trim().toLowerCase();
      if (!key) return true;
      if (seenB.has(key)) return false;
      seenB.add(key); return true;
    });
  })();

  // Remember the search (cap ~20 rows — CascadeSearch is ours, not buyer data).
  try {
    await db.cascadeSearch.create({ data: {
      actor: me?.name ?? "", address, geocode: g as never, price: price ?? null, acres: acres ?? null,
      assetType: assetType ?? "", topIds: ranked.slice(0, 10).map((r) => r.buyer.id) as never,
    } });
    const old = await db.cascadeSearch.findMany({ orderBy: { at: "desc" }, skip: 20, select: { id: true } });
    if (old.length) await db.cascadeSearch.deleteMany({ where: { id: { in: old.map((o) => o.id) } } });
  } catch { /* history is best-effort */ }

  return {
    ok: true,
    geocode: g,
    excluded,
    nearest: ranked.length ? null : nearestMiss(deal, buyers),
    ranked: ranked.map((r) => {
      const c = cardById.get(r.buyer.id);
      // 💰 the buy box, summarized for the cascade row expansion — now from the kanban card.
      const bb = (c?.bb ?? null) as import("@/lib/buybox/types").BuyBox | null;
      // 💰 Price fallback to the text field so a buyer with a price but no structured box
      // doesn't read "price range unknown" (Jon 2026-10-27).
      const priceText = (c?.priceText || "").trim();
      // 🗂 FULL per-field detail (Jon 2026-10-27: "include all the notes relating to each
      // field — the Excel has more detail"). Every populated buy-box field + its notes,
      // untruncated, plus the raw imported buy-box text and any free-text interview answers
      // not already covered, so nothing from the spreadsheet is lost on the card.
      const pr = bb?.price, ge = bb?.geo, sz = bb?.size, as = bb?.asset, te = bb?.terms, st = bb?.status;
      const num = (n: number | null | undefined) => (n == null ? "" : `$${n.toLocaleString()}`);
      const list = (a?: (string | null | undefined)[]) => (a ?? []).filter(Boolean).join(", ");
      const details: Array<{ label: string; value: string }> = [];
      const addD = (label: string, value: string) => { const v = value.trim(); if (v) details.push({ label, value: v }); };
      addD("💰 Price", (pr?.min != null || pr?.max != null) ? `${num(pr?.min)} – ${num(pr?.max)}${pr?.unit ? ` (${String(pr.unit).replace(/_/g, " ")})` : ""}` : priceText);
      addD("📝 Price notes", String(pr?.notes ?? ""));
      addD("📉 Discount to market", typeof pr?.discount_to_market_pct === "number" ? `~${pr.discount_to_market_pct}%` : String(pr?.discount_to_market_pct ?? ""));
      addD("🏷 Asset types", list((as?.types ?? []).map((t) => String(t).replace(/_/g, " "))));
      addD("🚫 Won't buy", list(as?.exclusions));
      addD("📐 Acreage", (sz?.acres_min != null || sz?.acres_max != null) ? `${sz?.acres_min ?? "?"} – ${sz?.acres_max ?? "?"} acres` : "");
      addD("📐 Lots / lot size", [sz?.lots_min != null ? `${sz.lots_min}+ lots` : "", sz?.lot_sqft_min != null ? `${sz.lot_sqft_min}+ sqft` : "", (sz?.lot_width_ft ?? []).length ? `width ${list((sz?.lot_width_ft ?? []).map(String))} ft` : ""].filter(Boolean).join(" · "));
      addD("📍 Areas", list([ge?.nationwide ? "nationwide" : "", ...(ge?.regions ?? []), ...(ge?.counties ?? []), ...(ge?.cities ?? []), ...(ge?.states ?? []), ...(ge?.zips ?? [])]));
      addD("🚫 Excludes areas", list(ge?.exclusions));
      addD("🏘 Neighborhood notes", String(ge?.neighborhood_notes ?? ""));
      addD("⏱ Close speed", te?.close_days != null ? `~${te.close_days} days` : "");
      addD("💵 Funding", te?.funding ? String(te.funding).replace(/_/g, " ") : "");
      addD("✅ Proof of funds", te?.proof_of_funds == null ? "" : te.proof_of_funds ? "yes" : "no");
      addD("📦 Volume", String(st?.volume_note ?? ""));
      addD("📨 Submission requirements", list(st?.submission_requirements));
      addD("👤 Best contact", String(st?.best_contact ?? ""));
      addD("🟢 Buying now", st?.buying_now == null ? "" : st.buying_now ? "yes" : "⚠️ paused");
      // Raw interview answers not already represented as structured fields.
      const covered = new Set(["priceRange", "buyCounties", "areas", "landTypes", "buyerTypes", "lotSize", "closeSpeed", "proofOfFunds", "volume", "brokerage"]);
      for (const [k, v] of Object.entries((c?.form ?? {}) as Record<string, string>)) {
        if (covered.has(k) || !v || typeof v !== "string") continue;
        addD(`📄 ${k.replace(/([A-Z])/g, " $1").replace(/_/g, " ").toLowerCase().trim()}`, String(v));
      }
      // The raw buy-box text as imported from the spreadsheet — the catch-all so no Excel detail is lost.
      if (c?.importBuyBox && !details.some((d) => d.value === c.importBuyBox)) addD("🗂 Buy-box (as imported)", c.importBuyBox);

      const box = (bb || priceText || details.length) ? {
        priceMin: bb?.price?.min ?? null, priceMax: bb?.price?.max ?? null, priceUnit: bb?.price?.unit ?? null,
        priceText,
        priceNotes: [bb?.price?.notes, bb?.geo?.neighborhood_notes].filter(Boolean).join(" · "),
        discount: typeof bb?.price?.discount_to_market_pct === "number" ? bb.price.discount_to_market_pct : null,
        acresMin: bb?.size?.acres_min ?? null, acresMax: bb?.size?.acres_max ?? null,
        types: (bb?.asset?.types ?? []).map((t) => String(t).replace(/_/g, " ")),
        closeDays: bb?.terms?.close_days ?? null, funding: bb?.terms?.funding ?? null,
        where: [bb?.geo?.nationwide ? "nationwide" : "", ...(bb?.geo?.regions ?? []), ...(bb?.geo?.counties ?? []), ...(bb?.geo?.cities ?? []), ...(bb?.geo?.states ?? [])].filter(Boolean).slice(0, 10),
        volumeNote: bb?.status?.volume_note ?? "", buyingNow: bb?.status?.buying_now ?? null,
        details,
      } : null;
      return { id: r.buyer.id, name: r.buyer.name, company: c?.company ?? "", type: c?.type ?? "", phone: c?.phone ?? "", email: c?.email ?? "", score: r.score, tier: r.tier, grade: c?.grade ?? "C", builderSize: c?.builderSize ?? "mompop", why: r.why, geoBasis: r.geoBasis, box };
    }),
  };
}

/** The team's recent cascade searches, deduped — so a rep can re-rank a deal they already
 *  looked up with one tap instead of retyping the address/price/acres. Reads the CascadeSearch
 *  history the rank already writes (previously stored but never surfaced). */
export async function recentCascadeSearches(): Promise<{ address: string; price: number | null; acres: number | null; assetType: string; label: string; at: string }[]> {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return [];
  const rows = await db.cascadeSearch.findMany({
    orderBy: { at: "desc" }, take: 20,
    select: { address: true, price: true, acres: true, assetType: true, geocode: true, at: true },
  }).catch(() => []);
  const seen = new Set<string>();
  const out: { address: string; price: number | null; acres: number | null; assetType: string; label: string; at: string }[] = [];
  for (const r of rows) {
    const key = `${r.address.toLowerCase()}|${r.price ?? ""}|${r.acres ?? ""}|${r.assetType ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const g = (r.geocode ?? {}) as { city?: string; state?: string; county?: string };
    const label = g.city && g.state ? `${g.city}, ${g.state}` : (r.address.length > 28 ? r.address.slice(0, 28) + "…" : r.address);
    out.push({ address: r.address, price: r.price, acres: r.acres, assetType: r.assetType ?? "", label, at: r.at.toISOString() });
    if (out.length >= 8) break;
  }
  return out;
}

/** Create or edit a Target Market (neighborhood/farm). Managers/marketing only. */
export async function saveTargetMarket(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const name = String(formData.get("name") ?? "").trim().slice(0, 160);
  if (!name) return;
  const num = (k: string) => { const v = parseFloat(String(formData.get(k) ?? "")); return Number.isFinite(v) ? v : null; };
  const data = {
    name,
    region: String(formData.get("region") ?? "").trim().slice(0, 40),
    tier: String(formData.get("tier") ?? "").trim().slice(0, 4),
    score: Math.round(num("score") ?? 0),
    summary: String(formData.get("summary") ?? "").trim().slice(0, 2000),
    neighborhoods: String(formData.get("neighborhoods") ?? "").trim().slice(0, 4000),
    developers: String(formData.get("developers") ?? "").trim().slice(0, 4000),
    lat: num("lat"), lng: num("lng"),
    sortOrder: Math.round(num("sortOrder") ?? 0),
  };
  if (id) await db.targetMarket.update({ where: { id }, data });
  else await db.targetMarket.create({ data });
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}

export async function deleteTargetMarket(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.targetMarket.delete({ where: { id } });
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}

/** Team 360 — save one person's read on a teammate (or themselves) for the current quarter.
 *  Any signed-in teammate can submit; upserts so editing just updates their row. */
export async function savePeerAssessment(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const subjectId = String(formData.get("subjectId") ?? "");
  if (!subjectId) return;
  const settings = await getSettings();
  const quarter = quarterOf(todayStr(settings.orgTimezone));
  const t = (k: string, n = 600) => String(formData.get(k) ?? "").trim().slice(0, n);
  const rate = (k: string) => { const x = Math.round(Number(formData.get(k) ?? 0)); return x >= 1 && x <= 5 ? x : 0; };
  const data = {
    superpower: t("superpower", 200), strengths: t("strengths"), growth: t("growth"),
    rComm: rate("rComm"), rFollow: rate("rFollow"), rSkill: rate("rSkill"), rCoach: rate("rCoach"), rCulture: rate("rCulture"),
  };
  await db.peerAssessment.upsert({
    where: { quarter_raterId_subjectId: { quarter, raterId: me.id, subjectId } },
    update: data,
    create: { quarter, raterId: me.id, subjectId, ...data },
  });
  revalidatePath("/team-360");
  redirect(`/team-360?saved=${subjectId}#rate`);
}

/** JV partners — OTHER wholesalers/partners who hold buy boxes of developers we don't have
 *  direct access to. We send them deals, they route to their buyers, and we JV 50/50. Stored
 *  as MarketContact rows with type "jv_partner" so they stay completely separate from our
 *  vetted buyers/developers (never counted as developer outreach, never shown as a real buyer). */
export async function saveJvPartner(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const t = (k: string, n = 300) => String(formData.get(k) ?? "").trim().slice(0, n);
  const name = t("name", 160);
  if (!name) return;
  const data = {
    name,
    company: t("company", 160),
    email: t("email", 160),
    phone: t("phone", 60),
    region: t("region", 60),
    market: t("market", 160),
    buyBox: t("buyBox", 4000),   // which developer buy boxes they can move
    notes: t("notes", 4000),     // JV terms, who they represent, etc.
    type: "jv_partner",
    category: "jv",
    vetStage: "active",
  };
  if (id) {
    const row = await db.marketContact.findUnique({ where: { id }, select: { type: true } });
    if (row?.type !== "jv_partner") return; // guard: only edit JV partners here
    await db.marketContact.update({ where: { id }, data });
  } else {
    await db.marketContact.create({ data });
  }
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}

/** Save (or clear) a vetted buyer's buy-box AREA MAP — the detailed map Sharyn makes showing
 *  exactly where they buy. Stored in the dormant `contact` column (no schema change needed), so
 *  it survives buyer edits (saveMarketContact never writes `contact`) and shows on the big map. */
export async function saveBuyBoxMap(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  const mapUrl = String(formData.get("mapUrl") ?? "").trim().slice(0, 1000);
  if (!id) return;
  await updateBuyer(id, { contact: mapUrl }, me?.name, { field: "areaMapUrl" });
  revalidatePath("/marketing");
  redirect("/marketing?saved=1#buybox-maps");
}

export async function deleteJvPartner(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const row = await db.marketContact.findUnique({ where: { id }, select: { type: true } });
  if (row?.type !== "jv_partner") return; // safety: this action only removes JV partners
  await archiveBuyer(id, "jv partner removed", me?.name); // rule zero: archive, never delete
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}

export async function saveMarketingNotes(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const data = {
    marketingMarkets: String(formData.get("marketingMarkets") ?? "").trim(),
    marketingResearch: String(formData.get("marketingResearch") ?? "").trim(),
    outreachTemplates: String(formData.get("outreachTemplates") ?? "").trim(),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/marketing");
  redirect("/marketing?saved=1");
}

// --- Roadmap / backlog (manager-curated) ------------------------------------

export async function saveRoadmapItem(formData: FormData) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  const title = str("title");
  if (!title) return;
  const data = { title, detail: str("detail"), category: str("category") || "Other", status: str("status") || "todo", sortOrder: Number(formData.get("sortOrder")) || 0 };
  if (id) await db.roadmapItem.update({ where: { id }, data });
  else await db.roadmapItem.create({ data });
  revalidatePath("/roadmap");
  redirect("/roadmap?saved=1");
}

/** Cycle a roadmap item's status: todo -> doing -> done -> todo. */
export async function cycleRoadmapStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const item = await db.roadmapItem.findUnique({ where: { id } });
  if (!item) return;
  const next = item.status === "todo" ? "doing" : item.status === "doing" ? "done" : "todo";
  await db.roadmapItem.update({ where: { id }, data: { status: next } });
  revalidatePath("/roadmap");
  redirect("/roadmap");
}

export async function deleteRoadmapItem(formData: FormData) {
  const me = await getCurrentUser();
  if (!isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.roadmapItem.delete({ where: { id } });
  revalidatePath("/roadmap");
  redirect("/roadmap");
}

// --- Markets & Buyers: CSV bulk import (dispo team) --------------------------

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') inQ = false;
      else cell += c;
    } else {
      if (c === '"') inQ = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
      else if (c === "\r") { /* skip */ }
      else cell += c;
    }
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim() !== ""));
}

/** Bulk-add vetted developers/flippers from a CSV (file upload or pasted text). */
export async function importMarketContacts(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const file = formData.get("file") as File | null;
  let text = String(formData.get("csv") ?? "");
  if (file && typeof file.size === "number" && file.size > 0) text = await file.text();
  if (!text.trim()) redirect("/marketing?imp=empty");

  const rows = parseCsvRows(text);
  if (rows.length < 2) redirect("/marketing?imp=empty");
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const idx = (names: string[]) => { for (const n of names) { const i = header.indexOf(n); if (i >= 0) return i; } return -1; };
  const col = {
    name: idx(["name", "company", "builder"]), category: idx(["category"]), type: idx(["type", "tier"]),
    region: idx(["region"]), market: idx(["market", "city", "primary city"]), status: idx(["status"]),
    email: idx(["email"]), phone: idx(["phone"]), website: idx(["website", "web"]),
    buyBox: idx(["buybox", "buy box"]), areas: idx(["buyboxareas", "areas", "target areas", "target geography", "preferred markets", "neighborhoods"]),
    lat: idx(["lat"]), lng: idx(["lng", "lon"]), notes: idx(["notes"]),
    ig: idx(["ig", "instagram", "ighandle", "handle"]), best: idx(["bestcontact", "best contact", "best way"]),
    company: idx(["company", "dev firm", "firm"]), title: idx(["title", "role"]),
    preferredContact: idx(["preferredcontact", "preferred contact", "preferred contact method"]),
    decisionMaker: idx(["decisionmaker", "decision maker"]), buyingFrequency: idx(["buyingfrequency", "buying frequency"]),
    priceRange: idx(["pricerange", "price range", "price range per lot", "price range buy box"]), closingSpeed: idx(["closingspeed", "closing speed", "move speed"]),
    dealType: idx(["dealtype", "deal type"]), buildType: idx(["buildtype", "build type"]), minLotSize: idx(["minlotsize", "minimum lot size", "min lot"]),
    marketDetails: idx(["marketdetails", "market details"]), minBeds: idx(["minbeds", "minimum bedrooms", "min beds"]),
    maxBaths: idx(["maxbaths", "maximum bathrooms", "max baths"]), propertyType: idx(["propertytype", "property type", "property buy box type"]),
    conditionTolerance: idx(["conditiontolerance", "condition tolerance"]), needsView: idx(["needsview", "needs to view", "needs to view before offer"]),
    vetStage: idx(["vetstage", "vet stage", "vetting stage", "stage"]),
  };
  if (col.name < 0) redirect("/marketing?imp=noname");
  const stageKey = (s: string) => {
    const t = s.trim().toLowerCase();
    if (/vetted/.test(t)) return "vetted";
    if (/active/.test(t)) return "active";
    if (/hold/.test(t)) return "hold";
    if (/dead/.test(t)) return "dead";
    return "to_vet";
  };

  let n = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const g = (i: number) => (i >= 0 && i < row.length ? row[i].trim() : "");
    const name = g(col.name);
    if (!name) continue;
    const latV = parseFloat(g(col.lat)); const lngV = parseFloat(g(col.lng));
    const dm = g(col.decisionMaker);
    let status = g(col.status);
    if (!status && /not direct/i.test(dm)) status = "B-rated";
    await db.marketContact.create({ data: {
      name, category: g(col.category).toLowerCase() === "luxury" ? "luxury" : "distressed",
      type: g(col.type), region: g(col.region), market: g(col.market), status,
      vetStage: col.vetStage >= 0 ? stageKey(g(col.vetStage)) : "to_vet",
      email: g(col.email), phone: g(col.phone), website: g(col.website),
      buyBox: g(col.buyBox), buyBoxAreas: g(col.areas), notes: g(col.notes),
      igHandle: g(col.ig), bestContact: g(col.best),
      company: g(col.company), title: g(col.title), preferredContact: g(col.preferredContact),
      decisionMaker: dm, buyingFrequency: g(col.buyingFrequency), priceRange: g(col.priceRange), closingSpeed: g(col.closingSpeed),
      dealType: g(col.dealType), buildType: g(col.buildType), minLotSize: g(col.minLotSize),
      marketDetails: g(col.marketDetails), minBeds: g(col.minBeds), maxBaths: g(col.maxBaths),
      propertyType: g(col.propertyType), conditionTolerance: g(col.conditionTolerance), needsView: g(col.needsView),
      lat: Number.isFinite(latV) ? latV : null, lng: Number.isFinite(lngV) ? lngV : null,
    } });
    n++;
  }
  revalidatePath("/marketing");
  redirect(`/marketing?imp=${n}`);
}

// --- Schedule + Time card ----------------------------------------------------

const PUNCH_KINDS = ["in", "out", "break_start", "break_end", "lunch_start", "lunch_end", "meeting_start", "meeting_end", "appointment_start", "appointment_end", "errand_start", "errand_end", "training_start", "training_end", "bathroom_start", "bathroom_end"];

/** Record a time-card punch (clock in/out, break/lunch/meeting) for the current user. */
const PUNCH_CHAT: Record<string, string> = {
  in: "🟢 {name} clocked in",
  out: "⚪️ {name} ended the day",
  break_start: "🟡 {name} started a break",
  break_end: "🟢 {name} is back from break",
  lunch_start: "🍽️ {name} went to lunch",
  lunch_end: "🟢 {name} is back from lunch",
  meeting_start: "🟣 {name} is in a meeting",
  meeting_end: "🟢 {name} is out of their meeting",
  appointment_start: "🗓️ {name} is at an appointment",
  appointment_end: "🟢 {name} is back from their appointment",
  errand_start: "🚗 {name} is running an errand",
  errand_end: "🟢 {name} is back from their errand",
  training_start: "🎓 {name} is in training",
  training_end: "🟢 {name} is done with training",
  bathroom_start: "💩 {name} is on a bathroom break",
  bathroom_end: "🟢 {name} is back from the bathroom",
};

/** Current local time as minutes-from-midnight in the org timezone. */
function nowLocalMin(tz: string): number {
  const s = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}

export async function punch(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const kind = String(formData.get("kind") ?? "");
  if (!PUNCH_KINDS.includes(kind)) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  // Idempotency: ignore an accidental double-tap or a network retry of the SAME punch
  // within ~45s (this is what was double-posting "back from break" for flaky connections).
  const dup = await db.punch.findFirst({ where: { userId: me.id, date, kind, at: { gte: new Date(Date.now() - 45000) } }, select: { id: true } });
  if (dup) { revalidatePath("/schedule"); revalidatePath("/timecard"); return; }
  await db.punch.create({ data: { userId: me.id, kind, date } });
  // Logging back in auto-clears any live outage flagged for them. Atomic guard: only the
  // call that actually flips ongoing→false posts the "BACK online" message, so the 5
  // possible senders (punch / heartbeat / endOutage / presence) can't double-post.
  if (kind === "in") {
    const first = await db.outage.findFirst({ where: { userId: me.id, date, ongoing: true }, select: { kind: true } });
    const res = await db.outage.updateMany({ where: { userId: me.id, date, ongoing: true }, data: { ongoing: false, endMin: nowLocalMin(settings.orgTimezone) } });
    if (res.count > 0 && first) {
      const t = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
      sendTimecardChat(`🟢 ${me.name} is BACK online — ${first.kind === "power" ? "⚡ power" : "📶 internet"} outage cleared · ${t}`).catch(() => {});
    }
  }
  // Mirror the status change to the team Google Chat room (replaces the manual
  // "on break / back from lunch" typing the team used to do).
  const tmpl = PUNCH_CHAT[kind];
  if (tmpl) {
    const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
    sendTimecardChat(`${tmpl.replace("{name}", me.name)} · ${time}`).catch(() => {});
  }
  revalidatePath("/schedule");
}

/** Submit a time-off / day-off request for the current user. */
export async function requestTimeOff(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const type = String(formData.get("type") ?? "vacation");
  const startDate = String(formData.get("startDate") ?? "");
  let endDate = String(formData.get("endDate") ?? "");
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || endDate < startDate) endDate = startDate;
  // 👥 Managers can file time off ON BEHALF OF a teammate (Jon 2026-11-05: "Michelle's
  // off today for a prenup — put it here so it reflects on her time card"). A manager
  // picks the person; everyone else can only file their own.
  let targetId = me.id;
  let targetName = me.name;
  if (isManager(me)) {
    const forUserId = String(formData.get("forUserId") ?? "").trim();
    if (forUserId && forUserId !== me.id) {
      const u = await db.user.findUnique({ where: { id: forUserId }, select: { id: true, name: true } });
      if (u) { targetId = u.id; targetName = u.name; }
    }
  }
  // Managers' entries (their own or on behalf) are auto-approved; self-serve starts as requested.
  const status = isManager(me) ? "approved" : "requested";
  const row = await db.timeOff.create({ data: { userId: targetId, type, startDate, endDate, note, status } });
  if (status === "approved") {
    const eventId = await createTimeOffEvent({ name: targetName, type, startDate, endDate, note }).catch(() => null);
    if (eventId) await db.timeOff.update({ where: { id: row.id }, data: { gcalEventId: eventId } });
  }
  revalidatePath("/schedule");
}

/** Approve or deny a time-off request (managers only). */
export async function setTimeOffStatus(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  const status = String(formData.get("status") ?? "");
  if (!id || !["approved", "denied", "requested"].includes(status)) return;
  const row = await db.timeOff.findUnique({ where: { id }, include: { user: { select: { name: true } } } });
  if (!row) return;
  await db.timeOff.update({ where: { id }, data: { status } });
  // Sync Google Calendar: create on approve, remove if un-approved.
  if (status === "approved" && !row.gcalEventId) {
    const eventId = await createTimeOffEvent({ name: row.user.name, type: row.type, startDate: row.startDate, endDate: row.endDate, note: row.note }).catch(() => null);
    if (eventId) await db.timeOff.update({ where: { id }, data: { gcalEventId: eventId } });
  } else if (status !== "approved" && row.gcalEventId) {
    await deleteTimeOffEvent(row.gcalEventId).catch(() => {});
    await db.timeOff.update({ where: { id }, data: { gcalEventId: "" } });
  }
  revalidatePath("/schedule");
}

/** Delete a time-off entry (its owner, or any manager). */
export async function deleteTimeOff(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const row = await db.timeOff.findUnique({ where: { id } });
  if (!row) return;
  if (row.userId !== me.id && !isManager(me)) return;
  if (row.gcalEventId) await deleteTimeOffEvent(row.gcalEventId).catch(() => {});
  await db.timeOff.delete({ where: { id } });
  revalidatePath("/schedule");
}

// --- Team documents (signed agreements) — owner only -------------------------

export async function uploadTeamDoc(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const docType = String(formData.get("docType") ?? "").trim();
  const custom = String(formData.get("label") ?? "").trim();
  // Title priority: custom label (override) → doc-type dropdown → "Signed agreement".
  const label = custom || docType || "Signed agreement";
  const file = formData.get("file");
  if (!userId || !(file instanceof File) || file.size === 0) redirect("/team-roster?err=file");
  const f = file as File;
  if (f.size > 15 * 1024 * 1024) redirect("/team-roster?err=size");
  const bytes = new Uint8Array(await f.arrayBuffer());
  const mime = f.type || "application/octet-stream";
  // Offload straight to Google Drive when configured, so the doc doesn't bloat Postgres.
  const { gdriveConfigured, uploadToDrivePrivate } = await import("@/lib/gdrive");
  let stored: Uint8Array<ArrayBuffer> = bytes;
  let driveId: string | null = null;
  if (gdriveConfigured()) {
    try { driveId = await uploadToDrivePrivate(f.name, bytes, mime); stored = new Uint8Array(0); } catch { driveId = null; stored = bytes; }
  }
  const doc = await db.teamDoc.create({
    data: { userId, label, filename: f.name, contentType: mime, size: f.size, data: stored, uploadedBy: me.name },
  });
  if (driveId) { const { setDriveFile } = await import("@/lib/drive-store"); await setDriveFile(`doc:${doc.id}`, driveId); }
  revalidatePath("/team-roster");
  redirect("/team-roster?saved=Document");
}

// Owner-only: move existing HUD statements + HR docs from Postgres to private Google
// Drive (verifies the Drive copy is retrievable BEFORE freeing the Postgres bytes — the
// file is relocated, never deleted). Runs in small batches; click again to continue.
export async function offloadBlobsToDrive() {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const { gdriveConfigured, uploadToDrivePrivate, downloadFromDrive } = await import("@/lib/gdrive");
  if (!gdriveConfigured()) redirect("/closed-deals?offload=noconfig");
  const { setDriveFile } = await import("@/lib/drive-store");
  let moved = 0;
  const huds = await db.closedDeal.findMany({ where: { hudData: { not: null } }, select: { id: true, hudData: true, hudName: true, hudType: true }, take: 12 });
  for (const h of huds) {
    if (!h.hudData) continue;
    try {
      const fileId = await uploadToDrivePrivate(h.hudName || `HUD-${h.id}.pdf`, new Uint8Array(h.hudData as unknown as Buffer), h.hudType || "application/pdf");
      const back = await downloadFromDrive(fileId);
      if (!back || back.length === 0) continue; // verify before freeing
      await setDriveFile(`hud:${h.id}`, fileId);
      await db.closedDeal.update({ where: { id: h.id }, data: { hudData: null } });
      moved++;
    } catch {}
  }
  const docs = await db.teamDoc.findMany({ select: { id: true, data: true, filename: true, contentType: true }, orderBy: { createdAt: "desc" }, take: 20 });
  for (const d of docs) {
    const buf = d.data as unknown as Buffer | null;
    if (!buf || buf.length === 0) continue; // already offloaded
    try {
      const fileId = await uploadToDrivePrivate(d.filename || `doc-${d.id}`, new Uint8Array(buf), d.contentType || "application/octet-stream");
      const back = await downloadFromDrive(fileId);
      if (!back || back.length === 0) continue;
      await setDriveFile(`doc:${d.id}`, fileId);
      await db.teamDoc.update({ where: { id: d.id }, data: { data: new Uint8Array(0) } });
      moved++;
    } catch {}
  }
  revalidatePath("/closed-deals");
  redirect(`/closed-deals?offload=${moved}`);
}

export async function deleteTeamDoc(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.teamDoc.delete({ where: { id } });
  revalidatePath("/team-roster");
}

// --- Time card / payroll (Jon / Viktoriia / Enrico) --------------------------

export async function saveTimeAdjustment(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const deductHours = Math.max(0, parseFloat(String(formData.get("deductHours") ?? "0")) || 0);
  const status = String(formData.get("status") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  await db.timeAdjustment.upsert({
    where: { userId_date: { userId, date } },
    update: { deductHours, status, note },
    create: { userId, date, deductHours, status, note },
  });
  revalidatePath("/timecard");
}

export async function saveBonus(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const periodKey = String(formData.get("periodKey") ?? "");
  const amount = parseFloat(String(formData.get("amount") ?? "0")) || 0;
  const note = String(formData.get("note") ?? "").trim().slice(0, 200);
  if (!userId || !periodKey || amount === 0) return;
  await db.bonus.create({ data: { userId, periodKey, amount, note } });
  revalidatePath("/timecard");
}

export async function deleteBonus(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.bonus.delete({ where: { id } });
  revalidatePath("/timecard");
}

/** Manager-entered authoritative paid hours for a person+period (source of truth for pay). */
export async function savePayHours(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const periodKey = String(formData.get("periodKey") ?? "");
  if (!userId || !periodKey) return;
  const raw = String(formData.get("manualHours") ?? "").trim();
  const manualHours = raw === "" ? null : Math.max(0, parseFloat(raw) || 0);
  await db.payEntry.upsert({
    where: { userId_periodKey: { userId, periodKey } },
    update: { manualHours },
    create: { userId, periodKey, manualHours },
  });
  revalidatePath("/timecard");
}

/** $ discrepancy / clawback for a person+period (the Excel "Discrepancies" column). Leadership only. */
export async function savePayDiscrepancy(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const periodKey = String(formData.get("periodKey") ?? "");
  if (!userId || !periodKey) return;
  const adjustAmount = parseFloat(String(formData.get("adjustAmount") ?? "0")) || 0;
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  await db.payEntry.upsert({
    where: { userId_periodKey: { userId, periodKey } },
    update: { adjustAmount, note },
    create: { userId, periodKey, adjustAmount, note },
  });
  revalidatePath("/timecard");
}

const HHMM = /^(\d{1,2}):(\d{2})$/;
/** Convert an "HH:MM" manager-entered time to a punch timestamp today (org tz), or undefined. */
function punchAtFrom(atStr: string, date: string, tz: string): Date | undefined {
  const mins = toMinutes(atStr);
  if (mins === null) return undefined;
  return zonedTime(date, Math.floor(mins / 60), mins % 60, tz);
}

function toMinutes(s: string): number | null {
  const m = HHMM.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

/** Self-report a power / internet outage during a shift (unpaid time). */
/** Manager: put someone on break/lunch they forgot to log — records the punch live so
 *  the board shows it and it counts as unpaid time. End it when they're back. */
export async function startBreakFor(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return; // managers + pay staff
  const userId = String(formData.get("userId") ?? "");
  const kind = ["lunch", "bathroom"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "break";
  if (!userId) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const last = await db.punch.findFirst({ where: { userId, date }, orderBy: { at: "desc" }, select: { kind: true } });
  if (last && (last.kind === "break_start" || last.kind === "lunch_start" || last.kind === "meeting_start" || last.kind === "bathroom_start")) return; // already away
  const at = punchAtFrom(String(formData.get("at") ?? ""), date, settings.orgTimezone); // optional manager-entered start time
  await db.punch.create({ data: { userId, kind: `${kind}_start`, date, ...(at ? { at } : {}) } });
  const u = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  const emoji = kind === "lunch" ? "🍔" : kind === "bathroom" ? "💩" : "☕";
  sendTimecardChat(`${emoji} ${u?.name ?? "Team member"} is on ${kind} (logged by ${me!.name.split(" ")[0]}) · ${time}`).catch(() => {});
  revalidatePath("/schedule"); revalidatePath("/timecard");
}

export async function endBreakFor(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const kind = ["lunch", "bathroom"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "break";
  if (!userId) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const last = await db.punch.findFirst({ where: { userId, date }, orderBy: { at: "desc" }, select: { kind: true } });
  if (!last || last.kind !== `${kind}_start`) return; // not currently on that break/lunch
  const at = punchAtFrom(String(formData.get("at") ?? ""), date, settings.orgTimezone); // optional time they got back
  await db.punch.create({ data: { userId, kind: `${kind}_end`, date, ...(at ? { at } : {}) } });
  const u = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  sendTimecardChat(`🟢 ${u?.name ?? "Team member"} back from ${kind} · ${time}`).catch(() => {});
  revalidatePath("/schedule"); revalidatePath("/timecard");
}

/** Manager: log a break/lunch that already happened AND ended — someone forgot to clock it.
 *  Records both the start (from) and the came-back time (to) in one shot, so the whole
 *  window is captured as unpaid time without them ever showing "on break" mid-fix. */
export async function logCompletedBreak(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return; // managers + pay staff
  const userId = String(formData.get("userId") ?? "");
  const kind = ["lunch", "bathroom"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "break";
  if (!userId) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const from = punchAtFrom(String(formData.get("from") ?? ""), date, settings.orgTimezone);
  const to = punchAtFrom(String(formData.get("to") ?? ""), date, settings.orgTimezone);
  if (!from || !to || to.getTime() <= from.getTime()) return; // need a valid window (came back after they left)
  await db.punch.create({ data: { userId, kind: `${kind}_start`, date, at: from } });
  await db.punch.create({ data: { userId, kind: `${kind}_end`, date, at: to } });
  const u = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  const fmt = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  sendTimecardChat(`${kind === "lunch" ? "🍔" : "☕"} ${u?.name ?? "Team member"} ${kind} ${fmt(from)}–${fmt(to)} (logged by ${me!.name.split(" ")[0]})`).catch(() => {});
  revalidatePath("/schedule"); revalidatePath("/timecard");
}

/** Manager: end someone's shift for the day (clock them out) — e.g. they went home sick.
 *  Flips them to offline on the board and stops their worked-time clock. */
export async function endShiftFor(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return; // managers + pay staff
  const userId = String(formData.get("userId") ?? "");
  const reason = String(formData.get("reason") ?? "").trim().slice(0, 40); // optional, e.g. "sick"
  if (!userId) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const last = await db.punch.findFirst({ where: { userId, date }, orderBy: { at: "desc" }, select: { kind: true } });
  if (last?.kind === "out") return; // already ended for the day
  const at = punchAtFrom(String(formData.get("at") ?? ""), date, settings.orgTimezone); // optional time they left
  // Backdating "off for the day": any break/lunch/meeting logged at or after that time
  // no longer applies (they went home), so drop it — otherwise the later punch would keep
  // them showing "on break" instead of flipping to off. Only touches at-or-after punches.
  if (at) await db.punch.deleteMany({ where: { userId, date, at: { gte: at }, kind: { not: "in" } } });
  await db.punch.create({ data: { userId, kind: "out", date, ...(at ? { at } : {}) } });
  const u = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  sendTimecardChat(`🔴 ${u?.name ?? "Team member"} is off for the rest of the day${reason ? ` (${reason})` : ""} — ended by ${me!.name.split(" ")[0]} · ${time}`).catch(() => {});
  revalidatePath("/schedule"); revalidatePath("/timecard");
}

export async function reportOutage(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const settings = await getSettings();
  const date = String(formData.get("date") ?? "") || todayStr(settings.orgTimezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const kind = ["internet", "power", "other"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "internet";
  const startMin = toMinutes(String(formData.get("start") ?? ""));
  const endMin = toMinutes(String(formData.get("end") ?? ""));
  if (startMin === null || endMin === null || endMin <= startMin) return;
  const note = String(formData.get("note") ?? "").trim().slice(0, 300);
  // System's last heartbeat for this rep today — to cross-check the reported start.
  const detectedMin = me.lastSeenAt ? localMinOf(me.lastSeenAt.getTime(), settings.orgTimezone) : null;
  await db.outage.create({ data: { userId: me.id, date, kind, startMin, endMin, detectedMin: detectedMin ?? undefined, note } });
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

export async function deleteOutage(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const row = await db.outage.findUnique({ where: { id } });
  if (!row) return;
  if (row.userId !== me.id && !canTrackTime(me)) return;
  await db.outage.delete({ where: { id } });
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

/** Manager taps a button to flag a live outage for a rep (start time = now).
 *  It clears automatically when they punch back in, or a manager ends it. */
export async function startOutage(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return; // managers + pay staff
  const userId = String(formData.get("userId") ?? "");
  const kind = ["internet", "power", "other"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "power";
  if (!userId) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const existing = await db.outage.findFirst({ where: { userId, date, kind, ongoing: true } });
  if (existing) return; // already flagged
  const now = nowLocalMin(settings.orgTimezone);
  // Cross-check against the system's last heartbeat: if they already went silent, use that
  // real drop time as the outage start (so the reported time matches the detected disconnect).
  const u0 = await db.user.findUnique({ where: { id: userId }, select: { name: true, lastSeenAt: true } });
  const detectedMin = u0?.lastSeenAt ? localMinOf(u0.lastSeenAt.getTime(), settings.orgTimezone) : null;
  const enteredMin = toMinutes(String(formData.get("at") ?? "")); // optional manager-entered start time
  const startMin = enteredMin ?? (detectedMin !== null && now - detectedMin >= 5 ? detectedMin : now);
  const note = String(formData.get("note") ?? "").trim().slice(0, 300); // manager's override note
  await db.outage.create({ data: { userId, date, kind, startMin, endMin: Math.max(startMin + 1, now), detectedMin: detectedMin ?? undefined, ongoing: true, reportedBy: me!.name, note } });
  const u = await db.user.findUnique({ where: { id: userId }, select: { name: true } });
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  sendTimecardChat(`🔴 ${u?.name ?? "Team member"} is OFFLINE — ${kind === "power" ? "⚡ power" : kind === "internet" ? "📶 internet"  : ""} outage · ${time}`).catch(() => {});
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

/** Local minutes-from-midnight for an arbitrary epoch, in the org timezone. */
function localMinOf(ms: number, tz: string): number {
  const s = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
  const [h, m] = s.split(":").map(Number);
  return h * 60 + m;
}

/** The rep confirms a detected drop was a power/internet outage — records the window. */
export async function confirmDropOutage(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const kind = ["power", "internet", "other"].includes(String(formData.get("kind"))) ? String(formData.get("kind")) : "internet";
  const sinceMs = parseInt(String(formData.get("sinceMs") ?? ""), 10);
  if (!Number.isFinite(sinceMs)) return;
  const settings = await getSettings();
  const date = todayStr(settings.orgTimezone);
  const startMin = localMinOf(sinceMs, settings.orgTimezone);
  const endMin = Math.max(startMin + 1, nowLocalMin(settings.orgTimezone));
  await db.outage.create({ data: { userId: me.id, date, kind, startMin, endMin, detectedMin: startMin, ongoing: false, reportedBy: "auto-detected", note: "Dropped offline — confirmed by rep." } });
  const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
  sendTimecardChat(`🟢 ${me.name} is BACK online — had a ${kind === "power" ? "⚡ power" : "📶 internet"} outage (~${endMin - startMin} min) · ${time}`).catch(() => {});
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

/** Manager marks a live outage resolved (rep back online). */
export async function endOutage(formData: FormData) {
  const me = await getCurrentUser();
  if (!canTrackTime(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const settings = await getSettings();
  const row = await db.outage.findUnique({ where: { id } });
  // Only post if THIS call is the one that flips it off (count guard) — prevents the
  // manager's "Back online" + the heartbeat auto-clear from both posting.
  const res = await db.outage.updateMany({ where: { id, ongoing: true }, data: { ongoing: false, endMin: nowLocalMin(settings.orgTimezone) } });
  if (res.count > 0 && row) {
    const u = await db.user.findUnique({ where: { id: row.userId }, select: { name: true } });
    const time = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: settings.orgTimezone });
    sendTimecardChat(`🟢 ${u?.name ?? "Team member"} is BACK online — ${row.kind === "power" ? "⚡ power" : "📶 internet"} outage cleared · ${time}`).catch(() => {});
  }
  revalidatePath("/schedule");
  revalidatePath("/timecard");
}

// --- Escrow & Closing tracker (managers) --------------------------------------

const EXITS = ["assignment", "novation", "flip", "listing", "creative", "other"];
const CLOSING_STATUSES = ["escrow", "closed", "fell_through"];

export async function saveClosing(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "").trim();
  const address = String(formData.get("address") ?? "").trim().slice(0, 200);
  if (!address) return;
  const data = {
    address,
    buyer: String(formData.get("buyer") ?? "").trim().slice(0, 160),
    exit: EXITS.includes(String(formData.get("exit"))) ? String(formData.get("exit")) : "assignment",
    status: CLOSING_STATUSES.includes(String(formData.get("status"))) ? String(formData.get("status")) : "escrow",
    revenue: Math.max(0, parseFloat(String(formData.get("revenue") ?? "0")) || 0),
    source: ["ppl", "sms", "mail", "cold_call", "referral", "other", ""].includes(String(formData.get("source"))) ? String(formData.get("source")) : "",
    market: String(formData.get("market") ?? "").trim().slice(0, 80),
    falloutReason: String(formData.get("falloutReason") ?? "").trim().slice(0, 80),
    openedDate: String(formData.get("openedDate") ?? "").trim(),
    closeDate: String(formData.get("closeDate") ?? "").trim(),
    note: String(formData.get("note") ?? "").trim().slice(0, 500),
  };
  if (id) await db.closing.update({ where: { id }, data });
  else await db.closing.create({ data });
  revalidatePath("/closing");
}

export async function deleteClosing(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.closing.delete({ where: { id } });
  revalidatePath("/closing");
}

export async function addClosingExpense(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const closingId = String(formData.get("closingId") ?? "");
  const label = String(formData.get("label") ?? "").trim().slice(0, 120);
  const amount = Math.max(0, parseFloat(String(formData.get("amount") ?? "0")) || 0);
  if (!closingId || !label || amount === 0) return;
  await db.closingExpense.create({ data: { closingId, label, amount } });
  revalidatePath("/closing");
}

export async function deleteClosingExpense(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.closingExpense.delete({ where: { id } });
  revalidatePath("/closing");
}

// --- Team & individual rewards -----------------------------------------------

export async function saveReward(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return; // C-suite only (Jon / Viktoriia / Enrico)
  const id = String(formData.get("id") ?? "").trim();
  const base = String(formData.get("reward") ?? "").trim().slice(0, 200);
  if (!base) return;
  // Separate "gift link" field → stored appended to the reward text; the card auto-detects
  // the URL and renders a clickable "Order this" button. Keeps us migration-free.
  let link = String(formData.get("link") ?? "").trim().slice(0, 400);
  if (link && !/^https?:\/\//i.test(link)) link = `https://${link}`;
  const reward = link ? `${base} ${link}` : base;
  const scope = String(formData.get("scope")) === "individual" ? "individual" : "team";
  const data = {
    scope,
    userId: scope === "individual" ? String(formData.get("userId") ?? "").trim() : "",
    goal: String(formData.get("goal") ?? "").trim().slice(0, 200),
    reward,
    icon: String(formData.get("icon") ?? "🎁").trim().slice(0, 8) || "🎁",
  };
  if (id) await db.reward.update({ where: { id }, data });
  else await db.reward.create({ data });
  revalidatePath("/rewards");
}

export async function toggleRewardAchieved(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const r = await db.reward.findUnique({ where: { id } });
  if (!r) return;
  await db.reward.update({ where: { id }, data: { achieved: !r.achieved } });
  revalidatePath("/rewards");
}

export async function deleteReward(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.reward.delete({ where: { id } });
  revalidatePath("/rewards");
}

/** Any team member submits a reward they'd love to earn. */
export async function submitRewardWish(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const text = String(formData.get("text") ?? "").trim().slice(0, 300);
  if (!text) return;
  await db.rewardWish.create({ data: { userId: me.id, name: me.name, text } });
  revalidatePath("/rewards");
}

export async function deleteRewardWish(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const w = await db.rewardWish.findUnique({ where: { id } });
  if (!w) return;
  if (w.userId !== me.id && !canAccessPayroll(me)) return; // own wish or C-suite
  await db.rewardWish.delete({ where: { id } });
  revalidatePath("/rewards");
}

// --- C-suite expense tracker (P&L) -------------------------------------------

const num = (fd: FormData, key: string): number => {
  const v = String(fd.get(key) ?? "").replace(/[$,\s]/g, "");
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/** Bulk-save every line's numbers for a month, plus net sales. C-suite only. */
export async function saveExpensesBulk(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const month = String(formData.get("month") ?? "");
  if (!/^\d{4}-\d{2}$/.test(month)) return;

  const monthNote = String(formData.get("note") ?? "").slice(0, 4000);
  await db.expenseMonth.upsert({
    where: { month },
    update: { netSales: num(formData, "netSales"), note: monthNote },
    create: { month, netSales: num(formData, "netSales"), note: monthNote },
  });

  const lines = await db.expenseLine.findMany({ where: { month }, select: { id: true } });
  await Promise.all(
    lines.map((l) => {
      const wtRaw = String(formData.get(`withTax_${l.id}`) ?? "").replace(/[$,\s]/g, "");
      const withTax = wtRaw === "" ? null : (Number.isFinite(parseFloat(wtRaw)) ? parseFloat(wtRaw) : null);
      return db.expenseLine.update({
        where: { id: l.id },
        data: {
          projected: num(formData, `projected_${l.id}`),
          actual: num(formData, `actual_${l.id}`),
          withTax,
          note: String(formData.get(`note_${l.id}`) ?? "").trim().slice(0, 200),
        },
      });
    }),
  );
  revalidatePath("/expenses");
}

/** Add a custom line item to a category. C-suite only. */
export async function addExpenseLine(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const month = String(formData.get("month") ?? "");
  const category = String(formData.get("category") ?? "");
  const label = String(formData.get("label") ?? "").trim().slice(0, 120);
  if (!/^\d{4}-\d{2}$/.test(month) || !category || !label) return;
  const max = await db.expenseLine.aggregate({ where: { month, category }, _max: { sortOrder: true } });
  await db.expenseLine.upsert({
    where: { month_category_label: { month, category, label } },
    update: {},
    create: { month, category, label, sortOrder: (max._max.sortOrder ?? 0) + 1, actual: num(formData, "actual") },
  });
  revalidatePath("/expenses");
}

export async function deleteExpenseLine(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.expenseLine.delete({ where: { id } });
  revalidatePath("/expenses");
}

/** Start a new month by copying the prior month's line items (zeroed actuals). */
export async function startExpenseMonth(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessPayroll(me)) return;
  const month = String(formData.get("month") ?? "");
  const from = String(formData.get("from") ?? "");
  if (!/^\d{4}-\d{2}$/.test(month)) return;
  const existing = await db.expenseLine.count({ where: { month } });
  if (existing > 0) { revalidatePath("/expenses"); return; }
  const template = await db.expenseLine.findMany({ where: { month: from } });
  if (template.length > 0) {
    await db.expenseLine.createMany({
      data: template.map((t) => ({ month, category: t.category, label: t.label, projected: t.projected, actual: 0, sortOrder: t.sortOrder })),
      skipDuplicates: true,
    });
  }
  await db.expenseMonth.upsert({ where: { month }, update: {}, create: { month } });
  revalidatePath("/expenses");
}

// --- Monday-meeting highlights log -------------------------------------------

export async function addMeetingHighlight(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const text = String(formData.get("text") ?? "").trim().slice(0, 300);
  if (!text) return;
  const weekOf = String(formData.get("weekOf") ?? "").trim();
  await db.meetingHighlight.create({ data: { text, weekOf, addedBy: me!.name } });
  revalidatePath("/meeting");
}

export async function deleteMeetingHighlight(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.meetingHighlight.delete({ where: { id } });
  revalidatePath("/meeting");
}

// --- Daily huddle (stand-up) -------------------------------------------------

async function canEditStandup(targetUserId: string): Promise<boolean> {
  const me = await getCurrentUser();
  if (!me) return false;
  return me.id === targetUserId || isManager(me);
}

async function ensureStandup(userId: string, date: string) {
  return db.standup.upsert({ where: { userId_date: { userId, date } }, update: {}, create: { userId, date } });
}

/** Set a dispositions rep's daily focus: traditional vs developer/luxury. */
export async function setDayFocus(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  const focus = String(formData.get("focus")) === "developer" ? "developer" : "traditional";
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  if (!(await canEditStandup(userId))) return;
  await db.standup.upsert({ where: { userId_date: { userId, date } }, update: { focus }, create: { userId, date, focus } });
  revalidatePath("/entry");
  revalidatePath("/huddle");
}

export async function saveStandup(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  if (!(await canEditStandup(userId))) return;
  const data = {
    goal: String(formData.get("goal") ?? "").trim().slice(0, 500),
    pending: String(formData.get("pending") ?? "").trim().slice(0, 800),
    note: String(formData.get("note") ?? "").trim().slice(0, 1500),
    submitted: formData.get("submitted") === "on" || formData.get("submitted") === "1",
  };
  await db.standup.upsert({ where: { userId_date: { userId, date } }, update: data, create: { userId, date, ...data } });
  revalidatePath("/huddle");
}

export async function saveStandupEod(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  if (!(await canEditStandup(userId))) return;
  const data = {
    eodHit: ["hit", "partial", "miss", ""].includes(String(formData.get("eodHit"))) ? String(formData.get("eodHit")) : "",
    eodNote: String(formData.get("eodNote") ?? "").trim().slice(0, 800),
    eodFollowup: String(formData.get("eodFollowup") ?? "").trim().slice(0, 800),
  };
  await db.standup.upsert({ where: { userId_date: { userId, date } }, update: data, create: { userId, date, ...data } });
  revalidatePath("/huddle");
}

export async function addStandupItem(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  const title = String(formData.get("title") ?? "").trim().slice(0, 200);
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !title) return;
  if (!(await canEditStandup(userId))) return;
  const s = await ensureStandup(userId, date);
  await db.standupItem.create({
    data: {
      standupId: s.id,
      title,
      status: String(formData.get("status") ?? "").trim().slice(0, 120),
      roadblock: String(formData.get("roadblock") ?? "").trim().slice(0, 300),
      nextStep: String(formData.get("nextStep") ?? "").trim().slice(0, 300),
      todayAction: String(formData.get("todayAction") ?? "").trim().slice(0, 300),
    },
  });
  revalidatePath("/huddle");
}

export async function saveStandupItem(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const item = await db.standupItem.findUnique({ where: { id }, include: { standup: true } });
  if (!item || !(await canEditStandup(item.standup.userId))) return;
  await db.standupItem.update({
    where: { id },
    data: {
      status: String(formData.get("status") ?? "").trim().slice(0, 120),
      roadblock: String(formData.get("roadblock") ?? "").trim().slice(0, 300),
      nextStep: String(formData.get("nextStep") ?? "").trim().slice(0, 300),
      todayAction: String(formData.get("todayAction") ?? "").trim().slice(0, 300),
      hot: formData.get("hot") === "on" || formData.get("hot") === "1",
    },
  });
  revalidatePath("/huddle");
}

// Leader (Jon/leadership) assigns a task / note to a rep in the huddle.
export async function addHuddleTask(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const text = String(formData.get("text") ?? "").trim().slice(0, 300);
  if (!userId || !text) return;
  await db.huddleTask.create({ data: { userId, text, assignedBy: me!.name } });
  revalidatePath("/huddle");
}

export async function toggleHuddleTask(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const t = await db.huddleTask.findUnique({ where: { id } });
  if (!t) return;
  if (t.userId !== me.id && !isManager(me)) return; // rep can mark their own done; managers any
  const done = !t.done;
  await db.huddleTask.update({ where: { id }, data: { done, doneAt: done ? new Date() : null } });
  revalidatePath("/huddle");
}

export async function deleteHuddleTask(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  await db.huddleTask.delete({ where: { id } });
  revalidatePath("/huddle");
}

export async function deleteStandupItem(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const item = await db.standupItem.findUnique({ where: { id }, include: { standup: true } });
  if (!item || !(await canEditStandup(item.standup.userId))) return;
  await db.standupItem.delete({ where: { id } });
  revalidatePath("/huddle");
}

// --- Training portal ----------------------------------------------------------

export async function addTrainingFocus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const skill = String(formData.get("skill") ?? "").trim().slice(0, 120);
  if (!userId || !skill) return;
  const max = await db.trainingFocus.aggregate({ where: { userId }, _max: { priority: true } });
  await db.trainingFocus.create({ data: { userId, skill, priority: (max._max.priority ?? 0) + 1, notes: String(formData.get("notes") ?? "").trim().slice(0, 300) } });
  revalidatePath("/training");
}

export async function updateTrainingFocus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const data: { status?: string; notes?: string } = {};
  const status = String(formData.get("status") ?? "");
  if (status) data.status = status;
  if (formData.has("notes")) data.notes = String(formData.get("notes") ?? "").trim().slice(0, 300);
  await db.trainingFocus.update({ where: { id }, data });
  revalidatePath("/training");
}

export async function deleteTrainingFocus(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) { await db.trainingFocus.delete({ where: { id } }); revalidatePath("/training"); }
}

export async function addTrainingSchedule(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const focus = String(formData.get("focus") ?? "").trim().slice(0, 200);
  if (!userId || !focus) return;
  await db.trainingSchedule.create({ data: { userId, focus, cadence: String(formData.get("cadence") || "weekly"), time: String(formData.get("time") ?? "").trim().slice(0, 40) } });
  revalidatePath("/training");
}

export async function deleteTrainingSchedule(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) { await db.trainingSchedule.delete({ where: { id } }); revalidatePath("/training"); }
}

export async function logCoachingSession(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const notes = String(formData.get("notes") ?? "").trim().slice(0, 1500);
  const date = String(formData.get("date") ?? "");
  if (!userId || !notes || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const ratingRaw = parseInt(String(formData.get("rating") ?? ""), 10);
  await db.coachingSession.create({ data: {
    userId, coach: me!.name, date,
    type: String(formData.get("type") || "call_review"),
    skill: String(formData.get("skill") ?? "").trim().slice(0, 120),
    notes, nextStep: String(formData.get("nextStep") ?? "").trim().slice(0, 500),
    rating: Number.isFinite(ratingRaw) ? ratingRaw : null,
  } });
  revalidatePath("/training");
}

export async function deleteCoachingSession(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) { await db.coachingSession.delete({ where: { id } }); revalidatePath("/training"); }
}

// --- Huddle checklists (goals for today / pending from yesterday) -------------

export async function addHuddleCheck(formData: FormData) {
  const userId = String(formData.get("userId") ?? "");
  const date = String(formData.get("date") ?? "");
  const kind = String(formData.get("kind")) === "pending" ? "pending" : "goal";
  const text = String(formData.get("text") ?? "").trim().slice(0, 300);
  if (!userId || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !text) return;
  if (!(await canEditStandup(userId))) return;
  const max = await db.huddleCheck.aggregate({ where: { userId, date, kind }, _max: { sortOrder: true } });
  await db.huddleCheck.create({ data: { userId, date, kind, text, sortOrder: (max._max.sortOrder ?? 0) + 1 } });
  revalidatePath("/huddle");
}

export async function toggleHuddleCheck(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const c = await db.huddleCheck.findUnique({ where: { id } });
  if (!c) return;
  if (c.userId !== me.id && !isManager(me)) return;
  const done = !c.done;
  await db.huddleCheck.update({ where: { id }, data: { done, doneAt: done ? new Date() : null } });
  revalidatePath("/huddle");
}

export async function deleteHuddleCheck(formData: FormData) {
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const c = await db.huddleCheck.findUnique({ where: { id } });
  if (!c || !(await canEditStandup(c.userId))) return;
  await db.huddleCheck.delete({ where: { id } });
  revalidatePath("/huddle");
}

/** Save this month's marketing inputs (per-channel spend + email rates) for the Benchmarks page. */
export async function saveBenchmarkInputs(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isManager(me)) return;
  const month = String(formData.get("month") ?? "");
  if (!/^\d{4}-\d{2}$/.test(month)) return;
  const date = `${month}-01`;
  const keys = ["spend_ppl", "spend_sms", "spend_mail", "email_open_rate", "email_ctr"];
  const kpis = await db.kpi.findMany({ where: { key: { in: keys } }, select: { id: true, key: true } });
  const idByKey = new Map(kpis.map((k) => [k.key, k.id]));
  for (const key of keys) {
    const raw = formData.get(key);
    const kpiId = idByKey.get(key);
    if (!kpiId) continue;
    const str = raw == null ? "" : String(raw).trim();
    const existing = await db.entry.findFirst({ where: { kpiId, userId: null, date } });
    if (str === "") {
      if (existing) await db.entry.delete({ where: { id: existing.id } });
      continue;
    }
    const value = parseFloat(str) || 0;
    if (existing) await db.entry.update({ where: { id: existing.id }, data: { value } });
    else await db.entry.create({ data: { kpiId, userId: null, date, value, enteredBy: me.name } });
  }
  revalidatePath("/benchmarks");
}

/** Save biweekly payroll settings (anchor payday + recipients). Owner only. */
export async function savePayrollSettings(formData: FormData) {
  const me = await getCurrentUser();
  if (!me || !isAdmin(me)) return;
  const data = {
    payCycleAnchor: String(formData.get("payCycleAnchor") ?? "").trim(),
    payrollEmails: String(formData.get("payrollEmails") ?? "").trim(),
  };
  await db.settings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
  revalidatePath("/admin");
  revalidatePath("/timecard");
  redirect("/admin?saved=Payroll");
}

// --- Availability (part-time / irregular members like Ethan) ----------------

export async function addAvailability(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const date = String(formData.get("date") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const fmt = (t: string) => {
    if (!/^\d{2}:\d{2}$/.test(t)) return "";
    let [h, m] = t.split(":").map(Number);
    const ap = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${String(m).padStart(2, "0")} ${ap}`;
  };
  const from = fmt(String(formData.get("from") ?? "").trim());
  const to = fmt(String(formData.get("to") ?? "").trim());
  const raw = String(formData.get("hours") ?? "").trim();
  const hours = (from && to ? `${from} – ${to}` : from ? `from ${from}` : raw).slice(0, 60);
  const note = String(formData.get("note") ?? "").trim().slice(0, 200);
  await db.availability.create({ data: { userId: me.id, date, hours, note } });
  revalidatePath("/schedule");
}

export async function deleteAvailability(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const row = await db.availability.findUnique({ where: { id } });
  if (!row) return;
  if (row.userId !== me.id && !isManager(me)) return;
  await db.availability.delete({ where: { id } });
  revalidatePath("/schedule");
}

// ===== Culture: birthdays, work anniversaries, team-building events =====

/** Manager sets a person's birthday (MM-DD) + hire date (YYYY-MM-DD). */
export async function saveCultureDates(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const bRaw = String(formData.get("birthday") ?? "").trim();
  // Accept "YYYY-MM-DD" or "MM-DD"; store as MM-DD (year doesn't matter for birthdays).
  const birthday = bRaw ? (bRaw.length >= 10 ? bRaw.slice(5, 10) : bRaw.slice(0, 5)) : null;
  const hireRaw = String(formData.get("hireDate") ?? "").trim();
  const hireDate = /^\d{4}-\d{2}-\d{2}$/.test(hireRaw) ? hireRaw : null;
  await db.user.update({ where: { id }, data: { birthday, hireDate } });
  revalidatePath("/culture");
}

/** Add a team-building event / celebration. */
export async function addTeamEvent(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const title = String(formData.get("title") ?? "").trim().slice(0, 200);
  const date = String(formData.get("date") ?? "").trim();
  if (!title || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const kind = String(formData.get("kind") ?? "team_building");
  const notes = String(formData.get("notes") ?? "").trim().slice(0, 1000);
  await db.teamEvent.create({ data: { title, date, kind, notes, createdById: me!.id } });
  revalidatePath("/culture");
}

export async function deleteTeamEvent(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.teamEvent.delete({ where: { id } });
  revalidatePath("/culture");
}

/** Bulk-import buyers/developers using an EXPLICIT column map the user chose in the UI
 *  (CSV column index per field), so messy/varied CSVs map cleanly. */
export async function importMarketContactsMapped(formData: FormData) {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return;
  const text = String(formData.get("csv") ?? "");
  let map: Record<string, number> = {};
  try { map = JSON.parse(String(formData.get("map") ?? "{}")); } catch { map = {}; }
  if (!text.trim()) redirect("/vetting?imp=empty");
  const rows = parseCsvRows(text);
  if (rows.length < 2) redirect("/vetting?imp=empty");
  if (map.name == null || map.name < 0) redirect("/vetting?imp=noname");

  const settings = await getSettings();
  const today = orgToday(settings.orgTimezone);
  const g = (row: string[], k: string) => { const i = map[k]; return i != null && i >= 0 && i < row.length ? String(row[i] ?? "").trim() : ""; };

  // 🔁 Idempotent import (Jon 2026-10-20): skip developers we already have so the
  // nightly research sheets can be re-uploaded safely with no duplicates. Match on
  // lowercased name + last-10 phone digits (or email when there's no phone).
  const digits = (s: string) => s.replace(/[^0-9]/g, "").slice(-10);
  const keyOf = (name: string, phone: string, email: string) => `${name.toLowerCase().trim()}|${digits(phone) || email.toLowerCase().trim()}`;
  const existing = await db.marketContact.findMany({ where: { archivedAt: null }, select: { name: true, phone: true, phone2: true, email: true } }).catch(() => []);
  const seen = new Set<string>();
  for (const e of existing) { seen.add(keyOf(e.name, e.phone || e.phone2, e.email)); if (e.phone2) seen.add(keyOf(e.name, e.phone2, e.email)); }

  let n = 0, skipped = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const name = g(row, "name");
    if (!name) continue;
    const k = keyOf(name, g(row, "phone"), g(row, "email"));
    if (seen.has(k)) { skipped++; continue; }
    seen.add(k);
    await db.marketContact.create({ data: {
      name,
      company: g(row, "company"),
      category: g(row, "category").toLowerCase() === "luxury" ? "luxury" : "distressed",
      type: g(row, "type"),
      region: g(row, "region"), market: g(row, "market"),
      status: g(row, "status"),
      email: g(row, "email"), phone: g(row, "phone"), phone2: g(row, "phone2"),
      website: g(row, "website"), links: g(row, "links"),
      buyBox: g(row, "buyBox"), buyBoxAreas: g(row, "buyBoxAreas"),
      priceRange: g(row, "priceRange"), dealType: g(row, "dealType"), buildType: g(row, "buildType"), minLotSize: g(row, "minLotSize"),
      propertyType: g(row, "propertyType"), igHandle: g(row, "igHandle"), bestContact: g(row, "bestContact"),
      title: g(row, "title"), decisionMaker: g(row, "decisionMaker"), buyingFrequency: g(row, "buyingFrequency"), closingSpeed: g(row, "closingSpeed"),
      notes: g(row, "notes"), outreachLog: g(row, "outreachLog"), vetArea: g(row, "vetArea"),
      vetStage: "to_vet", vetStatus: "to_contact",
      addedById: me!.id, addedOn: today,
    } });
    n++;
  }
  await rollupResearchKpis(me!.id, today); // credits New Buyers Added for dispo reps
  revalidatePath("/vetting");
  revalidatePath("/marketing");
  revalidatePath("/dispo");
  // Return to where the import was launched (e.g. the Dispo CRM), default Buyer Research.
  const returnTo = String(formData.get("returnTo") ?? "");
  const base = returnTo.startsWith("/") ? `${returnTo}${returnTo.includes("?") ? "&" : "?"}imp=${n}` : `/vetting?imp=${n}`;
  redirect(`${base}${skipped ? `&dup=${skipped}` : ""}`);
}

/** Mark a scored call as reviewed for training: a 1–5 star rating and/or a
 *  "used for training" flag. Managers + the person who scored it can set these. */
export async function reviewCallScore(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  const id = String(formData.get("id") ?? "");
  if (!id) return;
  const score = await db.callScore.findUnique({ where: { id }, select: { scoredBy: true, usedForTraining: true } });
  if (!score) return;
  if (!isManager(me) && me.name !== score.scoredBy) return;
  const data: { reviewStars?: number; usedForTraining?: boolean } = {};
  const starsRaw = formData.get("stars");
  if (starsRaw != null) data.reviewStars = Math.max(0, Math.min(5, Number(starsRaw) || 0));
  if (formData.get("training") != null) data.usedForTraining = !score.usedForTraining;
  await db.callScore.update({ where: { id }, data });
  revalidatePath("/call-scoring");
}

// ===== Behavioral assessment (Onboarding) — owner-only results =====

/** Create an assessment invite + shareable no-login link. Owner only. */
export async function createAssessmentInvite(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const name = String(formData.get("name") ?? "").trim();
  if (!name) return;
  const email = String(formData.get("email") ?? "").trim();
  const userId = String(formData.get("userId") ?? "").trim() || null;
  await db.assessment.create({
    data: { token: randomUUID().replace(/-/g, "").slice(0, 20), name, email, userId, createdBy: me?.name ?? "" },
  });
  revalidatePath("/onboarding");
  // Return to where it was launched from — the pre-hire card on Team Roster sends
  // redirectTo so Jon isn't bounced off the roster page (Jon 2026-11-03).
  const back = String(formData.get("redirectTo") ?? "").trim();
  if (back) { revalidatePath(back.split("#")[0]); }
  redirect(back || "/onboarding#assessments");
}

/** Delete an assessment invite/result. Owner only. */
export async function deleteAssessment(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const id = String(formData.get("id") ?? "");
  if (id) await db.assessment.delete({ where: { id } }).catch(() => {});
  revalidatePath("/onboarding");
}

/** Move a user into or out of the onboarding ramp (restricted nav). Owner only.
 *  onboarding=true → they see only learning + basics; false = certified, full access. */
export async function setUserOnboarding(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const userId = String(formData.get("userId") ?? "");
  const on = String(formData.get("onboarding") ?? "") === "1";
  if (userId) await db.user.update({ where: { id: userId }, data: { onboarding: on } }).catch(() => {});
  revalidatePath("/onboarding");
}

/** Submit a completed instrument. PUBLIC — the unguessable token is the key (no login),
 *  so a candidate can complete it before they're in the system. Scored server-side. */
export async function submitAssessment(formData: FormData) {
  const token = String(formData.get("token") ?? "");
  const instrument = String(formData.get("instrument") ?? ""); // "work_styles" | "word_survey"
  if (!token || !instrument) return;
  const row = await db.assessment.findUnique({ where: { token } });
  if (!row) return;

  const parse = (k: string): string[] => { try { const v = JSON.parse(String(formData.get(k) ?? "[]")); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
  const data: Record<string, unknown> = {};
  let profileKey = row.profileKey;

  if (instrument === "work_styles") {
    const { scoreWorkStyles, profileFor } = await import("@/lib/assessment");
    const { disc, self } = scoreWorkStyles(parse("natural"), parse("expected"));
    const profile = profileFor(disc);
    data.workStylesResult = JSON.stringify({ disc, self, profile: profile.key });
    profileKey = profile.key;
  } else if (instrument === "word_survey") {
    const { scoreWordSurvey, profileFor } = await import("@/lib/assessment");
    const disc = scoreWordSurvey(parse("most"), parse("least"));
    const profile = profileFor(disc);
    data.wordSurveyResult = JSON.stringify({ disc, profile: profile.key });
    if (!profileKey) profileKey = profile.key; // Work Styles headline wins if both done
  } else return;

  data.profileKey = profileKey;
  data.completedAt = new Date();
  await db.assessment.update({ where: { token }, data });
  revalidatePath(`/assess/${token}`);
  redirect(`/assess/${token}?done=${instrument}`);
}

// --- Goal recalibration (owner-only) -----------------------------------------
// Apply the reviewed per-rep daily goals from /admin/recalibrate. Each field is
// named `goal:<userId>:<kpiId>`; a blank or unchanged value is skipped. Writes a
// standing per-rep Target override (period null) — a normal runtime write, no
// schema migration.
export async function applyGoalRecalibration(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;

  let applied = 0;
  for (const [name, raw] of formData.entries()) {
    if (!name.startsWith("goal:")) continue;
    const [, userId, kpiId] = name.split(":");
    if (!userId || !kpiId) continue;
    const val = String(raw).trim();
    if (val === "") continue;
    const n = Number(val);
    if (!Number.isFinite(n) || n < 0) continue;

    const existing = await db.target.findFirst({ where: { kpiId, userId, period: null } });
    if (existing) {
      if (existing.goalValue !== n) {
        await db.target.update({ where: { id: existing.id }, data: { goalValue: n } });
        applied++;
      }
    } else {
      await db.target.create({ data: { kpiId, userId, period: null, goalValue: n } });
      applied++;
    }
  }

  revalidateKpiViews();
  revalidatePath("/admin/recalibrate");
  revalidatePath("/dashboard");
  redirect(`/admin/recalibrate?applied=${applied}`);
}

// ===== 🏗/🧑‍💼 Dispo buyer-network CSV import → CRM leads (Jon 2026-10-20) =====
// Imports the Excel unvetted list as REAL CrmOpportunity leads (cards with notes +
// stages, like the Acquisitions CRM) into two dispo pipelines — developers vs buyer
// agents, split by Type. Creates the pipelines if missing. Idempotent: skips a
// contact already in those pipelines (name + last-10 phone). CsvMapImport posts the
// same {csv, map} shape as the MarketContact importer.
export async function importDispoNetworkCsv(formData: FormData) {
  const me = await getCurrentUser();
  const { canAccessMarketing, isManager } = await import("@/lib/auth");
  if (!canAccessMarketing(me) && !isManager(me)) return;
  const { DISPO_NETWORK_PIPELINES, DISPO_DEV_PIPELINE, DISPO_AGENT_PIPELINE, isDevNetworkName, isAgentNetworkName } = await import("@/lib/dispo-buyers");
  const { logCrmEvent } = await import("@/lib/crm");

  const text = String(formData.get("csv") ?? "");
  let map: Record<string, number> = {};
  try { map = JSON.parse(String(formData.get("map") ?? "{}")); } catch { map = {}; }
  const returnTo = String(formData.get("returnTo") ?? "");
  const back = (q: string) => redirect(returnTo.startsWith("/") ? `${returnTo}${returnTo.includes("?") ? "&" : "?"}${q}` : `/dispo?${q}`);
  if (!text.trim()) back("imp=empty");
  const rows = parseCsvRows(text);
  if (rows.length < 2) back("imp=empty");
  if (map.name == null || map.name < 0) back("imp=noname");

  // Ensure the two network pipelines exist in __crm_pipelines__.
  const PIPES_CAT = "__crm_pipelines__";
  const pRow = await db.resource.findFirst({ where: { category: PIPES_CAT } }).catch(() => null);
  let ghl: Array<{ name: string; stages: Array<{ key: string; label: string }> }> = [];
  try { ghl = pRow?.description ? JSON.parse(pRow.description) : []; } catch { ghl = []; }
  // Use the EXISTING network pipeline names if they're already there under any naming
  // variant (Jon renamed them to "DS: Developers"/"DS: Buyer Agents") — only create a
  // canonical one when none exists, so we never spawn a duplicate (Jon 2026-10-24).
  const devName = ghl.find((p) => isDevNetworkName(p.name))?.name ?? DISPO_DEV_PIPELINE;
  const agentName = ghl.find((p) => isAgentNetworkName(p.name))?.name ?? DISPO_AGENT_PIPELINE;
  let changed = false;
  for (const np of DISPO_NETWORK_PIPELINES) {
    const exists = isDevNetworkName(np.name) ? ghl.some((p) => isDevNetworkName(p.name)) : ghl.some((p) => isAgentNetworkName(p.name));
    if (!exists) { ghl.push({ name: np.name, stages: np.stages }); changed = true; }
  }
  if (changed) {
    if (pRow) await db.resource.update({ where: { id: pRow.id }, data: { description: JSON.stringify(ghl) } });
    else await db.resource.create({ data: { title: "crm-pipelines", category: PIPES_CAT, url: "", description: JSON.stringify(ghl) } });
  }

  const g = (row: string[], k: string) => { const i = map[k]; return i != null && i >= 0 && i < row.length ? String(row[i] ?? "").trim() : ""; };
  const digits = (s: string) => s.replace(/[^0-9]/g, "").slice(-10);
  const isAgent = (type: string) => /agent|broker|buyer.?rep|realtor|listing/i.test(type);

  // Dedup against contacts already in the two network pipelines.
  const existingOpps = await db.crmOpportunity.findMany({
    where: { pipeline: { in: [devName, agentName] } },
    select: { contact: { select: { name: true, phone: true, altPhone: true } } },
  }).catch(() => [] as { contact: { name: string; phone: string; altPhone: string } }[]);
  const seen = new Set<string>();
  for (const o of existingOpps) seen.add(`${o.contact.name.toLowerCase().trim()}|${digits(o.contact.phone || o.contact.altPhone)}`);

  let dev = 0, agent = 0, skipped = 0;
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const name = g(row, "name");
    if (!name) continue;
    const phone = g(row, "phone");
    const key = `${name.toLowerCase()}|${digits(phone)}`;
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    const type = g(row, "type");
    const toAgent = isAgent(type);
    const pipeline = toAgent ? agentName : devName;
    const market = g(row, "market");
    const buyBox = g(row, "buyBox");
    const website = g(row, "website");
    const links = g(row, "links");
    const source = g(row, "status") || g(row, "source") || "Unvetted list import";
    const noteBody = [g(row, "notes"), buyBox && `Known buy box: ${buyBox}`, website && `Web: ${website}`, links && `Links: ${links}`].filter(Boolean).join("\n");
    try {
      const contact = await db.crmContact.create({ data: {
        name, phone, altPhone: g(row, "phone2"), email: g(row, "email"),
        source, tags: [type, toAgent ? "buyer-agent" : "developer"].filter(Boolean).join(", "),
        pinnedNote: [market, buyBox].filter(Boolean).join(" · ").slice(0, 300),
      } });
      await db.crmOpportunity.create({ data: {
        contactId: contact.id, title: name, pipeline, stage: "new",
        formData: { __import: { type, market, buyBox, website, links, source } } as never,
      } });
      if (noteBody) await logCrmEvent({ contactId: contact.id, kind: "note", body: noteBody.slice(0, 4000), actor: me!.name });
      if (toAgent) agent++; else dev++;
    } catch { /* skip bad row */ }
  }
  revalidatePath("/dispo");
  revalidatePath("/crm");
  back(`imp=${dev + agent}&dev=${dev}&agent=${agent}${skipped ? `&dup=${skipped}` : ""}`);
}

// ➕ Quick-add ONE developer / buyer agent straight from the Developers or Buyer
// Agents tab — the dispo twin of the Seller CRM's "New lead" (Jon 2026-10-23:
// "make the same feature to add leads to dispo buyer agents and developers").
// No seller welcome text / speed-to-lead task fires — these are OUR buyers we're
// prospecting, not an inbound seller. Dedupes by phone so re-adding is safe.
export async function quickAddDispoNetworkAction(formData: FormData) {
  const me = await getCurrentUser();
  const { canAccessMarketing, isManager } = await import("@/lib/auth");
  if (!canAccessMarketing(me) && !isManager(me)) return;
  const { DISPO_NETWORK_PIPELINES, DISPO_DEV_PIPELINE, DISPO_AGENT_PIPELINE, isDevNetworkName, isAgentNetworkName } = await import("@/lib/dispo-buyers");
  const { logCrmEvent } = await import("@/lib/crm");
  const { toE164US } = await import("@/lib/crm-shared");

  const tab = String(formData.get("tab") ?? "developers") === "agents" ? "agents" : "developers";
  const back = (q: string) => redirect(`/dispo?tab=${tab}&${q}`);
  const name = String(formData.get("name") ?? "").trim();
  if (!name) back("added=noname");
  const toAgent = tab === "agents";
  const phone = toE164US(String(formData.get("phone") ?? "")) || "";
  const email = String(formData.get("email") ?? "").trim();
  const market = String(formData.get("market") ?? "").trim();
  const buyBox = String(formData.get("buyBox") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();

  // Resolve the live pipeline name (tolerant of Jon's renames), creating it only if missing.
  const PIPES_CAT = "__crm_pipelines__";
  const pRow = await db.resource.findFirst({ where: { category: PIPES_CAT } }).catch(() => null);
  let ghl: Array<{ name: string; stages: Array<{ key: string; label: string }> }> = [];
  try { ghl = pRow?.description ? JSON.parse(pRow.description) : []; } catch { ghl = []; }
  const pipeline = toAgent
    ? (ghl.find((p) => isAgentNetworkName(p.name))?.name ?? DISPO_AGENT_PIPELINE)
    : (ghl.find((p) => isDevNetworkName(p.name))?.name ?? DISPO_DEV_PIPELINE);
  const exists = toAgent ? ghl.some((p) => isAgentNetworkName(p.name)) : ghl.some((p) => isDevNetworkName(p.name));
  if (!exists) {
    const np = DISPO_NETWORK_PIPELINES.find((p) => toAgent ? isAgentNetworkName(p.name) : isDevNetworkName(p.name));
    if (np) {
      ghl.push({ name: np.name, stages: np.stages });
      if (pRow) await db.resource.update({ where: { id: pRow.id }, data: { description: JSON.stringify(ghl) } });
      else await db.resource.create({ data: { title: "crm-pipelines", category: PIPES_CAT, url: "", description: JSON.stringify(ghl) } });
    }
  }

  // Dedupe by phone (last 10) → attach to the existing contact rather than twin it.
  const p10 = phone.replace(/\D/g, "").slice(-10);
  const existing = p10.length === 10
    ? await db.crmContact.findFirst({ where: { archivedAt: null, OR: [{ phone: { endsWith: p10 } }, { altPhone: { endsWith: p10 } }] }, orderBy: { updatedAt: "desc" } }).catch(() => null)
    : null;
  const contact = existing
    ? await db.crmContact.update({ where: { id: existing.id }, data: {
        ...(existing.email || !email ? {} : { email }),
        ...(existing.pinnedNote ? {} : { pinnedNote: [market, buyBox].filter(Boolean).join(" · ").slice(0, 300) }),
      } })
    : await db.crmContact.create({ data: {
        name, phone, email,
        source: "Added by rep",
        tags: [toAgent ? "buyer-agent" : "developer"].join(", "),
        pinnedNote: [market, buyBox].filter(Boolean).join(" · ").slice(0, 300),
      } });

  // Don't duplicate an open card the contact already has in this pipeline.
  const dupe = existing
    ? await db.crmOpportunity.findFirst({ where: { contactId: contact.id, pipeline, archivedAt: null } }).catch(() => null)
    : null;
  const opp = dupe ?? await db.crmOpportunity.create({ data: {
    contactId: contact.id, title: name, pipeline, stage: "new", assignedTo: me!.name,
    formData: { __import: { type: toAgent ? "Buyer Agent" : "Developer", market, buyBox, source: "Added by rep" } } as never,
  } });
  await logCrmEvent({ contactId: contact.id, oppId: opp.id, kind: "system", body: dupe
    ? `Quick-add matched existing ${toAgent ? "buyer agent" : "developer"} card — no duplicate made`
    : `${toAgent ? "Buyer agent" : "Developer"} added${existing ? ` (matched existing contact "${existing.name}" by phone)` : ""}`, actor: me!.name });
  if (notes) await logCrmEvent({ contactId: contact.id, oppId: opp.id, kind: "note", body: notes.slice(0, 4000), actor: me!.name });
  revalidatePath("/dispo");
  revalidatePath("/crm");
  back(`added=1&dup=${dupe ? 1 : 0}`);
}

// 💬 Chat-room webhooks (Jon 2026-10-27): store/replace each Google Chat room's
// incoming webhook in a DB override (Resource "__chat_webhooks__") so the owner can
// wire rooms from inside the app — no env change + redeploy. postToSpace prefers this
// over CHAT_WEBHOOKS_JSON. Owner only. URLs are validated to Google Chat endpoints.
export async function saveChatWebhooksAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const row = await db.resource.findFirst({ where: { category: "__chat_webhooks__" } });
  let cur: Record<string, string> = {};
  try { cur = row?.description ? JSON.parse(row.description) : {}; } catch { cur = {}; }
  const next = { ...cur };
  // Read EVERY wh_<space> field the form submitted (Jon 2026-11-04: dispositions + warroom
  // were missing from a hardcoded list, so they silently never saved). Dynamic = can't drift.
  for (const [field, raw] of formData.entries()) {
    if (!field.startsWith("wh_")) continue;
    const s = field.slice(3);
    if (!s) continue;
    const v = String(raw ?? "").trim();
    if (v === "__clear__") delete next[s];
    else if (v && /^https:\/\/chat\.googleapis\.com\/v1\/spaces\//.test(v)) next[s] = v;
  }
  const payload = JSON.stringify(next);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: payload } });
  else await db.resource.create({ data: { title: "chat-webhooks", category: "__chat_webhooks__", url: "", description: payload } });
  revalidatePath("/admin/chat-webhooks");
  redirect("/admin/chat-webhooks?saved=1");
}

export async function removeChatWebhookAction(formData: FormData) {
  // 🗑 One-click remove a room's webhook (Jon 2026-11-06: "make an option to remove webhooks" —
  // e.g. turn off Receipts since the Gmail receipts aren't pulling accurately). Deletes the key from
  // the __chat_webhooks__ override so postToSpace falls back to env (usually nothing) → that room
  // goes quiet. Owner only.
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const space = String(formData.get("space") ?? "").trim();
  if (!space) return;
  const row = await db.resource.findFirst({ where: { category: "__chat_webhooks__" } });
  if (row) {
    let cur: Record<string, string> = {};
    try { cur = row.description ? JSON.parse(row.description) : {}; } catch { cur = {}; }
    if (space in cur) {
      delete cur[space];
      await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(cur) } });
    }
  }
  revalidatePath("/admin/chat-webhooks");
  redirect(`/admin/chat-webhooks?removed=${encodeURIComponent(space)}`);
}

export async function savePnlAssumptions(formData: FormData) {
  // 💰 Owner-only: save the runway inputs that aren't in the P&L sheet — cash on hand today (→ runway),
  // avg assignment fee (→ deals-to-close), and a monthly profit target. Stored in the Resource table
  // (no migration). Burn/expenses/revenue come from the synced sheet (src/lib/pnl-sheet.ts).
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const num = (k: string) => { const v = Number(String(formData.get(k) ?? "").replace(/[^0-9.]/g, "")); return Number.isFinite(v) && v >= 0 ? v : 0; };
  const data = JSON.stringify({ cashOnHand: num("cashOnHand"), avgFee: num("avgFee") || 10000, profitTarget: num("profitTarget"), at: new Date().toISOString(), by: me?.name ?? "owner" });
  const row = await db.resource.findFirst({ where: { category: "__pnl_runway__" } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: data } });
  else await db.resource.create({ data: { title: "pnl-runway", category: "__pnl_runway__", url: "", description: data } });
  revalidatePath("/expenses");
  redirect("/expenses?saved=runway");
}

export async function testChatWebhookAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const space = String(formData.get("space") ?? "").trim();
  if (!space) return;
  const { postToSpace } = await import("@/lib/chat-spaces");
  const ok = await postToSpace(space as never, `✅ Test ping from the War Room — the “${space}” room is wired up. (sent by ${me?.name ?? "owner"})`);
  redirect(`/admin/chat-webhooks?tested=${encodeURIComponent(space)}&ok=${ok ? 1 : 0}`);
}

// 🛠 Form-builder: add/remove custom Home/Land Details fields (Jon 2026-10-27, #20).
// Appended to the base form; stored in Resource "__crm_custom_fields__" (no migration).
export async function addCustomFieldAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return; // 🔒 foundation/core editing is OWNER-ONLY (Jon 2026-10-29)
  const formKey = String(formData.get("formKey") ?? "");
  if (!["property", "land"].includes(formKey)) return;
  const emoji = String(formData.get("emoji") ?? "").trim().slice(0, 4);
  const labelRaw = String(formData.get("label") ?? "").trim().slice(0, 70);
  if (!labelRaw) return;
  const label = (emoji ? emoji + " " : "") + labelRaw;
  const type = String(formData.get("type") ?? "text");
  const options = String(formData.get("options") ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean).slice(0, 40);
  const { normalizeCustomField } = await import("@/lib/crm-forms");
  const field = normalizeCustomField({ label, type, options });
  if (!field) { redirect("/admin/form-builder?err=1"); return; }
  const { loadCustomFieldsRaw, saveCustomFieldsRaw } = await import("@/lib/crm-forms-store");
  const map = await loadCustomFieldsRaw();
  const arr = Array.isArray(map[formKey]) ? map[formKey] : [];
  arr.push(field as unknown as Record<string, unknown>);
  map[formKey] = arr;
  await saveCustomFieldsRaw(map);
  revalidatePath("/admin/form-builder");
  redirect("/admin/form-builder?added=1");
}

export async function deleteCustomFieldAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return; // 🔒 foundation/core editing is OWNER-ONLY (Jon 2026-10-29)
  const formKey = String(formData.get("formKey") ?? "");
  const key = String(formData.get("key") ?? "");
  if (!formKey || !key) return;
  const { loadCustomFieldsRaw, saveCustomFieldsRaw } = await import("@/lib/crm-forms-store");
  const map = await loadCustomFieldsRaw();
  if (Array.isArray(map[formKey])) map[formKey] = map[formKey].filter((f) => String((f as Record<string, unknown>).key ?? "") !== key);
  await saveCustomFieldsRaw(map);
  revalidatePath("/admin/form-builder");
  redirect("/admin/form-builder?deleted=1");
}

// 🏷 Rename or hide a BUILT-IN discovery field (Jon 2026-10-29: "let me change the wording / hide
// one I don't use"). Stores an override keyed by formKey+fieldKey; the field KEY never changes so
// saved answers are untouched. Empty label + unhidden removes the override.
export async function setFieldOverrideAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return; // 🔒 renaming/hiding core fields is OWNER-ONLY (Jon 2026-10-29)
  const formKey = String(formData.get("formKey") ?? "");
  const fieldKey = String(formData.get("fieldKey") ?? "");
  if (!formKey || !fieldKey) return;
  const label = String(formData.get("label") ?? "").trim().slice(0, 80);
  const hidden = String(formData.get("hidden") ?? "") === "1";
  const { loadFieldOverrides, saveFieldOverrides } = await import("@/lib/crm-forms-store");
  const map = await loadFieldOverrides();
  const fm = { ...(map[formKey] ?? {}) };
  if (!label && !hidden) delete fm[fieldKey];
  else fm[fieldKey] = { ...(label ? { label } : {}), ...(hidden ? { hidden: true } : {}) };
  if (Object.keys(fm).length) map[formKey] = fm; else delete map[formKey];
  await saveFieldOverrides(map);
  revalidatePath("/admin/form-builder");
  redirect("/admin/form-builder?saved=1");
}

// 🧹🏗 DirectREI owner tools (Jon 2026-10-29) — run from /admin/directrei so no CRON_SECRET is
// ever needed (Vercel hides env values). All OWNER-ONLY. Results cached in Resource for the page.
const DREI_SCAN_CAT = "__drei_cleanup_scan__";

export async function directReiScanAction() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const { scanDirectReiForCleanup, directReiContactCount } = await import("@/lib/directrei-cleanup");
  const [scan, count] = await Promise.all([scanDirectReiForCleanup(), directReiContactCount()]);
  const payload = JSON.stringify({ at: new Date().toISOString(), count, scan });
  const row = await db.resource.findFirst({ where: { category: DREI_SCAN_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: payload } });
  else await db.resource.create({ data: { title: "drei-cleanup-scan", category: DREI_SCAN_CAT, url: "", description: payload } });
  revalidatePath("/admin/directrei");
}

export async function directReiRunCleanupAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const max = Math.max(0, Math.min(120, Number(formData.get("max") ?? 80) || 80));
  const { scanDirectReiForCleanup } = await import("@/lib/directrei-cleanup");
  const { directReiDeleteContact, directReiBlastConfigured } = await import("@/lib/directrei");
  const scan = await scanDirectReiForCleanup();
  if ("error" in scan) { redirect("/admin/directrei?err=" + encodeURIComponent(scan.error)); return; }
  let deleted = 0; const errors: string[] = [];
  if (directReiBlastConfigured()) {
    for (const c of scan.toDelete.slice(0, max)) {
      const r = await directReiDeleteContact(c.id);
      if (r.ok) deleted++; else if (errors.length < 3) errors.push(r.error || `status ${r.status}`);
    }
  }
  // audit row (not a CSV — Jon 2026-10-29: "we don't need to save to a csv")
  await db.resource.create({ data: { title: "drei-cleanup-run", category: "__drei_cleanup_log__", url: "", description: JSON.stringify({ at: new Date().toISOString(), deleted, candidates: scan.toDelete.length, byReason: scan.byReason, review: scan.review.length, errors }) } }).catch(() => {});
  redirect(`/admin/directrei?cleaned=${deleted}${directReiBlastConfigured() ? "" : "&notarmed=1"}`);
}

/** 🎯 Owner-only: set the DirectREI developer campaign + the dev/seller blend cap (Jon 2026-11-03). */
export async function saveDreiDevCfgAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const { writeDevCfg } = await import("@/lib/directrei-dev-push");
  const capRaw = String(formData.get("devCap") ?? "").replace(/[^\d]/g, "");
  await writeDevCfg({
    campaign: String(formData.get("campaign") ?? "").trim().slice(0, 120) || undefined,
    ...(capRaw ? { devCap: Number(capRaw) } : {}),
  });
  redirect("/admin/directrei?cfgsaved=1");
}

export async function directReiPushDevsAction() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  // One-click: push the unvetted-developer backlog into DirectREI (API-direct when armed, else
  // emails the import CSV) AND archive them out of the War Room so the kanban clears (Jon 2026-11-03).
  const { runDevPushAndClear } = await import("@/lib/directrei-dev-push");
  const { getSettings } = await import("@/lib/data");
  const s = await getSettings().catch(() => null);
  const r = await runDevPushAndClear({ recipient: s?.alertEmailRecipients });
  const n = r.delivered === "api" ? (r.added ?? 0) : r.delivered === "csv" ? r.pushCount : 0;
  redirect(`/admin/directrei?pushed=${n}&via=${r.delivered}&archived=${r.archived}${r.errors?.[0] ? "&err=" + encodeURIComponent(r.errors[0]) : ""}`);
}

// ⚙️ Save the Master Workflow config (Jon 2026-10-29): the inbound-reply auto-tag keywords +
// follow-up timings. OWNER-ONLY (core automation — see owner-only-foundation memory).
export async function saveWorkflowAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const lines = (v: string) => String(v ?? "").split(/[\n,]/).map((s) => s.trim()).filter(Boolean).slice(0, 150);
  const { saveWorkflowConfig } = await import("@/lib/master-workflow-store");
  await saveWorkflowConfig({
    realtorKeywords: lines(String(formData.get("realtorKeywords") ?? "")),
    qualifiedKeywords: lines(String(formData.get("qualifiedKeywords") ?? "")),
    notInterestedDays: Number(formData.get("notInterestedDays") ?? 30),
    realtorDays: Number(formData.get("realtorDays") ?? 50),
  });
  revalidatePath("/admin/workflow");
  redirect("/admin/workflow?saved=1");
}

// 🏠🏢 Correct a buyer's mom-and-pop / big-builder tag (Jon 2026-10-28). Stored on the
// buyer's formData.__builderSize; the cascade classifier treats it as the override.
export async function setBuilderSizeAction(formData: FormData): Promise<{ ok: boolean }> {
  const me = await getCurrentUser();
  if (!canAccessMarketing(me)) return { ok: false };
  const id = String(formData.get("id") ?? "");
  const size = String(formData.get("size") ?? "");
  if (!id || !["mompop", "big", ""].includes(size)) return { ok: false };
  const opp = await db.crmOpportunity.findUnique({ where: { id }, select: { formData: true } });
  if (!opp) return { ok: false };
  const fd = (opp.formData ?? {}) as Record<string, unknown>;
  const next = { ...fd };
  if (size) next.__builderSize = size; else delete next.__builderSize;
  await db.crmOpportunity.update({ where: { id }, data: { formData: next as never } });
  revalidatePath("/marketing");
  return { ok: true };
}

// --- Weekly Stoplight Check (Monday all-call) --------------------------------

/** File (or update) your 🟢/🟡/🔴 for the week. Yellow/red need a note (and
 *  auto-raise a team Issue); green with KPIs behind pace needs a one-line why. */
export async function submitStoplight(formData: FormData) {
  const me = await getCurrentUser();
  if (!me) return;
  // A note per colour (Jon 2026-11-20) — fill any/all; overall light derives from the worst filled.
  const greenNote = String(formData.get("greenNote") ?? "").trim().slice(0, 500);
  const yellowNote = String(formData.get("yellowNote") ?? "").trim().slice(0, 500);
  const redNote = String(formData.get("redNote") ?? "").trim().slice(0, 500);
  const settings = await getSettings();
  const today = todayStr(settings.orgTimezone);
  const week = reportWeek(today);
  const pace = await kpiPace(me, week.start, today);
  if (!greenNote && !yellowNote && !redNote) redirect("/stoplight?err=note");
  // All-green but KPIs behind pace → make them say what makes it green.
  if (!yellowNote && !redNote && pace.onPace < pace.total && !greenNote) redirect("/stoplight?err=why");
  await saveReport(me, week.start, week.label, {
    greenNote, yellowNote, redNote, onPace: pace.onPace, paceTotal: pace.total,
  });
  revalidatePath("/stoplight");
  revalidatePath("/meeting");
  revalidatePath("/issues");
  redirect("/stoplight?saved=1");
}

// 📊 Platform Usage Watch (Jon 2026-11-03) — record a weekly reading of the real Supabase +
// Vercel + Claude Code usage so we never get blindsided by a quota shutdown again. Owner-only.
export async function recordPlatformUsageAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  const n = (k: string): number | undefined => {
    const raw = String(formData.get(k) ?? "").trim();
    if (!raw) return undefined;
    const v = parseFloat(raw.replace(/[^0-9.]/g, ""));
    return Number.isFinite(v) ? v : undefined;
  };
  const { recordUsageReading } = await import("@/lib/usage-watch");
  await recordUsageReading({
    at: new Date().toISOString(),
    cycleEnd: String(formData.get("cycleEnd") ?? "").trim() || undefined,
    egressGB: n("egressGB") ?? 0,
    storageGB: n("storageGB") ?? 0,
    dbSizeGB: n("dbSizeGB"),
    logGB: n("logGB"),
    vercelBandwidthGB: n("vercelBandwidthGB"),
    claudeCodePlan: String(formData.get("claudeCodePlan") ?? "").trim() || undefined,
    claudeCodePeakPct: n("claudeCodePeakPct"),
    note: String(formData.get("note") ?? "").trim() || undefined,
    by: me?.name ?? "",
  });
  revalidatePath("/comms-health");
  redirect("/comms-health?usagesaved=1#usage");
}

// 🎉 Federal-holiday day-off toggles for the time card (Jon 2026-11-04). Managers mark each
// holiday as a team day off or a working day; stored as a date→bool override in Resource.
/** ⚠️ Log a manager's coaching action on a KPI flag (Jon 2026-11-04). Managers/leadership only.
 *  Stored in Resource __kpi_flag_actions__ keyed by the flag's `${userId}|${kpiId}`. This is what
 *  the accountability layer checks — a flag with no recent action escalates to the owner. */
export async function logKpiFlagAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const key = String(formData.get("key") ?? "").trim();
  const note = String(formData.get("note") ?? "").trim().slice(0, 500);
  if (!key || !note) return;
  const { FLAG_ACTIONS_CAT } = await import("@/lib/kpi-flags");
  const row = await db.resource.findFirst({ where: { category: FLAG_ACTIONS_CAT } });
  let map: Record<string, { by: string; at: string; note: string }> = {};
  try { map = row?.description ? JSON.parse(row.description) : {}; } catch { map = {}; }
  map[key] = { by: me!.name, at: new Date().toISOString(), note };
  const payload = JSON.stringify(map);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: payload } });
  else await db.resource.create({ data: { title: "kpi-flag-actions", category: FLAG_ACTIONS_CAT, url: "", description: payload } });
  revalidatePath("/kpi-flags");
}

export async function setHolidayOffAction(formData: FormData) {
  const me = await getCurrentUser();
  if (!isManager(me)) return;
  const date = String(formData.get("date") ?? "").trim();
  const off = String(formData.get("off") ?? "") === "1";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
  const row = await db.resource.findFirst({ where: { category: "__holidays__" } });
  let map: Record<string, boolean> = {};
  try { map = row?.description ? JSON.parse(row.description) : {}; } catch { map = {}; }
  map[date] = off;
  const payload = JSON.stringify(map);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: payload } });
  else await db.resource.create({ data: { title: "holidays", category: "__holidays__", url: "", description: payload } });
  // 📅 Reflect the holiday on the shared Google Calendar (Jon 2026-11-16): on = add an all-day
  // event, off = remove it. Look up the holiday's name for a clean event title. Best-effort.
  try {
    const { federalHolidays } = await import("@/lib/holidays");
    const { syncHolidayOffEvent } = await import("@/lib/gcal");
    const hol = federalHolidays(Number(date.slice(0, 4))).find((h) => h.date === date);
    await syncHolidayOffEvent(date, hol ? hol.name : "Company holiday", off);
  } catch { /* calendar sync is best-effort — never block the toggle */ }
  revalidatePath("/schedule");
}

// 📅 Owner: push every upcoming day-off holiday onto the shared Google Calendar now (so the
// default-off majors appear without waiting for the daily cron). Jon 2026-11-16.
export async function syncHolidaysNowAction() {
  const me = await getCurrentUser();
  if (!isOwner(me)) return;
  let result = "error";
  try {
    const { reconcileHolidayCalendar, gcalConfigured } = await import("@/lib/gcal");
    if (!gcalConfigured()) result = "notconfigured";
    else { const r = await reconcileHolidayCalendar().catch(() => null); result = r ? `${r.added}added-${r.removed}removed` : "error"; }
  } catch { result = "error"; }
  redirect(`/schedule?holsync=${result}#holidays`); // outside try/catch so the redirect isn't swallowed
}
