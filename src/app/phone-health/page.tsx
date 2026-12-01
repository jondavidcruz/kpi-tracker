import Link from "next/link";
import { getCurrentUser, isManager } from "@/lib/auth";
import { check10dlc } from "@/lib/tendlc";
import SyncNumbersButton from "@/components/SyncNumbersButton";
import { telnyxCommsBreakdown } from "@/lib/telnyx-billing";
import { db } from "@/lib/db";
import { savePhoneSetup } from "@/app/actions";
import { Card, SectionTitle } from "@/components/ui";
import CopyButton from "@/components/CopyButton";
import TelcoAlarms from "@/components/TelcoAlarms";
import LeadTextingSop from "@/components/LeadTextingSop";

// Consolidated from the Caller ID Reputation "Business Best Practices" + TNS
// "Recommended Best Practices for Call Originators" (Aug 2024) guides Jon shared.
const BEST_PRACTICES: { title: string; items: string[] }[] = [
  { title: "🚩 What flags you — the signals analytics engines watch", items: [
    "Large bursts of calls in a short window",
    "Low average call duration (lots of quick hang-ups)",
    "Low call-completion ratio — few of your calls get answered",
    "Dialing invalid / unassigned / disconnected numbers at volume",
    "Inconsistent or shared caller-ID name (CNAM) across your lines",
    "High spam complaints and FCC / FTC reports",
    "Sequential dialing and flurry (rapid re-dialing) patterns",
    "Calls landing on honeypot / do-not-call trap numbers",
  ] },
  { title: "📞 Dialing best practices", items: [
    "Cap each number at ≤100 calls/day — spread volume across numbers, never push one harder",
    "Max ~3 calls to a customer in any 7 days; ≤2/week to cold (non-subscriber) contacts",
    "No flurry-dialing: ≤2 dials to a cold contact per week and ≤2 in any 4-hour window",
    "Never redial after a call is blocked or after a voicemail was delivered",
    "Call 8am–9pm the recipient's LOCAL time — if you're unsure of their location, play it safe",
    "Disconnect if no one answers within 15 seconds / 4 rings",
    "Warm up new or dormant numbers: 1–2 calls to major-carrier phones 2–3 days before a campaign, then ramp slowly — avoid sudden volume spikes",
    "Leave a meaningful voicemail: state the purpose and a callback number",
    "Ask good contacts to save your number — a saved number reads as a wanted, expected call",
  ] },
  { title: "🔢 Number hygiene", items: [
    "One number = one purpose. Don't mix marketing and support on the same line (mixed-use gets flagged as a telemarketer for ALL its calls)",
    "Make the number on your website Do-Not-Originate (receive-only) — scammers spoof the number that's easiest to find",
    "Always present a consistent, real, call-back-able number; the agent's intro should match the caller-ID name shown",
    "Register and keep a consistent CNAM; consider a call-branding service to show who's calling",
    "Don't repeatedly dial unassigned / disconnected numbers — that mirrors bad-actor behavior",
    "Make only verifiable, signed calls (SHAKEN/STIR · Telnyx Verified Calls) so carriers can trust the origin",
    "Limit campaigns to ~90 days after last engagement — people report as spam long before the legal 1-year window",
  ] },
  { title: "✅ Consent & compliance", items: [
    "Consent tiers: implied for conversational texts · express for informational · express WRITTEN for marketing/promo",
    "Text from a business service with local 10DLC — unregistered business texts get blocked",
    "Keep a Do-Not-Contact list, honor every request, and retain it for 5 years",
    "At opt-in, state your business name, message frequency, and any rates",
    "Always honor STOP / opt-out immediately",
    "Respect the National Do-Not-Call Registry — violations trigger FCC reports, a top spam driver",
    "Follow TCPA and FDCPA",
    "Monitor call-center activity — excessive or off-hours calling drives complaints; train the team on anything a customer could see as deceptive or abusive",
  ] },
];
const BP_TEXT = "FREEDOM OFFERS — PHONE HEALTH BEST PRACTICES\n(Source: Caller ID Reputation + TNS, 2024)\n\n" +
  BEST_PRACTICES.map((s) => `${s.title}\n` + s.items.map((i) => `  • ${i}`).join("\n")).join("\n\n");

const PHONE_LINE_CAT = "__phone_line__"; // reserved Resource category for phone lines
const PHONE_SETUP_CAT = "__phone_setup__"; // reserved Resource category for the setup checklist

