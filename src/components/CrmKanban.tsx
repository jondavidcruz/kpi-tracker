"use client";
// Acquisitions CRM Kanban — same battle-tested HTML5 DnD as DealKanban
// (set dataTransfer payload, defer state past dragstart). Click a card →
// its opportunity page.
import { useEffect, useLayoutEffect, useState, useTransition, type MouseEvent } from "react";
import { setOppStageAction, addCrmTaskAction, addCrmApptAction, addOppTagAction, sendCrmSmsAction, bulkOppAction, bulkOppStageAction, addCrmNoteAction, setDealHeatAction } from "@/app/crm/actions";
import { setBuilderSizeAction } from "@/app/actions";
import { builderSizeMeta } from "@/lib/builder-size";
import { HEAT_META, cycleHeat, heatRank, type DealHeat } from "@/lib/deal-heat";
import { STAGE_PROB, titleCase } from "@/lib/crm-shared";
import { formatAddress } from "@/lib/address";
import { stageHelp, UNIVERSAL_RULES } from "@/lib/stage-help";
import { seqForStage } from "@/lib/drip-stages";
import type { DripStep } from "@/lib/drip";
type SeqOpt = { key: string; name: string; autoSend: boolean; steps: DripStep[] };
// Show the template tokens as friendly placeholders in the preview (the real send fills them in).
const prettyMsg = (t: string): string => (t || "").replace(/\{first\}/g, "[their name]").replace(/\{address\}/g, "[property]").replace(/\{rep\}/g, "[you]");
import { LEAD_SOURCES } from "@/lib/lead-source";

export type CrmCard = {
  id: string;
  title: string;
  contactName: string;
  address?: string;
  contactId?: string;
  phone?: string;
  stage: string;
  assignedTo: string;
  tags: string[];
  badges: string[]; // pre-rendered chips: "⏳ 31h at devs", "⏰ task today"…
  money: string;
  email?: string;
  smsUnread?: number;   // inbound texts not yet read/answered
  valueNum?: number;
  updatedAt?: string;   // ISO — drives sort + age coloring
  createdAt?: string;
  lastTouch?: string;   // ISO of the last REAL human activity (note/call/text/email/task); "" = never touched
  stageMoved?: boolean; // did this lead ever actually change stage? (so "in stage" isn't a dupe of "in system")
  apn?: string;         // parcel number — shown in place of address for land
  apptDueToday?: boolean; // 📅 appointment due today → red card
  taskDueToday?: boolean; // ⏰ task due today → green card
  followUpDue?: boolean;  // 📞 follow-up due/overdue → blue card
  nextTask?: string;      // next upcoming (after today) task due date — green chip
  nextAppt?: string;      // next upcoming (after today) appointment ISO — red chip
  nextFollowUp?: string;  // scheduled follow-up date (YYYY-MM-DD) — blue chip, bottom-right
  leadType?: { label: string; cls: string }; // 🏷 seller / land seller / buyer agent / developer — top-right
  parcels?: number; // 📦 how many parcels on this deal (>1 shows a badge)
  acres?: number;   // ⛰️ parcel size — shown as a chip + searchable by acre range
  offers?: { live: number; goal: number; total?: number }; // 💰 offers received vs the 3-offer goal
  buyerCount?: number;  // 👥 how many buyers are being worked on this deal (dispo board)
  underContract?: boolean; // 📝 deal is under contract (we have a cost locked in)
  staleStage?: string;  // ⚠️ stored stage no longer in this pipeline (rename orphan) — real stage to show
  gate?: { cleared: boolean; label: string }; // 🚦 Option B — this stage's SOP gate status
  builderSize?: "mompop" | "big"; // 🏠🏢 developer cards — mom & pop (work first) vs big builder
  waterfront?: boolean; // 🌊 land is on/near water — market these first (rate-proof buyers)
  leadKind?: "land" | "home" | ""; // 🏞🏡 detected by which details form has more type-specific fields
  tzLabel?: string; // 🕐 lead's local time + zone, e.g. "2:45pm ET"
  tzRank?: number;  // east→west priority (0 = East Coast = work first)
  heat?: import("@/lib/deal-heat").DealHeat | ""; // 🔥 manual spread rating (big/med/small/thin)
};
// 🎨 GHL-style age coloring (Jon 2026-10-08): customizable ranges + colors,
// saved per device. Days since last stage activity (updatedAt).
type ColorRange = { max: number | null; color: string };
const DEFAULT_RANGES: ColorRange[] = [
  { max: 10, color: "#22c55e" }, { max: 20, color: "#eab308" }, { max: 30, color: "#ef4444" }, { max: null, color: "#06b6d4" },
];
type SortKey = "untouched" | "fresh" | "created" | "value" | "name" | "mompop" | "tz" | "heat";
export type CrmColumn = { key: string; label: string; cls: string };
const LANE_TINTS = ["bg-sky-50/70 ring-sky-100", "bg-yellow-50/70 ring-yellow-100", "bg-violet-50/70 ring-violet-100", "bg-amber-50/70 ring-amber-100", "bg-blue-50/70 ring-blue-100", "bg-emerald-50/70 ring-emerald-100", "bg-rose-50/70 ring-rose-100", "bg-indigo-50/70 ring-indigo-100", "bg-teal-50/70 ring-teal-100", "bg-slate-100/70 ring-slate-200/60"];

const FIELDS = [
  ["money", "💵 value"],
  ["badges", "⏳ status badges"],
  ["tags", "# tags"],
  ["rep", "👤 rep"],
  ["title", "🏠 property line"],
] as const;
type FieldKey = (typeof FIELDS)[number][0];

