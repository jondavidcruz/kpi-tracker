import Link from "next/link";
import LiveRefresh from "@/components/LiveRefresh";
import { formatAddress } from "@/lib/address";
import { isWaterfront } from "@/lib/waterfront";
import { resolveLeadKind } from "@/lib/lead-kind";
import { localTimeForPhone } from "@/lib/npa-tz";
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";
import { getCurrentUser, isManager, canManageAllLeads } from "@/lib/auth";
import { getActiveReps, getSettings } from "@/lib/data";
import { todayStr } from "@/lib/date";
import { readPipelines, parseTags, pipelineLockFor } from "@/lib/crm";
import { Card, SectionTitle } from "@/components/ui";
import CrmKanban, { type CrmCard } from "@/components/CrmKanban";
import NewLeadFields from "@/components/NewLeadFields";
import PipelineSelect from "@/components/PipelineSelect";
import CrmViewSelect from "@/components/CrmViewSelect";
import SelectAllBox from "@/components/SelectAllBox";
import CrmFilterBar from "@/components/CrmFilterBar";
import CrmQuickView from "@/components/CrmQuickView";
import DueTodayReminder from "@/components/DueTodayReminder";
import { sellerKind, unifiedLeadBadge } from "@/lib/lead-type";
import { isAgentNetworkName, isDevNetworkName, isDispoDealPipeline } from "@/lib/dispo-buyers";
import { parcelCount } from "@/lib/crm-shared";
import { LEAD_SOURCES } from "@/lib/lead-source";
import { gateForCurrentStage, gateCleared, readGateChecks, pathForPipeline } from "@/lib/dispo-gates";
import { readMarketingDone, marketingComplete } from "@/lib/dispo-marketing";
import { readDealHeat } from "@/lib/deal-heat";
import { readMarketingSteps } from "@/lib/dispo-marketing-store";
import { parseAcres } from "@/lib/acreage";
import { commsFor } from "@/lib/crm-comms";
import { getDripSeq } from "@/lib/drip";
import { createCrmLeadAction, bulkOppAction } from "./actions";
import CrmOwnerSelect from "@/components/CrmOwnerSelect";

export const dynamic = "force-dynamic";

const inputCls = "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-sm focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-200";

