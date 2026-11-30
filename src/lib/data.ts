// Data access for the dashboard and entry screens.
import { cache } from "react";
import { db } from "./db";
import { monthBounds, monthOf } from "./date";
import type { Kpi, Target, User } from "@prisma/client";

// Cached per request — settings are read on essentially every page (shell + page + helpers);
// the cache collapses those to a single query per page load.
export const getSettings = cache(async () => {
  return (
    (await db.settings.findUnique({ where: { id: 1 } })) ?? {
      id: 1,
      googleChatWebhook: "",
      timecardChatWebhook: "",
      callAuditChatWebhook: "",
      alertEmailRecipients: "",
      emailFromAddress: "",
      workdayCutoff: "18:00",
      weekStart: "monday",
      orgTimezone: "America/Los_Angeles",
      annualRevenueGoal: 0,
      weeklyEmailRecipients: "",
      homeownersGoal: 24,
      revenueStretchGoal: 0,
      goalReward: "",
      stretchReward: "",
      mtgAnnouncements: "",
      mtgComingSoon: "",
      mtgTalkingPoints: "",
      leadAgenda: "",
      leadActionItems: "",
      teamMeetLink: "",
      leadershipMeetLink: "",
      huddleMeetLink: "",
      titleSlideUrl: "",
      teamSlideUrl: "",
      marketingMarkets: "",
      marketingResearch: "",
      outreachTemplates: "",
      ethanShiftIcsUrl: "",
      ethanReminderEmail: "",
      ethanRemindedOn: "",
      timeoffCalendarId: "",
      payCycleAnchor: "",
      payrollEmails: "",
    }
  );
});

/** The single-row EOS Vision/Traction Organizer, with an all-blank fallback. */
export async function getVto() {
  return (
    (await db.vto.findUnique({ where: { id: 1 } })) ?? {
      id: 1,
      coreValues: "", purpose: "", niche: "", tenYearTarget: "",
      targetMarket: "", uniques: "", provenProcess: "", guarantee: "",
      threeYrDate: "", threeYrRevenue: "", threeYrProfit: "", threeYrMeasurables: "", threeYrPicture: "",
      oneYrDate: "", oneYrRevenue: "", oneYrProfit: "", oneYrMeasurables: "", oneYrGoals: "",
      updatedAt: new Date(),
    }
  );
}

/** Everyone who appears on a scorecard = active + has a position assigned.
 *  Role (permission: rep/manager/admin) is independent of position (which
 *  scorecard), so a manager/admin like Marie or Jon can still log their own KPIs. */
// Display order for reps across all KPI views (by first name). Anyone not listed
// falls to the end, alphabetically. Edit this list to reorder the team.
const REP_ORDER = ["Michelle", "Jon", "Sharyn", "Marie"];
function repRank(name: string): number {
  const first = name.split(" ")[0].toLowerCase();
  const i = REP_ORDER.findIndex((n) => n.toLowerCase() === first);
  return i === -1 ? 999 : i;
}

export const getActiveReps = cache(async (): Promise<User[]> => {
  const reps = await db.user.findMany({ where: { active: true, position: { not: "" } } });
  return reps.sort((a, b) => repRank(a.name) - repRank(b.name) || a.name.localeCompare(b.name));
});

// Per-request deduped (React cache): the shell, the page and helpers like
// pip/trends each ask for users/KPIs/targets during one render — this collapses
// the repeats into one query each. Callers get a fresh array copy so in-place
// sorts can't leak between them. (Outside a render, cache() just calls through.)
const getAllUsersCached = cache(async (): Promise<User[]> =>
  db.user.findMany({ orderBy: [{ role: "asc" }, { name: "asc" }] }),
);
export async function getAllUsers(): Promise<User[]> {
  return [...(await getAllUsersCached())];
}

// 🔗 Retired/merged KPIs — still in the DB and still auto-tracked, but hidden from every scorecard
// because another KPI already captures the same thing (Jon 2026-11-30: "Buy Boxes Captured" is
// redundant with "Buyers Vetted" — vetting a buyer captures their buy box, so it's one metric, keep
// Buyers Vetted). Filtered out of getKpis → hidden on entry, dashboard, TV, report, analytics, meeting.
export const MERGED_KPI_KEYS = new Set<string>(["buy_boxes_captured"]);

// cache() keys on argument identity, so the object filter is flattened to
// primitives (a sentinel marks "roleKey not given" vs roleKey === "").
const NO_ROLE = "\u0000none";
const getKpisKeyed = cache(async (scope: string, cadence: string, computed: string, roleKey: string): Promise<Kpi[]> =>
  db.kpi.findMany({
    where: {
      active: true,
      ...(scope ? { scope } : {}),
      ...(cadence ? { cadence } : {}),
      ...(computed ? { computed: computed === "true" } : {}),
      ...(roleKey !== NO_ROLE ? { roleKey } : {}),
    },
    orderBy: { sortOrder: "asc" },
  }),
);
export async function getKpis(filter?: {
  scope?: string;
  cadence?: string;
  computed?: boolean;
  roleKey?: string;
}): Promise<Kpi[]> {
  const rows = await getKpisKeyed(
    filter?.scope ?? "",
    filter?.cadence ?? "",
    filter?.computed === undefined ? "" : String(filter.computed),
    filter?.roleKey === undefined ? NO_ROLE : filter.roleKey,
  );
  return rows.filter((k) => !MERGED_KPI_KEYS.has(k.key)); // hide retired/merged KPIs from every scorecard
}

/** Resolve the goal for a KPI, honoring per-user / per-period Target overrides. */
export async function resolveGoal(
  kpi: Kpi,
  userId: string | null,
  period: string | null,
): Promise<number | null> {
  const overrides = await db.target.findMany({ where: { kpiId: kpi.id } });
  return resolveGoalWith(overrides, kpi, userId, period);
}