export default function CrmKanban({ columns, cards: initial, counts = {}, sums = {}, listHref = "/crm?view=list", canSms = false, canCall = false, reps = [], pipelineNames = [], pipelineGroups = {}, pipelineStages = {}, currentPipeline = "", who = "all", dialerBase = "", addressFirst = false, showHeat = true }: { columns: CrmColumn[]; cards: CrmCard[]; counts?: Record<string, number>; sums?: Record<string, number>; listHref?: string; canSms?: boolean; canCall?: boolean; reps?: string[]; pipelineNames?: string[]; pipelineGroups?: Record<string, "acquisitions" | "dispositions">; pipelineStages?: Record<string, { key: string; label: string }[]>; currentPipeline?: string; who?: string; dialerBase?: string; addressFirst?: boolean; showHeat?: boolean }) {
  const [cards, setCards] = useState(initial);
  // THE 27-vs-112 bug (Jon 2026-10-08): this component stays mounted when you
  // switch pipeline tabs, so the drag-and-drop card state kept showing the
  // PREVIOUS pipeline's cards while the columns changed — the catch-all then
  // dumped all of them into column 1 (112 = Nick's whole board capped at 60/col).
  // Resync local card state whenever the server sends a fresh set.
  useEffect(() => { setCards(initial); }, [initial]);
  // 🏠🏢 Correct a developer's mom-and-pop / big-builder tag (optimistic + saved).
  const flipBuilderSize = (id: string, next: "mompop" | "big") => {
    setCards((cur) => cur.map((c) => (c.id === id ? { ...c, builderSize: next } : c)));
    const fd = new FormData(); fd.set("id", id); fd.set("size", next);
    setBuilderSizeAction(fd).catch(() => {});
  };
  const [dragId, setDragId] = useState<string | null>(null);
  const [overCol, setOverCol] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // ⚙ per-person card customization (saved on this device)
  const [show, setShow] = useState<Record<FieldKey, boolean>>({ money: true, badges: true, tags: true, rep: true, title: true });
  const [cfgOpen, setCfgOpen] = useState(false);
  // 👁 privacy blur (phone + address), 🔀 sort, 🎨 coloring, ☑️ multi-select
  const [privacy, setPrivacy] = useState(false);
  // Default: UNTOUCHED first (Jon 2026-10-27) — leads nobody has worked rise to the top,
  // and the moment you log a touch/note the lead drops toward the bottom.
  const [sortKey, setSortKey] = useState<SortKey>("untouched");
  // 📞 Calls-today per lead (Jon 2026-11-17: "we always call them twice before moving on").
  // A lead called ONCE today pins to the top with a "call again" badge so it stays in view
  // instead of silently sinking; after the 2nd call it flips to "called 2×" and sinks.
  // Client-only, keyed to today's date in localStorage, resets each day. No schema.
  const callsKey = () => `fo_crm_calls_${new Date().toISOString().slice(0, 10)}`;
  const [callsToday, setCallsToday] = useState<Record<string, number>>({});
  useEffect(() => { try { const raw = localStorage.getItem(callsKey()); if (raw) setCallsToday(JSON.parse(raw)); } catch { /* ok */ } }, []);
  useEffect(() => {
    const h = (e: Event) => {
      const id = (e as CustomEvent).detail?.oppId as string | undefined;
      if (!id) return;
      setCallsToday((p) => { const n = { ...p, [id]: (p[id] ?? 0) + 1 }; try { localStorage.setItem(callsKey(), JSON.stringify(n)); } catch { /* ok */ } return n; });
    };
    window.addEventListener("fo-call-ended", h);
    return () => window.removeEventListener("fo-call-ended", h);
  }, []);
  // bucket: 0 = called once today (pin TOP, call again) · 1 = normal · 2 = called 2×+ (sink).
  const callBucket = (c: CrmCard): number => { const n = callsToday[c.id] ?? 0; return n === 1 ? 0 : n >= 2 ? 2 : 1; };
  // 🧑‍🏫 Which column's automation cheat sheet is open (click the ⓘ to toggle).
  const [helpCol, setHelpCol] = useState<string | null>(null);
  // 🚀 Perf (Jon 2026-10-29: "developer pipeline lags — 1000+ leads"): render at most COL_CAP
  // cards per column, with a "show more" to expand that column. Keeps the DOM small so big
  // pipelines scroll smoothly; all data is still here (counts show the real totals).
  const COL_CAP = 60;
  const [expandedCols, setExpandedCols] = useState<Set<string>>(new Set());
  // 🔥 optimistic spread-rating overrides (card id → heat) so a click updates instantly.
  const [heatOverride, setHeatOverride] = useState<Record<string, DealHeat | "">>({});
  const heatOf = (c: CrmCard): DealHeat | "" => (c.id in heatOverride ? heatOverride[c.id] : (c.heat ?? ""));
  const bumpHeat = (c: CrmCard, e: MouseEvent) => {
    e.preventDefault(); e.stopPropagation();
    const next = cycleHeat(heatOf(c));
    setHeatOverride((p) => ({ ...p, [c.id]: next }));
    const fd = new FormData(); fd.set("oppId", c.id); fd.set("heat", next);
    start(() => { setDealHeatAction(fd); });
  };
  const [colorOn, setColorOn] = useState(false);
  const [ranges, setRanges] = useState<ColorRange[]>(DEFAULT_RANGES);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulk, setBulk] = useState({ op: "stage", val: "", val2: "" });
  // 📨 Automation sequences for the bulk "Start sequence" op (Jon 2026-11-10) + the per-stage
  // cheat sheet (Jon 2026-11-17): now carries the STEPS so reps see the exact texts + day.
  const [seqOpts, setSeqOpts] = useState<SeqOpt[]>([]);
  const [stageSeqMap, setStageSeqMap] = useState<Record<string, string>>({});
  useEffect(() => { fetch("/api/crm/sequences").then((r) => (r.ok ? r.json() : null)).then((j) => { if (j?.seqs) setSeqOpts(j.seqs); }).catch(() => {}); }, []);
  // 🧭 Resolve each column's stage → the sequence that runs in it, using the SAME resolver the
  // drip engine uses (seqForStage). This is what makes the cheat sheet's live-sequence line and
  // the "A" automation marker actually appear — the old code read a field the API never sent.
  useEffect(() => { const m: Record<string, string> = {}; for (const c of columns) { const k = seqForStage(c.key); if (k) m[c.key] = k; } setStageSeqMap(m); }, [columns]);
  // when the rep clicks a stage's "select all N", we target the WHOLE stage
  // server-side (every lead, not just the loaded ~60). null = id-based select.
  const [stageScope, setStageScope] = useState<{ stage: string; count: number } | null>(null);
  // 📐 One normal, fully-readable card width (Jon 2026-10-29: "remove the width options — just make
  // the cards a normal fully readable size"). Columns are fixed-width and the pipeline scrolls.
  const CARD_WIDTH = 320;
  useLayoutEffect(() => {
    try {
      if (localStorage.getItem("fo_crm_privacy") === "1") setPrivacy(true);
      const sk = localStorage.getItem("fo_crm_sort"); if (sk) setSortKey(sk as SortKey);
      const cc = localStorage.getItem("fo_crm_color");
      if (cc) { const j = JSON.parse(cc); setColorOn(!!j.on); if (Array.isArray(j.ranges)) setRanges(j.ranges); }
    } catch { /* defaults */ }
  }, []);
  const savePrivacy = (v: boolean) => { setPrivacy(v); try { localStorage.setItem("fo_crm_privacy", v ? "1" : "0"); } catch { /* ok */ } };
  const saveSort = (v: SortKey) => { setSortKey(v); try { localStorage.setItem("fo_crm_sort", v); } catch { /* ok */ } };
  const saveColor = (on: boolean, r: ColorRange[]) => { setColorOn(on); setRanges(r); try { localStorage.setItem("fo_crm_color", JSON.stringify({ on, ranges: r })); } catch { /* ok */ } };
  const ageColor = (c: CrmCard): string | null => {
    if (!colorOn || !c.updatedAt) return null;
    const days = (Date.now() - new Date(c.updatedAt).getTime()) / 86400_000;
    for (const r of ranges) if (r.max == null || days <= r.max) return r.color;
    return null;
  };
  const sortCards = (arr: CrmCard[]): CrmCard[] => {
    const a = [...arr];
    if (sortKey === "value") a.sort((x, y) => (y.valueNum ?? 0) - (x.valueNum ?? 0));
    else if (sortKey === "name") a.sort((x, y) => x.contactName.localeCompare(y.contactName));
    else if (sortKey === "created") a.sort((x, y) => (y.createdAt ?? "").localeCompare(x.createdAt ?? ""));
    // "untouched" = never-touched first, then oldest touch → most-recently-touched last.
    else if (sortKey === "untouched") a.sort((x, y) => (x.lastTouch ? new Date(x.lastTouch).getTime() : 0) - (y.lastTouch ? new Date(y.lastTouch).getTime() : 0));
    // 🏠 "mompop" = mom & pop builders first (work first), then untouched within each group.
    else if (sortKey === "mompop") a.sort((x, y) => ((x.builderSize === "mompop" ? 0 : 1) - (y.builderSize === "mompop" ? 0 : 1)) || ((x.lastTouch ? new Date(x.lastTouch).getTime() : 0) - (y.lastTouch ? new Date(y.lastTouch).getTime() : 0)));
    // 🌅 "tz" = East Coast first (they're ahead of us) → work west last, then untouched within.
    else if (sortKey === "tz") a.sort((x, y) => ((x.tzRank ?? 9) - (y.tzRank ?? 9)) || ((x.lastTouch ? new Date(x.lastTouch).getTime() : 0) - (y.lastTouch ? new Date(y.lastTouch).getTime() : 0)));
    // 🔥 "heat" = biggest potential spread first (Jon 2026-10-29), then untouched within each level.
    else if (sortKey === "heat") a.sort((x, y) => (heatRank(heatOf(y)) - heatRank(heatOf(x))) || ((x.lastTouch ? new Date(x.lastTouch).getTime() : 0) - (y.lastTouch ? new Date(y.lastTouch).getTime() : 0)));
    // 📞 call-twice override: lead called once today floats to the very top (call again);
    // called 2×+ sinks to the bottom. Stable final pass preserves the sort within each bucket.
    a.sort((x, y) => callBucket(x) - callBucket(y));
    return a; // "fresh" = server order (updated desc)
  };
  const toggleSel = (id: string) => { setStageScope(null); setSelected((s2) => { const n = new Set(s2); if (n.has(id)) n.delete(id); else n.add(id); return n; }); };
  // "select all N" on a stage header → whole-stage scope + tick every card in the column.
  // ⚠️ Use the SAME distribution the column render uses: the first column also catches cards
  // whose stored stage matches no column key (e.g. imported devs default to "new" while the
  // first column key is "new_research"). Without this the strict `stage === key` filter found 0
  // and "whole stage · 0 leads" / "Apply to 0" showed up (Jon 2026-11-03).
  const selectWholeStage = (stageKey: string) => {
    setSelecting(true);
    const colIdx = columns.findIndex((c) => c.key === stageKey);
    const ids = cards.filter((c) => c.stage === stageKey || (colIdx === 0 && !columns.some((cc) => cc.key === c.stage))).map((c) => c.id);
    setSelected(new Set(ids));
    setStageScope({ stage: stageKey, count: Math.max(counts[stageKey] ?? 0, ids.length) });
  };
  const runBulk = () => {
    if (bulk.op !== "delete" && bulk.op !== "detectkind" && !bulk.val.trim()) return;
    if (bulk.op === "detectkind" && !confirm("Auto-detect House vs Land on these leads?\n\nUses FREE signals only — an APN (→ land), land/house words in the notes or address, or a 'Land' pipeline. No RentCast, no cost. Ambiguous ones are left unset for a manual pick; already-set types are left alone.")) return;
    // Whole-stage scope → the server applies to EVERY lead in the stage by (pipeline, stage), so it
    // scales past the id-based 500 cap. For the FIRST column we also pass the full list of column
    // keys so the server catches cards whose stored stage matches no column (e.g. imported devs on
    // "new" while the column key is "new_research") — same orphan rule the board renders by.
    if (stageScope && bulk.op !== "sequence") {
      if (bulk.op === "delete" && !confirm(`Archive ALL ${stageScope.count} lead(s) in this stage? They can be restored.`)) return;
      const fd = new FormData();
      fd.set("pipeline", currentPipeline); fd.set("stage", stageScope.stage); fd.set("who", who);
      fd.set("op", bulk.op); fd.set("val", bulk.val.trim());
      if (bulk.op === "pipeline" && bulk.val2) fd.set("targetStage", bulk.val2);
      if (columns[0]?.key === stageScope.stage) { fd.set("stageIsFirst", "1"); fd.set("knownStages", columns.map((c) => c.key).join(",")); }
      start(async () => { await bulkOppStageAction(fd); window.location.reload(); });
      return;
    }
    if (!selected.size) return;
    const fd = new FormData();
    for (const id of selected) fd.append("ids", id);
    fd.set("op", bulk.op); fd.set("val", bulk.val.trim());
    if (bulk.op === "pipeline" && bulk.val2) fd.set("targetStage", bulk.val2);
    if (bulk.op === "delete" && !confirm(`Archive ${selected.size} selected lead(s)? They can be restored.`)) return;
    if (bulk.op === "sequence") {
      const nm = seqOpts.find((s) => s.key === bulk.val)?.name ?? bulk.val;
      if (!confirm(`Start the automation "${nm}" on ${selected.size} selected lead(s)?\n\nEach lead gets this sequence's texts/emails on its cadence (a reply stops it). Double-check these leads fit this sequence's pipeline before confirming.`)) return;
    }
    start(async () => { await bulkOppAction(fd); window.location.reload(); });
  };
  // quick-add popover: {cardId, kind} — one open at a time
  const [quick, setQuick] = useState<{ id: string; contactId?: string; kind: "task" | "appt" | "tag" | "sms" | "note"; phone?: string } | null>(null);
  const [qa, setQa] = useState({ title: "", due: "", when: "", tag: "", sms: "", note: "", assignee: "", dueTime: "" });
  const [, startQuick] = useTransition();
  const submitQuick = () => {
    if (!quick) return;
    const fd = new FormData();
    if (quick.kind === "task") {
      if (!qa.title.trim()) return;
      fd.set("oppId", quick.id); fd.set("contactId", quick.contactId ?? ""); fd.set("title", qa.title); fd.set("due", qa.due);
      if (qa.dueTime) fd.set("dueTime", qa.dueTime);
      if (qa.assignee) fd.set("assignedTo", qa.assignee);
      startQuick(async () => { await addCrmTaskAction(fd); });
    } else if (quick.kind === "appt") {
      if (!qa.title.trim() || !qa.when) return;
      fd.set("oppId", quick.id); fd.set("contactId", quick.contactId ?? ""); fd.set("title", qa.title); fd.set("at", qa.when);
      if (qa.assignee) fd.set("withWho", qa.assignee);
      startQuick(async () => { await addCrmApptAction(fd); });
    } else if (quick.kind === "tag") {
      if (!qa.tag.trim()) return;
      fd.set("id", quick.id); fd.set("tag", qa.tag);
      startQuick(async () => { await addOppTagAction(fd); });
      setCards((cs) => cs.map((c) => (c.id === quick.id ? { ...c, tags: [...c.tags, qa.tag.trim()] } : c)));
    } else if (quick.kind === "note") {
      if (!qa.note.trim()) return;
      fd.set("oppId", quick.id); fd.set("contactId", quick.contactId ?? ""); fd.set("body", qa.note);
      startQuick(async () => { await addCrmNoteAction(fd); });
    } else if (quick.kind === "sms") {
      if (!qa.sms.trim() || !quick.phone) return;
      fd.set("oppId", quick.id); fd.set("contactId", quick.contactId ?? ""); fd.set("to", quick.phone); fd.set("text", qa.sms);
      startQuick(async () => { await sendCrmSmsAction(fd); });
    }
    // Notes: stay put so you can keep jotting (Jon 2026-10-20: "it goes back to the
    // pipeline — make it stay in the same field"). Everything else closes the popover.
    if (quick.kind === "note") { setQa((p) => ({ ...p, note: "" })); }
    else { setQuick(null); setQa({ title: "", due: "", when: "", tag: "", sms: "", note: "", assignee: "", dueTime: "" }); }
  };
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  // useLayoutEffect = restore the saved collapse state BEFORE first paint, so
  // lanes don't flash open then bounce shut on page load (Jon 2026-10-08).
  useLayoutEffect(() => {
    try { const raw = localStorage.getItem("fo_crm_collapsed"); if (raw) setCollapsed(JSON.parse(raw)); } catch { /* none */ }
  }, []);
  const toggleCollapse = (k: string, current?: boolean) => {
    // `current` = the EFFECTIVE collapsed state shown (incl. the empty-stage auto-collapse), so a
    // click always flips what the user sees rather than the raw (possibly-undefined) stored value.
    const now = current ?? !!collapsed[k];
    const next = { ...collapsed, [k]: !now };
    setCollapsed(next);
    try { localStorage.setItem("fo_crm_collapsed", JSON.stringify(next)); } catch { /* fine */ }
  };
  useEffect(() => {
    try { const raw = localStorage.getItem("fo_crm_card_fields"); if (raw) setShow({ ...{ money: true, badges: true, tags: true, rep: true, title: true }, ...JSON.parse(raw) }); } catch { /* defaults */ }
  }, []);
  const toggleField = (k: FieldKey) => {
    const next = { ...show, [k]: !show[k] };
    setShow(next);
    try { localStorage.setItem("fo_crm_card_fields", JSON.stringify(next)); } catch { /* fine */ }
  };

  const drop = (stage: string) => {
    const c = cards.find((x) => x.id === dragId);
    // Clear the drag state HERE, not only in onDragEnd — moving the card to a new
    // column re-renders it before onDragEnd can fire, which left the card stuck at
    // opacity-50 ("grayed out") after a move (Jon 2026-10-20).
    setDragId(null); setOverCol(null);
    if (!c || c.stage === stage) return;
    // 🚦 SOP-gate NAG (Jon 2026-10-29): if the current stage's gate isn't complete and this
    // is a FORWARD move, remind them — but let them move if they confirm (never hard-block).
    if (c.gate && !c.gate.cleared) {
      const fromIdx = columns.findIndex((col) => col.key === c.stage);
      const toIdx = columns.findIndex((col) => col.key === stage);
      if (toIdx > fromIdx && fromIdx >= 0 && !confirm(`⚠️ The SOP gate “${c.gate.label}” isn't marked complete.\n\nDid you finish the checklist? Move anyway?`)) return;
    }
    setCards(cards.map((x) => (x.id === c.id ? { ...x, stage } : x)));
    const fd = new FormData();
    fd.set("id", c.id);
    fd.set("stage", stage);
    start(async () => { await setOppStageAction(fd); });
  };

  return (
    <div>
      <div className="mb-1.5 flex items-center gap-2 text-[11px] text-slate-400">
        <span>✋ Drag a card between stages — saves instantly. Click a card to open the full lead.</span>
        {pending && <span className="font-bold text-amber-600">saving…</span>}
        <span className="ml-auto flex items-center gap-1.5">
          <button onClick={() => savePrivacy(!privacy)} title={privacy ? "Show phone + address" : "Privacy: blur phone + address (screen-share safe)"} className={`rounded-lg px-2.5 py-1 font-bold ${privacy ? "bg-slate-800 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>{privacy ? "🙈" : "👁"}</button>
          <select value={sortKey} onChange={(e) => saveSort(e.target.value as SortKey)} title="Sort cards inside each stage" className="rounded-lg border border-slate-200 bg-white px-1.5 py-1 text-[10px] font-bold text-slate-600">
            <option value="untouched">✋ Untouched first</option>
            <option value="fresh">↕ Last activity</option>
            <option value="created">🆕 Newest created</option>
            <option value="value">💵 Highest value</option>
            <option value="name">🔤 Name A–Z</option>
            {cards.some((c) => c.builderSize) && <option value="mompop">🏠 Mom &amp; Pop first</option>}
            {cards.some((c) => c.tzLabel) && <option value="tz">🌅 East Coast first (by time zone)</option>}
            <option value="heat">🔥 Hottest spread first</option>
          </select>
          <button onClick={() => { setSelecting((v) => !v); setSelected(new Set()); setStageScope(null); }} className={`rounded-lg px-2.5 py-1 font-bold ${selecting ? "bg-indigo-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>☑ Select</button>
          {/* 🔑 What the card colors mean (Jon 2026-10-27: define task vs appt vs follow-up). */}
          <span className="flex flex-wrap items-center gap-2 text-[9px] font-semibold text-slate-400">
            <span className="flex cursor-help items-center gap-1" title="📅 Appointment — a scheduled meeting or call with the lead at a set DATE AND TIME (e.g. a listing walk-through Tue 2:00pm). The card turns RED when it's due today or overdue.">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-red-500" /> 📅 appt due</span>
            <span className="flex cursor-help items-center gap-1" title="✅ Task — a to-do you assign yourself or a teammate on this lead (e.g. 'send comps', 'pull title'). It's work to DO, not a meeting. The card turns GREEN when a task is due today or overdue.">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" /> ✅ task due</span>
            <span className="flex cursor-help items-center gap-1" title="🔔 Follow-up — a date to REACH BACK OUT to the lead, with no set time. The card turns BLUE when the follow-up is due today or overdue.">
              <span className="inline-block h-2.5 w-2.5 rounded-sm bg-blue-500" /> 🔔 follow-up due</span>
          </span>
        </span>
        <span className="relative">
          <button onClick={() => setCfgOpen((v) => !v)} className="rounded-lg bg-slate-100 px-2.5 py-1 font-bold text-slate-600 hover:bg-slate-200">⚙ Cards</button>
          {cfgOpen && (
            <span className="absolute right-0 top-7 z-20 flex w-44 flex-col gap-1 rounded-xl bg-white p-2.5 shadow-lg ring-1 ring-slate-200">
              <span className="text-[10px] font-bold uppercase text-slate-400">Show on cards (just for you)</span>
              {FIELDS.map(([k, label]) => (
                <label key={k} className="flex items-center gap-2 text-[11px] font-semibold text-slate-700">
                  <input type="checkbox" checked={show[k]} onChange={() => toggleField(k)} /> {label}
                </label>
              ))}
              <span className="mt-1 border-t border-slate-100 pt-1.5 text-[10px] font-bold uppercase text-slate-400">🎨 Card coloring (days in stage)</span>
              <label className="flex items-center gap-2 text-[11px] font-semibold text-slate-700">
                <input type="checkbox" checked={colorOn} onChange={(e) => saveColor(e.target.checked, ranges)} /> color borders by age
              </label>
              {ranges.map((r, i) => (
                <span key={i} className="flex items-center gap-1.5 text-[10px] text-slate-500">
                  <input type="color" value={r.color} onChange={(e) => { const n = [...ranges]; n[i] = { ...n[i], color: e.target.value }; saveColor(colorOn, n); }} className="h-5 w-7 cursor-pointer rounded border border-slate-200" />
                  {r.max == null ? <span className="flex-1">everything older</span> : (
                    <span className="flex flex-1 items-center gap-1">up to <input type="number" min={1} value={r.max} onChange={(e) => { const n = [...ranges]; n[i] = { ...n[i], max: Math.max(1, Number(e.target.value) || 1) }; saveColor(colorOn, n); }} className="w-12 rounded border border-slate-200 px-1 py-0.5" /> days</span>
                  )}
                </span>
              ))}
            </span>
          )}
        </span>
      </div>
      {/* 📐 Full-bleed horizontal scroll (Jon 2026-10-29): break out of the page padding to use the
          whole width, fixed-size cards, always-visible scrollbar so the stages clearly scroll L/R. */}
      <div className="-mx-4 flex snap-x snap-mandatory scroll-pl-4 gap-2.5 overflow-x-scroll px-4 pb-3 md:-mx-8 md:scroll-pl-8 md:px-8 [&::-webkit-scrollbar]:h-3 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-slate-300 [&::-webkit-scrollbar-track]:bg-slate-100 [&::-webkit-scrollbar-thumb]:hover:bg-slate-400">
        {columns.map((col, colIdx) => {
          const colCards = sortCards(cards.filter((c) => c.stage === col.key || (colIdx === 0 && !columns.some((cc) => cc.key === c.stage))));
          const shownCards = expandedCols.has(col.key) ? colCards : colCards.slice(0, COL_CAP);
          const tint = LANE_TINTS[colIdx % LANE_TINTS.length];
          // 📐 EMPTY stages auto-collapse to thin strips so the stages WITH cards get the full
          // width and every card is entirely visible without left/right scrolling (Jon 2026-10-29).
          // A manual toggle still wins; drops still work on a collapsed strip.
          const colTotal = counts[col.key] ?? colCards.length;
          const isCollapsed = collapsed[col.key] ?? (colTotal === 0);
          if (isCollapsed) {
            return (
              <button
                key={col.key}
                onClick={() => toggleCollapse(col.key, true)}
                onDragOver={(e) => { if (dragId) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setOverCol(col.key); } }}
                onDrop={(e) => { e.preventDefault(); drop(col.key); setOverCol(null); }}
                title={`${col.label} — click to expand`}
                className={`flex w-11 shrink-0 flex-col items-center gap-2 rounded-2xl p-2 ring-1 transition hover:ring-slate-300 ${overCol === col.key && dragId ? "ring-2 ring-indigo-400 bg-indigo-50/60" : tint}`}
              >
                <span className="text-xs font-extrabold text-slate-500">›</span>
                <span className="rounded-full bg-white/80 px-1.5 py-0.5 text-[10px] font-extrabold text-slate-600 ring-1 ring-slate-200">{(counts[col.key] ?? colCards.length).toLocaleString()}</span>
                <span className="text-[10px] font-bold tracking-wide text-slate-500" style={{ writingMode: "vertical-rl" }}>{col.label}</span>
              </button>
            );
          }
          return (
            <div
              key={col.key}
              onDragOver={(e) => { if (dragId) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; setOverCol(col.key); } }}
              onDragLeave={() => setOverCol((o) => (o === col.key ? null : o))}
              onDrop={(e) => { e.preventDefault(); drop(col.key); setOverCol(null); }}
              style={{ width: CARD_WIDTH }}
              className={`shrink-0 snap-start scroll-ml-4 rounded-2xl p-2.5 ring-1 transition md:scroll-ml-8 ${overCol === col.key && dragId ? "ring-2 ring-indigo-400 bg-indigo-50/60" : tint}`}
            >
              <div className="mb-0.5 flex items-center justify-between px-1">
                <span className="flex items-center gap-1">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${col.cls}`}>{col.label}</span>
                  {(() => {
                    // 🧑‍🏫 Automation cheat sheet (Jon 2026-11-17): click the ⓘ to see what runs
                    // automatically in this stage, where leads move, and the rep's job — a training
                    // aid right on the board. The drip-sequence name is LIVE so it never goes stale.
                    const h = stageHelp(col.label);
                    const seqKey = stageSeqMap[col.key];
                    const seq = seqKey ? seqOpts.find((s) => s.key === seqKey) : null;
                    // Always render the card — even a manual stage should tell the team "no
                    // automation here, worked by hand" so there's no guessing (Jon 2026-11-17).
                    const open = helpCol === col.key;
                    const chStyle = (ch: string) => ch === "email" ? "bg-violet-100 text-violet-700" : "bg-sky-100 text-sky-700";
                    return (
                      <span className="relative flex items-center gap-1">
                        <button
                          onClick={(e) => { e.stopPropagation(); setHelpCol(open ? null : col.key); }}
                          title="What automations run in this stage, and what moves where"
                          className={`grid h-4 w-4 cursor-pointer place-items-center rounded-full text-[9px] font-extrabold ring-1 transition ${open ? "bg-indigo-600 text-white ring-indigo-600" : "bg-white/80 text-slate-400 ring-slate-200 hover:text-indigo-600"}`}
                        >i</button>
                        {/* 🅰 automation marker — green "A" means a drip/text sequence runs in this stage */}
                        {seq && (
                          <button
                            onClick={(e) => { e.stopPropagation(); setHelpCol(open ? null : col.key); }}
                            title={`Automated: ${seq.name} — click to see every message + day`}
                            className={`grid h-4 w-4 cursor-pointer place-items-center rounded-full text-[9px] font-extrabold ring-1 transition ${open ? "bg-emerald-600 text-white ring-emerald-600" : "bg-emerald-50 text-emerald-700 ring-emerald-300 hover:bg-emerald-500 hover:text-white"}`}
                          >A</button>
                        )}
                        {open && (
                          <>
                            {/* click-away */}
                            <span className="fixed inset-0 z-40" onClick={(e) => { e.stopPropagation(); setHelpCol(null); }} />
                            <span className="absolute left-0 top-6 z-50 block max-h-[75vh] w-80 overflow-y-auto rounded-2xl bg-white p-3 text-left shadow-2xl ring-1 ring-slate-200">
                              <span className="mb-1 flex items-start justify-between gap-2">
                                <span className="block text-[12px] font-extrabold text-slate-800">{h?.title ?? col.label}</span>
                                <button onClick={(e) => { e.stopPropagation(); setHelpCol(null); }} className="shrink-0 text-[11px] font-bold text-slate-400 hover:text-slate-700">✕</button>
                              </span>
                              {h?.desc && <span className="block text-[10px] font-medium leading-snug text-slate-500">{h.desc}</span>}
                              {/* 🤖 automation status — a sequence, OR a clear "manual" note */}
                              <span className="mt-2 block">
                                <span className="block text-[9px] font-extrabold uppercase tracking-wide text-indigo-500">🤖 Runs automatically here</span>
                                <span className="mt-0.5 block space-y-0.5">
                                  {seq ? (
                                    <span className="block text-[10px] font-semibold leading-snug text-slate-700">📨 “{seq.name}” — {seq.autoSend ? "texts send automatically" : "creates an assist task for a rep to send"}.</span>
                                  ) : (
                                    <span className="block rounded-lg bg-amber-50 px-2 py-1 text-[10px] font-semibold leading-snug text-amber-800 ring-1 ring-amber-200">🤚 No automated sequence in this stage — it's worked by hand. (Reply-pause, Dead-stop and quiet hours below still apply.)</span>
                                  )}
                                  {h?.autos?.map((a, i) => <span key={i} className="block text-[10px] font-medium leading-snug text-slate-700">{a}</span>)}
                                </span>
                              </span>
                              {/* 💬 the EXACT messages the lead will receive, with the day each one sends */}
                              {seq?.steps?.length ? (
                                <span className="mt-2 block rounded-xl bg-slate-50 p-2">
                                  <span className="block text-[9px] font-extrabold uppercase tracking-wide text-slate-500">💬 Messages they’ll get ({seq.steps.length})</span>
                                  <span className="mt-1 block space-y-1.5">
                                    {seq.steps.map((st, i) => (
                                      <span key={i} className="block border-l-2 border-slate-200 pl-2">
                                        <span className="mb-0.5 flex items-center gap-1">
                                          <span className="rounded bg-slate-200 px-1 py-0.5 text-[8px] font-extrabold text-slate-600">DAY {st.delayDays}</span>
                                          <span className={`rounded px-1 py-0.5 text-[8px] font-extrabold uppercase ${chStyle(st.channel)}`}>{st.channel === "email" ? "✉️ Email" : "📱 Text"}</span>
                                          {st.book && <span className="rounded bg-emerald-100 px-1 py-0.5 text-[8px] font-extrabold text-emerald-700">📅 asks to book</span>}
                                        </span>
                                        {st.channel === "email"
                                          ? <span className="block text-[10px] leading-snug text-slate-700"><span className="font-bold">Subject: </span>{prettyMsg(st.emailSubject ?? "")}<br /><span className="text-slate-500">{prettyMsg(st.emailBody ?? "")}</span></span>
                                          : <span className="block text-[10px] leading-snug text-slate-700">{prettyMsg(st.sms ?? "")}</span>}
                                      </span>
                                    ))}
                                  </span>
                                </span>
                              ) : null}
                              {h?.moves?.length ? (
                                <span className="mt-2 block">
                                  <span className="block text-[9px] font-extrabold uppercase tracking-wide text-emerald-600">➡️ Moves to</span>
                                  <span className="mt-0.5 block space-y-0.5">
                                    {h.moves.map((m, i) => <span key={i} className="block text-[10px] font-medium leading-snug text-slate-700">• {m}</span>)}
                                  </span>
                                </span>
                              ) : null}
                              {h?.todo && (
                                <span className="mt-2 block rounded-lg bg-slate-50 p-2">
                                  <span className="block text-[9px] font-extrabold uppercase tracking-wide text-slate-500">✅ Your job</span>
                                  <span className="mt-0.5 block text-[10px] font-semibold leading-snug text-slate-800">{h.todo}</span>
                                </span>
                              )}
                              <span className="mt-2 block border-t border-slate-100 pt-1.5">
                                <span className="block text-[9px] font-extrabold uppercase tracking-wide text-slate-400">🔁 Always true, every stage</span>
                                <span className="mt-0.5 block space-y-0.5">
                                  {UNIVERSAL_RULES.map((u, i) => <span key={i} className="block text-[9px] font-medium leading-snug text-slate-500">{u}</span>)}
                                </span>
                              </span>
                            </span>
                          </>
                        )}
                      </span>
                    );
                  })()}
                </span>
                <span className="flex items-center gap-1">
                  {dialerBase && (counts[col.key] ?? colCards.length) > 0 && (
                    // ☎ power-dial this whole column (crm-enhancer 2026-10-16) — the
                    // one-click answer to "hundreds of never-called leads in NEW"
                    <a href={`${dialerBase}&stage=${encodeURIComponent(col.key)}`} title={`Power-dial every lead in "${col.label}" — least-recently touched first`} className="grid h-5 w-5 place-items-center rounded bg-white/70 text-[11px] font-bold text-emerald-600 hover:bg-emerald-500 hover:text-white">☎</a>
                  )}
                  {(counts[col.key] ?? colCards.length) > 0 && (
                    <button onClick={() => selectWholeStage(col.key)} title={`Select all ${(counts[col.key] ?? colCards.length).toLocaleString()} leads in this stage for a bulk action`} className={`grid h-5 w-5 place-items-center rounded text-[11px] font-bold ${stageScope?.stage === col.key ? "bg-indigo-600 text-white" : "bg-white/70 text-slate-400 hover:text-indigo-600"}`}>☑</button>
                  )}
                  <span className="text-xs font-extrabold tabular-nums text-slate-500">{(counts[col.key] ?? colCards.length).toLocaleString()}</span>
                  <button onClick={() => toggleCollapse(col.key, false)} title="Minimize this stage" className="grid h-5 w-5 place-items-center rounded text-[11px] font-extrabold text-slate-400 hover:bg-white/70 hover:text-slate-600">‹</button>
                </span>
              </div>
              {(sums[col.key] ?? 0) > 0 && (
                <div className="mb-1.5 px-1 text-[9px] font-bold text-slate-400" title="Total value in this stage · weighted by how likely this stage is to close">
                  ${Math.round(sums[col.key]).toLocaleString()} · wtd ${Math.round((sums[col.key] ?? 0) * (STAGE_PROB[col.key] ?? 0)).toLocaleString()}
                </div>
              )}
              {/* 📜 Each stage is its own vertical SCROLL BOX (Jon 2026-11-03: acquisitions stages
                  with 100s of leads were growing the whole page — make them scroll inside the
                  column like the other pipelines). Cards stay full-size; you scroll THROUGH them. */}
              <div className="space-y-1.5 overflow-y-auto pr-1 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-slate-300 [&::-webkit-scrollbar-track]:bg-transparent" style={{ maxHeight: "calc(100vh - 230px)" }}>
                {shownCards.map((c) => (
                  <div
                    key={c.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", c.id);
                      e.dataTransfer.effectAllowed = "move";
                      setTimeout(() => setDragId(c.id), 0);
                    }}
                    onDragEnd={() => { setDragId(null); setOverCol(null); }}
                    onClick={() => selecting ? toggleSel(c.id) : window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id } }))}
                    style={c.apptDueToday ? { border: "2px solid #ef4444" } : c.taskDueToday ? { border: "2px solid #22c55e" } : c.followUpDue ? { border: "2px solid #3b82f6" } : ageColor(c) ? { border: `2px solid ${ageColor(c)}` } : undefined}
                    className={`cursor-pointer rounded-xl p-3.5 shadow-sm ring-1 ring-slate-200 transition hover:shadow-md hover:ring-slate-300 active:cursor-grabbing ${c.apptDueToday ? "bg-red-50/60" : c.taskDueToday ? "bg-emerald-50/50" : c.followUpDue ? "bg-blue-50/50" : "bg-white"} ${dragId === c.id ? "opacity-50" : ""} ${selecting && selected.has(c.id) ? "ring-2 ring-indigo-500" : callBucket(c) === 0 ? "ring-2 ring-amber-400" : ""}`}
                  >
                    <div className="flex items-start gap-1">
                      {selecting && <input type="checkbox" readOnly checked={selected.has(c.id)} className="mr-1 mt-0.5 h-4 w-4 shrink-0 accent-indigo-600" />}
                      {/* name → FULL card page; anywhere else on the card → quick view.
                          Seller name first, then the 📍 address below (Jon 2026-10-26). On dispo
                          deals (addressFirst) the seller gets a ⭐ so it's distinct from the 👤
                          lead-owner line. */}
                      <a href={`/crm/${c.id}`} onClick={(e) => e.stopPropagation()} title="Open the full lead page" className="min-w-0 flex-1 text-[14px] font-bold leading-snug text-slate-800 hover:text-indigo-600 hover:underline">{addressFirst ? "⭐ " : ""}{titleCase(c.contactName)}</a>
                      {/* 🕐 Lead's local time, always by the name (Jon 2026-11-04) — work the ones who
                          are ahead of us first. Auto DST-correct (comes from the phone's area code). */}
                      {c.tzLabel && <span title="The lead's local time right now — call East-coast/ahead leads first." className="shrink-0 whitespace-nowrap text-[10px] font-semibold text-slate-400">🕐 {c.tzLabel}</span>}
                    </div>
                    {/* 🏷 ALL badges on their own wrapping row UNDER the name (Jon 2026-11-04:
                        "give the seller name the main focus"). Nothing sits top-right anymore, so
                        nothing runs off the card and every card looks uniform. The lead badge
                        (c.leadType) is a single unified chip — land sellers show just one. */}
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {/* 🔥 Spread rating — seller deals only (no heat on developers/agents). */}
                      {showHeat && (() => { const h = heatOf(c); const m = h ? HEAT_META[h] : null; return (
                        <button type="button" onClick={(e) => bumpHeat(c, e)} title={m ? `Spread: ${m.label} — click to change` : "Rate this deal's potential spread (based on the comps) — click to set 🔥🔥🔥 big → 🔥🔥 med → 🔥 small → 🧊 thin"} className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ring-1 ${m ? m.cls : "bg-white text-slate-300 ring-slate-200 hover:text-amber-500 hover:ring-amber-300"}`}>{m ? `${m.emoji} ${m.short}` : "🔥 rate"}</button>
                      ); })()}
                      {c.leadType && <span className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ring-1 ${c.leadType.cls}`}>{c.leadType.label}</span>}
                      {c.acres != null && <span title={`${c.acres} acres`} className="rounded-full bg-lime-100 px-1.5 py-0.5 text-[9px] font-bold text-lime-800 ring-1 ring-lime-200">⛰️ {c.acres % 1 === 0 ? c.acres : c.acres.toFixed(2)} ac</span>}
                      {c.waterfront && <span title="Waterfront land — market these first (wealthy buyers keep building through rate hikes)" className="rounded-full bg-cyan-100 px-1.5 py-0.5 text-[9px] font-bold text-cyan-700 ring-1 ring-cyan-200">🌊 Waterfront</span>}
                      {c.gate && <span title={`SOP gate — ${c.gate.label}: ${c.gate.cleared ? "cleared, clear to advance" : "held, advance locked"}`} className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ring-1 ${c.gate.cleared ? "bg-emerald-100 text-emerald-700 ring-emerald-200" : "bg-red-100 text-red-700 ring-red-200"}`}>{c.gate.cleared ? "✓ gate" : "🔒 gate"}</span>}
                      {!!c.parcels && c.parcels > 1 && <span title={`${c.parcels} parcels on this deal`} className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold text-amber-800 ring-1 ring-amber-200">📦 {c.parcels}</span>}
                      {/* Dispo deal in play (has buyers / offers / under contract) → show the
                          offers count, buyer count and UC status. Fresh leads stay clean. */}
                      {c.offers && (c.offers.live > 0 || (c.buyerCount ?? 0) > 0 || c.underContract) && <span title={`${c.offers.live} live offer${c.offers.live === 1 ? "" : "s"} toward the goal of ${c.offers.goal}${c.offers.total && c.offers.total > c.offers.live ? ` · ${c.offers.total} received in all` : ""}`} className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ring-1 ${c.offers.live >= c.offers.goal ? "bg-emerald-100 text-emerald-700 ring-emerald-200" : c.offers.live > 0 ? "bg-amber-100 text-amber-700 ring-amber-200" : "bg-slate-100 text-slate-500 ring-slate-200"}`}>💰 {c.offers.live}/{c.offers.goal} offers</span>}
                      {!!c.buyerCount && <span title={`${c.buyerCount} buyer${c.buyerCount === 1 ? "" : "s"} being worked on this deal`} className="rounded-full bg-indigo-100 px-1.5 py-0.5 text-[9px] font-bold text-indigo-700 ring-1 ring-indigo-200">👥 {c.buyerCount}</span>}
                      {c.underContract && <span title="Under contract — we have a cost locked in" className="rounded-full bg-violet-100 px-1.5 py-0.5 text-[9px] font-bold text-violet-700 ring-1 ring-violet-200">📝 UC</span>}
                      {c.staleStage && <span title={`This deal's saved stage ("${c.staleStage}") no longer exists in this pipeline after a rename — use "Re-sort deals" to file it correctly.`} className="rounded-full bg-orange-100 px-1.5 py-0.5 text-[9px] font-bold text-orange-700 ring-1 ring-orange-200">⚠️ was: {c.staleStage}</span>}
                      {c.builderSize && (() => { const m = builderSizeMeta(c.builderSize); return (
                        <button type="button" title={m.title} onClick={(e) => { e.stopPropagation(); flipBuilderSize(c.id, c.builderSize === "big" ? "mompop" : "big"); }} className={`rounded-full px-1.5 py-0.5 text-[9px] font-bold ring-1 ${m.cls} hover:opacity-80`}>{m.emoji} {m.label}</button>
                      ); })()}
                    </div>
                    {/* property line — opp title only when it's NOT just the name (Jon
                        2026-10-13: name was showing twice, incl. near-dups like
                        "Theil/Phill Torrence"); for land with no address show the APN. */}
                    {(() => {
                      const norm = (x: string) => (x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
                      const nName = norm(c.contactName);
                      // rendered through formatAddress so even an old doubled
                      // "…, TX 75069, McKinney, TX, 75069" title reads clean (2026-10-19)
                      const t = formatAddress(c.title ?? "");
                      const nTitle = norm(t);
                      const titleIsName = !!nTitle && !!nName && (nTitle === nName || nTitle.includes(nName) || nName.includes(nTitle));
                      const addr = formatAddress(c.address ?? "");
                      const blur = privacy ? "select-none blur-[3px]" : "";
                      // Show ONE address only (Jon 2026-10-16: imported leads showed
                      // both the opp title AND the contact address). If the title is
                      // itself an address, that's the property line; otherwise fall
                      // back to the 📍 contact address. Never both.
                      const titleIsAddress = show.title && !!t && !titleIsName;
                      // Address + phone are the two things reps act on — make them
                      // big and colored so they pop off the card (Jon 2026-10-20).
                      const showedAddr = titleIsAddress || (!titleIsAddress && !!addr);
                      // 🧭 APN under the address on EVERY card that has one (Jon 2026-11-24:
                      // same address repeats — e.g. three "34120 Naples, FL" — so the parcel
                      // number is what tells them apart). Muted under an address; stands in as
                      // the property line when there's no address at all.
                      return (<>
                        {titleIsAddress && <div className={`truncate text-[13px] font-semibold text-brand-navy ${blur}`}>📍 {t}</div>}
                        {!titleIsAddress && addr && <div className={`truncate text-[13px] font-semibold text-brand-navy ${blur}`}>📍 {addr}</div>}
                        {c.apn && <div title="Parcel number (APN) — the unique ID for this property, so same-address leads don't get confused" className={`truncate text-[11px] font-semibold ${showedAddr ? "text-slate-500" : "text-brand-navy"} ${blur}`}>🧭 APN {c.apn}</div>}
                      </>);
                    })()}
                    {c.phone && <div className={`text-[13px] font-bold text-emerald-600 ${privacy ? "select-none blur-[3px]" : ""}`}>📞 {c.phone}</div>}
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {show.money && c.money && <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[9px] font-bold text-emerald-700">{c.money}</span>}
                      {/* 🕒 Age — only once it starts to matter (Jon 2026-11-04 declutter: a
                          lead entered today/yesterday doesn't need a chip). Amber 7-29d, red 30d+. */}
                      {c.createdAt && (() => {
                        const d = Math.floor((Date.now() - new Date(c.createdAt).getTime()) / 86400_000);
                        if (d <= 1) return null;
                        const cls = d >= 30 ? "bg-red-50 text-red-700" : d >= 7 ? "bg-amber-50 text-amber-700" : "bg-emerald-50 text-emerald-700";
                        return <span title={`In the system ${d} days — keep it moving`} className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${cls}`}>🕒 {d}d in system</span>;
                      })()}
                      {/* ✋ Last-touched — show ONLY when it needs attention (Jon 2026-11-04): never
                          touched, or 3+ days stale. A freshly-worked lead shows no chip. */}
                      {(() => {
                        if (!c.lastTouch) return <span title="No note, call, text, email or task has ever been logged on this lead" className="rounded px-1.5 py-0.5 text-[9px] font-bold bg-red-100 text-red-700">⚠️ never touched</span>;
                        const d = Math.floor((Date.now() - new Date(c.lastTouch).getTime()) / 86400_000);
                        if (d < 3) return null;
                        const cls = d >= 7 ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700";
                        return <span title={`Last worked ${d} days ago (note / call / text / email / task)`} className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${cls}`}>✋ touched {d}d ago</span>;
                      })()}
                      {/* 📞 call-twice tracker (Jon 2026-11-17) — stays visible until the 2nd call */}
                      {(callsToday[c.id] ?? 0) === 1 && <span title="Called once today — we call twice before moving on. This card stays pinned at the top until you call again." className="rounded px-1.5 py-0.5 text-[9px] font-extrabold bg-amber-100 text-amber-800 ring-1 ring-amber-300">📞 1st call ✓ · call again</span>}
                      {(callsToday[c.id] ?? 0) >= 2 && <span title={`Called ${callsToday[c.id]}× today — both attempts done, moved to the bottom of the stack.`} className="rounded px-1.5 py-0.5 text-[9px] font-extrabold bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300">✓ called {callsToday[c.id]}× today</span>}
                      {show.badges && c.badges.map((b, i) => (
                        <span key={i} className={`rounded px-1.5 py-0.5 text-[9px] font-bold ${b.startsWith("⏳") || b.startsWith("🔴") ? "bg-red-50 text-red-700" : b.startsWith("⏰") ? "bg-amber-50 text-amber-700" : "bg-slate-50 text-slate-600"}`}>{b}</span>
                      ))}
                      {/* Tags, minus import-source noise every GHL lead carries (Jon 2026-11-04). */}
                      {show.tags && c.tags.filter((t) => !/^(ghl-?import|imported?|import)$/i.test(t.trim())).slice(0, 3).map((t) => (
                        <span key={t} className="rounded bg-indigo-50 px-1.5 py-0.5 text-[9px] font-semibold text-indigo-600">#{t}</span>
                      ))}
                    </div>
                    {show.rep && c.assignedTo && <div className="mt-1 text-[9px] font-semibold text-slate-400">👤 {c.assignedTo}</div>}
                    {/* GHL-style quick actions — popovers, zero page hops */}
                    <div className="relative mt-1.5 flex flex-wrap items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      {canCall && c.phone && (
                        // 📞 Call — BRIGHT green so it's the most visible action (Jon 2026-11-03).
                        <button
                          type="button"
                          title={`Call ${c.contactName} from the browser (Telnyx)`}
                          onClick={() => window.dispatchEvent(new CustomEvent("fo-call", { detail: { phone: c.phone, name: c.contactName, oppId: c.id, contactId: c.contactId } }))}
                          className="grid h-7 w-7 place-items-center rounded-md bg-emerald-500 text-[12px] text-white shadow-sm ring-1 ring-emerald-600 hover:bg-emerald-600"
                        >📞</button>
                      )}
                      {canSms && c.phone && (
                        // 💬 Text — solid iMessage blue so it reads clearly (Jon 2026-11-03).
                        <button type="button" title={c.smsUnread ? `${c.smsUnread} unread text${c.smsUnread > 1 ? "s" : ""} — open the thread` : "Text via our Telnyx number"} onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "sms" } }))} className="relative grid h-7 w-7 place-items-center rounded-md bg-[#007AFF] text-[12px] text-white shadow-sm ring-1 ring-[#007AFF] hover:bg-[#0069d9]">💬
                          {!!c.smsUnread && <span className="absolute -right-1.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-500 px-0.5 text-[8px] font-extrabold text-white">{c.smsUnread}</span>}
                        </button>
                      )}
                      {/* task = GREEN · appointment = RED · follow-up = BLUE — matched to the legend so
                          people associate the color with the action (Jon 2026-11-03). */}
                      <button type="button" title="✅ Task — a to-do on this lead (e.g. send comps). Not a meeting." onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "tasks" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-emerald-100 text-[12px] text-emerald-700 ring-1 ring-emerald-300 hover:bg-emerald-200">✅</button>
                      <button type="button" title="📅 Appointment — a scheduled meeting/call at a set date & time." onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "appts" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-red-100 text-[12px] text-red-700 ring-1 ring-red-300 hover:bg-red-200">📅</button>
                      <button type="button" title="🔔 Follow-up — set a date to reach back out to this lead (turns the card blue when due)." onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "opp" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-blue-100 text-[12px] text-blue-700 ring-1 ring-blue-300 hover:bg-blue-200">🔔</button>
                      <button type="button" title="Add a tag" onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "opp" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-slate-50 text-[12px] ring-1 ring-slate-200 hover:bg-slate-100">🏷</button>
                      
                      {c.email && <button type="button" title={`Email ${c.contactName} (${c.email})`} onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "email" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-amber-50 text-[12px] ring-1 ring-amber-200 hover:bg-amber-100">✉️</button>}
                      <button type="button" title="Add a note (opens the full note editor)" onClick={() => window.dispatchEvent(new CustomEvent("fo-quickview", { detail: { id: c.id, tab: "notes" } }))} className="grid h-7 w-7 place-items-center rounded-md bg-violet-50 text-[12px] ring-1 ring-violet-200 hover:bg-violet-100">📝</button>
                      {quick?.id === c.id && (
                        <span className="absolute left-0 top-9 z-30 flex w-60 flex-col gap-1.5 rounded-xl bg-white p-2.5 shadow-xl ring-1 ring-slate-200">
                          {quick.kind === "task" && (<>
                            <input autoFocus value={qa.title} onChange={(e) => setQa({ ...qa, title: e.target.value })} onKeyDown={(e) => e.key === "Enter" && submitQuick()} placeholder="Task…" className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                            <div className="flex gap-1.5">
                              <input type="date" value={qa.due} onChange={(e) => setQa({ ...qa, due: e.target.value })} className="flex-1 rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                              <input type="time" value={qa.dueTime} onChange={(e) => setQa({ ...qa, dueTime: e.target.value })} title="Time (optional) — drives the reminder" className="w-24 rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                            </div>
                            {reps.length > 0 && <select value={qa.assignee} onChange={(e) => setQa({ ...qa, assignee: e.target.value })} className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"><option value="">Assign to… (me)</option>{reps.map((r) => <option key={r} value={r}>{r.split(" ")[0]}</option>)}</select>}
                          </>)}
                          {quick.kind === "appt" && (<>
                            <input autoFocus value={qa.title} onChange={(e) => setQa({ ...qa, title: e.target.value })} placeholder="Appointment…" className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                            <input type="datetime-local" value={qa.when} onChange={(e) => setQa({ ...qa, when: e.target.value })} className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                            {reps.length > 0 && <select value={qa.assignee} onChange={(e) => setQa({ ...qa, assignee: e.target.value })} className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs"><option value="">Assign to… (me)</option>{reps.map((r) => <option key={r} value={r}>{r.split(" ")[0]}</option>)}</select>}
                          </>)}
                          {quick.kind === "note" && (
                            <textarea autoFocus value={qa.note} onChange={(e) => setQa({ ...qa, note: e.target.value })} rows={3} placeholder="Note… (saves to the timeline)" className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                          )}
                          {quick.kind === "tag" && (
                            <input autoFocus value={qa.tag} onChange={(e) => setQa({ ...qa, tag: e.target.value })} onKeyDown={(e) => e.key === "Enter" && submitQuick()} placeholder="Tag… (Enter)" className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                          )}
                          {quick.kind === "sms" && (
                            <textarea autoFocus value={qa.sms} onChange={(e) => setQa({ ...qa, sms: e.target.value })} rows={3} placeholder={`Text ${c.contactName.split(" ")[0]} from our Telnyx line…`} className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs" />
                          )}
                          <span className="flex gap-1.5">
                            <button type="button" onClick={submitQuick} className="flex-1 rounded-lg bg-slate-900 px-2 py-1.5 text-xs font-bold text-white hover:bg-slate-700">{quick.kind === "sms" ? "Send SMS" : "Add"}</button>
                            <button type="button" onClick={() => setQuick(null)} className="rounded-lg bg-slate-100 px-2 py-1.5 text-xs font-bold text-slate-500">✕</button>
                          </span>
                        </span>
                      )}
                    </div>
                    {/* 📅 bottom-right due dates (Jon 2026-10-20): next task (green), then next
                        appointment (red). The "Entered" date was dropped — the 🕒 age chip above
                        already says how old the lead is (Jon 2026-11-04 declutter). */}
                    {(c.nextTask || c.nextAppt || c.nextFollowUp) && (
                      <div className="mt-1.5 flex flex-col items-end gap-1">
                        {c.nextTask && <span title="Next task due" className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 ring-1 ring-emerald-100">✅ Task {new Date(`${c.nextTask}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" })}</span>}
                        {c.nextAppt && <span title="Next appointment" className="rounded bg-red-50 px-1.5 py-0.5 text-[10px] font-bold text-red-700 ring-1 ring-red-100">📅 Appt {new Date(c.nextAppt).toLocaleDateString([], { month: "short", day: "numeric" })} · {new Date(c.nextAppt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>}
                        {c.nextFollowUp && (() => {
                          // One follow-up chip for the whole card: blue when upcoming, amber when due
                          // today, red + "Nd overdue" when past (Jon 2026-11-10 — replaced the duplicate
                          // top badge). This is the single "when do we next reach out" signal.
                          const fu = new Date(`${c.nextFollowUp}T00:00:00`);
                          const t0 = new Date(); t0.setHours(0, 0, 0, 0);
                          const late = Math.round((t0.getTime() - fu.getTime()) / 86400000);
                          const cls = late > 0 ? "bg-red-50 text-red-700 ring-red-200" : late === 0 ? "bg-amber-50 text-amber-700 ring-amber-200" : "bg-blue-50 text-blue-700 ring-blue-100";
                          const label = late > 0 ? `${late}d overdue` : late === 0 ? "due today" : fu.toLocaleDateString([], { month: "short", day: "numeric" });
                          return <span title={`Scheduled follow-up: ${c.nextFollowUp}`} className={`rounded px-1.5 py-0.5 text-[10px] font-bold ring-1 ${cls}`}>🔔 Follow-up {label}</span>;
                        })()}
                      </div>
                    )}
                  </div>
                ))}
                {colCards.length === 0 && <div className="rounded-xl border border-dashed border-slate-200 px-2 py-3 text-center text-[10px] text-slate-300">empty</div>}
                {/* 🚀 render cap — expand this column in place (keeps big pipelines fast) */}
                {colCards.length > shownCards.length && (
                  <button onClick={() => setExpandedCols((p) => new Set(p).add(col.key))} className="block w-full rounded-xl bg-white/70 px-2 py-2 text-center text-[10px] font-bold text-indigo-600 ring-1 ring-slate-200 hover:bg-white">
                    ▾ Show {(colCards.length - shownCards.length).toLocaleString()} more in this column
                  </button>
                )}
                {(counts[col.key] ?? 0) > colCards.length && (
                  <a href={`${listHref}&stage=${col.key}`} className="block rounded-xl bg-white/70 px-2 py-2 text-center text-[10px] font-bold text-slate-500 ring-1 ring-slate-200 hover:bg-white">
                    + {((counts[col.key] ?? 0) - colCards.length).toLocaleString()} more — open in List
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {selecting && (
        // 📌 Fixed, always-fully-visible bulk bar (Jon 2026-10-13: the old sticky
        // bar was cut off at the screen bottom so the action controls were
        // unreachable). Two rows so nothing clips; selects open upward near the
        // viewport bottom.
        <div className="fixed inset-x-0 bottom-4 z-[70] flex justify-center px-4">
          <div className="w-full max-w-4xl rounded-2xl bg-slate-900 px-4 py-3 text-xs text-white shadow-2xl ring-1 ring-white/10">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-extrabold">{stageScope ? <span className="rounded-full bg-indigo-500/30 px-2 py-0.5 text-indigo-200">whole stage · {stageScope.count.toLocaleString()} leads</span> : `${selected.size} selected`}</span>
              {!stageScope && <button onClick={() => { setStageScope(null); setSelected(new Set(cards.map((c) => c.id))); }} className="rounded bg-white/10 px-2 py-1 font-bold hover:bg-white/20">Select all visible</button>}
              <button onClick={() => { setSelecting(false); setSelected(new Set()); setStageScope(null); }} className="ml-auto rounded bg-white/10 px-2 py-1 font-bold hover:bg-white/20">✕ Cancel</button>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-white/10 pt-2">
              <span className="text-[10px] font-bold uppercase tracking-wide text-slate-400">Do this:</span>
              <select value={bulk.op} onChange={(e) => setBulk({ op: e.target.value, val: "", val2: "" })} className="rounded-lg bg-white px-2 py-1.5 text-xs font-bold text-slate-800">
                <option value="stage">→ Move to stage</option>
                <option value="pipeline">📂 Move to pipeline</option>
                <option value="assign">👤 Change owner</option>
                <option value="leadsource">📍 Set lead source</option>
                <option value="follower">👥 Add follower</option>
                <option value="kind">🏕 Set type (House / Land)</option>
                <option value="detectkind">🔎 Auto-detect type (House/Land) — free</option>
                <option value="sequence">📨 Start automation sequence</option>
                <option value="tag">🏷 Add tag</option>
                <option value="untag">🏷 Remove tag</option>
                <option value="delete">🗑 Delete (archive)</option>
              </select>
              {bulk.op === "kind" && (
                <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                  <option value="">pick a type…</option>
                  <option value="land">🏕 Land</option>
                  <option value="home">🏠 House</option>
                </select>
              )}
              {bulk.op === "sequence" && (() => {
                // When a WHOLE stage is selected, only that stage's own automation shows — so you can't
                // accidentally fire the wrong (irreversible) sequence (Jon 2026-11-10).
                const restrict = stageScope ? stageSeqMap[stageScope.stage] : null;
                const opts = restrict ? seqOpts.filter((s) => s.key === restrict) : (stageScope ? [] : seqOpts);
                return (
                  <>
                    <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800" title="Pick the automation. When a whole stage is selected, only that stage's automation is offered. ⚡ auto-sends · ✋ drops a task">
                      <option value="">{stageScope ? "this stage's automation…" : "pick an automation…"}</option>
                      {opts.map((s) => <option key={s.key} value={s.key}>{s.autoSend ? "⚡ " : "✋ "}{s.name}</option>)}
                    </select>
                    {stageScope && !restrict && <span className="rounded bg-amber-500/20 px-2 py-1 text-[11px] font-bold text-amber-200">No automation is set for this stage — nothing to start here.</span>}
                  </>
                );
              })()}
              {bulk.op === "stage" && (
                <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                  <option value="">pick a stage…</option>
                  {columns.map((cc) => <option key={cc.key} value={cc.key}>{cc.label}</option>)}
                </select>
              )}
              {bulk.op === "pipeline" && (<>
                <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value, val2: "" })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                  <option value="">pick a pipeline…</option>
                  {Object.keys(pipelineGroups).length ? (<>
                    <optgroup label="📞 Acquisitions">
                      {pipelineNames.filter((pn) => pipelineGroups[pn] !== "dispositions").map((pn) => <option key={pn} value={pn}>{pn}</option>)}
                    </optgroup>
                    <optgroup label="🎯 Dispositions">
                      {pipelineNames.filter((pn) => pipelineGroups[pn] === "dispositions").map((pn) => <option key={pn} value={pn}>{pn}</option>)}
                    </optgroup>
                  </>) : pipelineNames.map((pn) => <option key={pn} value={pn}>{pn}</option>)}
                </select>
                {/* and WHICH stage in that pipeline (Jon 2026-10-13); blank = first stage */}
                {bulk.val && (pipelineStages[bulk.val]?.length ?? 0) > 0 && (
                  <select value={bulk.val2} onChange={(e) => setBulk({ ...bulk, val2: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                    <option value="">→ first stage</option>
                    {(pipelineStages[bulk.val] ?? []).map((st) => <option key={st.key} value={st.key}>{st.label}</option>)}
                  </select>
                )}
              </>)}
              {(bulk.op === "assign" || bulk.op === "follower") && (
                <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                  <option value="">pick a person…</option>
                  {reps.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              )}
              {bulk.op === "leadsource" && (
                <select value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800">
                  <option value="">pick a lead source…</option>
                  {LEAD_SOURCES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </select>
              )}
              {(bulk.op === "tag" || bulk.op === "untag") && <input value={bulk.val} onChange={(e) => setBulk({ ...bulk, val: e.target.value })} placeholder="type a tag…" className="rounded-lg bg-white px-2 py-1.5 text-xs text-slate-800" />}
              {bulk.op === "delete" && <span className="text-[11px] font-bold text-red-300">archives the leads (recoverable)</span>}
              <button onClick={runBulk} disabled={pending || (!stageScope && !selected.size) || (bulk.op !== "delete" && !bulk.val)} className={`ml-auto rounded-lg px-4 py-1.5 font-extrabold text-white disabled:opacity-40 ${bulk.op === "delete" ? "bg-red-500 hover:bg-red-600" : "bg-emerald-500 hover:bg-emerald-600"}`}>{pending ? "Applying…" : `Apply to ${stageScope ? stageScope.count.toLocaleString() : selected.size}`}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