export default async function CrmPage({ searchParams }: { searchParams: Promise<{ view?: string; who?: string; q?: string; stage?: string; tag?: string; due?: string; p?: string; na?: string; quiet?: string; fresh?: string; pl?: string; focus?: string }> }) {
  const sp = await searchParams;
  const me = await getCurrentUser();
  const allowed = !!me && (isManager(me) || ["acquisitions", "cc_lm", "dispositions"].includes(me.position ?? ""));
  if (!allowed) return <Card className="p-10 text-center text-slate-400">The Seller CRM is for acquisitions + managers.</Card>;
  const settings = await getSettings();
  const today = todayStr(settings.orgTimezone);
  const view = sp.view === "list" ? "list" : sp.view === "cal" ? "cal" : "kanban";
  // Permissions (Jon 2026-10-07: "Nick gets his own pipeline"): managers see
  // everyone; a rep's board is scoped to THEIR leads — their own pipeline.
  const manager = isManager(me!);
  const canViewAll = canManageAllLeads(me!);
  // 🔒 Pipeline lock (Jon 2026-10-16): a locked rep (e.g. Kyle) is confined to one
  // or more pipelines and sees EVERY lead in them but NOTHING outside. Forces the
  // pipeline set, drops the per-rep assignee filter (the pipelines ARE the
  // boundary), and hides every other pipeline tab. Managers are never locked.
  const lockPipes = await pipelineLockFor(me); // string[] | null
  const isLocked = !!lockPipes?.length;
  // Managers default to EVERYONE (Jon 2026-10-09 — "I don't have leads
  // assigned to me"); the dropdown narrows it. Reps stay locked to their own.
  const whoRaw = canViewAll ? (sp.who === "all" || sp.who == null ? "" : sp.who) : me!.name;
  // role chips (Jon 2026-10-08): "role:acquisitions" / "role:dispositions"
  // scope the board to everyone in that seat at once.
  const roleReps = whoRaw.startsWith("role:")
    ? (await db.user.findMany({ where: { active: true, position: whoRaw.slice(5) }, select: { name: true } })).map((u) => u.name)
    : null;
  const who = isLocked ? "" : (roleReps ? "" : whoRaw);
  const q = (sp.q ?? "").trim();
  const fStage = sp.stage ?? "";
  const fTag = (sp.tag ?? "").trim();
  const fDue = sp.due === "1";
  const fNa = sp.na === "1";      // no next action set
  const fQuiet = sp.quiet === "1"; // no touch in 3+ days
  const fFresh = sp.fresh === "1"; // created this week
  const fFocus = sp.focus === "1"; // 🎯 "today's work" — follow-up due OR no next action OR hot (Jon 2026-11-05)

  // Scale plan (35k+ leads): the board never loads everything — true counts
  // come from an indexed groupBy, each column renders its freshest 60, and
  // the List view paginates. Payload stays ~constant no matter the lead count.
  // Seller CRM hides the dispo pipelines (buyer-network developers/agents AND the
  // DS deal pipelines) from its SELECTOR — they live in the Dispo CRM (/dispo), not
  // attached to sellers (Jon 2026-10-20). But acquisitions must still be able to MOVE
  // a lead into dispositions, so `allPipes` (which keeps the DS deal pipelines) is the
  // move-target list; `pipelines` is the seller browse/selector list.
  const { isDispoNetworkPipeline } = await import("@/lib/dispo-buyers");
  const { readPipelineCrm, crmGroupOf } = await import("@/lib/pipeline-crm");
  const crmMap = await readPipelineCrm();
  // (Removed the auto-create of a "DS: Signed Off Market" pipeline — Jon manages the
  // dispo pipelines himself now and it kept respawning a pipeline he'd deleted. 2026-10-24)
  const allPipes = (await readPipelines()).filter((p) => !isDispoNetworkPipeline(p.name)); // move targets (incl DS deal)
  // Seller selector/board shows ONLY pipelines assigned to the Acquisitions CRM
  // (explicit assignment in /crm/pipelines, else name pattern) — Jon 2026-10-24.
  const pipelines = allPipes.filter((p) => crmGroupOf(p.name, crmMap) === "acquisitions");
  // Lead counts per pipeline (also powers the tab badges). Default tab =
  // the busiest pipeline, so the board never opens on an empty view.
  const plGroup = await db.crmOpportunity.groupBy({ by: ["pipeline"], where: { archivedAt: null }, _count: { _all: true } });
  const plCounts: Record<string, number> = {};
  for (const g of plGroup) plCounts[g.pipeline === "" ? "War Room" : g.pipeline] = (plCounts[g.pipeline === "" ? "War Room" : g.pipeline] ?? 0) + g._count._all;
  // 🚫 Never auto-open on a suppression / dead pipeline (DNC, Litigator, Hostile,
  // No Buyer Interest, etc.) — those are parking lots, not where a rep works (Jon 2026-10-21).
  const SUPPRESS = /dnc|litigator|tcpa|hostile|no buyer|not interested|\bdead\b|overpriced|nurture/i;
  const defaultable = pipelines.filter((p) => !SUPPRESS.test(p.name));
  const busiest = [...(defaultable.length ? defaultable : pipelines)].sort((a, b) => (plCounts[b.name] ?? 0) - (plCounts[a.name] ?? 0))[0]?.name ?? pipelines[0].name;
  // 🏠 Default to the VIEWER'S OWN busiest pipeline, not the global busiest (Jon
  // 2026-10-16: "it keeps opening on Nick's for everyone — show THEIR pipeline").
  // Pick the pipeline holding the most of this person's assigned leads; fall back
  // to the global busiest only when they have no leads of their own.
  const myGroup = await db.crmOpportunity.groupBy({ by: ["pipeline"], where: { archivedAt: null, assignedTo: { equals: me!.name, mode: "insensitive" } }, _count: { _all: true } });
  const myCounts: Record<string, number> = {};
  for (const g of myGroup) { const n = g.pipeline === "" ? "War Room" : g.pipeline; myCounts[n] = (myCounts[n] ?? 0) + g._count._all; }
  const myBusiest = [...defaultable].filter((p) => (myCounts[p.name] ?? 0) > 0).sort((a, b) => (myCounts[b.name] ?? 0) - (myCounts[a.name] ?? 0))[0]?.name;
  const homePipe = myBusiest ?? busiest;
  // Locked reps: restrict the tabs to their allowed pipelines + default to one of them.
  const lockedSet = new Set(lockPipes ?? []);
  const visiblePipelines = isLocked ? pipelines.filter((p) => lockedSet.has(p.name)) : pipelines;
  const plName = isLocked
    ? (sp.pl && lockedSet.has(sp.pl) ? sp.pl : (visiblePipelines[0]?.name ?? lockPipes![0]))
    : (sp.pl && pipelines.some((x) => x.name === sp.pl) ? sp.pl : homePipe);
  const pipe = pipelines.find((x) => x.name === plName);
  // A locked rep whose pipeline(s) aren't created yet: don't leak the default board.
  if (isLocked && !pipe) {
    return <Card className="p-10 text-center text-slate-400">🔒 Your pipeline isn&apos;t set up yet. Your manager will add it — check back shortly.</Card>;
  }
  if (!pipe) return <Card className="p-10 text-center text-slate-400">No pipeline found.</Card>;
  // 🏞 Land features (waterfront etc.) only matter on the land-selling pipeline —
  // show the land filter chips + feature dropdown there only (Jon 2026-10-20:
  // "remove land details from all other pipelines, only the one for sell land").
  const isLandPipe = /\bland\b/i.test(plName);
  // 🐛 fix (Jon 2026-10-13): `who`, tag, and search each wrote an `OR` key on the
  // same object — duplicate keys overwrite, so combining search + tag + owner
  // silently dropped filters. Stack them as an AND of ORs so they all apply.
  const andClauses: Prisma.CrmOpportunityWhereInput[] = [];
  if (who) andClauses.push({ OR: [
    { assignedTo: { equals: who.trim(), mode: "insensitive" } },
    { formData: { path: ["__followers"], array_contains: who.trim() } },
  ] });
  if (fTag) andClauses.push({ OR: [
    { tags: { contains: fTag, mode: "insensitive" } },
    { contact: { tags: { contains: fTag, mode: "insensitive" } } },
  ] });
  // 🎯 Focus = everything that needs action today: a follow-up due, no next action set, or hot.
  if (fFocus) andClauses.push({ OR: [
    { nextFollowUp: { not: "", lte: today } },
    { nextFollowUp: "" },
    { tags: { contains: "hot", mode: "insensitive" } },
    { contact: { tags: { contains: "hot", mode: "insensitive" } } },
  ] });
  // 🔎 Deep search (Jon 2026-10-20: Marie needs to find "waterfront" land): besides
  // name/phone/email, also match the property ADDRESS, the lead's NOTES & activity,
  // and the discovery/land answers (where features like "waterfront" live). One
  // parameterized raw query collects those opp ids; the field search below is the
  // fallback. Pipeline scoping still applies via whereBase.
  let deepOppIds: string[] = [];
  if (q) {
    try {
      const like = `%${q}%`;
      const rows = await db.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT o.id FROM "CrmOpportunity" o
        WHERE o."archivedAt" IS NULL AND (
          o."formData"::text ILIKE ${like}
          OR EXISTS (SELECT 1 FROM "CrmEvent" e WHERE e."oppId" = o.id AND e.body ILIKE ${like})
        ) LIMIT 3000`;
      deepOppIds = rows.map((r) => r.id);
    } catch { /* fall back to the field search below */ }
  }
  if (q) andClauses.push({ OR: [
    { title: { contains: q, mode: "insensitive" } },
    { tags: { contains: q, mode: "insensitive" } },
    { contact: { name: { contains: q, mode: "insensitive" } } },
    { contact: { phone: { contains: q.replace(/\D/g, "") || q } } },
    { contact: { email: { contains: q, mode: "insensitive" } } },
    { contact: { address: { contains: q, mode: "insensitive" } } },
    ...(deepOppIds.length ? [{ id: { in: deepOppIds } }] : []),
  ] });
  const whereBase: Prisma.CrmOpportunityWhereInput = {
    archivedAt: null,
    // "War Room" = native leads (empty pipeline) · GHL pipelines match by name
    ...(plName === "War Room" ? { pipeline: { in: ["", "War Room"] } } : { pipeline: plName }),
    ...(roleReps ? { assignedTo: { in: roleReps } } : {}),
    ...(fStage ? { stage: fStage } : {}),
    ...(fDue ? { nextFollowUp: { not: "", lte: today } } : {}),
    ...(fNa ? { nextFollowUp: "" } : {}),
    ...(fQuiet ? { stage: { notIn: ["nurture", "dead", "signed"] }, updatedAt: { lte: new Date(Date.now() - 3 * 86400000) } } : {}),
    ...(fFresh ? { createdAt: { gte: new Date(Date.now() - 7 * 86400000) } } : {}),
    ...(andClauses.length ? { AND: andClauses } : {}),
  };
  const whoQ = canViewAll ? `&who=${encodeURIComponent(whoRaw || "all")}` : "";
  const page = Math.max(1, Number(sp.p) || 1);
  const PER_COL = 60, PER_PAGE = 50;
  const stages = pipe.stages;
  const [reps, grouped, totalCount, appts] = await Promise.all([
    getActiveReps(),
    db.crmOpportunity.groupBy({ by: ["stage"], where: whereBase, _count: { _all: true }, _sum: { value: true } }),
    db.crmOpportunity.count({ where: whereBase }),
    db.crmAppointment.findMany({ where: { at: { gte: new Date() } }, orderBy: { at: "asc" }, take: 10 }),
  ]);
  const stageCounts: Record<string, number> = {};
  const stageSums: Record<string, number> = {};
  for (const g of grouped) { stageCounts[g.stage] = g._count._all; stageSums[g.stage] = g._sum.value ?? 0; }
  const opps = view === "list"
    ? await db.crmOpportunity.findMany({ where: whereBase, include: { contact: { select: { name: true, phone: true, address: true, email: true } } }, orderBy: { updatedAt: "desc" }, skip: (page - 1) * PER_PAGE, take: PER_PAGE })
    : (await Promise.all(stages.map((st) => db.crmOpportunity.findMany({ where: { ...whereBase, stage: st.key }, include: { contact: { select: { name: true, phone: true, address: true, email: true } } }, orderBy: { updatedAt: "desc" }, take: PER_COL })))).flat();
  // Open tasks — scoped (crm-enhancer 2026-10-16): only the loaded cards' tasks
  // (badges) + the viewer's own due/overdue ones (reminder popup). The old query
  // pulled EVERY open task in the CRM on each board load; with automations
  // seeding tasks per stage that grows with the lead count, this stays flat.
  const myFirst = (me!.name || "").split(" ")[0].toLowerCase();
  const tasks = await db.crmTask.findMany({
    where: { doneAt: null, OR: [
      { oppId: { in: opps.map((o) => o.id) } },
      ...(myFirst ? [{ due: { not: "", lt: `${today}~` }, assignedTo: { contains: myFirst, mode: "insensitive" as const } }] : []),
    ] },
    select: { oppId: true, due: true, title: true, assignedTo: true }, take: 2000,
  });
  const qs = (over: Record<string, string>) => {
    const p = new URLSearchParams({ view, pl: plName, ...(canViewAll ? { who: whoRaw || "all" } : {}), ...(q ? { q } : {}), ...(fStage ? { stage: fStage } : {}), ...(fTag ? { tag: fTag } : {}), ...(fDue ? { due: "1" } : {}), ...(fNa ? { na: "1" } : {}), ...(fQuiet ? { quiet: "1" } : {}), ...(fFresh ? { fresh: "1" } : {}), ...(fFocus ? { focus: "1" } : {}), ...over });
    for (const [k, v] of [...p.entries()]) if (!v) p.delete(k);
    return `/crm?${p.toString()}`;
  };
  // 🔀 One consolidated View control (Jon 2026-11-05): format + focus/smart-views in a single
  // dropdown by the pipeline. Clearing a filter = qs() drops the empty param.
  const curFormat = ["kanban", "list", "cal"].includes(view) ? view : "kanban";
  const viewGroups = [
    { label: "View format", items: [
      { val: "v:kanban", label: "🗂 Board", href: qs({ view: "kanban" }) },
      { val: "v:list", label: "📋 List", href: qs({ view: "list" }) },
      { val: "v:cal", label: "📅 Week", href: qs({ view: "cal" }) },
      { val: "v:conversations", label: "💬 Conversations", href: "/crm/conversations" },
      ...(manager ? [{ val: "v:velocity", label: "📊 Velocity", href: "/crm/velocity" }] : []),
    ] },
    { label: "Focus / working list", items: [
      { val: "f:all", label: "— Everything (no filter)", href: qs({ focus: "", due: "", na: "", quiet: "", fresh: "", tag: "" }) },
      { val: "f:focus", label: "🎯 Focus: today's work", href: qs({ focus: "1", due: "", na: "", quiet: "", fresh: "", tag: "" }) },
      { val: "f:due", label: "📞 Due today", href: qs({ due: "1", focus: "", na: "", quiet: "", fresh: "", tag: "" }) },
      { val: "f:hot", label: "🔥 Hot", href: qs({ tag: "hot", focus: "", due: "", na: "", quiet: "", fresh: "" }) },
      { val: "f:na", label: "🚫 No next action", href: qs({ na: "1", focus: "", due: "", quiet: "", fresh: "", tag: "" }) },
      { val: "f:quiet", label: "🕸 Quiet 3d+", href: qs({ quiet: "1", focus: "", due: "", na: "", fresh: "", tag: "" }) },
      { val: "f:fresh", label: "✨ New this week", href: qs({ fresh: "1", focus: "", due: "", na: "", quiet: "", tag: "" }) },
    ] },
  ];
  const curFilter = fFocus ? "f:focus" : fDue ? "f:due" : fTag === "hot" ? "f:hot" : fNa ? "f:na" : fQuiet ? "f:quiet" : fFresh ? "f:fresh" : "f:all";
  const viewSelected = curFilter !== "f:all" ? curFilter : `v:${curFormat}`;
  // dead/nurture live on the board too but collapse visually at the end
  const deadOpps = await db.crmOpportunity.count({ where: { archivedAt: { not: null } } });
  const comms = await commsFor(me!);
  const weekAppts = view === "cal" ? await db.crmAppointment.findMany({ where: { at: { gte: new Date(Date.now() - 86400000), lte: new Date(Date.now() + 8 * 86400000) }, ...(who ? { withWho: { contains: who.split(" ")[0] } } : {}) }, orderBy: { at: "asc" } }) : [];

  const tasksByOpp = new Map<string, { due: string; title: string; assignedTo: string }[]>();
  for (const t of tasks) { const a = tasksByOpp.get(t.oppId) ?? []; a.push(t); tasksByOpp.set(t.oppId, a); }

  // 📅 appointments due TODAY per opp (Jon 2026-10-13: color the card + remind
  // the owner so a due appointment is never missed). Today in the org timezone.
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const dayEnd = new Date(); dayEnd.setHours(23, 59, 59, 999);
  // Appointments the owner marked done (no-schema set) don't illuminate the card or show as "next".
  const { readApptDone } = await import("@/lib/appt-done");
  const apptDone = await readApptDone();
  const apptsToday = (await db.crmAppointment.findMany({ where: { at: { gte: dayStart, lte: dayEnd } }, select: { id: true, oppId: true, title: true, at: true, withWho: true } })).filter((a) => !apptDone.has(a.id));
  const apptTodayByOpp = new Map<string, { title: string; at: Date; withWho: string }[]>();
  for (const a of apptsToday) { if (!a.oppId) continue; const arr = apptTodayByOpp.get(a.oppId) ?? []; arr.push(a); apptTodayByOpp.set(a.oppId, arr); }
  // 📅 next UPCOMING appointment (after today) per opp → a small date chip on the
  // card so a soon-but-not-today appointment is visible (Jon 2026-10-20).
  const apptUpcoming = (await db.crmAppointment.findMany({ where: { at: { gte: new Date() } }, orderBy: { at: "asc" }, select: { id: true, oppId: true, at: true }, take: 3000 })).filter((a) => !apptDone.has(a.id));
  const nextApptByOpp = new Map<string, Date>();
  for (const a of apptUpcoming) { if (a.oppId && !nextApptByOpp.has(a.oppId)) nextApptByOpp.set(a.oppId, a.at); }

  // 🔴 unread-SMS counts per contact (Jon 2026-10-08): inbound texts newer
  // than the last outbound reply AND newer than the thread's last-read stamp.
  const cardCids = [...new Set(opps.map((o) => o.contactId))];
  const cardOids = opps.map((o) => o.id);
  // ✋ last REAL human touch (Jon 2026-10-27) — note/call/text/email/task/appt/stage, no auto/system.
  // Query by CONTACT, not opp: many calls/texts are logged with oppId:"" (dialer, SMS receipts,
  // inbound) so an opp-only match wrongly showed "never touched" after Marie worked the lead
  // (Jon 2026-10-29). We match the event to the opp OR to the opp's contact.
  const TOUCH_KINDS = ["note", "call", "sms", "email", "task", "appt", "stage"];
  const [recentSms, readRow, touchByContact, touchByOpp] = await Promise.all([
    cardCids.length ? db.crmEvent.findMany({ where: { contactId: { in: cardCids }, kind: "sms" }, orderBy: { at: "desc" }, take: 1500, select: { contactId: true, body: true, at: true } }) : [],
    db.resource.findFirst({ where: { category: "__conv_read__" } }),
    // Grouped in the DB (_max at) instead of shipping up to 12k event rows to the app just to keep
    // the newest per group — identical result, far less Supabase egress, faster board load.
    // (Jon overnight 2026-11-08: "run smoother and cut costs".)
    cardCids.length ? db.crmEvent.groupBy({ by: ["contactId"], where: { contactId: { in: cardCids }, kind: { in: TOUCH_KINDS } }, _max: { at: true } }) : [],
    cardCids.length ? db.crmEvent.groupBy({ by: ["oppId"], where: { contactId: { in: cardCids }, oppId: { in: cardOids }, kind: { in: TOUCH_KINDS } }, _max: { at: true } }) : [],
  ]);
  const lastTouchByOpp = new Map<string, Date>();
  const lastTouchByContact = new Map<string, Date>();
  for (const g of touchByContact) { if (g.contactId && g._max.at) lastTouchByContact.set(g.contactId, g._max.at); }
  for (const g of touchByOpp) { if (g.oppId && g._max.at) lastTouchByOpp.set(g.oppId, g._max.at); }
  // latest of the opp-level touch and the contact-level touch
  const lastTouchFor = (oppId: string, contactId: string): Date | undefined => {
    const a = lastTouchByOpp.get(oppId), b = lastTouchByContact.get(contactId);
    return a && b ? (a > b ? a : b) : (a ?? b);
  };
  let convRead: Record<string, string> = {};
  try { convRead = readRow?.description ? JSON.parse(readRow.description) : {}; } catch { /* none */ }
  const smsUnread = new Map<string, number>();
  const sealed = new Set<string>();
  for (const e of recentSms) {
    if (sealed.has(e.contactId)) continue;
    const inbound = e.body.startsWith("⬅");
    if (!inbound) { sealed.add(e.contactId); continue; }
    const readAt = convRead[e.contactId];
    if (readAt && e.at.toISOString() <= readAt) { sealed.add(e.contactId); continue; }
    smsUnread.set(e.contactId, (smsUnread.get(e.contactId) ?? 0) + 1);
  }

  const money = (n: number | null) => (n == null ? "" : n >= 1000 ? `$${Math.round(n / 1000)}k` : `$${n}`);
  const mktSteps = await readMarketingSteps(); // for the "sent to buyers" gate badge (mirrors the marketing checklist)
  const cards: CrmCard[] = opps.map((o) => {
    const badges: string[] = [];
    if (o.stage === "at_developers" && o.devPricingSentAt) {
      const h = Math.round((Date.now() - o.devPricingSentAt.getTime()) / 3_600_000);
      badges.push(h >= 36 ? `🔴 ${h}h at devs — chase` : `⏳ ${h}h at devs`);
    }
    const due = (tasksByOpp.get(o.id) ?? []).filter((t) => t.due && t.due.slice(0, 10) <= today);
    if (due.length) badges.push(`⏰ ${due.length} task${due.length > 1 ? "s" : ""} due`);
    // 📨 Active automation sequence — show which one + which step/day so it's clear at a glance which
    // automation this lead is being hit with (Jon 2026-11-10).
    const dripSt = (o.formData as { __drip?: { seq?: string; step?: number } } | null)?.__drip;
    if (dripSt?.seq) {
      const sq = getDripSeq(dripSt.seq);
      const short = (sq?.name ?? dripSt.seq).split("—")[0].trim();
      badges.push(`📨 ${short} · step ${(dripSt.step ?? 0) + 1}${sq ? `/${sq.steps.length}` : ""}`);
    }
    // Follow-up now lives in ONE place — the bottom-right 🔔 chip, which turns red + "Nd overdue"
    // when past. Removed the duplicate top "follow-up Nd overdue" badge AND the "🕸 quiet 3d+" chip
    // (it overlapped "✋ touched Nd ago"), so one card no longer says the same thing three times
    // (Jon 2026-11-10 declutter). "✋ touched Nd ago" remains the single staleness signal.
    const apptToday = apptTodayByOpp.get(o.id) ?? [];
    if (apptToday.length) badges.push(`📅 appt today${apptToday[0].at ? ` ${apptToday[0].at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : ""}`);
    // ⏱ Comp → Offer must move same-day — flag any lead sitting here (Jon 2026-10-20).
    if (/comp.to.offer/i.test(o.stage)) {
      const hrs = (Date.now() - o.updatedAt.getTime()) / 3_600_000;
      if (hrs >= 24) badges.push(`🔴 ${Math.round(hrs / 24)}d in comp — OFFER OVERDUE`);
      else if (hrs >= 3) badges.push(`⏳ ${Math.round(hrs)}h in comp — offer today`);
    }
    // APN/parcel for land with no street address (shows on the card in place of address)
    const fd = (o.formData ?? {}) as { property?: { apn?: string }; land?: { apn?: string } };
    return {
      id: o.id, title: o.title, contactName: o.contact.name, contactId: o.contactId, phone: o.contact.phone ? o.contact.phone.replace(/\.\d+$/, "") : o.contact.phone, address: formatAddress(o.title || "") || o.contact.address, stage: o.stage,
      assignedTo: o.assignedTo, tags: parseTags(o.tags), badges,
      money: money(o.value) || (o.askPrice != null ? `ask ${money(o.askPrice)}` : ""),
      email: o.contact.email, smsUnread: smsUnread.get(o.contactId) ?? 0,
      valueNum: o.value ?? o.askPrice ?? 0, updatedAt: o.updatedAt.toISOString(), createdAt: o.createdAt.toISOString(),
      lastTouch: lastTouchFor(o.id, o.contactId)?.toISOString() ?? "",
      apn: fd.property?.apn || fd.land?.apn || "", apptDueToday: apptToday.length > 0, taskDueToday: due.length > 0,
      followUpDue: !!(o.nextFollowUp && o.nextFollowUp <= today),
      waterfront: isWaterfront(o.formData),
      leadKind: resolveLeadKind(o.formData, o.pipeline),
      ...(() => { const t = localTimeForPhone(o.contact.phone || ""); return t ? { tzLabel: `${t.time} ${t.abbr}`, tzRank: t.rank } : {}; })(),
      // next upcoming (after today) task + appointment dates for the card chips
      nextTask: (tasksByOpp.get(o.id) ?? []).map((t) => (t.due || "").slice(0, 10)).filter((d) => d >= today).sort()[0] ?? "",
      nextAppt: nextApptByOpp.get(o.id)?.toISOString() ?? "",
      nextFollowUp: o.nextFollowUp || "",
      leadType: unifiedLeadBadge(isAgentNetworkName(o.pipeline) ? "buyer_agent" : isDevNetworkName(o.pipeline) ? "developer" : sellerKind(o.formData, o.pipeline), resolveLeadKind(o.formData, o.pipeline)),
      parcels: parcelCount(o.formData, o.contact.address, fd.property?.apn),
      acres: parseAcres(o.formData) ?? undefined,
      heat: readDealHeat(o.formData),
      gate: isDispoDealPipeline(o.pipeline) ? (() => {
        const gt = gateForCurrentStage(pathForPipeline(o.pipeline), stages.map((s) => ({ key: s.key, label: s.label })), o.stage);
        return gt ? { cleared: gateCleared(gt, readGateChecks(o.formData), marketingComplete(mktSteps, readMarketingDone(o.formData))), label: gt.label } : undefined;
      })() : undefined,
    };
  });

  // 🔔 due-today reminder popup for the signed-in user: their own tasks +
  // appointments due today (so the person in charge of the lead can't miss it).
  const myDueTasks = tasks.filter((t) => t.due && t.due.slice(0, 10) <= today && (t.assignedTo || "").toLowerCase().includes(myFirst)).map((t) => ({ title: t.title, oppId: t.oppId, due: t.due }));
  const myApptsToday = apptsToday.filter((a) => (a.withWho || "").toLowerCase().includes(myFirst)).map((a) => ({ title: a.title, oppId: a.oppId, at: a.at.toISOString() }));

  const upcoming = appts.filter((a) => a.at.getTime() - Date.now() < 24 * 3600_000);

  return (
    <div className="space-y-5">
      <LiveRefresh seconds={90} />
      <SectionTitle
        title="🧲 Seller CRM — Acquisitions"
        subtitle="Every seller lead, GHL-style: pipeline, notes, tasks, appointments — calls & texts log themselves."
        accent="bg-brand-gold"
      />

      {/* 🔀 Pipeline + view selectors — exactly like GHL's (view switcher moved here from the
          invisible top-right, Jon 2026-11-05) */}
      <div className="flex flex-wrap items-center gap-2">
        <PipelineSelect
          pipelines={visiblePipelines.filter((pp) => pp.name !== "War Room" || (plCounts["War Room"] ?? 0) > 0).map((pp) => ({ name: pp.name, count: plCounts[pp.name] ?? 0 }))}
          current={plName}
          baseQs={`view=${view}${whoQ}`}
        />
        <CrmViewSelect groups={viewGroups} selected={viewSelected} />
        <span className="text-[11px] text-slate-400">{(plCounts[plName] ?? 0).toLocaleString()} opportunities in this pipeline</span>
      </div>

      {/* 🔎 search + GHL-style filters */}
      <Card className="space-y-2 p-3">
        <CrmFilterBar
          base={{ view, pl: plName, ...(canViewAll ? { who: whoRaw || "all" } : {}) }}
          q={q} stage={fStage} tag={fTag} due={fDue}
          stages={stages.map((st) => ({ key: st.key, label: st.label }))}
          isLand={isLandPipe}
        />
        <div className="flex flex-wrap items-center gap-2">
          {canViewAll ? (
            // one clear dropdown instead of the chip row (Jon 2026-10-08) —
            // it always STATES whose leads are on screen, so nothing feels missing
            <CrmOwnerSelect current={whoRaw || "all"} meName={me!.name} reps={reps.map((r) => r.name)} hrefTemplate={qs({ who: "__WHO__" })} />
          ) : (
            <span className="rounded-full bg-indigo-50 px-2.5 py-1 text-[11px] font-bold text-indigo-700">{isLocked ? `🔒 ${lockPipes!.length > 1 ? `${lockPipes!.length} pipelines` : lockPipes![0]} — your pipelines only` : `👤 Your pipeline — ${me!.name.split(" ")[0]}'s leads only`}</span>
          )}
          <span className="ml-auto text-[11px] text-slate-400">{totalCount.toLocaleString()} leads · 💀 {deadOpps} archived — never deleted</span>
        </div>
      </Card>

      {/* Focus mode + Smart views now live INSIDE the View dropdown by the pipeline
          (Jon 2026-11-05 — "too much stuff on top; merge them into one dropdown"). */}

      {/* 🏞 Land-feature chips (Jon 2026-10-20) — land-selling pipeline only. */}
      {isLandPipe && (
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-bold text-slate-400">🏞 Land:</span>
        {([
          ["🌊 Waterfront", "Waterfront / lake frontage"], ["👀 Water view", "Water view"], ["🏞 Creek/river", "Creek / river on property"],
          ["🛣 Road frontage", "Paved road frontage"], ["📐 Corner lot", "Corner lot"], ["🌲 Cleared", "Cleared / build-ready"],
          ["⚠️ Flood zone", "Flood zone"], ["🔌 Off-grid", "Off-grid"], ["⛰ Mountain views", "Mountain / hill views"],
        ] as const).map(([label, val]) => {
          const active = q === val;
          return <Link key={val} prefetch={false} href={qs({ q: active ? "" : val })} className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${active ? "bg-emerald-600 text-white" : "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200 hover:bg-emerald-100"}`}>{label}</Link>;
        })}
      </div>
      )}

      {upcoming.length > 0 && (
        <Card className="border-l-4 border-indigo-400 p-3">
          <span className="text-xs font-bold text-slate-700">📅 Next 24h: </span>
          {upcoming.map((a) => (
            <span key={a.id} className="mr-3 text-xs text-slate-600">
              <b>{a.at.toLocaleString("en-US", { timeZone: settings.orgTimezone, weekday: "short", hour: "numeric", minute: "2-digit" })}</b> — {a.title} ({a.withWho})
            </span>
          ))}
        </Card>
      )}

      <Card className="p-4">
        <details>
          <summary className="cursor-pointer text-sm font-bold text-slate-700">＋ New lead <span className="font-normal text-slate-400">— who, the full property address, APN, source, rep and your notes</span></summary>
          <form action={createCrmLeadAction} className="mt-3 space-y-2">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Seller name *</span><input name="name" placeholder="Jane Smith" required className={inputCls} /></label>
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Phone</span><input name="phone" placeholder="(555) 123-4567" className={inputCls} /></label>
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">2nd phone</span><input name="altPhone" placeholder="(555) 987-6543" className={inputCls} /></label>
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Email</span><input name="email" type="email" placeholder="jane@email.com" className={inputCls} /></label>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="block sm:col-span-2"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Property address — paste the FULL address</span><input name="address" placeholder="123 Main St, Dallas, TX 75001" className={inputCls} /></label>
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">APN / Parcel # <span className="font-normal normal-case text-slate-300">(land)</span></span><input name="apn" placeholder="R-12345-678" className={inputCls} /></label>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Mailing address <span className="font-normal normal-case text-slate-300">(if different from property)</span></span><input name="mailing" placeholder="PO Box 55, Austin, TX 78701" className={inputCls} /></label>
              <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Lead source</span><select name="source" defaultValue="" className={inputCls}>
                <option value="">Select a source…</option>
                {LEAD_SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
              </select></label>
            </div>
            {/* 🎯 Pipeline + Stage + Lead type + Owner (Jon 2026-11-16) */}
            <NewLeadFields pipelines={allPipes.map((p) => ({ name: p.name, stages: p.stages.map((s) => ({ key: s.key, label: s.label })) }))} reps={reps.map((r) => r.name)} defaultOwner={me?.name ?? ""} />
            <label className="block"><span className="mb-0.5 block text-[10px] font-extrabold uppercase tracking-wide text-slate-400">Notes — everything from the first call (lands on the timeline instantly)</span><textarea name="notes" rows={3} placeholder={"motivated — behind on taxes\nwants to close in 30 days\nquoted ~$80k on the phone"} className={inputCls} /></label>
            <div className="flex items-center gap-3">
              <button className="rounded-lg bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-700">Add lead</button>
              <p className="text-[10px] text-slate-400">Paste the full address — it&apos;s auto-scrubbed to &quot;street, City, ST zip&quot;. Welcome text (and email when given) sends automatically; the lead drops straight onto the board in the rep&apos;s pipeline — no card to close.</p>
            </div>
          </form>
        </details>
      </Card>

      <DueTodayReminder tasks={myDueTasks} appts={myApptsToday} />
      {view === "kanban" ? (
        <><CrmQuickView stages={stages.map((st) => ({ key: st.key, label: st.label }))} pipelineStages={Object.fromEntries(allPipes.map((p) => [p.name, p.stages.map((s) => ({ key: s.key, label: s.label }))]))} marketingSteps={mktSteps} /><CrmKanban columns={stages} cards={cards} counts={stageCounts} sums={stageSums} canSms={comms.sms} canCall={comms.call} listHref={`/crm?view=list${whoQ}`} reps={reps.map((r) => r.name)} pipelineNames={allPipes.map((p) => p.name)} pipelineGroups={Object.fromEntries(allPipes.map((p) => [p.name, crmGroupOf(p.name, crmMap)]))} pipelineStages={Object.fromEntries(allPipes.map((p) => [p.name, p.stages.map((s) => ({ key: s.key, label: s.label }))]))} currentPipeline={plName} who={whoRaw || "all"} dialerBase={!isLocked && comms.call ? `/crm/dialer?pl=${encodeURIComponent(plName)}` : ""} /></>
      ) : view === "cal" ? (
        <Card className="p-4">
          <div className="mb-2 text-sm font-bold text-slate-700">📅 This week — appointments &amp; due follow-ups</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 8 }, (_, i) => {
              const day = new Date(Date.now() + (i - 1) * 86400000);
              const ymd = new Intl.DateTimeFormat("en-CA", { timeZone: settings.orgTimezone }).format(day);
              const dayAppts = weekAppts.filter((a) => new Intl.DateTimeFormat("en-CA", { timeZone: settings.orgTimezone }).format(a.at) === ymd);
              const dayFu = cards.filter((c) => c.badges.includes("📞 follow-up due") && ymd === today);
              if (i === 0 && dayAppts.length === 0) return null;
              return (
                <div key={ymd} className={`rounded-xl p-2.5 ring-1 ${ymd === today ? "bg-amber-50 ring-amber-200" : "bg-slate-50 ring-slate-100"}`}>
                  <div className="mb-1 text-[11px] font-extrabold text-slate-600">{day.toLocaleDateString("en-US", { timeZone: settings.orgTimezone, weekday: "short", month: "short", day: "numeric" })}{ymd === today ? " · today" : ""}</div>
                  {dayAppts.map((a) => (
                    <Link key={a.id} href={a.oppId ? `/crm/${a.oppId}` : "/crm"} className="mb-1 block rounded-lg bg-indigo-50 px-2 py-1 text-[11px] font-semibold text-indigo-800 ring-1 ring-indigo-100 hover:bg-indigo-100">
                      {a.at.toLocaleTimeString("en-US", { timeZone: settings.orgTimezone, hour: "numeric", minute: "2-digit" })} — {a.title} <span className="text-indigo-400">({a.withWho.split(" ")[0]})</span>
                    </Link>
                  ))}
                  {ymd === today && dayFu.slice(0, 8).map((c) => (
                    <Link key={c.id} href={`/crm/${c.id}`} className="mb-1 block rounded-lg bg-white px-2 py-1 text-[11px] font-semibold text-slate-600 ring-1 ring-slate-200 hover:bg-slate-100">📞 {c.contactName}</Link>
                  ))}
                  {dayAppts.length === 0 && ymd !== today && <div className="text-[10px] text-slate-300">—</div>}
                </div>
              );
            })}
          </div>
        </Card>
      ) : (
        <Card className="overflow-x-auto p-0">
          <form action={bulkOppAction}>
          {manager && (
            <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2 text-xs">
              <span className="font-bold text-slate-500">Bulk (ticked rows):</span>
              <SelectAllBox />
              <select name="op" className="rounded-lg border border-slate-200 px-2 py-1 font-semibold">
                <option value="assign">→ reassign to</option>
                <option value="stage">→ move to stage</option>
                <option value="tag">→ add tag</option>
              </select>
              <input name="val" placeholder="rep name / stage key / tag" className="w-44 rounded-lg border border-slate-200 px-2 py-1" />
              <button className="rounded-lg bg-slate-900 px-3 py-1 font-bold text-white hover:bg-slate-700">Apply</button>
              <span className="text-[10px] text-slate-400">stage keys: new · contacted · process_call · at_developers · offer_made · contract_sent · signed · nurture · dead</span>
            </div>
          )}
          <table className="w-full text-sm">
            <thead><tr className="border-b border-slate-100 text-left text-[11px] uppercase tracking-wide text-slate-400">
              {manager && <th className="px-3 py-2.5"></th>}<th className="px-4 py-2.5">Contact</th><th className="px-3 py-2.5">Opportunity</th><th className="px-3 py-2.5">Stage</th><th className="px-3 py-2.5">Rep</th><th className="px-3 py-2.5">Value</th><th className="px-3 py-2.5">Flags</th>
            </tr></thead>
            <tbody>
              {cards.map((c) => {
                const st = stages.find((s) => s.key === c.stage);
                return (
                  <tr key={c.id} className="border-b border-slate-50 hover:bg-slate-50">
                    {manager && <td className="px-3 py-2"><input type="checkbox" name="ids" value={c.id} /></td>}
                    <td className="px-4 py-2 font-bold text-slate-800"><Link href={`/crm/${c.id}`} className="hover:underline">{c.contactName}</Link></td>
                    <td className="px-3 py-2 text-slate-600">{c.title}</td>
                    <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${st?.cls ?? ""}`}>{st?.label ?? c.stage}</span></td>
                    <td className="px-3 py-2 text-slate-500">{c.assignedTo}</td>
                    <td className="px-3 py-2 font-semibold text-emerald-700">{c.money}</td>
                    <td className="px-3 py-2 text-[10px]">{c.badges.join(" · ")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </form>
          {totalCount > PER_PAGE && (
            <div className="flex items-center justify-between border-t border-slate-100 px-4 py-2 text-xs font-semibold text-slate-500">
              <span>page {page} of {Math.ceil(totalCount / PER_PAGE)} · {totalCount.toLocaleString()} leads</span>
              <span className="flex gap-2">
                {page > 1 && <Link href={qs({ p: String(page - 1) })} className="rounded-lg bg-slate-100 px-3 py-1 hover:bg-slate-200">← prev</Link>}
                {page * PER_PAGE < totalCount && <Link href={qs({ p: String(page + 1) })} className="rounded-lg bg-slate-100 px-3 py-1 hover:bg-slate-200">next →</Link>}
              </span>
            </div>
          )}
        </Card>
      )}

    </div>
  );
}
