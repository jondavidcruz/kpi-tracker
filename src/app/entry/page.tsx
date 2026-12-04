import Link from "next/link";
import { saveDay, addRepReasonForKpi, refreshCrmToday } from "@/app/actions";
import { toggleCrmTaskAction } from "@/app/crm/actions";
import { getCurrentUser, isManager, canAccessCSuite, tracksSpeedTest } from "@/lib/auth";
import { readCommissionPlans, planForUser, pathToGoal } from "@/lib/commissions";
import { db } from "@/lib/db";
import EntryForm, { type EntryGroup } from "@/components/EntryForm";
import SpeedTestCard from "@/components/SpeedTestCard";
import { Card } from "@/components/ui";
import {
  getActiveReps,
  getAllTargets,
  getDailyValues,
  getKpis,
  getSettings,
  resolveGoalWith,
} from "@/lib/data";
import { statusVsGoal, isKpiHiddenForRep } from "@/lib/kpi";
import { todayStr, friendlyDate, monthOf } from "@/lib/date";
import { toInputNumber, type Unit } from "@/lib/format";
import { positionLabel, secondaryPositionOf } from "@/lib/roles";
import { SPEED_CHECKS_CATEGORY, speedChecksTitle, parseSpeedChecks, fmtCheckTime, hasAfternoonCheck, afternoonCheckRequired } from "@/lib/speed-checks";