// The foundational setup — root-cause fixes. `top3` = the free "start here" trio.
const SETUP_TASKS: { key: string; title: string; detail: string; cost: string; top3?: boolean; link?: { href: string; label: string } }[] = [
  { key: "free_registry", title: "Free Caller Registry", detail: "One free form feeds all three carrier engines (Hiya, TNS, First Orion). Register every Telnyx number. Re-register whenever you add one.", cost: "Free · today", top3: true, link: { href: "https://www.freecallerregistry.com", label: "freecallerregistry.com" } },
  { key: "trust_hub", title: "Telnyx Verified Calls / Business Identity + SHAKEN/STIR", detail: "Register your business identity with Telnyx so calls carry top-tier attestation — it tells the carrier analytics engines you're a legitimate caller. Takes a few days to vet; start now, it costs nothing.", cost: "Free · start today", top3: true, link: { href: "https://portal.telnyx.com", label: "Telnyx Portal → Verified Calls" } },
  { key: "pacing", title: "Fix dialer pacing", detail: "Highest actual impact, and free: ≤100 dials per number/day · 8am–9pm seller-local · 30-second rings · 2-week warm-up on new numbers · stable caller ID. Monitoring without this is just watching yourself create flags.", cost: "Free · highest impact", top3: true },
  { key: "monitoring", title: "Reputation monitoring service ($100–200/mo)", detail: "Telnyx Number Reputation, or a third party (Caller ID Reputation / DialRight / Number Verifier) that monitors all your numbers at once. This is the ONLY way to actually see your AT&T / Verizon / T-Mobile spam scores — no API exposes them. Replaces daily manual checking outright. Add in week two to prove the free fixes worked.", cost: "~$100–200/mo", link: { href: "https://calleridreputation.com", label: "calleridreputation.com" } },
  { key: "scrub", title: "Scrub your lists", detail: "Disconnected numbers, wrong numbers, and DNC hits all drag your score down. The cheapest reputation protection there is.", cost: "Cost of data" },
  { key: "tendlc", title: "10DLC approval + text-first", detail: "A text before the call makes the call expected — that beats fixing any label. Telnyx requires 10DLC or business texts get blocked. Highest-leverage item still to unblock.", cost: "~$10/mo + one-time" },
  { key: "three_phone", title: "Three-phone test (monthly / quarterly)", detail: "The only thing that shows literally what a seller sees. Grab AT&T + Verizon + T-Mobile phones and call from each number. Once monitoring is live you only spot-test the DIDs the dashboard already flagged — ~5, not 40.", cost: "Free · ongoing" },
];
const SETUP_STATUS: Record<string, { label: string; cls: string }> = {
  done: { label: "✓ Done", cls: "bg-emerald-100 text-emerald-700" },
  doing: { label: "In progress", cls: "bg-amber-100 text-amber-800" },
  todo: { label: "To do", cls: "bg-slate-100 text-slate-500" },
};

export const dynamic = "force-dynamic";

const inputCls = "w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-slate-200";
const labelCls = "mb-0.5 block text-[11px] font-semibold text-slate-500";

type Meta = { provider: string; label: string; registered: boolean; lastTested: string; att: string; verizon: string; tmobile: string; answerRate: number | null; notes: string };
type Line = { id: string; number: string; meta: Meta };

function health(m: Meta): { label: string; cls: string } {
  const carriers = [m.att, m.verizon, m.tmobile];
  if (carriers.includes("flagged")) return { label: "⚠️ Flagged", cls: "bg-red-100 text-red-700" };
  if (!m.registered) return { label: "Not registered", cls: "bg-amber-100 text-amber-800" };
  // 0% with no test on record just means NOBODY MEASURED IT yet — that's
  // "not tested", not a warning (every number showed a false "Low answer
  // rate" wall, Jon 2026-10-09)
  if (m.answerRate != null && m.answerRate > 0 && m.answerRate < 5) return { label: "Low answer rate", cls: "bg-amber-100 text-amber-800" };
  if (carriers.includes("unknown") || !m.answerRate) return { label: "— not tested yet", cls: "bg-slate-100 text-slate-500" };
  return { label: "✓ Healthy", cls: "bg-emerald-100 text-emerald-700" };
}