/** All target overrides (prefetch once, then resolve in-memory per cell). */
const getAllTargetsCached = cache(async (): Promise<Target[]> => db.target.findMany());
export async function getAllTargets(): Promise<Target[]> {
  return [...(await getAllTargetsCached())];
}

/**
 * Pure goal resolver. Most specific wins:
 * user+period > user(standing) > team+period > team(standing) > KPI default.
 */
export function resolveGoalWith(
  targets: Target[],
  kpi: Pick<Kpi, "id" | "goalValue">,
  userId: string | null,
  period: string | null,
): number | null {
  const c = targets.filter((t) => t.kpiId === kpi.id);
  const pick =
    c.find((t) => t.userId === userId && t.period === period) ??
    c.find((t) => t.userId === userId && t.period === null) ??
    c.find((t) => t.userId === null && t.period === period) ??
    c.find((t) => t.userId === null && t.period === null);
  return pick ? pick.goalValue : kpi.goalValue;
}

/** Map of "kpiId|userId" -> value for a given date (daily entries). */
export async function getDailyValues(date: string): Promise<Map<string, number>> {
  const entries = await db.entry.findMany({ where: { date }, select: { kpiId: true, userId: true, value: true } });
  const map = new Map<string, number>();
  for (const e of entries) map.set(`${e.kpiId}|${e.userId ?? ""}`, e.value);
  return map;
}

/** Month-to-date sum per KPI up to and including `date`. */
export async function getMonthToDateSums(date: string): Promise<Map<string, number>> {
  const { start } = monthBounds(date);
  const entries = await db.entry.findMany({
    where: { date: { gte: start, lte: date } },
    select: { kpiId: true, value: true },
  });
  const sums = new Map<string, number>();
  for (const e of entries) sums.set(e.kpiId, (sums.get(e.kpiId) ?? 0) + e.value);
  return sums;
}

/** Team-monthly COUNT KPIs that nobody types by hand — "Contracts sent" and
 *  "Contracts signed" — roll up from the per-rep acquisitions entries for the month.
 *  Shared by /dashboard and /tv so the wall shows the same number as the dashboard
 *  (2026-10-19: /tv read the raw monthly entry → 0 in red while the dashboard said 4). */
export function rollupMonthlyFromPerRep(
  mtdSums: Map<string, number>,
  teamMonthly: { id: string; key: string }[],
  perRepKpis: { id: string; key: string }[],
): void {
  const monthlyIdByKey = new Map(teamMonthly.map((k) => [k.key, k.id]));
  const perRepIdByKey = new Map(perRepKpis.map((k) => [k.key, k.id]));
  const perRepMtd = (key: string) => { const id = perRepIdByKey.get(key); return id ? (mtdSums.get(id) ?? 0) : 0; };
  const set = (key: string, val: number) => { const id = monthlyIdByKey.get(key); if (id != null) mtdSums.set(id, val); };
  set("contracts_sent", perRepMtd("acq_contracts_sent"));
  set("contracts_signed", ["acq_signed_assignment", "acq_signed_novation", "acq_signed_listing", "acq_signed_creative"].reduce((s, k) => s + perRepMtd(k), 0));
}

/** Monthly KPIs are stored as a single entry per month, dated to month start. */
export async function getMonthlyValues(date: string): Promise<Map<string, number>> {
  const { start } = monthBounds(date);
  const entries = await db.entry.findMany({ where: { date: start, userId: null }, select: { kpiId: true, value: true } });
  const map = new Map<string, number>();
  for (const e of entries) map.set(e.kpiId, e.value);
  return map;
}

export function monthKey(date: string): string {
  return monthOf(date);
}

// --- Deals (Dispositions board) ---------------------------------------------

/** Active deals for the board / report, newest activity first. */
export async function getActiveDeals() {
  return db.deal.findMany({
    where: { active: true },
    orderBy: [{ status: "asc" }, { updatedAt: "desc" }],
  });
}

/** Deals still being pushed to sell (everything except closed/dead) — for report pg 6. */
export async function getOpenDeals() {
  return db.deal.findMany({
    where: { active: true, status: { notIn: ["closed", "dead"] } },
    orderBy: { updatedAt: "desc" },
  });
}

/** Revenue/escrow rollups for the report's page-4 money metrics. */
export async function getDealMetrics(yearPrefix: string) {
  const deals = await db.deal.findMany({ where: { active: true }, select: { status: true, soldDate: true, assignmentFee: true } });
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const closed = deals.filter((d) => d.status === "closed");
  const inEscrow = deals.filter((d) => d.status === "in_escrow");
  const closedThisYear = closed.filter((d) => d.soldDate.startsWith(yearPrefix));
  return {
    closedCount: closedThisYear.length,
    inEscrowCount: inEscrow.length,
    revenueClosed: sum(closedThisYear.map((d) => d.assignmentFee ?? 0)),
    revenuePendingEscrow: sum(inEscrow.map((d) => d.assignmentFee ?? 0)),
    activeCount: deals.filter((d) => !["closed", "dead"].includes(d.status)).length,
  };
}

/** Sum of entries per "kpiId|userId" across an inclusive date range (for weekly report). */
export async function getRangeSums(start: string, end: string): Promise<Map<string, number>> {
  const entries = await db.entry.findMany({ where: { date: { gte: start, lte: end } }, select: { kpiId: true, userId: true, value: true } });
  const sums = new Map<string, number>();
  for (const e of entries) {
    const key = `${e.kpiId}|${e.userId ?? ""}`;
    sums.set(key, (sums.get(key) ?? 0) + e.value);
  }
  return sums;
}