// Developer-outreach channel KPIs that came with the old traditional/developer "focus"
// toggle (removed Jon 2026-10-21 — never requested). Kept out of the everyday entry so
// dispo entry is plain. Buyer Conversations (dev_conversations) is intentionally NOT
// here — it's a normal manual dispo KPI.
const HIDE_FROM_ENTRY = new Set(["dev_instagram", "dev_facebook", "dev_linkedin", "dev_website", "dev_wordofmouth"]);

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export default async function EntryPage({
  searchParams,
}: {
  searchParams: Promise<{ user?: string; date?: string; saved?: string; err?: string; lane?: string }>;
}) {
  const sp = await searchParams;
  const settings = await getSettings();
  const me = await getCurrentUser();
  // Same ?date= guard as the dashboard — a malformed value broke the date math below.
  const date = sp.date && /^\d{4}-\d{2}-\d{2}$/.test(sp.date) ? sp.date : todayStr(settings.orgTimezone);
  const month = monthOf(date);

  // Reps only see + enter their OWN KPIs here, to minimize mis-entry onto someone
  // else's card. MANAGERS (Jon + leadership) see every rep's chip and can open any
  // card on any date to fix past entries (Jon 2026-09-24).
  const allReps = await getActiveReps();
  const canEditOthers = isManager(me);
  const reps = canEditOthers ? allReps : allReps.filter((r) => r.id === me?.id);
  const selectedId = (canEditOthers && sp.user) || me?.id || reps[0]?.id;
  const rep = reps.find((r) => r.id === selectedId) ?? reps.find((r) => r.id === me?.id) ?? reps[0];
  // Lead-source KPIs (PPL, direct-mail, refunds) used to be Marie's; she left the team
  // (2026-12-04) so they're UNASSIGNED — surfaced on any leader's (manager/admin) card so
  // they stay enterable until Jon reassigns them. Text Responses is auto-synced, never hand-entered.
  const repIsLeader = isManager(rep ?? null);

  // Hybrid reps (Michelle/Sharyn): their cross-trained secondary scorecard shows
  // as an OPTIONAL section — logged entries count, skipping them never nags.
  const secRole = rep ? secondaryPositionOf(rep) : null;
  const [roleKpis, secRoleKpis, internetKpis, teamDaily, values, targets] = await Promise.all([
    rep
      ? getKpis({ scope: "per_rep", cadence: "daily", computed: false, roleKey: rep.position })
      : Promise.resolve([]),
    rep && secRole
      ? getKpis({ scope: "per_rep", cadence: "daily", computed: false, roleKey: secRole })
      : Promise.resolve([]),
    // Internet-speed test shows for EVERY rep so each person's daily speed is
    // recorded (alerts still only fire for tracksInternet reps — see alerts.ts).
    rep
      ? getKpis({ scope: "per_rep", cadence: "daily", computed: false, roleKey: "internet" })
      : Promise.resolve([]),
    getKpis({ scope: "team", cadence: "daily", computed: false }),
    getDailyValues(date),
    getAllTargets(),
  ]);

  // 🔁 Hybrid reps (Sharyn, Michelle) get their secondary scorecard as its own TAB
  // (Jon 2026-11-19: hybrid reps' secondary KPIs are a separate tab). `lane`
  // picks which scorecard this screen shows; the secondary is still optional
  // (never nags) — it's just no longer scrolled together with the primary.
  const lane: "primary" | "secondary" = secRole && sp.lane === "secondary" ? "secondary" : "primary";
  const activeKpis = lane === "secondary" ? secRoleKpis : roleKpis;

  // Saved notes for note-bearing KPIs (e.g. Signed Contract type)
  const noteRows = await db.entry.findMany({ where: { date, note: { not: "" } }, select: { kpiId: true, userId: true, note: true } });
  const notes = new Map(noteRows.map((n) => [`${n.kpiId}|${n.userId ?? ""}`, n.note] as const));

  // The rep's own open flags, so they can add context before a manager reviews.
  const myAlerts = rep
    ? await db.alert.findMany({
        where: { userId: rep.id, status: { in: ["open", "ack"] } },
        include: { kpi: true },
        orderBy: { date: "desc" },
        take: 60, // wide enough to see a full streak before grouping
      })
    : [];
  // 🔗 Collapse the daily wall into ONE living card per KPI (Jon 2026-12-04:
  // "shorten this so it's not noise everyday"). A rep who's behind on the same
  // KPI for days saw a fresh box per day; now it's one card showing the streak,
  // and a single honest reason clears all of it (addRepReasonForKpi). Only KPIs
  // the rep still owes an answer on appear — once answered, the group drops off.
  const humanLines = (r: string | null) =>
    (r ?? "").split("\n").filter((l) => l && !l.startsWith("🤖")).join(" ");
  const aiLineOf = (r: string | null) =>
    (r ?? "").split("\n").find((l) => l.startsWith("🤖")) ?? "";
  const flagByKpi = new Map<string, typeof myAlerts>();
  for (const a of myAlerts) {
    const g = flagByKpi.get(a.kpiId) ?? [];
    g.push(a);
    flagByKpi.set(a.kpiId, g);
  }
  const myFlagGroups = [...flagByKpi.values()]
    .map((alerts) => {
      const sorted = [...alerts].sort((x, y) => (x.date < y.date ? 1 : -1)); // newest first
      const latest = sorted[0];
      const unanswered = sorted.filter((a) => !humanLines(a.repReason));
      return {
        kpiId: latest.kpiId,
        kpi: latest.kpi,
        latest,
        count: sorted.length, // days flagged (within the window)
        unanswered: unanswered.length,
        systemic: sorted.length >= 3, // same KPI, 3+ days → not a one-off
        ai: aiLineOf(latest.repReason),
      };
    })
    .filter((g) => g.unanswered > 0) // only what the rep still owes an answer on
    .sort((a, b) => b.count - a.count); // worst streaks first
  // ✅ EOD task accountability (Jon 2026-10-08): open tasks due today/overdue
  // stare the rep in the face on their KPI screen — no more forgotten tasks.
  const myOpenTasks = rep
    ? await db.crmTask.findMany({ where: { assignedTo: { equals: rep.name, mode: "insensitive" }, doneAt: null, due: { not: "", lte: `${date}T23:59` } }, orderBy: { due: "asc" }, take: 15 })
    : [];

  // Internet speed gets its own prominent test card (below), not a plain field.
  const internetKpi = internetKpis[0] ?? null;
  const internetGoal = internetKpi && rep ? resolveGoalWith(targets, internetKpi, rep.id, month) : null;
  const internetInitial =
    internetKpi && rep ? values.get(`${internetKpi.id}|${rep.id}`) ?? null : null;
  // Every speed check run today, with its completion time — plus whether the
  // Mon–Thu post-lunch re-check (~1:00 PM) is still due.
  const speedLog =
    internetKpi && rep
      ? await db.resource.findFirst({ where: { category: SPEED_CHECKS_CATEGORY, title: speedChecksTitle(rep.id, date) } })
      : null;
  const speedChecks = parseSpeedChecks(speedLog?.description);
  const dateDow = new Date(date + "T12:00:00Z").getUTCDay();
  const pmCheckRequired = afternoonCheckRequired(dateDow);
  const pmCheckDone = hasAfternoonCheck(speedChecks, settings.orgTimezone);

  // commission plan for the selected rep (render-gated to the rep themselves + C-suite)
  const commPlan = rep ? planForUser(await readCommissionPlans(), rep.name) : null;

  // Simple, everyday KPI entry — they just enter the day's numbers (Jon 2026-10-21).
  // `activeKpis` = the lane's scorecard (primary, or the hybrid's secondary tab).
  let shown = activeKpis.filter((k) => !HIDE_FROM_ENTRY.has(k.key));

  // Per-rep channel swap: some reps enter one social channel, not the other (see PER_REP_HIDDEN_KPIS).
  if (rep) {
    shown = shown.filter((k) => !isKpiHiddenForRep(rep.name, k.key));
  }

  // Goals are per-rep now (e.g. Nick 70 dials vs Michelle 140), so any
  // "Goal 140/day"-style copy baked into a shared definition is wrong for
  // someone — strip it and let the personalized goal chip speak instead.
  const stripGoalCopy = (s: string) => s.replace(/\s*\(?goal:?\s[^.;)]*\d[^.;)]*\)?[.;]?/gi, "").replace(/\s{2,}/g, " ").trim();
  const toItem = (k: (typeof roleKpis)[number]) => ({
    kpiId: k.id,
    kpiKey: k.key,
    name: k.name,
    definition: stripGoalCopy(k.definition || "") || undefined,
    noteLabel: k.key === "acq_signed" ? "type of contract" : undefined,
    noteOptions: k.key === "acq_signed" ? ["Assignment", "Novation", "Sub2", "Seller Finance"] : undefined,
    initialNote: k.key === "acq_signed" ? (notes.get(`${k.id}|${rep?.id ?? ""}`) ?? "") : undefined,
    emoji: k.emoji,
    unit: k.unit as Unit,
    goalValue: rep ? resolveGoalWith(targets, k, rep.id, month) : null,
    goalKind: k.goalKind,
    userId: rep?.id ?? "",
    initial: toInputNumber(k.unit as Unit, values.get(`${k.id}|${rep?.id ?? ""}`)),
  });

  // Separate Money (results) from Activity (effort) — the scorecard layout.
  const moneyKpis = shown.filter((k) => k.category === "green");
  const activityKpis = shown.filter((k) => k.category !== "green");

  // Money / Activity score: goals hit out of goals set (from values saved so far).
  const hitOf = (k: (typeof roleKpis)[number]): boolean | null => {
    if (!rep) return null;
    const goal = resolveGoalWith(targets, k, rep.id, month);
    if (goal === null) return null; // tracked-only KPI, not scored
    const v = values.get(`${k.id}|${rep.id}`);
    if (v === undefined || v === null) return false;
    return statusVsGoal(k.goalKind, v, goal) === "hit";
  };
  const moneyScores = moneyKpis.map(hitOf).filter((x): x is boolean => x !== null);
  const actScores = activityKpis.map(hitOf).filter((x): x is boolean => x !== null);
  const moneyHit = moneyScores.filter(Boolean).length, moneyTot = moneyScores.length;
  const actHit = actScores.filter(Boolean).length, actTot = actScores.length;
  const onTrack = moneyTot > 0 ? moneyHit === moneyTot : actTot > 0 ? actHit >= Math.ceil(actTot * 0.6) : false;

  const groups: EntryGroup[] = [];
  if (rep) {
    if (moneyKpis.length > 0) groups.push({ title: "💰 Money — results", hint: "The outcomes that move revenue.", items: moneyKpis.map(toItem) });
    if (activityKpis.length > 0) groups.push({ title: "📊 Activity", hint: "Your daily effort.", items: activityKpis.map(toItem) });
  }
  // Lead sources appear on a leader's PRIMARY card (unassigned since Marie left); Text Responses is auto-synced.
  const leadSourceItems = repIsLeader && lane === "primary" ? teamDaily.filter((k) => k.key !== "text_responses") : [];
  if (leadSourceItems.length > 0) {
    groups.push({
      title: "Lead sources",
      hint: "PPL / direct-mail leads + lead refunds — unassigned, enter here until reassigned. (Text Responses auto-syncs.)",
      items: leadSourceItems.map((k) => ({
        kpiId: k.id,
        kpiKey: k.key,
        name: k.name,
        emoji: k.emoji,
        unit: k.unit as Unit,
        goalValue: resolveGoalWith(targets, k, null, month),
        goalKind: k.goalKind,
        userId: "",
        initial: toInputNumber(k.unit as Unit, values.get(`${k.id}|`)),
      })),
    });
  }

  // No scorecard resolves for this login → say WHY instead of a silent empty page
  // (Austin case, 2026-08-26: new rep with no Position / mismatched email).
  if (!rep) {
    const reason = !me
      ? "Your login isn't linked to a team profile — the email you sign in with must match the email on your profile. Ask Jon to check Admin → People."
      : !me.active
        ? "Your profile is marked inactive. Ask Jon to reactivate it in Admin → People."
        : !me.position
          ? `No scorecard is assigned to you yet — your Position is blank. Ask Jon to set it (e.g. Acquisitions) in Admin → People and your KPIs will appear immediately.`
          : "Your position has no daily KPIs configured. Ask Jon to check Admin → KPIs & goals.";
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-amber-200 bg-amber-50 p-8 text-center">
        <div className="mb-2 text-3xl">📝</div>
        <h1 className="text-xl font-bold text-slate-900">No KPI card yet</h1>
        <p className="mt-2 text-sm text-amber-900">{reason}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Enter KPIs</h1>
          <p className="text-slate-500">{friendlyDate(date)}</p>
        </div>
        {isManager(me) && (
          <form action={refreshCrmToday}>
            <button className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white hover:bg-emerald-700" title="Pull today's calls + offers/contracts from REI Reply now">🔄 Sync CRM</button>
          </form>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {reps.map((r) => {
          const active = r.id === selectedId;
          return (
            <Link
              key={r.id}
              href={`/entry?user=${r.id}${sp.date ? `&date=${sp.date}` : ""}`}
              className={`rounded-full px-4 py-2 text-sm font-medium border ${
                active
                  ? "bg-slate-900 text-white border-slate-900"
                  : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
              }`}
            >
              {r.name}
              <span className={`ml-1.5 text-xs ${active ? "text-slate-300" : "text-slate-400"}`}>
                {positionLabel(r.position)}
              </span>
            </Link>
          );
        })}
      </div>

      {secRole && (
        <div className="flex flex-wrap gap-2">
          {([
            { key: "primary", label: positionLabel(rep.position), icon: "" },
            { key: "secondary", label: positionLabel(secRole), icon: "🔁 " },
          ] as const).map((t) => {
            const on = lane === t.key;
            return (
              <Link
                key={t.key}
                href={`/entry?user=${selectedId}&lane=${t.key}${sp.date ? `&date=${sp.date}` : ""}`}
                className={`rounded-lg px-3.5 py-1.5 text-sm font-bold border ${
                  on ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {t.icon}{t.label}{t.key === "secondary" ? <span className={`ml-1 text-xs font-medium ${on ? "text-indigo-200" : "text-slate-400"}`}>optional</span> : ""}
              </Link>
            );
          })}
        </div>
      )}

      <form className="flex items-center gap-2 text-sm" action="/entry" method="get">
        {selectedId && <input type="hidden" name="user" value={selectedId} />}
        {secRole && <input type="hidden" name="lane" value={lane} />}
        <label className="text-slate-500">Date</label>
        <input
          type="date"
          name="date"
          defaultValue={date}
          className="rounded-md border border-slate-300 px-3 py-1.5"
        />
        <button className="rounded-md bg-slate-200 px-3 py-1.5 font-medium hover:bg-slate-300">Go</button>
      </form>

      {(sp.saved || sp.err) && (
        <div className={`rounded-xl px-4 py-2.5 text-sm font-semibold ring-1 ${sp.err ? "bg-red-50 text-red-800 ring-red-200" : "bg-emerald-50 text-emerald-800 ring-emerald-200"}`}>
          {sp.err ? `⚠️ ${sp.err}` : `✓ Recorded ${sp.saved}`}
        </div>
      )}

      {rep && (moneyTot > 0 || actTot > 0) && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Card className="p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">💰 Money</div>
            <div className={`mt-0.5 text-3xl font-extrabold tabular-nums ${moneyTot > 0 && moneyHit === moneyTot ? "text-emerald-600" : "text-slate-800"}`}>{moneyHit} / {moneyTot}</div>
          </Card>
          <Card className="p-4">
            <div className="text-xs font-semibold uppercase tracking-wide text-slate-400">📊 Activity</div>
            <div className={`mt-0.5 text-3xl font-extrabold tabular-nums ${actTot > 0 && actHit === actTot ? "text-emerald-600" : "text-slate-800"}`}>{actHit} / {actTot}</div>
          </Card>
          <Card className={`col-span-2 grid place-items-center p-4 sm:col-span-1 ${onTrack ? "bg-emerald-900/90" : "bg-slate-100"}`}>
            <div className={`text-lg font-bold ${onTrack ? "text-emerald-300" : "text-slate-500"}`}>{onTrack ? "✓ On track" : "In progress"}</div>
          </Card>
        </div>
      )}

      {rep && myOpenTasks.length > 0 && (
        <section className="rounded-xl border-2 border-indigo-300 bg-indigo-50/70 p-5">
          <h2 className="text-base font-bold text-slate-800">✅ Before you close the day — {myOpenTasks.length} task{myOpenTasks.length === 1 ? "" : "s"} waiting on you</h2>
          <p className="mb-3 text-sm text-slate-500">Tick what&apos;s done; what isn&apos;t, your manager sees too. Tasks live in <a href="/crm/tasks" className="font-bold text-indigo-700 underline">CRM → Tasks</a>.</p>
          <div className="space-y-1.5">
            {myOpenTasks.map((t) => (
              <div key={t.id} className="flex items-center gap-2.5 rounded-lg bg-white px-3 py-2 ring-1 ring-indigo-100">
                <form action={toggleCrmTaskAction}>
                  <input type="hidden" name="id" value={t.id} />
                  <button title="Mark done" className="grid h-5 w-5 place-items-center rounded-full border border-slate-300 bg-white text-[10px] text-transparent hover:text-emerald-600">✓</button>
                </form>
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-slate-700">{t.title}</span>
                <span className={`text-[11px] font-bold ${t.due < date ? "text-red-600" : "text-slate-400"}`}>{t.due < date ? `overdue · ${t.due}` : "due today"}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {rep && myFlagGroups.length > 0 && (
        <section className="rounded-xl border border-amber-200 bg-amber-50/60 p-5">
          <h2 className="text-base font-bold text-slate-800">⚠️ Your flagged KPIs</h2>
          <p className="mb-3 text-sm text-slate-500">One card per KPI — the 🤖 line is machine context (hours, signals), not your answer. For a KPI you&apos;ve been behind on for days, one honest root-cause clears the whole streak; it goes to leadership to fix, not back to you tomorrow.</p>
          <div className="space-y-2">
            {myFlagGroups.map((g) => (
              <div key={g.kpiId} className="rounded-lg bg-white p-3 ring-1 ring-amber-100">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-slate-700">{g.kpi.emoji} {g.latest.message}</span>
                  {g.systemic ? (
                    <span className="rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-red-700">🧠 Systemic · flagged {g.count} days</span>
                  ) : g.count > 1 ? (
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-700">flagged {g.count} days</span>
                  ) : null}
                </div>
                <div className="text-xs text-slate-400">
                  {g.count > 1 ? `Latest: ${friendlyDate(g.latest.date)}` : friendlyDate(g.latest.date)}
                </div>
                {g.ai && <p className="mt-1.5 rounded-md bg-slate-50 px-2.5 py-1.5 text-[11px] italic text-slate-500">{g.ai}</p>}
                <form action={addRepReasonForKpi} className="mt-2 flex flex-wrap items-center gap-2">
                  <input type="hidden" name="kpiId" value={g.kpiId} />
                  <input type="hidden" name="userId" value={rep.id} />
                  <input name="repReason" placeholder={g.systemic ? "root cause — what's really going on (clears the whole streak)" : "what actually happened — your own words, honest"} className="min-w-56 flex-1 rounded-md border border-slate-300 px-2.5 py-1.5 text-sm" />
                  <button className="rounded-md bg-slate-800 px-3 py-1.5 text-sm font-semibold text-white hover:bg-slate-700">{g.systemic ? "Clear streak" : "Add reason"}</button>
                </form>
              </div>
            ))}
          </div>
        </section>
      )}

      {rep && internetKpi && rep.id === me?.id && tracksSpeedTest(rep) && (
        <SpeedTestCard
          key={`${rep.id}|${date}`}
          userId={rep.id}
          date={date}
          goal={internetGoal ?? 50}
          initial={internetInitial}
          checks={speedChecks.map((c) => ({ time: fmtCheckTime(c.t, settings.orgTimezone), mbps: c.mbps }))}
          tz={settings.orgTimezone}
          pmRequired={pmCheckRequired}
          pmDone={pmCheckDone}
        />
      )}

      {groups.length === 0 ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-slate-500">
          No daily KPIs for this role yet. Add some in{" "}
          <Link href="/admin" className="text-slate-900 underline">Admin</Link>.
        </div>
      ) : (
        <>
          {rep && me && rep.id !== me.id && (
            <div className="rounded-xl bg-amber-50 px-4 py-2.5 text-sm font-semibold text-amber-800 ring-1 ring-amber-300">
              ✏️ Manager edit — you&apos;re updating <b>{rep.name}</b>&apos;s card for {friendlyDate(date)}. Saves are logged under your name.
            </div>
          )}
          <EntryForm groups={groups} date={date} enteredBy={me?.name ?? rep?.name ?? "team"} action={saveDay} />

          {/* 💰 Commission plan (Jon 2026-10-08): PRIVATE — rendered only when the
              viewer IS this rep, or is C-suite. Nobody else ever sees these numbers. */}
          {rep && me && (me.id === rep.id || canAccessCSuite(me)) && commPlan && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 px-4 py-3">
              <div className="flex items-baseline gap-2">
                <span className="text-sm font-extrabold text-slate-800">💰 Your commission plan</span>
                <span className="text-[10px] font-bold uppercase tracking-wide text-amber-600">private — only you &amp; leadership see this</span>
                <span className="ml-auto text-base font-extrabold text-slate-900">${commPlan.goalMonthly.toLocaleString()}<span className="text-[10px] font-semibold text-slate-400">/mo goal</span></span>
              </div>
              <div className="mt-1.5 space-y-0.5 text-xs text-slate-600">
                <div>🏦 {commPlan.base || "No base — commission only: every closed deal pays you directly."}</div>
                <div>💵 {commPlan.structure}</div>
                <div className="text-slate-400">⏱ {commPlan.payout}</div>
              </div>
              {/* 🔥 why today's KPIs matter — the goal translated into deals (estimate) */}
              <div className="mt-2 rounded-lg bg-white/70 p-2.5 ring-1 ring-amber-100">
                <div className="text-[10px] font-extrabold uppercase tracking-wide text-amber-700">🔥 Path to your goal (estimate)</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-slate-600">
                  {pathToGoal(commPlan).map((l, i) => <li key={i}>{l}</li>)}
                </ul>
              </div>
            </div>
          )}

          {/* 📖 Why these numbers — the reasoning behind every goal (Jon 2026-10-07) */}
          {rep && shown.length > 0 && (
            <details className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
              <summary className="cursor-pointer text-sm font-bold text-slate-700">📖 Why these numbers — what each KPI means &amp; your goal</summary>
              <div className="mt-2 space-y-1.5">
                {shown.filter((k) => k.definition).map((k) => {
                  const g = resolveGoalWith(targets, k, rep.id, month);
                  return (
                    <div key={k.id} className="rounded-lg bg-white px-3 py-2 text-xs ring-1 ring-slate-100">
                      <span className="font-bold text-slate-700">{k.emoji} {k.name}{g != null ? ` — goal ${k.unit === "duration" ? `${Math.round(g / 60)} min` : g}` : ""}:</span>{" "}
                      <span className="text-slate-500">{stripGoalCopy(k.definition || "")}</span>
                    </div>
                  );
                })}
              </div>
            </details>
          )}
        </>
      )}

      {/* End-of-day reminder to upload calls for scoring */}
      {rep && ["acquisitions", "dispositions", "listings"].includes(rep.position) && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border-l-4 border-emerald-400 bg-emerald-50/70 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-bold text-slate-800">📞 Before you log off — upload your calls for scoring</div>
            <div className="text-xs text-slate-500">
              {rep.position === "acquisitions"
                ? "Upload your process calls, offer calls, and contract calls (sent / rejected) so we can review and coach."
                : "Upload your buyer & developer calls so we can review and coach."}
            </div>
          </div>
          <Link href="/call-scoring" className="shrink-0 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700">🎧 Upload a call →</Link>
        </div>
      )}
    </div>
  );
}