export default async function PhoneHealthPage({ searchParams }: { searchParams: Promise<{ saved?: string; err?: string }> }) {
  const me = await getCurrentUser();
  if (!me) return null;
  const manager = isManager(me);
  const sp = await searchParams;

  // Telnyx spend/short-call snapshot (daily ?telnyxspend=1)
  const spendRow2 = await db.resource.findFirst({ where: { category: "__telnyx_spend__" } }).catch(() => null);
  let spend: { shortCalls?: { count: number; pct: number }; balance?: number | null; sms?: { count: number }; voice?: { count: number } } | null = null;
  try { spend = spendRow2?.description ? JSON.parse(spendRow2.description) : null; } catch { spend = null; }

  // Telnyx numbers LIVE from the API, split into usable-now vs mid-port (Jon 2026-10-21).
  const { partitionNumbers, readPorting } = await import("@/lib/telnyx-numbers");
  const { live: liveNums, porting: portingNums, unknownToApi } = await partitionNumbers();
  // 📋 Live 10DLC campaign-link status (manager-only) — which numbers are actually attached to a
  // registered campaign vs sending unregistered (the carrier-surcharge leak). Jon 2026-11-30.
  const tendlc = manager ? await check10dlc().catch(() => null) : null;
  // 📊 Direct REI vs War Room — call answer rate + SMS delivery rate over the last 7 days (Jon 2026-12-01,
  // to judge whether CNAM on Direct REI helps answers). Aggregated from the Telnyx carrier breakdown.
  const comms7d = manager ? await telnyxCommsBreakdown(new Date(Date.now() - 7 * 86_400_000).toISOString(), new Date().toISOString()).catch(() => null) : null;
  const cmp = comms7d ? (() => {
    const g: Record<"Direct REI" | "War Room", { co: number; cc: number; so: number; sd: number; sf: number }> = { "Direct REI": { co: 0, cc: 0, so: 0, sd: 0, sf: 0 }, "War Room": { co: 0, cc: 0, so: 0, sd: 0, sf: 0 } };
    const keyOf = (n: string): "Direct REI" | "War Room" | "" => (/direct ?rei/i.test(n) ? "Direct REI" : /war ?room/i.test(n) ? "War Room" : "");
    for (const c of comms7d.calls.byConnection) { const k = keyOf(c.name); if (k) { g[k].co += c.outbound; g[k].cc += c.connected; } }
    for (const m of comms7d.messages.byChannel) { const k = keyOf(m.name); if (k) { g[k].so += m.outbound; g[k].sd += m.delivered; g[k].sf += m.failed; } }
    return g;
  })() : null;
  const portingList = await readPorting();
  const telnyxNums = liveNums; // the board below shows only numbers you can actually use right now

  // 🩺 Telnyx health score (0-100, carrier-insights style): deducts for the
  // things Telnyx actually bills/flags us on.
  const issues: Array<{ pts: number; label: string }> = [];
  const scPct = spend?.shortCalls?.pct ?? 0;
  if (scPct > 20) issues.push({ pts: 30, label: `Short calls at ${scPct}% — OVER the 15% surcharge line` });
  else if (scPct > 15) issues.push({ pts: 20, label: `Short calls at ${scPct}% — over the 15% surcharge line` });
  else if (scPct > 10) issues.push({ pts: 10, label: `Short calls trending up (${scPct}%)` });
  const warRoomNums = telnyxNums.filter((n) => /war room/i.test(n.connection));
  const noSms = warRoomNums.filter((n) => !n.msgProfile).length;
  if (noSms) issues.push({ pts: Math.min(15, noSms * 5), label: `${noSms} War Room number(s) missing an SMS profile` });
  const inactive = telnyxNums.filter((n) => n.status !== "active").length;
  if (inactive) issues.push({ pts: Math.min(20, inactive * 10), label: `${inactive} number(s) not active` });
  const bal = spend?.balance ?? null;
  if (bal != null && bal < 20) issues.push({ pts: 15, label: `Balance low ($${bal.toFixed(2)})` });
  else if (bal != null && bal < 50) issues.push({ pts: 5, label: `Balance getting low ($${bal.toFixed(2)})` });
  const healthScore = Math.max(0, 100 - issues.reduce((a, i) => a + i.pts, 0));
  const healthLabel = healthScore >= 75 ? "Good" : healthScore >= 50 ? "Watch" : "At risk";
  const topIssue = [...issues].sort((a, b) => b.pts - a.pts)[0] ?? null;


  // Numbers live in the Resource table under a reserved category — degrade gracefully
  // if the store is briefly unreachable rather than crashing the playbook.
  let lines: Line[] = [];
  let storeOk = true;
  try {
    const rows = await db.resource.findMany({ where: { category: PHONE_LINE_CAT }, orderBy: { sortOrder: "asc" } });
    lines = rows.map((r) => {
      let meta: Meta = { provider: "telnyx", label: "", registered: false, lastTested: "", att: "unknown", verizon: "unknown", tmobile: "unknown", answerRate: null, notes: "" };
      try { meta = { ...meta, ...JSON.parse(r.description || "{}") }; } catch {}
      return { id: r.id, number: r.title, meta };
    });
  } catch { storeOk = false; }

  // Setup checklist statuses (one JSON row)
  let setupStatus: Record<string, string> = {};
  try {
    const row = await db.resource.findFirst({ where: { category: PHONE_SETUP_CAT } });
    if (row) setupStatus = JSON.parse(row.description || "{}");
  } catch {}
  const setupDone = SETUP_TASKS.filter((t) => setupStatus[t.key] === "done").length;


  // 📊 Auto per-number INBOUND answer rate (live, no manual entry). Best-effort —
  // degrades to "—" if the store is empty/unreachable. Outbound metering is separate
  // (client dialer, on a branch). (Jon 2026-11-05)
  const { readNumberStore, inboundFor } = await import("@/lib/number-stats");
  const numStore = await readNumberStore().catch(() => null);

  const flaggedCount = lines.filter((l) => health(l.meta).label.startsWith("⚠️")).length;
  const unregistered = lines.filter((l) => !l.meta.registered).length;
  const healthy = lines.filter((l) => health(l.meta).label.startsWith("✓")).length;

  return (
    <div className="space-y-6">
      <SectionTitle title="📞 Phone Health — Answer-Rate Playbook" subtitle="Keep every Telnyx number out of “Spam Likely” so sellers actually pick up. Register, dial clean, monitor, dispute." accent="bg-brand-gold" />

      {manager && (
        <div className="flex flex-wrap items-center justify-end gap-2 text-[12px] text-slate-500">
          <span>Added, deleted, or moved a number in Telnyx? Pull the current assignments so the War Room uses exactly what&apos;s assigned:</span>
          <SyncNumbersButton />
        </div>
      )}

      {/* Live alarms from Telnyx (same feed as Compliance) */}
      <TelcoAlarms />

      {/* 📋 Number inventory + 10DLC. Telnyx's API doesn't expose per-number 10DLC status on this account
          (the campaign assignment is managed in the Telnyx portal), so this shows the number inventory +
          30-day usage (to spot idle numbers) and flags toll-free (separate verification). Manager-only. */}
      {tendlc?.ok && (
        <details open className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-sm font-extrabold text-slate-800">
            📋 Numbers &amp; 10DLC <span className="font-semibold text-slate-400">— {tendlc.totalNumbers} numbers · {tendlc.localNumbers} local (10DLC) · {tendlc.tollFree.length} toll-free</span>
            <span className="flex flex-wrap gap-1.5 text-[11px] font-bold">{Object.entries(tendlc.byProfile).map(([p, s]) => <span key={p} className="rounded-full bg-slate-100 px-2 py-0.5 text-slate-600">{p}: {s.total}</span>)}</span>
          </summary>
          <p className="mt-2 text-[12px] text-slate-600">Your <b>{tendlc.localNumbers} local numbers</b> are assigned to your registered 10DLC campaign (manage in <b>Telnyx → Messaging → 10DLC</b>). {tendlc.tollFree.length > 0 && <>Toll-free {tendlc.tollFree.map((n) => n.number).join(", ")} use <b>toll-free verification</b> — a separate program, not 10DLC.</>} Unregistered-10DLC surcharges on the invoice come from traffic sent <i>before</i> a number is attached — confirm each new number is on the campaign before it starts texting.</p>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full min-w-[460px] border-collapse text-[12px]">
              <thead><tr className="text-left text-[10px] font-extrabold uppercase tracking-wide text-slate-400"><th className="px-2 py-1">Number</th><th className="px-2 py-1">Group · profile</th><th className="px-2 py-1 text-right">Texts (30d)</th></tr></thead>
              <tbody>
                {tendlc.all.map((n) => (
                  <tr key={n.number} className="border-t border-slate-100">
                    <td className="px-2 py-1 font-mono font-bold text-slate-800">{n.number}{n.tollFree && <span className="ml-1 rounded bg-violet-100 px-1 py-0.5 text-[9px] font-bold text-violet-700">toll-free</span>}</td>
                    <td className="px-2 py-1"><span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">{n.group}</span></td>
                    <td className={`px-2 py-1 text-right font-bold tabular-nums ${n.sent30d === 0 ? "text-slate-300" : "text-slate-700"}`}>{n.sent30d ? n.sent30d.toLocaleString() : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-[11px] text-slate-400">Numbers with “—” sent nothing in 30 days — but each costs only ~$1/mo and spreading volume protects answer rates, so cutting saves little. The cost is message/call VOLUME, not the number count.</p>
        </details>
      )}

      {/* 📊 Direct REI vs War Room — answer rate + SMS delivery (last 7 days), for the CNAM read. */}
      {cmp && (cmp["Direct REI"].co + cmp["War Room"].co + cmp["Direct REI"].so + cmp["War Room"].so > 0) && (
        <Card className="p-4">
          <div className="text-sm font-extrabold text-slate-800">📊 Direct REI vs War Room <span className="font-semibold text-slate-400">— answer rate &amp; SMS delivery · last 7 days</span></div>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(["Direct REI", "War Room"] as const).map((k) => {
              const d = cmp[k];
              const ans = d.co > 0 ? Math.round((d.cc / d.co) * 100) : null;
              const smsTot = d.sd + d.sf;
              const del = smsTot > 0 ? Math.round((d.sd / smsTot) * 100) : null;
              return (
                <div key={k} className="rounded-xl bg-slate-50 p-4 ring-1 ring-slate-200">
                  <div className="flex items-center gap-2 text-sm font-bold text-slate-700">{k}{k === "Direct REI" ? <span className="rounded bg-violet-100 px-1.5 py-0.5 text-[9px] font-bold text-violet-700">CNAM on</span> : <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[9px] font-bold text-slate-500">no CNAM</span>}</div>
                  <div className="mt-2 flex items-end gap-6">
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">📞 Answer rate</div>
                      <div className={`text-2xl font-extrabold tabular-nums ${ans == null ? "text-slate-300" : ans >= 60 ? "text-emerald-600" : ans >= 40 ? "text-amber-600" : "text-red-600"}`}>{ans == null ? "—" : `${ans}%`}</div>
                      <div className="text-[11px] text-slate-400">{d.cc}/{d.co} calls connected</div>
                    </div>
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wide text-slate-400">💬 SMS delivered</div>
                      <div className={`text-2xl font-extrabold tabular-nums ${del == null ? "text-slate-300" : del >= 90 ? "text-emerald-600" : del >= 75 ? "text-amber-600" : "text-red-600"}`}>{del == null ? "—" : `${del}%`}</div>
                      <div className="text-[11px] text-slate-400">{d.sd}/{smsTot} delivered{d.sf ? ` · ${d.sf} failed` : ""}</div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-[11px] text-slate-400">Live from Telnyx carrier records (7-day window). Answer rate = connected ÷ outbound calls. Compare Direct REI (CNAM on) vs War Room (off) to judge whether CNAM lifts answers — toggle CNAM for a week for a clean A/B.</p>
        </Card>
      )}

      {/* ⏳ Porting status — numbers mid-port still ring in GHL and can't call/text
          from the War Room until the port completes. Held back automatically. */}
      {(portingNums.length > 0 || unknownToApi.length > 0) && (
        <Card className="border-l-4 border-amber-400 bg-amber-50/60 p-4">
          <div className="text-sm font-extrabold text-amber-900">⏳ {portingNums.length + unknownToApi.length} number{portingNums.length + unknownToApi.length === 1 ? "" : "s"} still porting — not live in the War Room yet</div>
          <p className="mt-0.5 text-[12px] text-amber-800">These are moving from GHL to Telnyx. Until each port finishes they still <b>ring in GHL</b>, and the War Room will <b>not</b> call or text from them (that would drop). The dialer only uses the {liveNums.length} live line{liveNums.length === 1 ? "" : "s"} below. The moment a number goes active on Telnyx it starts getting used automatically — no action needed.</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {portingNums.map((n) => (
              <span key={n.number} className="rounded-full bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-amber-800 ring-1 ring-amber-200" title={`status: ${n.status}`}>{n.number} · ⏳ {n.status}</span>
            ))}
            {unknownToApi.map((d) => (
              <span key={d} className="rounded-full bg-white px-2 py-0.5 font-mono text-[11px] font-bold text-amber-800 ring-1 ring-amber-200" title="not on Telnyx yet">…{d} · ⏳ porting</span>
            ))}
          </div>
          {portingList.some((e) => e.until) && <div className="mt-1.5 text-[11px] text-amber-700">Expected live by {portingList.map((e) => e.until).filter(Boolean).sort().slice(-1)[0]}. {liveNums.length === 0 ? "⚠️ No live Telnyx line right now — buy one fresh Telnyx number to bridge until the port lands." : ""}</div>}
        </Card>
      )}

      {/* 📬 Deliverability — SMS delivery rate (Telnyx, live) + email bounces
          (Jon 2026-10-08: "what is our bounce rate??") */}
      <Deliverability />

      {/* 🩺 Telnyx health score — carrier-insights style gauge, straight from the APIs */}
      <Card className="flex flex-wrap items-center gap-6 p-5">
        <div className="relative h-24 w-44">
          <svg viewBox="0 0 100 55" className="h-full w-full">
            <path d="M 10 50 A 40 40 0 0 1 90 50" fill="none" stroke="#e2e8f0" strokeWidth="8" strokeLinecap="round" />
            <path d="M 10 50 A 40 40 0 0 1 90 50" fill="none" stroke={healthScore >= 75 ? "#10b981" : healthScore >= 50 ? "#f59e0b" : "#ef4444"} strokeWidth="8" strokeLinecap="round"
              strokeDasharray={`${(healthScore / 100) * 126} 126`} />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-end pb-0.5">
            <span className="text-2xl font-extrabold text-slate-900">{healthScore}</span>
            <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${healthScore >= 75 ? "bg-emerald-50 text-emerald-700" : healthScore >= 50 ? "bg-amber-50 text-amber-700" : "bg-red-50 text-red-700"}`}>{healthLabel}</span>
          </div>
        </div>
        <div className="min-w-[220px] flex-1">
          <div className="text-sm font-extrabold text-slate-800">Your Telnyx health is <span className={healthScore >= 75 ? "text-emerald-600" : healthScore >= 50 ? "text-amber-600" : "text-red-600"}>{healthLabel}</span></div>
          <div className="mt-0.5 text-xs text-slate-500">Live from the Telnyx API — short calls, SMS registration, number status, balance.</div>
          <div className="mt-2 text-xs">
            <span className="font-bold text-slate-700">Top issue: </span>
            <span className="text-slate-600">{topIssue ? topIssue.label : "none — all clear ✅"}</span>
          </div>
          {issues.length > 1 && <ul className="mt-1 space-y-0.5 text-[11px] text-slate-500">{issues.slice(1).map((i, idx) => <li key={idx}>· {i.label}</li>)}</ul>}
        </div>
        <div className="text-right text-[11px] text-slate-500">
          <div>💬 {spend?.sms?.count ?? 0} texts · 📞 {spend?.voice?.count ?? 0} calls this month</div>
          {bal != null && <div>💳 balance ${bal.toFixed(2)}</div>}
          <div className="text-[10px] text-slate-400">refreshes daily + live on load</div>
        </div>
      </Card>

      {/* 📊 Line health board — every number on both providers, Direct REI-style */}
      <Card className="p-4">
        <div className="mb-2 flex flex-wrap items-baseline gap-3">
          <span className="text-sm font-extrabold text-slate-800">📊 Line health board</span>
          <span className="text-xs text-slate-500">live from the Telnyx API</span>
          <span className="ml-auto text-[10px] text-slate-400">🟢 healthy · 🟡 watch · 🔴 flagged</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {telnyxNums.map((n) => {
            const watch = !n.msgProfile || n.status !== "active";
            // live inbound answer rate (last 30 days) — auto, from real call events
            const ib = numStore ? inboundFor(numStore, n.number, 30) : null;
            const lowAns = ib && ib.calls >= 10 && ib.rate != null && ib.rate < 40;
            return (
              <div key={n.number} className={`rounded-xl p-3 ring-1 ${watch ? "bg-amber-50 ring-amber-200" : "bg-emerald-50/50 ring-emerald-100"}`}>
                <div className="flex items-center gap-2">
                  <span className="text-base">{watch ? "🟡" : "🟢"}</span>
                  <span className="font-mono text-sm font-bold text-slate-800">{n.number}</span>
                  <span className="ml-auto rounded-full bg-white px-2 py-0.5 text-[9px] font-extrabold text-indigo-600 ring-1 ring-indigo-100">TELNYX</span>
                </div>
                <div className="mt-1 text-[11px] text-slate-600">{n.connection}</div>
                <div className="mt-0.5 text-[10px] text-slate-500">{n.status === "active" ? "✓ active" : `⚠️ ${n.status}`} · {n.msgProfile ? "✓ SMS profile" : "⚠️ no SMS profile (texts blocked)"}</div>
                {/* 📞 Auto inbound answer rate — a free spam-flag proxy. Needs a few calls
                    before it's meaningful; blank until then. */}
                <div className="mt-1.5 flex items-center gap-1.5 border-t border-black/5 pt-1.5 text-[10px]">
                  <span className="font-semibold text-slate-400">Inbound answered</span>
                  {ib && ib.calls > 0 ? (
                    <span className={`font-extrabold ${lowAns ? "text-red-600" : ib.rate != null && ib.rate >= 60 ? "text-emerald-600" : "text-slate-700"}`}>
                      {ib.rate}%<span className="ml-0.5 font-medium text-slate-400">· {ib.answered}/{ib.calls} · 30d</span>
                    </span>
                  ) : (
                    <span className="text-slate-400">— no inbound calls yet</span>
                  )}
                  {lowAns && <span title="Low pickup can mean the number is getting flagged">🚩</span>}
                </div>
              </div>
            );
          })}
        </div>
        <p className="mt-2 text-[10px] text-slate-400">Inbound answer rate is computed live from real call events (no manual entry). A number with lots of inbound calls but a low answered % is often being labeled “Spam Likely.” Outbound dial metering + the ≤100/day pacing cap are coming separately. <span className="text-amber-500">New — still gathering data.</span></p>
      </Card>

      {/* Lead-gen SOP: list pull → skip trace → scrub → SMS (from Jon's SOP PDF) */}
      <LeadTextingSop />

      {/* At-a-glance */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Card className="p-4 text-center"><div className="text-3xl font-extrabold text-slate-800">{lines.length}</div><div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Numbers tracked</div></Card>
        <Card className="p-4 text-center"><div className={`text-3xl font-extrabold ${healthy === lines.length && lines.length ? "text-emerald-600" : "text-slate-800"}`}>{healthy}</div><div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Healthy</div></Card>
        <Card className="p-4 text-center"><div className={`text-3xl font-extrabold ${flaggedCount ? "text-red-600" : "text-slate-800"}`}>{flaggedCount}</div><div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Flagged</div></Card>
        <Card className="p-4 text-center"><div className={`text-3xl font-extrabold ${unregistered ? "text-amber-600" : "text-slate-800"}`}>{unregistered}</div><div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">Not registered</div></Card>
      </div>

      {/* The 60-second why */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-slate-800">🤖 Why numbers get flagged — it’s robots, not people</h2>
        <p className="mt-1 text-[13px] text-slate-600">Each carrier hires a company to score every number that calls it — like a credit score for your phone number. The three don’t talk to each other, so you have to stay clean on all three. <b>~80% of unidentified calls go unanswered.</b></p>
        <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          {[["AT&T", "Hiya"], ["Verizon", "TNS"], ["T-Mobile", "First Orion"]].map(([c, r]) => (
            <div key={c} className="rounded-lg bg-slate-50 p-3 text-center ring-1 ring-slate-200"><div className="font-bold text-slate-800">{c}</div><div className="text-[11px] text-slate-500">scored by {r}</div></div>
          ))}
        </div>
        <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-[12px] text-amber-800">⚠️ “Verified” (STIR/SHAKEN) proves <i>who</i> is calling, not <i>how you behave</i>. Verified numbers still get flagged. And there is <b>no master whitelist</b> — anyone charging you to “whitelist” numbers is a scam. Registration is always free.</p>
      </Card>

      {/* ── Foundational setup checklist ─────────────────────────── */}
      <div id="setup" className="scroll-mt-4">
        <Card className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-slate-800">🧭 Foundational setup — attack the root cause</h2>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-bold text-slate-600">{setupDone}/{SETUP_TASKS.length} done</span>
          </div>
          <p className="mt-1 rounded-lg bg-emerald-50 px-3 py-2 text-[12px] text-emerald-800"><b>If you only do three things:</b> Free registry → Trust Hub + SHAKEN/STIR → dialer pacing. All three are free, all three attack the root cause, and together they move your connect rate more than any subscription. Add monitoring in week two to prove it worked.</p>
          <div className="mt-3 space-y-2">
            {SETUP_TASKS.map((t) => {
              const st = setupStatus[t.key] === "done" ? "done" : setupStatus[t.key] === "doing" ? "doing" : "todo";
              const s = SETUP_STATUS[st];
              return (
                <div key={t.key} className={`rounded-xl border p-3 ${st === "done" ? "border-emerald-200 bg-emerald-50/40" : "border-slate-200 bg-white"}`}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-800">{t.title}</span>
                        {t.top3 && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">⭐ Start here</span>}
                        <span className="text-[11px] font-semibold text-slate-400">{t.cost}</span>
                      </div>
                      <p className="mt-0.5 text-[12px] text-slate-600">{t.detail}</p>
                      {t.link && <a href={t.link.href} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block text-[12px] font-semibold text-sky-700 hover:underline">{t.link.label} →</a>}
                    </div>
                    <span className={`shrink-0 rounded-full px-2.5 py-0.5 text-[11px] font-bold ${s.cls}`}>{s.label}</span>
                  </div>
                  {manager && (
                    <div className="mt-2 flex items-center gap-1 border-t border-slate-100 pt-2">
                      <span className="mr-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Set status:</span>
                      {(["todo", "doing", "done"] as const).map((v) => (
                        <form key={v} action={savePhoneSetup}>
                          <input type="hidden" name="key" value={t.key} />
                          <input type="hidden" name="status" value={v} />
                          <button className={`rounded-md px-2 py-0.5 text-[11px] font-semibold ${st === v ? "bg-brand-navy text-white" : "text-slate-500 hover:bg-slate-100"}`}>{SETUP_STATUS[v].label}</button>
                        </form>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Card>
      </div>

      {/* 🔔 Chat alert config moved to Settings → Chat & Notifications (Jon 2026-10-09) */}

      {/* The plays */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="text-sm font-bold text-slate-800">✅ Register every number (free · do this first)</h2>
          <p className="mt-1 text-[13px] text-slate-600">One form feeds all three carrier engines. You said you just did this — keep it current.</p>
          <a href="https://www.freecallerregistry.com" target="_blank" rel="noopener noreferrer" className="mt-2 inline-block rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-700">freecallerregistry.com →</a>
          <ul className="mt-2 space-y-1 text-[12px] text-slate-600">
            <li>• Use your real <b>legal business name</b> (that’s what shows on caller ID).</li>
            <li>• Enter <b>every</b> Telnyx number you dial or text from.</li>
            <li>• Takes ~2 business days to confirm. <b>Re-register whenever you add a number.</b></li>
            <li>• Texting? Telnyx requires <b>10DLC registration</b> or business texts get blocked.</li>
          </ul>
        </Card>

        <Card className="p-5">
          <h2 className="text-sm font-bold text-slate-800">📵 Already flagged? Dispute it (free)</h2>
          <p className="mt-1 text-[13px] text-slate-600">Go straight to each carrier’s engine. Fix behavior first (rules below) or the flag comes back.</p>
          <div className="mt-2 space-y-1.5 text-[12px]">
            <a href="https://calltransparency.com" target="_blank" rel="noopener noreferrer" className="block font-semibold text-sky-700 hover:underline">T-Mobile → calltransparency.com</a>
            <a href="https://www.reportarobocall.com" target="_blank" rel="noopener noreferrer" className="block font-semibold text-sky-700 hover:underline">Verizon → reportarobocall.com (use “request review”)</a>
            <a href="https://hiyahelp.zendesk.com" target="_blank" rel="noopener noreferrer" className="block font-semibold text-sky-700 hover:underline">AT&T → hiyahelp.zendesk.com (submit a ticket)</a>
            <a href="https://calleridreputation.com" target="_blank" rel="noopener noreferrer" className="block font-semibold text-slate-500 hover:underline">Monitor across all carriers (paid) → calleridreputation.com</a>
          </div>
          <p className="mt-2 rounded-lg bg-red-50 px-3 py-1.5 text-[12px] text-red-700">🚨 Early warning: if answer rate suddenly drops <b>under ~5%</b>, test that number the <b>same day</b> — don’t wait and hope.</p>
        </Card>
      </div>

      {/* Dial like a pro — the 6 rules */}
      <Card className="p-5">
        <h2 className="text-sm font-bold text-slate-800">🎯 Dial like a pro — the 6 rules the robots grade you on</h2>
        <div className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-3">
          {[
            ["≤ 100 / day", "Cap dials per number", "Sweet spot 50–100/number/day. Need more volume? Add numbers — don’t push one harder."],
            ["8am–9pm", "Seller’s local time", "Calls outside that window hurt your score — and it’s the law. Set the dialer’s time-zone guard."],
            ["Ring 30 sec", "Let it ring 5–6 rings", "One-ring hang-ups are classic robocaller behavior. The robots notice."],
            ["2 weeks", "Warm up new numbers", "Start a fresh number ~20 calls/day and build slowly. Day-one blasting = day-one flags."],
            ["Keep ID steady", "Stop rotating", "Rapid caller-ID rotation is now itself a spam signal. Stability wins."],
            ["Scrub the list", "0 junk", "Disconnected, wrong, and DNC numbers all tank your score. Clean data is cheap insurance."],
          ].map(([big, t, d]) => (
            <div key={t} className="rounded-lg bg-slate-50 p-3 ring-1 ring-slate-200">
              <div className="text-sm font-extrabold text-brand-navy">{big}</div>
              <div className="text-[12px] font-bold text-slate-700">{t}</div>
              <div className="mt-0.5 text-[11px] text-slate-500">{d}</div>
            </div>
          ))}
        </div>
      </Card>

      {/* Win before the label matters + cheat sheet */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="text-sm font-bold text-slate-800">⚡ Win before the label matters</h2>
          <ul className="mt-2 space-y-1.5 text-[12px] text-slate-600">
            <li>• <b>5-minute rule:</b> call new leads within 5 min — odds of reaching them drop ~100× between minute 5 and 30.</li>
            <li>• <b>Text → then call:</b> “Hi John, it’s Mike — you asked about selling 123 Main St, calling you in a minute.” Now the call is <i>expected</i>.</li>
            <li>• <b>Answer & call back fast:</b> every inbound you answer also boosts that number’s score.</li>
            <li>• <b>7+ touches over 2 weeks:</b> most contracts sign after touch 4 — when everyone else quit.</li>
          </ul>
        </Card>
        <Card className="p-5">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <div className="text-xs font-bold uppercase tracking-wide text-emerald-600">Do</div>
              <ul className="mt-1 space-y-1 text-[11px] text-slate-600">
                <li>✓ Register every number</li>
                <li>✓ Test what sellers see, monthly</li>
                <li>✓ ≤100 calls/number/day</li>
                <li>✓ Warm up new numbers 2 wks</li>
                <li>✓ Text first, call within 5 min</li>
                <li>✓ Let it ring 30 sec</li>
                <li>✓ 8am–9pm local · scrub DNC</li>
              </ul>
            </div>
            <div>
              <div className="text-xs font-bold uppercase tracking-wide text-red-600">Don’t</div>
              <ul className="mt-1 space-y-1 text-[11px] text-slate-600">
                <li>✕ Pay to “whitelist” (fake)</li>
                <li>✕ Blast 500 dials from one number</li>
                <li>✕ Rotate caller IDs all day</li>
                <li>✕ Hang up after one ring</li>
                <li>✕ Keep dialing a flagged number</li>
                <li>✕ Text from unregistered numbers</li>
                <li>✕ Ignore an answer-rate drop</li>
              </ul>
            </div>
          </div>
        </Card>
      </div>

      {/* ── Full best-practices reference (review + copy) ──────────── */}
      <Card className="p-5" id="best-practices">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-800">📋 Best practices — keep every number's reputation healthy</h2>
          <CopyButton text={BP_TEXT} label="Copy all" />
        </div>
        <p className="mt-1 text-[12px] text-slate-500">The full playbook for legitimate call originators, from the Caller ID Reputation &amp; TNS guides. Read it, and hit “Copy all” to paste into a doc or share with the team.</p>
        <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-2">
          {BEST_PRACTICES.map((s) => (
            <div key={s.title} className="rounded-xl bg-slate-50 p-4 ring-1 ring-slate-200">
              <div className="text-[13px] font-bold text-slate-800">{s.title}</div>
              <ul className="mt-1.5 space-y-1.5">
                {s.items.map((i, n) => (
                  <li key={n} className="flex gap-1.5 text-[12px] text-slate-600"><span className="text-slate-300">•</span><span>{i}</span></li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Card>

      {/* 📇 manual number tracker removed (Jon 2026-10-09) — live API monitoring covers it; data kept in __phone_line__ */}

      <p className="text-[11px] text-slate-400">Source: iSpeedToLead “Answer-Rate Playbook.” Stats are directional (Hiya 2025 State of the Call, MIT lead-response study, Velocify). Always follow TCPA + Do-Not-Call rules. <Link href="/scripts" className="underline">Scripts</Link> · <Link href="/playbooks" className="underline">Playbooks</Link></p>
    </div>
  );
}

// 📬 Deliverability (Jon 2026-10-08): SMS delivery rate pulled live from
// Telnyx detail records (last 7 days) + email bounce rate from our own logs
// (sends vs Resend bounce events, last 30 days). Direct REI-style one-liner.
async function Deliverability() {
  // --- SMS via Telnyx messaging detail records ---
  let sms: { total: number; delivered: number; failed: number } | null = null;
  if (process.env.TELNYX_API_KEY) {
    try {
      const r = await fetch("https://api.telnyx.com/v2/detail_records?filter[record_type]=messaging&filter[date_range]=last_7_days&page[size]=250", {
        headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}` }, cache: "no-store", signal: AbortSignal.timeout(6000),
      });
      const b = (await r.json()) as { data?: Array<{ status?: string; direction?: string }> };
      const out = (b.data ?? []).filter((x) => x.direction === "outbound");
      sms = {
        total: out.length,
        delivered: out.filter((x) => x.status === "delivered").length,
        failed: out.filter((x) => ["failed", "delivery_failed", "sending_failed", "undelivered"].includes(x.status ?? "")).length,
      };
    } catch { /* card degrades gracefully */ }
  }
  // --- Email from our own event log ---
  const monthAgo = new Date(Date.now() - 30 * 86400_000);
  const [sent, bounced, failedSends] = await Promise.all([
    db.crmEvent.count({ where: { kind: "email", at: { gte: monthAgo }, body: { startsWith: "➡️" } } }),
    db.crmEvent.count({ where: { kind: "email", at: { gte: monthAgo }, body: { contains: "bounced" } } }),
    db.crmEvent.count({ where: { kind: "email", at: { gte: monthAgo }, body: { contains: "SEND FAILED" } } }),
  ]);
  const smsRate = sms && sms.total > 0 ? Math.round((sms.delivered / sms.total) * 100) : null;
  const emailBounceRate = sent > 0 ? Math.round(((bounced + failedSends) / sent) * 100) : 0;
  const chip = (ok: boolean, warn: boolean) => ok ? "bg-emerald-50 text-emerald-700 ring-emerald-200" : warn ? "bg-amber-50 text-amber-700 ring-amber-200" : "bg-red-50 text-red-700 ring-red-200";
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <div className="text-sm font-extrabold text-slate-800">💬 SMS Deliverability</div>
        {sms ? (
          <span className={`rounded-full px-3 py-1 text-xs font-bold ring-1 ${chip(smsRate != null && smsRate >= 90, smsRate != null && smsRate >= 75)}`}>
            {smsRate != null ? `${smsRate}% delivered` : "no sends"} <span className="font-normal opacity-70">({sms.delivered}/{sms.total} last 7d{sms.failed ? ` · ${sms.failed} failed` : ""})</span>
          </span>
        ) : (
          <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-500">Telnyx stats unavailable right now</span>
        )}
        <span className="w-full text-[11px] text-slate-400">Under 90% = rotate the from-number · live from Telnyx detail records.</span>
      </Card>
      <Card className="flex flex-wrap items-center gap-3 p-4">
        <div className="text-sm font-extrabold text-slate-800">✉️ Email Health</div>
        <span className={`rounded-full px-3 py-1 text-xs font-bold ring-1 ${chip(emailBounceRate <= 2, emailBounceRate <= 5)}`}>
          {emailBounceRate}% bounce <span className="font-normal opacity-70">({bounced + failedSends} of {sent} sends, 30d)</span>
        </span>
        <span className={`rounded-full px-3 py-1 text-xs font-bold ring-1 ${sent > 0 ? "bg-slate-50 text-slate-600 ring-slate-200" : "bg-slate-100 text-slate-500 ring-slate-200"}`}>{sent} emails sent (30d)</span>
        <span className="w-full text-[11px] text-slate-400">Over 2% bounce = clean the list · bounces land on each lead&apos;s timeline via Resend.</span>
      </Card>
    </div>
  );
}
