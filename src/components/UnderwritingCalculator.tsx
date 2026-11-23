"use client";

import { useState, useEffect, useRef, createContext, useContext } from "react";
import { saveUnderwrite, pullCompsAction } from "@/app/actions";

// Ordered LAND-first for the land pivot, then the home strategies. `group` drives
// the grouped tab bar so the sheet leads with what the team uses most now.
const TABS = [
  { key: "cash_land", group: "Land", label: "Cash (Land)", emoji: "🌵", blurb: "Land offer #1 — CASH. Sales in the area → comp the sold parcels and offer ~33%, all-in. Nothing sold nearby → go BLIND: ~⅓ of the EMV / county assessed value. Lowest cap always wins." },
  { key: "developer", group: "Land", label: "Developer", emoji: "🏗️", blurb: "Land offer #2 — DEVELOPER. Know the builder's buy box → lock it up at box − our fee − closing (John's infill). No box → comp what developers PAID for lots (Lux): $/acre × the lot − a $100–150k spread." },
  { key: "novation_land", group: "Land", label: "Novation", emoji: "🌱", blurb: "Land offer #3 — NOVATION. List the parcel at EMV backed by what has SOLD in the area, cover the seller's closing + commission. 3–6 months minimum on market; no sold comps = a blind listing (flagged)." },
  { key: "note_land", group: "Land", label: "Seller Finance", emoji: "💵", blurb: "Land exit — sell the parcel on TERMS: price, down, rate, term → the buyer's monthly and everything you collect. Standard amortization (interest on the remaining balance); scratchpad only, nothing saved." },
  { key: "assignment", group: "Homes", label: "Cash (Homes)", emoji: "🏠", blurb: "Cash offer on a house. MAO = (ARV × market %) − repairs − your fee. The market % already covers the flipper's carry + profit. Anchor opens below MAO." },
  { key: "novation", group: "Homes", label: "Novation", emoji: "📋", blurb: "House novation — list it at similar-condition value, cover the seller's closing + commission. Land novations live in the LAND row." },
  { key: "creative", group: "Homes", label: "Creative", emoji: "🔑", blurb: "Seller-finance or Subject-to. We assign the terms to an end buyer and collect an assignment fee." },
  { key: "listing", group: "Homes", label: "Listing", emoji: "🏷️", blurb: "Traditional listing with our agent. We collect a referral / marketing fee." },
  { key: "flip", group: "Homes", label: "Flip / Wholetail", emoji: "🔨", blurb: "Full buyer's-lens analysis: Max Offer = ARV + purchase credit − min profit − (property costs + money costs)." },
  { key: "rental", group: "Homes", label: "Buy & Hold / Wrap", emoji: "🏘️", blurb: "Landlord / BRRRR buyer's lens: cap rate, the 1% rule, the max offer at their target cap — AND the wrap check: the max monthly terms we can lock up and still assign to a cash-flowing end buyer." },
] as const;

// Pre-send sanity checks per exit — ADVISORY ONLY (per Jon: recommend, never block
// the export). Unchecked items just flag what hasn't been verified yet.
const KILL_CHECKS: Record<string, string[]> = {
  assignment: ["Not listed on the MLS (no agent already involved)", "3 SOLD comps verified — not asking prices", "Seller gave an actual number", "Repairs from sqft × condition (walked or photos)"],
  cash_land: ["Not listed on the MLS", "3 SOLD land comps — not asking prices", "Road access verified (legal + physical)", "Flood / wetlands checked (Regrid)", "Back taxes checked"],
  developer: ["$2M+ luxury new builds confirmed nearby", "Not listed on the MLS", "Seller gave a real number", "Comps match style + view (Water Rule)", "Buildable area checked — not just paper lot size"],
  developer_buybox: ["Builder's buy box confirmed (price + lot criteria)", "Lot fits the box (size / zip / utilities)", "Not listed on the MLS", "Seller gave a real number"],
  novation: ["Seller is OK with the retail timeline (3–6 mo)", "Comps support the list price", "Cash MAO doesn't beat the novation payout"],
  flip: ["ARV backed by 3 sold comps", "Rehab walked, bid, or honestly estimated", "Hold time realistic (4–6 months)"],
  rental: ["Rent verified with rental comps — not a guess", "Taxes reflect REASSESSED value (price × rate)", "BRRRR refi check run if the buyer refinances"],
  creative: ["Loan balance + payment verified from a statement", "Seller understands the loan stays in place", "End-buyer cash-flow check run (rent vs payment)"],
  listing: ["Seller expectations set on timeline + price"],
};

// Wholesale (Assignment) vs Novation — quick decision guide (from the team's sheet).
const EXIT_COMPARE: [string, string, string][] = [
  ["Speed of exit", "30–45 days (faster with a deeper discount)", "3–6 months (retail MLS timeline)"],
  ["Buyer type", "Cash buyer or flipper", "Retail buyer using financing (loan + appraisal)"],
  ["Access needed", "Limited — 1–2 walkthroughs", "Full access (photos, showings, appraisal, inspection)"],
  ["Complexity", "Lower — assignment or double close", "Higher — MLS listing, agent coordination, disclosures"],
  ["Ideal property", "Distressed / needs repairs, seller wants a quick sale", "Good or light-cosmetic condition, seller wants top dollar"],
  ["Price to seller", "Lower offer — trade-off for speed & certainty", "Higher net — but seller waits and cooperates with the listing"],
];

// Hard-money lender presets from the team's sheet → [rate%, points%, service fee$]
const LENDERS: Record<string, { rate: string; points: string; svc: string }> = {
  "Kiavi (Novice)": { rate: "9.45", points: "2.5", svc: "1500" },
  "Iron Bridge": { rate: "9", points: "2", svc: "0" },
  "Zinc Financial": { rate: "11.5", points: "1.75", svc: "0" },
};

const MARKET_TIERS: [string, string][] = [
  ["85", "Prime Coastal / Ultra-Desirable — 85%"],
  ["80", "Highly Competitive Urban — 80%"],
  ["75", "Strong Suburban / Metro — 75%"],
  ["70", "Mid-Tier Cities — 70%"],
  ["65", "Rural Markets — 65%"],
  ["60", "Extremely Rural — 60%"],
];
const MARKET_GUIDE: [string, string, string][] = [
  ["Prime Coastal / Ultra-Desirable (85%+)", "Beachfront, water-adjacent or trophy neighborhoods — relentless demand, instant resale, deep developer/cash-buyer pool. Offer aggressively to win; the exit is safe. Push to 88–90% on oceanfront/trophy.", "La Jolla, Del Mar, Coronado, Laguna, Newport Coast"],
  ["Highly Competitive Urban (80%)", "Dense, fast-moving metros with high investor demand and strong retail-buyer interest. Competitive offers needed to win.", "Downtown SD, central LA/OC core"],
  ["Strong Suburban / Metro (75%)", "Established, predictable markets with good resale activity and investor appetite.", "Most SD/OC suburbs"],
  ["Mid-Tier Cities (70%)", "Secondary markets — steady demand but fewer buyers/flippers, so margin matters more.", "Inland secondary cities"],
  ["Rural Markets (65%)", "Limited buyer pool, longer dispo times — more conservative offers required.", "Outlying / small towns"],
  ["Extremely Rural (60% or lower)", "Low velocity, few cash buyers, very limited retail exit — large discount required.", "Remote areas"],
];
// [$/sf, label, what this scope typically covers]
const REHAB_LEVELS: [string, string, string][] = [
  ["", "— pick condition —", ""],
  ["17", "Cleanup (~$17/sf)", "Trash-out, deep clean, paint touch-ups, minor fixes. Essentially rent-ready cosmetic."],
  ["22", "Lipstick (~$22/sf)", "Paint, flooring, light fixtures, landscaping. No kitchen/bath gut."],
  ["30", "Interior (~$30/sf)", "Full interior refresh — kitchen/bath refresh, flooring, paint throughout."],
  ["35", "Full (~$35/sf)", "Kitchen + baths redone, flooring, paint, plus some systems (a typical flip)."],
  ["45", "Full + 2 big items (~$45/sf)", "Full interior plus 2 majors (e.g. roof, HVAC, or windows)."],
  ["55", "Full + 4 big items (~$55/sf)", "Full interior plus ~4 majors. Heavy rehab."],
  ["65", "Full + 6 big items (~$65/sf)", "Full interior plus most systems replaced. Near-gut."],
  ["75", "Full gut (~$75/sf)", "Down to the studs — everything new."],
];
function rehabDesc(sf: string): string {
  return REHAB_LEVELS.find(([val]) => val === sf)?.[2] ?? "";
}

// Big-ticket repair items → [field key, label, typical cost]. Checking one adds
// its cost to the rehab estimate (cost is editable).
const MAJOR: [string, string, number][] = [
  ["hvac", "HVAC", 7000],
  ["water_heater", "Water heater", 1800],
  ["roof", "Roof", 12000],
  ["windows", "Windows", 8000],
  ["foundation", "Foundation", 15000],
];

function num(v: string): number {
  const n = Number((v || "").replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}
const money = (n: number) => (Number.isFinite(n) ? `$${Math.round(n).toLocaleString()}` : "—");
const money2 = (n: number) => (Number.isFinite(n) ? n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
const medianOf = (a: number[]) => { const x = [...a].sort((p, q) => p - q); const m = x.length >> 1; return x.length ? (x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2) : 0; };
// Standard amortized payment; 0% → straight line. (Seller Finance tab.)
const amortPmt = (principal: number, annualRate: number, months: number) => { if (!(principal > 0) || !(months > 0)) return 0; const r = annualRate / 100 / 12; return r === 0 ? principal / months : (principal * r) / (1 - Math.pow(1 + r, -months)); };
type AmRow = { n: number; pay: number; prin: number; interest: number; bal: number };
const amortize = (principal: number, annualRate: number, months: number): AmRow[] => {
  const pay = amortPmt(principal, annualRate, months); const r = annualRate / 100 / 12; let bal = principal; const rows: AmRow[] = [];
  for (let i = 1; i <= months; i++) { const interest = bal * r; let prin = pay - interest; let pp = pay; if (i === months || prin > bal) { prin = bal; pp = prin + interest; } bal = Math.max(0, bal - prin); rows.push({ n: i, pay: pp, prin, interest, bal }); }
  return rows;
};
// The land offer ladder (Jon's structure rules — 33% and 50% belong to the LOWER band).
const LAND_BANDS = [
  { lo: 0, hi: 1 / 3, label: "under 33%", what: "Buy it outright — or JV it", tone: "emerald", why: "Under a third of EMV is a deal we buy with our own cash, or joint-venture on. This is the sweet spot." },
  { lo: 1 / 3, hi: 0.5, label: "33–50%", what: "Most likely a joint venture", tone: "amber", why: "Between 33% and 50% of EMV there's still a spread, but not enough to tie up cash — bring a JV partner to fund it and split the profit." },
  { lo: 0.5, hi: Infinity, label: "over 50%", what: "Double close — if the margin still works", tone: "sky", why: "Over 50% of EMV, don't buy it: get it under contract and double close to an end buyer, as long as the spread after both closings is worth it." },
] as const;
const esc = (s: string) => (s || "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string);

const inputCls = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm tabular-nums focus:outline-none focus:ring-2 focus:ring-slate-200";

// Field/Res live at MODULE scope (not inside the component) so they keep a stable
// identity across renders. Defining them inside the component made React remount
// every input on each keystroke, which stole focus after a single character.
type FieldApi = { v: (k: string) => string; set: (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => void };
const FieldCtx = createContext<FieldApi>({ v: () => "", set: () => () => {} });

function Field({ k, label, prefix, suffix, placeholder, span, req }: { k: string; label: string; prefix?: string; suffix?: string; placeholder?: string; span?: number; req?: "need" | "opt" | "good" }) {
  const { v, set } = useContext(FieldCtx);
  const labelCls = req === "need" ? "text-red-600" : req === "opt" ? "text-amber-600" : req === "good" ? "text-emerald-600" : "text-slate-500";
  const ring = req === "need" ? "border-red-300 focus:ring-red-200" : req === "opt" ? "border-amber-200" : req === "good" ? "border-emerald-300 focus:ring-emerald-200" : "";
  return (
    <label className={span === 2 ? "sm:col-span-2" : span === 3 ? "sm:col-span-3" : ""}>
      <span className={`mb-0.5 block text-[11px] font-semibold ${labelCls}`}>{label}</span>
      <div className="relative">
        {prefix && <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-slate-400">{prefix}</span>}
        <input inputMode={suffix || prefix ? "decimal" : "text"} value={v(k)} onChange={set(k)} placeholder={placeholder} className={`${inputCls} ${ring} ${prefix ? "pl-6" : ""} ${suffix ? "pr-8" : ""}`} />
        {suffix && <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-sm text-slate-400">{suffix}</span>}
      </div>
    </label>
  );
}

function Res({ label, value, tone = "navy", big }: { label: string; value: string; tone?: "navy" | "good" | "warn" | "bad" | "muted"; big?: boolean }) {
  const cls = tone === "good" ? "text-emerald-600" : tone === "warn" ? "text-amber-500" : tone === "bad" ? "text-red-600" : tone === "muted" ? "text-slate-500" : "text-brand-navy";
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5">
      <span className="text-sm text-slate-600">{label}</span>
      <span className={`font-extrabold tabular-nums ${big ? "text-2xl" : "text-base"} ${cls}`}>{value}</span>
    </div>
  );
}

// 3-rung offer ladder (course-style 95/85/65% of max) — gives the rep an opening,
// a target, and a floor instead of a single number.
// "Show me the math" receipt — the dummy-proof view. Numbered plain-English steps
// with the rep's ACTUAL numbers filled in, ending in one big unmissable total.
// No formulas to interpret: read top to bottom like a grocery receipt.
function MathReceipt({ title, rows, totalLabel, total, coach }: {
  title: string;
  rows: { text: string; amount: string; minus?: boolean }[];
  totalLabel: string;
  total: string;
  coach?: string;
}) {
  return (
    <div className="mb-3 rounded-xl bg-white p-3 ring-2 ring-brand-navy/20 sm:col-span-2">
      <div className="mb-2 text-[11px] font-extrabold uppercase tracking-wide text-brand-navy">🧾 {title} — step by step</div>
      <ol className="space-y-1">
        {rows.map((r, i) => (
          <li key={i} className="flex items-center gap-2 text-[13px]">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-slate-100 text-[10px] font-bold text-slate-500">{i + 1}</span>
            <span className="flex-1 text-slate-600">{r.text}</span>
            <span className={`shrink-0 font-bold tabular-nums ${r.minus ? "text-red-500" : "text-slate-800"}`}>{r.minus ? "− " : ""}{r.amount}</span>
          </li>
        ))}
      </ol>
      <div className="mt-2 flex items-center justify-between border-t-2 border-dashed border-slate-200 pt-2">
        <span className="text-sm font-extrabold text-brand-navy">= {totalLabel}</span>
        <span className="text-xl font-extrabold tabular-nums text-brand-navy">{total}</span>
      </div>
      {coach && <p className="mt-1.5 rounded-lg bg-emerald-50 px-2.5 py-1.5 text-[12px] font-medium text-emerald-800">💡 {coach}</p>}
    </div>
  );
}

function OfferLadder({ rungs }: { rungs: { label: string; v: number }[] }) {
  if (!rungs.length) return null;
  return (
    <div className="mt-2 rounded-lg bg-slate-50 p-2 ring-1 ring-slate-200">
      <div className="mb-1 text-[10px] font-bold uppercase tracking-wide text-slate-400">📊 Offer ladder — open low, work up</div>
      <div className="grid grid-cols-3 gap-1.5">
        {rungs.map((r) => (
          <div key={r.label} className="rounded bg-white px-2 py-1 text-center ring-1 ring-slate-200">
            <div className="text-[10px] text-slate-400">{r.label}</div>
            <div className="text-sm font-bold text-brand-navy tabular-nums">{money(r.v)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Minimum fee we plan for, tiered by ARV — bigger deals carry a bigger spread, so we
// shouldn't leave money on the table on a $700k house by defaulting to a $15k fee.
const FEE_TIERS: [number, number][] = [
  [200000, 10000],   // under $200k → $10k
  [350000, 15000],   // $200k–350k → $15k
  [500000, 20000],   // $350k–500k → $20k
  [750000, 25000],   // $500k–750k → $25k
  [1000000, 30000],  // $750k–1M → $30k
];
function feeForArv(arv: number): number {
  if (arv <= 0) return 0;
  for (const [cap, fee] of FEE_TIERS) if (arv < cap) return fee;
  return 40000; // $1M+ → $40k
}
// Display ladder for the on-screen reference table (matches feeForArv).
const FEE_TIER_ROWS: [string, number][] = [
  ["Under $200k", 10000],
  ["$200k–350k", 15000],
  ["$350k–500k", 20000],
  ["$500k–750k", 25000],
  ["$750k–1M", 30000],
  ["$1M+", 40000],
];
function tierLabel(arv: number): string {
  if (arv <= 0) return "";
  if (arv < 200000) return "under $200k";
  if (arv < 350000) return "$200k–350k";
  if (arv < 500000) return "$350k–500k";
  if (arv < 750000) return "$500k–750k";
  if (arv < 1000000) return "$750k–1M";
  return "$1M+";
}

// A plain manual calculator pinned to the right of the sheet, on every tab — for quick side
// math while comping. Self-contained; does not touch the underwriting fields.
function SideCalc() {
  const [open, setOpen] = useState(true);
  const [cur, setCur] = useState("0");
  const [acc, setAcc] = useState<number | null>(null);
  const [op, setOp] = useState<string | null>(null);
  const [fresh, setFresh] = useState(true);   // next digit starts a new number
  const [hist, setHist] = useState("");

  // Draggable: remember where the user drops it (persisted per device).
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);
  useEffect(() => {
    try {
      const s = localStorage.getItem("uwCalcPos");
      if (s) { setPos(JSON.parse(s)); return; }
    } catch {}
    setPos({ x: Math.max(8, window.innerWidth - 236), y: 88 }); // default: top-right
  }, []);
  useEffect(() => { if (pos) { try { localStorage.setItem("uwCalcPos", JSON.stringify(pos)); } catch {} } }, [pos]);
  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    const panel = e.currentTarget.parentElement as HTMLElement;
    const r = panel.getBoundingClientRect();
    dragRef.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    const x = Math.min(Math.max(0, e.clientX - dragRef.current.dx), window.innerWidth - 44);
    const y = Math.min(Math.max(0, e.clientY - dragRef.current.dy), window.innerHeight - 44);
    setPos({ x, y });
  };
  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>) => { dragRef.current = null; e.currentTarget.releasePointerCapture?.(e.pointerId); };

  const fmt = (n: number) => (!isFinite(n) ? "Error" : String(Math.round(n * 1e10) / 1e10));
  const apply = (a: number, o: string, b: number) => (o === "+" ? a + b : o === "−" ? a - b : o === "×" ? a * b : o === "÷" ? a / b : b);
  const digit = (d: string) => { setCur((c) => (fresh || c === "0" ? d : c.length < 14 ? c + d : c)); setFresh(false); };
  const dot = () => { setCur((c) => (fresh ? "0." : c.includes(".") ? c : c + ".")); setFresh(false); };
  const clearAll = () => { setCur("0"); setAcc(null); setOp(null); setFresh(true); setHist(""); };
  const back = () => setCur((c) => (fresh ? c : c.length <= 1 || (c.length === 2 && c.startsWith("-")) ? "0" : c.slice(0, -1)));
  const pct = () => { setCur((c) => fmt(Number(c) / 100)); setFresh(true); };
  const neg = () => setCur((c) => (c === "0" ? c : c.startsWith("-") ? c.slice(1) : "-" + c));
  const chooseOp = (o: string) => {
    const b = Number(cur);
    if (op != null && acc != null && !fresh) { const r = apply(acc, op, b); setAcc(r); setCur(fmt(r)); }
    else setAcc(b);
    setHist(`${fmt(op != null && acc != null && !fresh ? apply(acc, op, b) : b)} ${o}`);
    setOp(o); setFresh(true);
  };
  const equals = () => {
    if (op == null || acc == null) return;
    const b = Number(cur), r = apply(acc, op, b);
    setHist(`${fmt(acc)} ${op} ${fmt(b)} =`);
    setCur(fmt(r)); setAcc(null); setOp(null); setFresh(true);
  };

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} title="Open calculator"
        className="fixed bottom-5 right-24 z-40 grid h-12 w-12 place-items-center rounded-full bg-brand-navy text-xl text-white shadow-lg ring-2 ring-white hover:bg-brand-navy-700">🧮</button>
    );
  }

  const Key = ({ label, onClick, cls = "" }: { label: string; onClick: () => void; cls?: string }) => (
    <button type="button" onClick={onClick} className={`h-11 rounded-lg text-sm font-bold transition active:scale-95 ${cls || "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>{label}</button>
  );

  return (
    <div className="fixed z-40 w-52 touch-none rounded-2xl bg-white p-3 shadow-xl ring-1 ring-slate-200 sm:w-56"
      style={pos ? { left: pos.x, top: pos.y } : { right: 12, top: 88 }}>
      <div onPointerDown={onDragStart} onPointerMove={onDragMove} onPointerUp={onDragEnd}
        className="mb-1 flex cursor-move items-center justify-between rounded-lg px-1 py-0.5 hover:bg-slate-50 active:cursor-grabbing"
        title="Drag to move">
        <span className="select-none text-[11px] font-bold uppercase tracking-wide text-slate-400">⠿ 🧮 Calculator</span>
        <button type="button" onPointerDown={(e) => e.stopPropagation()} onClick={() => setOpen(false)} title="Minimize — reopen with the 🧮 button bottom-right" className="rounded px-1.5 text-sm text-slate-400 hover:bg-slate-100 hover:text-slate-600">—</button>
      </div>
      <div className="mb-2 rounded-lg bg-slate-900 px-3 py-2 text-right">
        <div className="h-3 truncate text-[10px] text-slate-400">{hist}</div>
        <div className="truncate font-mono text-2xl font-bold text-white">{cur}</div>
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        <Key label="C" onClick={clearAll} cls="bg-red-100 text-red-700 hover:bg-red-200" />
        <Key label="⌫" onClick={back} cls="bg-slate-200 text-slate-700 hover:bg-slate-300" />
        <Key label="%" onClick={pct} cls="bg-slate-200 text-slate-700 hover:bg-slate-300" />
        <Key label="÷" onClick={() => chooseOp("÷")} cls="bg-brand-navy/10 text-brand-navy hover:bg-brand-navy/20" />
        <Key label="7" onClick={() => digit("7")} />
        <Key label="8" onClick={() => digit("8")} />
        <Key label="9" onClick={() => digit("9")} />
        <Key label="×" onClick={() => chooseOp("×")} cls="bg-brand-navy/10 text-brand-navy hover:bg-brand-navy/20" />
        <Key label="4" onClick={() => digit("4")} />
        <Key label="5" onClick={() => digit("5")} />
        <Key label="6" onClick={() => digit("6")} />
        <Key label="−" onClick={() => chooseOp("−")} cls="bg-brand-navy/10 text-brand-navy hover:bg-brand-navy/20" />
        <Key label="1" onClick={() => digit("1")} />
        <Key label="2" onClick={() => digit("2")} />
        <Key label="3" onClick={() => digit("3")} />
        <Key label="+" onClick={() => chooseOp("+")} cls="bg-brand-navy/10 text-brand-navy hover:bg-brand-navy/20" />
        <Key label="±" onClick={neg} />
        <Key label="0" onClick={() => digit("0")} />
        <Key label="." onClick={dot} />
        <Key label="=" onClick={equals} cls="bg-brand-gold text-brand-navy hover:opacity-90" />
      </div>
    </div>
  );
}

// Little acre ⇄ sq ft reference (kept from the old Land Tools — Jon). Synced pair.
function AcreQuickRef() {
  const [ac, setAc] = useState("1");
  const [sf, setSf] = useState("43560");
  const from = (which: "ac" | "sf") => (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value; const x = num(val);
    if (which === "ac") { setAc(val); setSf(x > 0 ? String(Math.round(x * 43560)) : ""); }
    else { setSf(val); setAc(x > 0 ? String(Math.round((x / 43560) * 10000) / 10000) : ""); }
  };
  const box = "w-28 rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm tabular-nums focus:outline-none";
  return (
    <div className="sm:col-span-2 mt-1 flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 px-3 py-1.5 ring-1 ring-slate-200">
      <span className="text-[10px] font-bold uppercase tracking-wide text-slate-400">📐 Quick ref</span>
      <input inputMode="decimal" value={ac} onChange={from("ac")} className={box} /><span className="text-xs text-slate-400">ac =</span>
      <input inputMode="decimal" value={sf} onChange={from("sf")} className={box} /><span className="text-xs text-slate-400">sq ft · 1 acre = 43,560 sq ft</span>
    </div>
  );
}

export default function UnderwritingCalculator({ defaultCloseCost = 1500, closeCostN = 0, repName = "", canPullComps = false }: { defaultCloseCost?: number; closeCostN?: number; repName?: string; canPullComps?: boolean }) {
  const [tab, setTab] = useState<(typeof TABS)[number]["key"]>("cash_land");
  // clCloseCost starts PRE-FILLED with the average of our ACTUAL logged closings
  // (from the Closing Calculator) — no more "$1,500 example" (Jon 2026-09-25).
  const [f, setF] = useState<Record<string, string>>({ clCloseCost: String(defaultCloseCost) });
  const v = (k: string) => f[k] ?? "";
  const n = (k: string) => num(v(k));
  // ── Comp timer (dispo): every underwrite is timed. It auto-starts the moment she edits any
  // field and only stops when she exports the offer — nobody can skip timing a comp. ──
  const [timerRunning, setTimerRunning] = useState(false);
  const [timerStart, setTimerStart] = useState<number | null>(null);
  const [timerNow, setTimerNow] = useState(0);
  // RentCast pull (dispo-only; hard 50/month cap server-side)
  const [rcBusy, setRcBusy] = useState(false);
  const [rcMsg, setRcMsg] = useState("");
  const [timerFinal, setTimerFinal] = useState<number | null>(null); // frozen seconds after export
  useEffect(() => {
    if (!timerRunning) return;
    const id = setInterval(() => setTimerNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [timerRunning]);
  const startTimer = () => { const t = Date.now(); setTimerStart(t); setTimerNow(t); setTimerFinal(null); setTimerRunning(true); };
  // First edit of a fresh comp auto-starts the clock — nothing to press. Won't re-fire once a
  // comp has been exported/finalized; "Time another" resets it for the next one.
  const autoStartTimer = () => { if (!timerRunning && timerStart == null && timerFinal == null) startTimer(); };
  const stopTimer = () => setTimerRunning((run) => { if (run && timerStart != null) setTimerFinal(Math.max(0, Math.round((Date.now() - timerStart) / 1000))); return false; });
  const resetTimer = () => { setTimerRunning(false); setTimerStart(null); setTimerFinal(null); };
  const timerElapsed = timerRunning && timerStart != null ? Math.max(0, Math.round((timerNow - timerStart) / 1000)) : (timerFinal ?? 0);
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

  const setV = (k: string, val: string) => { setF((p) => ({ ...p, [k]: val })); autoStartTimer(); };
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setV(k, e.target.value);

  // CRM "🧮 Underwrite" links pass ?address= — prefill the subject once,
  // without starting the comp timer (no edit happened yet). They also pass ?opp=
  // so an exported offer links straight back to that lead's card (Jon 2026-10-20:
  // "cash + novation exports should save on the opportunity card").
  const oppIdRef = useRef("");
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const addr = qs.get("address");
      if (addr && !f.subject) setF((p) => (p.subject ? p : { ...p, subject: addr }));
      oppIdRef.current = qs.get("opp") || "";
    } catch { /* no URL access */ }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Additional-cost rows (cash-for-keys, eviction, liens…) — 1 by default, "+ add" for more.
  const [aExtraN, setAExtraN] = useState(1);
  const [nExtraN, setNExtraN] = useState(1);
  const extraSum = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => n(`${prefix}${i}`)).reduce((s, x) => s + x, 0);
  const extraItems = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ amt: n(`${prefix}${i}`), note: v(`${prefix}Note${i}`) })).filter((x) => x.amt > 0);


  // Major / big-ticket repair items — checked items add their cost to the rehab.
  const majorTotal = MAJOR.reduce((s, [key]) => s + n(`maj_${key}`), 0);

  // ---- Assignment ----
  const marketPct = v("marketPct") || "75"; // default to SD/OC (75%), our home market — not the more conservative 70%
  const arv = n("arv");
  // 🏡 ADU potential (Jon 2026-10-24): if the lot can add an ADU, it raises the ARV
  // by the ADU's added value and adds its build cost — so we can offer more. Net gain
  // to the max offer = added value × market% − build cost.
  const aduOn = v("aduOn") === "1";
  const aduAdd = aduOn ? n("aduAdd") : 0;    // value an ADU adds to the ARV
  const aduBuild = aduOn ? n("aduCost") : 0; // cost to build the ADU
  const arvEff = arv + aduAdd;               // ARV used for the house offer, ADU included
  const suggestedFee = feeForArv(arv); // tiered minimum we plan for, by ARV
  const aFee = f.aFee != null && f.aFee !== "" ? n("aFee") : suggestedFee;
  const sqft = n("sqft"), rehabSf = num(v("rehabSf"));
  const repairsCalc = sqft * rehabSf;
  // Repairs = sqft × $/sf + checked major systems. (Per Jon: no manual override
  // and no contingency knob — one clear path so anyone gets the same number.)
  const repairs = repairsCalc + majorTotal;
  // The market tier % ALREADY builds in the flipper's profit AND their carry / money
  // costs — so we don't make the team estimate the flipper's holding (they rarely know
  // it). We only subtract KNOWN, deal-specific costs: HOA/special dues + extras
  // (cash-for-keys, eviction, liens). Detailed money-cost math lives on the Flip tab.
  const aHoa = n("aHoa");
  const aExtra = extraSum("aExtra", aExtraN);
  const flipperTarget = arvEff * (num(marketPct) / 100);
  const aduUplift = aduOn ? Math.round(aduAdd * (num(marketPct) / 100) - aduBuild) : 0; // net lift to the max offer
  const cashMao = flipperTarget - repairs - aHoa - aExtra - aFee - aduBuild;
  const aAnchorPct = "10"; // standard anchor — fixed, no input (Jon 2026-09-25)
  const aAnchor = cashMao * (1 - num(aAnchorPct) / 100);

  // ---- Cash (Land) ---- Hunter's offer rule: ALL caps must pass — the LOWEST wins.
  //  ① ~33% of the average sold land value, ALL-IN (so minus our ~$1.5k closing)
  //  ② ≤ county assessed value   ③ ≤ cheapest active listing  (both optional inputs —
  //  they only bind when entered, but the course says always check them.)
  // Two situations (Jon's 3-offer land model): SALES IN THE AREA → comp-based
  // (avg of sold land × ~33%). NO sales nearby → BLIND: ~33% of EMV/assessed,
  // since there's nothing to comp. Same cap machinery either way — lowest wins.
  const clMode = v("clMode") === "blind" ? "blind" : "comps";
  const clComps = [n("clC1"), n("clC2"), n("clC3")].filter((x) => x > 0);
  const clLandAvg = clComps.length ? Math.round(clComps.reduce((s, x) => s + x, 0) / clComps.length) : 0;
  // ── $/acre comps (integrated from the standalone Land Calculators, Jon 9/24):
  // when comp ACRES are entered, value the course way — adjusted $/acre median ×
  // subject acres = EMV, with conservative/likely/aggressive bands. Without
  // acres it falls back to the straight average of sold totals above.
  const clSubjAcres = (() => { const sLot = v("clLot"); const m = sLot.match(/([\d.,]+)/); if (!m) return 0; const x = num(m[1].replace(/,/g, "")); if (!(x > 0)) return 0; return /s\s*\.?\s*f|sq/i.test(sLot) || x > 2000 ? x / 43560 : x; })();
  const clCompRows = [1, 2, 3].map((i) => { const price = n(`clC${i}`); const ac = n(`clC${i}A`); let adj = num(v(`clC${i}J`)); if (!Number.isFinite(adj)) adj = 0; adj = Math.max(-90, Math.min(200, adj)); return { i, price, ac, adj, adjPpa: price > 0 && ac > 0 ? (price / ac) * (1 + adj / 100) : 0 }; });
  const clPpas = clCompRows.filter((r) => r.adjPpa > 0).map((r) => r.adjPpa);
  const clMedPpa = medianOf(clPpas);
  const clLoPpa = clPpas.length ? Math.min(...clPpas) : 0;
  const clHiPpa = clPpas.length ? Math.max(...clPpas) : 0;
  const clPerAcre = clMode === "comps" && clSubjAcres > 0 && clPpas.length > 0;
  const clEmvLikely = clPerAcre ? Math.round(clMedPpa * clSubjAcres) : 0;
  const clCompWarn = (() => {
    const used = clCompRows.filter((r) => r.price > 0 && r.ac > 0);
    if (clMode !== "comps" || !used.length) return "";
    if (used.length < 3) return `Add at least 3 comps — one or two sales can be flukes. ${3 - used.length} more to go.`;
    if (clSubjAcres > 0) { const far = used.filter((r) => r.ac > clSubjAcres * 3 || r.ac < clSubjAcres / 3).length; if (far) return `${far} of your comps ${far === 1 ? "is" : "are"} more than 3× bigger or smaller than your parcel — $/acre shifts a lot with size, so weight those lightly.`; }
    return "";
  })();
  const clPct = num(v("clPct") || "33");             // team target: ~33% of land value
  const clCloseCost = n("clCloseCost") || 1500;      // our side of closing (title co) — the "all-in" part
  const clAssessed = n("clAssessed");
  const clEmv = n("clEmv");                          // blind mode: estimated market value (if we have one)
  const clValueBase = clMode === "blind" ? (clEmv || clAssessed) : clPerAcre ? clEmvLikely : clLandAvg;
  const clBaseLabel = clMode === "blind" ? (clEmv > 0 ? "est. market value" : "county assessed value") : clPerAcre ? "EMV (median $/acre × acres)" : "avg of sold land comps";
  const clThird = clValueBase > 0 ? Math.round(clValueBase * (clPct / 100) - clCloseCost) : 0;
  const clCheapest = n("clCheapest");
  const clCaps: { label: string; v: number }[] = [
    ...(clThird > 0 ? [{ label: `${clPct}% of ${clBaseLabel}, all-in`, v: clThird }] : []),
    // In blind mode the assessed value is the BASE when there's no EMV; it's only a
    // separate cap when a different base (EMV or comps) is in play.
    ...(clAssessed > 0 && !(clMode === "blind" && clEmv <= 0) ? [{ label: "county assessed value", v: clAssessed }] : []),
    ...(clCheapest > 0 ? [{ label: "cheapest active listing", v: clCheapest }] : []),
  ];
  const clMao = clCaps.length ? Math.round(Math.min(...clCaps.map((c) => c.v))) : 0;
  const clBind = clCaps.find((c) => Math.round(c.v) === clMao)?.label ?? "";
  const clAnchorPct = "8"; // standard anchor — fixed, no input (Jon 2026-09-25)
  const clAnchor = clMao * (1 - num(clAnchorPct) / 100);
  const clAsk = n("clAsk");
  const clOverAsk = clAsk > 0 && clMao > 0 ? clAsk - clMao : 0;
  // Where the SELLER'S ask lands on the offer ladder → the deal structure.
  const clAskPct = clAsk > 0 && clValueBase > 0 ? clAsk / clValueBase : 0;
  const clBand = clAskPct > 0 ? LAND_BANDS.find((b) => clAskPct > b.lo && clAskPct <= b.hi) ?? null : null;
  // Hunter-style EMV RANGE → OFFER RANGE (Jon 9/24): run the same ⅓-rule + caps
  // at the conservative, likely, and aggressive EMVs, so the rep negotiates a
  // RANGE, not a single point. Caps (assessed / cheapest listing) still clamp.
  const clOfferAt = (emvVal: number) => {
    if (!(emvVal > 0)) return 0;
    const third = Math.round(emvVal * (clPct / 100) - clCloseCost);
    const caps = [third > 0 ? third : Infinity, clAssessed > 0 ? clAssessed : Infinity, clCheapest > 0 ? clCheapest : Infinity];
    const m = Math.min(...caps);
    return Number.isFinite(m) ? Math.max(0, Math.round(m)) : 0;
  };
  const clEmvLo = clPerAcre ? Math.round(clLoPpa * clSubjAcres) : 0;
  const clEmvHi = clPerAcre ? Math.round(clHiPpa * clSubjAcres) : 0;
  const clOfferLo = clPerAcre ? clOfferAt(clEmvLo) : 0;
  const clOfferHi = clPerAcre ? clOfferAt(clEmvHi) : 0;
  const clSaneTone: "good" | "warn" | "bad" = clMao <= 0 ? "bad" : clPct > 45 ? "warn" : "good";
  const clSaneWord = clMao <= 0 ? (clMode === "blind" ? "🚫 enter the assessed value" : "🚫 enter land comps") : clPct > 45 ? `⚠️ ${clPct}% is high for land` : `✅ ${clPct}% of ${clBaseLabel}`;

  // ---- Seller Finance (Land note) — exit pricing on terms; scratchpad only ----
  const sfPrice = n("sfPrice");
  const sfDown = Math.min(n("sfDown"), sfPrice);
  const sfRate = v("sfRate") === "" ? 10 : num(v("sfRate"));
  const sfYears = v("sfYears") === "" ? 5 : num(v("sfYears"));
  const sfMonths = Math.round(sfYears * 12);
  const sfPrincipal = sfPrice - sfDown;
  const sfRows = sfPrincipal > 0 && sfMonths > 0 ? amortize(sfPrincipal, sfRate, sfMonths) : [];
  const sfTotalPaid = sfRows.reduce((a, r) => a + r.pay, 0);
  const sfTotalInt = sfRows.reduce((a, r) => a + r.interest, 0);
  const sfMonthly = sfRows[0]?.pay ?? 0;
  const sfPayoff = (() => { const d = new Date(); d.setMonth(d.getMonth() + sfMonths); return d; })();
  const sfShowAll = v("sfAll") === "1";

  // ---- Double close (Cash tabs) ---- when the seller won't let us assign, we do TWO separate,
  // simultaneous closings (A→B buy, B→C sell) — closing costs are paid twice (escrow usually
  // gives a small simultaneous-close discount). This is our cost, so it eats the fee / MAO.
  // Total = closing costs on BOTH escrows (× the simultaneous-close discount) + the transactional
  // / gap-funding fee to fund the A→B leg for the few minutes we hold title.
  // ONE BUTTON (per Jon): on A→B we cover the SELLER's closing costs; on B→C we
  // cover only OUR seller-side closing — the end buyer pays their own. Seller-side
  // closing ≈ 1.5% per escrow, so total extra cost = 1.5% × (A→B price + B→C price).
  const DBL_PCT = 1.5; // seller-side closing % per escrow (typical; costs are editable per field)
  const dblCost = (on: boolean, buy: number, sell: number) => on ? Math.round((buy + sell) * (DBL_PCT / 100)) : 0;
  // Cash (Homes)
  const aDblOn = v("aDblClose") === "1";
  const aDblBuy = cashMao;                 // A→B: our purchase from the seller
  const aDblSell = cashMao + aFee;         // B→C: our resale to the end buyer
  const aDblCost = dblCost(aDblOn, aDblBuy, aDblSell);
  const aDblMao = Math.max(0, cashMao - aDblCost);
  // Cash (Land)
  const clDblOn = v("clDblClose") === "1";
  const clDblBuy = clMao;
  const clDblSell = clMao;
  const clDblCost = dblCost(clDblOn, clDblBuy, clDblSell);
  const clDblMao = Math.max(0, clMao - clDblCost);

  // ---- Novation ----
  const novCompPrices = [n("nComp1p"), n("nComp2p"), n("nComp3p")].filter((x) => x > 0);
  const suggestedList = novCompPrices.length ? Math.min(...novCompPrices) : 0; // conservative → sells fastest
  const nList = n("nList"), nComm = num(v("nComm") || "5"), nRepairCredit = n("nRepairCredit");
  // Novation is valued on SIMILAR-CONDITION value (or EMV for land), NOT after-repair value,
  // so the fee tier keys off the list price (fallback to ARV if that's all that's entered).
  const novFeeBasis = nList > 0 ? nList : arv;
  const novSuggestedFee = feeForArv(novFeeBasis);
  const nMinFee = f.nMinFee != null && f.nMinFee !== "" ? n("nMinFee") : novSuggestedFee;
  // Expected sale = the FULL list price (Jon 2026-11-23: stop haircutting it — the
  // old 95%-of-list "realism" cut dropped the seller payout too low; the list price
  // is the number we're selling for). We still cover ONLY the seller-side closing
  // (~1.5%); the buyer's closing costs are never our problem.
  const nRealismPct = 100;
  const nExpectedSale = nList;
  const nSellerClosePct = 1.5; // seller-side only — never the buyer's
  const nSellerClose = nExpectedSale * (nSellerClosePct / 100);
  const isNovTab = tab === "novation" || tab === "novation_land";
  const nPropType = tab === "novation_land" ? "land" : "house"; // the tab IS the property type (Jon 2026-09-27)
  // Land listings move slower — 3–6 months minimum (Jon). Default the hold to 5
  // months on land vs 2 on houses so the carry math is honest.
  const nHoldMonths = n("nHoldMonths") || (nPropType === "land" ? 5 : 2);
  const nBlindListing = nPropType === "land" && novCompPrices.length === 0; // nothing sold nearby — listing and hoping
  const nHoaCost = n("nHoa") * nHoldMonths;          // HOA dues while listed
  const nExtra = extraSum("nExtra", nExtraN);        // manual override: cash-for-keys, eviction, etc.
  const nReserve = n("nReserve");                    // reserve: misc out-of-pocket + lender-required repairs
  const nNet = nExpectedSale - nRepairCredit - nExpectedSale * (nComm / 100) - nSellerClose - nHoaCost - nExtra - nReserve;
  const novMao = nNet - nMinFee;
  // Best-case twin (Jon 2026-10-09): the same math if the listing sells at FULL
  // list price instead of the realistic 95% — shown alongside, never replacing.
  const nNetFull = nList - nRepairCredit - nList * (nComm / 100) - nList * (nSellerClosePct / 100) - nHoaCost - nExtra - nReserve;
  const novMaoFull = nNetFull - nMinFee;
  const nAnchorPct = "7"; // standard anchor — fixed, no input (Jon 2026-09-25)
  const novAnchor = novMao * (1 - num(nAnchorPct) / 100);
  const feeAtAnchor = nNet - novAnchor;
  // Sanity check: novation should usually let us offer the seller MORE than cash (no
  // flipper margin / holding baked in). If cash MAO ends up higher, something's off.
  const maoConflict = cashMao > 0 && novMao > 0 && cashMao > novMao;

  // Deal-sanity traffic light — a quick green/yellow/red gut-check on the headline MAO,
  // by how much margin the deal leaves. Thresholds are tunable (say the word to adjust).
  //  Assignment: cash MAO as a share of ARV — the LOWER the better (more spread for us).
  const aSanePct = arv > 0 ? cashMao / arv : 0;
  const aSaneTone: "good" | "warn" | "bad" = cashMao <= 0 || aSanePct > 0.8 ? "bad" : aSanePct > 0.72 ? "warn" : "good";
  const aSaneWord = cashMao <= 0 ? "🚫 no room" : aSanePct > 0.8 ? "🚫 too thin — likely doesn't pencil" : aSanePct > 0.72 ? "⚠️ tight" : "✅ makes sense";
  //  Novation: seller payout as a share of list — lower is better; cash beating it = off.
  const nSanePct = nList > 0 ? novMao / nList : 0;
  const nSaneTone: "good" | "warn" | "bad" = novMao <= 0 || maoConflict || nSanePct > 0.95 ? "bad" : nSanePct > 0.9 ? "warn" : "good";
  const nSaneWord = novMao <= 0 ? "🚫 no room" : maoConflict ? "🚫 cash beats it — do cash instead" : nSanePct > 0.95 ? "🚫 too thin" : nSanePct > 0.9 ? "⚠️ tight" : "✅ makes sense";

  // ---- Developer / Land (Lux Blueprint: land for luxury new builds) ----
  // Value the LOT (dispo price) from land comps, then take a spread — that spread IS our
  // fee. No repairs / ARV%: the developer tears down and builds. MAO = dispo − spread.
  const devLux = (v("devLux") || "1") === "1"; // area has $2M+ luxury new builds? (default yes)
  const devWater = v("devWater") === "1";   // waterfront lot (compare only to waterfront)?
  const devView = v("devView") === "1";     // view lot — hilltop / ocean / city view (compare only to same-view lots)
  // Lot-size → acres converter (1 acre = 43,560 sq ft), used for the subject + every comp.
  const ACRE_SF = 43560;
  const toAcres = (val: number, unit: string) => (unit === "sqft" ? val / ACRE_SF : val);
  const acresLabel = (val: number, unit: string) => !(val > 0) ? "" : unit === "sqft"
    ? `${val.toLocaleString()} sq ft  =  ${(val / ACRE_SF).toFixed(2)} acres`
    : `${val} acres  =  ${Math.round(val * ACRE_SF).toLocaleString()} sq ft`;
  const devSubjAcres = toAcres(n("devLotSize"), v("devLotUnit") || "acres");
  // Comps: for each, what the DEVELOPER paid for the raw lot ÷ that lot's size = $/acre. We use
  // the developer's PURCHASE price (from the lot's sale history), NOT the current/sold price.
  // Stale comps auto-appreciate: a lot bought in 2022 is grown at devGrow %/yr to today
  // (Lux rule ≈ 4–5%/yr) — this was a manual mental step reps forgot; now it's automatic.
  const devGrow = num(v("devGrow") || "4.5") / 100;
  const NOW_YR = new Date().getFullYear();
  const devComp = (i: number) => {
    const price = n(`devC${i}Price`);
    const acres = toAcres(n(`devC${i}Lot`), v(`devC${i}Unit`) || "acres");
    const buyYr = n(`devC${i}BuyYr`);
    const yrs = buyYr >= 2000 && buyYr < NOW_YR ? Math.min(10, NOW_YR - buyYr) : 0;
    const grown = price * Math.pow(1 + devGrow, yrs);
    return { price, acres, yrs, perAcre: acres > 0 && price > 0 ? Math.round(grown / acres) : 0 };
  };
  const devCompRows = [devComp(1), devComp(2), devComp(3)];
  const devPerAcres = devCompRows.map((c) => c.perAcre).filter((x) => x > 0);
  const devAvgPerAcre = devPerAcres.length ? Math.round(devPerAcres.reduce((s, x) => s + x, 0) / devPerAcres.length) : 0;
  // Comp-quality guard (Tyson: "the three methods should land close") — when the high
  // comp is 2× the low, the average is meaningless until an outlier is explained/dropped.
  const devCompsDisagree = devPerAcres.length >= 2 && Math.max(...devPerAcres) > 2 * Math.min(...devPerAcres);
  // Two ways to price a developer deal (Jon's model): BUY BOX (John's infill —
  // we KNOW what the builder pays: offer = box − our fee − closing) or COMPS
  // (Lux — value the lot from developer purchases, then take the spread).
  const devMode = v("devMode") === "buybox" ? "buybox" : "comps";
  const devBox = n("devBox");                    // builder's buy-box price for a lot like this
  const devBoxFee = n("devBoxFee") || 15000;     // our infill fee target (John: $10–20k)
  const devCompDispo = devAvgPerAcre > 0 && devSubjAcres > 0 ? Math.round(devAvgPerAcre * devSubjAcres) : 0;
  const devDispo = devMode === "buybox" ? devBox : devCompDispo;
  const devSpread = n("devSpread") || 100000; // Lux Blueprint target spread: $100k–$150k
  const devMao = devMode === "buybox"
    ? (devBox > 0 ? Math.max(0, Math.round(devBox - devBoxFee)) : 0) // assignment: the developer covers ALL closing costs (like the house cash offer)
    : (devDispo > 0 ? Math.max(0, devDispo - devSpread) : 0);
  // Developer double close (seller won't assign → two escrows; same one-button model).
  const devDblOn = v("devDblClose") === "1";
  const devDblBuy = devMao;      // A→B: our purchase from the seller
  const devDblSell = devDispo;   // B→C: our resale to the developer (dispo price)
  const devDblCost = dblCost(devDblOn, devDblBuy, devDblSell);
  const devDblMao = Math.max(0, devMao - devDblCost);
  const devAnchorPct = "8"; // standard anchor — fixed, no input (Jon 2026-09-25)
  const devAnchor = devMao * (1 - num(devAnchorPct) / 100);
  const devFeeAtMao = devDispo > 0 ? devDispo - devMao : 0;       // = the spread
  const devFeeAtAnchor = devDispo > 0 ? devDispo - devAnchor : 0; // bigger if they take the open
  const devAsk = n("devAsk");
  const devOverAsk = devAsk > 0 && devMao > 0 ? devAsk - devMao : 0;
  // Fee sanity — Lux Blueprint wants a six-figure fee. Green ≥100k, yellow 50–100k, red <50k.
  const devSaneTone: "good" | "warn" | "bad" = devMao <= 0 ? "bad"
    : devMode === "buybox" ? (devBoxFee < 10000 ? "warn" : "good")
    : devFeeAtMao < 50000 ? "bad" : devFeeAtMao < 100000 ? "warn" : "good";
  const devSaneWord = devMao <= 0 ? "🚫 no room"
    : devMode === "buybox" ? (devBoxFee < 10000 ? `⚠️ fee ${money(devBoxFee)} — infill standard is $10–20k` : `✅ fee ${money(devBoxFee)} (infill standard)`)
    : devFeeAtMao < 50000 ? "🚫 fee too thin — aim $100k+" : devFeeAtMao < 100000 ? "⚠️ under the $100k target" : "✅ six-figure fee";

  // "On-market equivalent" — a seller talking point (NO input; fixed assumption). Our cash /
  // land offer is a NET to the seller; to net the same on the open market they'd have to SELL
  // for more, losing ~8–10% to agent commission + closing. Sale price = offer ÷ (1 − cost%).
  const onMarketEquiv = (net: number): [number, number] => net > 0 ? [Math.round(net / 0.92), Math.round(net / 0.9)] : [0, 0];
  const [onMktEqLo, onMktEqHi] = onMarketEquiv(cashMao); // cash (assignment) offer
  const [devMktEqLo, devMktEqHi] = onMarketEquiv(devMao); // developer / land offer

  // ---- Creative / Listing ----
  // We don't buy on these terms — we ASSIGN them to an end buyer and make money two
  // ways: our assignment fee + marking up the down payment (charge the end buyer a
  // bigger down than we owe the seller, and keep the spread).
  const cFee = n("cFee");
  const cDown = n("cDown"); // down we owe the seller (often $0 on subject-to)
  const cBuyerDown = n("cBuyerDown"); // down we collect from the end buyer
  const cDownMarkup = Math.max(0, cBuyerDown - cDown);
  const cMargin = cFee + cDownMarkup; // total we make on the creative deal
  // End-buyer cash-flow check (borrowed from the Wrap tab): can a buyer actually
  // carry these payments? Their max monthly = market rent − the cashflow they need.
  // Our locked payment must sit BELOW that, or the terms won't assign.
  const cPmtN = n("cPmt");
  const cRentN = n("cRent");
  const cCFTarget = n("cCFTarget") || 300;
  const cMaxPmt = cRentN > 0 ? Math.max(0, cRentN - cCFTarget) : 0;
  const cCashflow = cRentN > 0 && cPmtN > 0 ? cRentN - cPmtN : null;
  const cTermsOk = cCashflow != null ? cPmtN <= cMaxPmt : null;
  const lList = n("lList"), lComm = num(v("lComm") || "2.5"), lRef = num(v("lRef") || "25"), lFlat = n("lFlat");
  const mktFee = lFlat > 0 ? lFlat : lList * (lComm / 100) * (lRef / 100);

  // ---- Flip / Wholetail (from MAO.xlsx) ----
  const fMinProfit = f.fMinProfit != null && f.fMinProfit !== "" ? n("fMinProfit") : 30000;
  const fHold = n("fHold") || 6; // months — flippers average 4–6 depending on scope/market/season
  const fRehab = (n("fRehab") || n("sqft") * num(v("rehabSf"))) + majorTotal;
  const fComm = arv * (num(v("fComm") || "3") / 100);
  const fClosing = arv * (num(v("fClosing") || "2") / 100);
  // Carry (utilities/taxes/insurance) is ANNUAL and scales with hold time — a 12-month
  // hold costs twice a 6-month one. Default 2%/yr × the 6-mo default = the old 1% flat.
  const fCarry = arv * (num(v("fCarry") || "2") / 100) * (fHold / 12);
  const fHoaCost = n("fHoa") * fHold;
  const fPropertyCosts = fRehab + fComm + fClosing + fCarry + fHoaCost + n("fPm");
  // Money costs — flippers are almost never true cash buyers (Jon), so if no loan is
  // entered we AUTO-ASSUME hard money at 85% of the purchase + 100% of the rehab and
  // solve the MAO exactly (the loan depends on the purchase, so it's a small equation:
  // MAO = (A − k·rehab) / (1 + 0.85k), where k = points + rate/12 × hold months).
  const fRate = num(v("fRate") || "10") / 100, fPoints = num(v("fPoints") || "1") / 100, fSvc = n("fSvc");
  const fGap = n("fGap"), fGapRate = num(v("fGapRate") || "15") / 100;
  const fGapCost = (fGap * fGapRate / 12) * fHold;
  const kMoney = fPoints + (fRate / 12) * fHold; // money cost per borrowed dollar over the hold
  const fLoanIn = n("fLoan");
  let fMao: number, fLoan: number;
  if (fLoanIn > 0) {
    fLoan = fLoanIn;
    fMao = arv + n("fPurchCredit") - fMinProfit - fPropertyCosts - (fLoan * kMoney + fSvc + fGapCost);
  } else {
    const A = arv + n("fPurchCredit") - fMinProfit - fPropertyCosts - fSvc - fGapCost;
    fMao = (A - kMoney * fRehab) / (1 + 0.85 * kMoney);
    fLoan = Math.max(0, 0.85 * Math.max(0, fMao) + fRehab);
  }
  const fLoanAuto = fLoanIn <= 0;
  const fMoneyCost = fLoan * kMoney + fSvc + fGapCost;
  const fTotalCosts = fPropertyCosts + fMoneyCost;
  const fProfit = arv - fTotalCosts - n("fPurchase");

  // ---- Buy & Hold / Rental (landlord + BRRRR lens) ----
  const rPrice = n("rPrice") || arv;                 // purchase price (defaults to ARV)
  const rRent = n("rRent");                           // monthly rent
  // Property tax REASSESSES at the sale price — the seller's old bill understates it.
  // Blank tax field → auto-estimate price × rate (default 1%/yr, editable per market).
  const rTaxRate = num(v("rTaxRate") || "1.0");
  const rTaxIn = n("rTax");
  const rTax = rTaxIn || rPrice * (rTaxRate / 100);
  const rTaxAuto = rTaxIn <= 0 && rTax > 0;
  const rIns = n("rIns"), rHoaMo = n("rHoa");
  const rVacPct = num(v("rVac") || "5"), rMgmtPct = num(v("rMgmt") || "8"), rMaintPct = num(v("rMaint") || "8");
  const rTargetCap = num(v("rTargetCap") || "7");     // target cap rate %
  const rGrossYr = rRent * 12;
  const rOpEx = rTax + rIns + rHoaMo * 12 + rGrossYr * ((rVacPct + rMgmtPct + rMaintPct) / 100);
  const rNoi = rGrossYr - rOpEx;
  const rCapRate = rPrice > 0 ? (rNoi / rPrice) * 100 : 0;
  const rGrossYield = rPrice > 0 ? (rGrossYr / rPrice) * 100 : 0;
  const rOnePct = rPrice > 0 ? (rRent / rPrice) * 100 : 0;             // the "1% rule"
  const rMaxOffer = rTargetCap > 0 ? rNoi / (rTargetCap / 100) : 0;    // price that hits the target cap
  // Wrap & assign (per Jon): what TERMS can we lock up with the seller and wrap
  // to an end buyer who still cash-flows? End buyer's max all-in monthly payment
  // = monthly NOI − the cashflow they need to see. Our locked-up payment to the
  // seller must sit BELOW that — the gap is our monthly spread on the wrap.
  const rWrapCF = n("rWrapCF") || 300;                     // end buyer's target cashflow/mo
  const rSellerPmt = n("rSellerPmt");                       // our monthly payment on the locked terms
  // This is a PRINCIPAL + INTEREST ceiling — taxes/insurance/HOA/vacancy/management
  // are already subtracted inside NOI, so don't double-count them here.
  const rMaxWrapPmt = Math.max(0, rNoi / 12 - rWrapCF);     // max monthly P&I the end buyer can pay us
  const rWrapSpread = rSellerPmt > 0 ? rMaxWrapPmt - rSellerPmt : 0; // our monthly cashflow on the wrap
  // BRRRR check: real BRRRR buyers exit by refinancing at ~75% of ARV — the deal only
  // works if their ALL-IN (price + rehab) fits under that, or their cash stays stuck.
  const rArv = n("rArv") || arv;
  const rRehabCost = n("rRehab");
  const rAllIn = rPrice + rRehabCost;
  const rRefiLimit = rArv * 0.75;
  const rBrrrOk = rArv > 0 && rPrice > 0 ? rAllIn <= rRefiLimit : null;

  // 3-rung offer ladder consistent with our open-low-work-up model: Open (the anchor) →
  // Target (midpoint) → Max (the MAO). All ascending, never above the MAO.
  const ladder = (lo: number, hi: number): { label: string; v: number }[] =>
    hi > 0 ? [{ label: "Open", v: lo }, { label: "Target", v: (lo + hi) / 2 }, { label: "Max", v: hi }] : [];
  // The headline offer's size relative to ARV — a quick sanity gut-check.
  const pctOfArv = (x: number) => (arv > 0 ? `${Math.round((x / arv) * 100)}% of ARV` : "");

  // ---- Deal outcome (shared across every exit): the seller's asking price and
  // the price they actually accepted, so we can see the TRUE margin at the end. ----
  const asking = n("askPrice");
  const accepted = n("acceptedPrice");
  let dealMax = 0, profitAtAccepted = 0, marginLabel = "Your profit", showAsking = true;
  if (tab === "assignment") { dealMax = cashMao; profitAtAccepted = (flipperTarget - repairs - aHoa - aExtra - aduBuild) - accepted; marginLabel = "Your assignment fee"; }
  else if (tab === "cash_land") { dealMax = clMao; profitAtAccepted = clValueBase - accepted; marginLabel = "Your spread vs land value"; showAsking = true; }
  else if (tab === "note_land") { dealMax = 0; profitAtAccepted = 0; marginLabel = "—"; showAsking = false; }
  else if (tab === "developer") { dealMax = devMao; profitAtAccepted = devDispo - accepted; marginLabel = "Your assignment fee"; showAsking = true; }
  else if (isNovTab) { dealMax = novMao; profitAtAccepted = nNet - accepted; marginLabel = "Your fee"; }
  else if (tab === "flip") { dealMax = fMao; profitAtAccepted = arv - fTotalCosts - accepted; marginLabel = "Your profit"; }
  else if (tab === "creative") { dealMax = n("cPrice"); profitAtAccepted = cMargin; marginLabel = "Your total margin"; showAsking = false; }
  else if (tab === "rental") { dealMax = rMaxOffer; profitAtAccepted = rNoi; marginLabel = "Annual NOI"; showAsking = true; }
  else { dealMax = lList; profitAtAccepted = lFlat > 0 ? lFlat : accepted * (lComm / 100) * (lRef / 100); marginLabel = "Your marketing fee"; showAsking = false; }
  // ROI on the deal: (list/sale price − the price we get it under contract for) ÷ contract.
  // Sale price defaults to ARV (cash/flip) or the list price (novation/listing); editable.
  const saleDefault = isNovTab ? nList : tab === "listing" ? lList : tab === "creative" ? n("cPrice") : arv;
  const salePrice = n("salePrice") || saleDefault;
  const roi = accepted > 0 && salePrice > 0 ? ((salePrice - accepted) / accepted) * 100 : null;
  const overAsk = asking - dealMax; // > 0 means the seller is asking above our max offer
  const buyExit = tab === "assignment" || isNovTab || tab === "flip";

  // ── Offer confidence — how much of this number is EVIDENCE vs guesses. ──
  // Evidence = the key inputs actually filled with real data; verification = the
  // pre-send checks confirmed. Advisory like everything else — never blocks.
  const compCount = (keys: string[]) => keys.filter((k) => n(k) > 0).length;
  const EVIDENCE: Record<string, { label: string; ok: boolean }[]> = {
    assignment: [
      { label: "ARV entered", ok: arv > 0 },
      { label: "2+ sold comps", ok: compCount(["comp1p", "comp2p", "comp3p"]) >= 2 },
      { label: "Square feet", ok: sqft > 0 },
      { label: "Condition picked", ok: !!v("rehabSf") },
    ],
    cash_land: clMode === "blind"
      ? [
          { label: "County assessed value", ok: clAssessed > 0 },
          { label: "Est. market value (EMV)", ok: clEmv > 0 },
          { label: "Cheapest active listing", ok: clCheapest > 0 },
          { label: "Lot size", ok: !!v("clLot") },
          { label: "Seller's asking price", ok: clAsk > 0 },
        ]
      : [
          { label: "2+ sold land comps", ok: clComps.length >= 2 },
          { label: "County assessed value", ok: clAssessed > 0 },
          { label: "Cheapest active listing", ok: clCheapest > 0 },
          { label: "Lot size", ok: !!v("clLot") },
          { label: "Seller's asking price", ok: clAsk > 0 },
        ],
    developer: devMode === "buybox"
      ? [
          { label: "Buy-box price entered", ok: devBox > 0 },
          { label: "Seller's asking price", ok: devAsk > 0 },
          { label: "Lot size", ok: devSubjAcres > 0 },
        ]
      : [
          { label: "Lot size", ok: devSubjAcres > 0 },
          { label: "2+ developer lot comps", ok: devPerAcres.length >= 2 },
          { label: "Comp purchase years", ok: [1, 2, 3].some((i) => n(`devC${i}BuyYr`) > 0) },
          { label: "$2M+ new builds confirmed", ok: devLux },
          { label: "Seller's asking price", ok: devAsk > 0 },
        ],
    novation: [
      { label: "List price entered", ok: nList > 0 },
      { label: "2+ as-is comps", ok: compCount(["nComp1p", "nComp2p", "nComp3p"]) >= 2 },
      { label: "Our fee set", ok: nMinFee > 0 },
    ],
    flip: [
      { label: "ARV entered", ok: arv > 0 },
      { label: "2+ sold comps", ok: compCount(["comp1p", "comp2p", "comp3p"]) >= 2 },
      { label: "Rehab estimated", ok: fRehab > 0 },
      { label: "Lender terms set", ok: fLoanIn > 0 || !!v("fLender") },
    ],
    rental: [
      { label: "Monthly rent", ok: rRent > 0 },
      { label: "Purchase price", ok: rPrice > 0 },
      { label: "ARV (for the BRRRR check)", ok: rArv > 0 },
    ],
    creative: [
      { label: "Price / terms entered", ok: n("cPrice") > 0 || n("cLoan") > 0 },
      { label: "Our fee set", ok: cFee > 0 },
      { label: "Market rent (cash-flow check)", ok: n("cRent") > 0 },
    ],
    listing: [{ label: "List price entered", ok: lList > 0 }],
    note_land: [
      { label: "Sale price entered", ok: sfPrice > 0 },
      { label: "Down payment set", ok: sfDown > 0 },
      { label: "Rate + term set", ok: sfRate > 0 && sfYears > 0 },
    ],
  };
  const confEvidence = EVIDENCE[tab === "novation_land" ? "novation" : tab] ?? [];
  // Developer buy-box mode has its own check set (John's infill, not Lux rules).
  const checksKey = tab === "developer" && devMode === "buybox" ? "developer_buybox" : tab === "novation_land" ? "novation" : tab;
  const confKills = (KILL_CHECKS[checksKey] ?? []).map((label, i) => ({ label, ok: v(`kc_${checksKey}_${i}`) === "1" }));
  const confAll = [...confEvidence, ...confKills];
  const confPct = confAll.length ? Math.round((confAll.filter((c) => c.ok).length / confAll.length) * 100) : 0;
  const confMissing = confAll.filter((c) => !c.ok).map((c) => c.label);
  const confTone = confPct >= 80 ? "good" : confPct >= 50 ? "warn" : "bad";

  function buildReport(): { title: string; rows: [string, string][]; comps?: string; note?: string } {
    const addr = v("subject") || "—";
    if (tab === "assignment") {
      const comps = [1, 2, 3].map((i) => { const a = v(`comp${i}`); const p = v(`comp${i}p`); const d = v(`comp${i}d`); return a ? `${esc(a)}${p ? ` — $${esc(p)}` : ""}${d ? `, ${esc(d)} DOM` : ""}` : ""; }).filter(Boolean).join("<br>");
      return {
        title: "Assignment (Cash) Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}${comps ? `<br><strong>ARV comps (price · days on market):</strong><br>${comps}` : ""}`,
        rows: [["ARV", money(arv)], ...(aduOn ? ([["🏡 ADU adds to ARV", money(aduAdd)], [`ADU-adjusted ARV`, money(arvEff)]] as [string, string][]) : []), [`Market tier (${marketPct}% of ARV)`, money(flipperTarget)], ["Repairs", money(repairs)], ...(aduOn ? ([["🏡 ADU build cost", money(aduBuild)]] as [string, string][]) : []), ...(aHoa > 0 ? ([["HOA / special dues", money(aHoa)]] as [string, string][]) : []), ...extraItems("aExtra", aExtraN).map((x) => [x.note || "Additional cost", money(x.amt)] as [string, string]), ["Assignment fee", money(aFee)], ["🎯 Cash MAO (max offer to seller)", money(cashMao)], [`Anchor / opening offer (${aAnchorPct}% below MAO)`, money(aAnchor)], ["Negotiation range", `${money(aAnchor)} → ${money(cashMao)}`], ...(aDblOn ? ([["🔁 Double-close closing cost (seller side ×2)", money(aDblCost)], ["🎯 Double-close MAO (offer this instead)", money(aDblMao)]] as [string, string][]) : [])],
        note: aDblOn
          ? "DOUBLE CLOSE — the seller won't let us assign, so we do two separate simultaneous closings (A→B buy, B→C sell). Closing costs are paid on BOTH escrows (escrow usually gives a small simultaneous-close discount). That extra cost is ours, so offer the seller the Double-close MAO to keep the same fee — or hold the MAO and the fee shrinks by that amount."
          : "Open at the anchor, negotiate up to the cash MAO. Holding accounts for the flipper's carry. On assignment the end buyer covers BOTH the seller's and the buyer's closing costs, so no closing is deducted here. If the seller won't meet MAO, pivot to Novation.",
      };
    }
    if (tab === "cash_land") {
      const comps = [1, 2, 3].map((i) => v(`clC${i}`) ? `$${esc(v(`clC${i}`))}` : "").filter(Boolean).join(" · ");
      return {
        title: "Cash (Land) Analysis",
        comps: `<strong>Subject:</strong> ${esc(addr)}${v("clLot") ? `<br><strong>Lot:</strong> ${esc(v("clLot"))}` : ""}${comps ? `<br><strong>Comparable land sales:</strong> ${comps}` : ""}`,
        rows: [
          ...(clPerAcre ? clCompRows.filter((r) => r.adjPpa > 0).map((r) => [`Comp ${r.i} — ${money(r.price)} ÷ ${r.ac} ac${r.adj ? ` (adj ${r.adj > 0 ? "+" : ""}${r.adj}%)` : ""}`, `${money(r.adjPpa)}/acre`] as [string, string]) : []),
          [clMode === "blind" ? `Blind base (${clBaseLabel})` : clPerAcre ? `EMV — median ${money(clMedPpa)}/acre × ${clSubjAcres.toFixed(2)} ac` : "Avg area land sale (comps)", money(clValueBase)],
          [`Cap ① — ${clPct}% of land value, all-in (−${money(clCloseCost)} closing)`, money(clThird)],
          ...(clAssessed > 0 ? ([["Cap ② — county assessed value", money(clAssessed)]] as [string, string][]) : []),
          ...(clCheapest > 0 ? ([["Cap ③ — cheapest active listing", money(clCheapest)]] as [string, string][]) : []),
          ...(clPerAcre && clEmvHi > clEmvLo ? ([["EMV range (comps low → high)", `${money(clEmvLo)} – ${money(clEmvHi)}`], ["Offer range (⅓ rule + caps at each end)", `${money(clOfferLo)} – ${money(clOfferHi)}`]] as [string, string][]) : []),
          ["🎯 Cash (Land) MAO — lowest cap wins", money(clMao)],
          [`Anchor / opening (${clAnchorPct}% below MAO)`, money(clAnchor)],
          ["Negotiation range", `${money(clAnchor)} → ${money(clMao)}`],
          ...(clDblOn ? ([["🔁 Double-close closing cost (seller side ×2)", money(clDblCost)], ["🎯 Double-close MAO (offer this instead)", money(clDblMao)]] as [string, string][]) : []),
        ],
        note: (clDblOn ? "DOUBLE CLOSE — two separate simultaneous closings (seller won't assign), so closing costs are paid on BOTH escrows; offer the seller the Double-close MAO to keep the same margin. " : "") + "Vacant land — Hunter's rule: the offer must pass ALL the caps (≈33% of avg sold land value all-in, ≤ county assessed, ≤ cheapest active listing); the LOWEST wins. Open at the anchor and negotiate up to the MAO, never past it. Never accept a price on call #1.",
      };
    }
    if (tab === "developer") {
      return {
        title: "Developer Analysis",
        comps: `<strong>Subject:</strong> ${esc(addr)}${devSubjAcres > 0 ? `<br><strong>Lot:</strong> ${devSubjAcres.toFixed(2)} acres` : ""}${v("devBuild") ? ` · buildable ${esc(v("devBuild"))}` : ""}${devWater ? " · waterfront" : ""}${devView ? " · view/hilltop" : ""}`,
        rows: [
          ...devCompRows
            .map((c, idx) => (c.perAcre > 0 ? ([`Comp ${idx + 1} — ${(v(`devC${idx + 1}Status`) || "sold") === "forsale" ? "for sale" : "sold"} · developer $/acre`, `${money(c.perAcre)}/acre`] as [string, string]) : null))
            .filter((r): r is [string, string] => r !== null),
          ["Avg developer $/acre", devAvgPerAcre > 0 ? `${money(devAvgPerAcre)}/acre` : "—"],
          ["Subject lot", devSubjAcres > 0 ? `${devSubjAcres.toFixed(2)} acres` : "—"],
          ["🎯 Dispo price (land value = $/acre × lot)", money(devDispo)],
          ["− Spread (your fee target)", money(devSpread)],
          ["🎯 Developer MAO (max offer to seller)", money(devMao)],
          [`Anchor / opening (${devAnchorPct}% below MAO)`, money(devAnchor)],
          ["Negotiation range", `${money(devAnchor)} → ${money(devMao)}`],
          ["Your fee at the MAO", money(devFeeAtMao)],
          ...(devDblOn ? ([["🔁 Double-close cost (seller side ×2)", money(devDblCost)], ["🎯 Double-close MAO (offer this instead)", money(devDblMao)]] as [string, string][]) : []),
        ],
        note: (devDblOn ? "DOUBLE CLOSE — the seller won't assign, so two separate simultaneous escrows; closing costs are paid twice plus transactional funding. Offer the seller the Double-close MAO to keep the same spread. (Developers pay cash, so there's no lender-seasoning issue.) " : "") + "Land for luxury new builds. Comp for-sale + sold lots nearby by LOT SIZE, using what the DEVELOPER paid for each raw lot (from its sale history — NOT the current sold price, which includes the build). Average $/acre × the subject's acreage = the land value; subtract a $100–150k spread for your fee. No repairs: the buyer tears down. Waterfront lots use waterfront comps only. Open at the anchor, negotiate up to the MAO — never past it.",
      };
    }
    if (isNovTab) {
      const comps = [1, 2, 3].map((i) => { const a = v(`nComp${i}`); const p = v(`nComp${i}p`); const d = v(`nComp${i}d`); return a ? `${esc(a)} — ${p ? "$" + esc(p) : "?"}${d ? `, ${esc(d)} DOM` : ""}` : ""; }).filter(Boolean).join("<br>");
      return {
        title: "Novation Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}${comps ? `<br><strong>As-is comps (price · days on market):</strong><br>${comps}` : ""}`,
        rows: [["List price (current similar-condition)", money(nList)], ["Buyer repair credit", money(nRepairCredit)], [`Agent commission (${nComm}%)`, money(nList * (nComm / 100))], [`Seller closing ${nSellerClosePct}% (we cover seller side only)`, money(nSellerClose)], ...(nHoaCost > 0 ? ([[`HOA dues (${nHoldMonths} mo)`, money(nHoaCost)]] as [string, string][]) : []), ...extraItems("nExtra", nExtraN).map((x) => [x.note || "Additional cost", money(x.amt)] as [string, string]), ["Net after costs", money(nNet)], ["Our minimum fee", money(nMinFee)], ["🎯 Novation MAO (max seller payout)", money(novMao)], [`Anchor / opening payout (${nAnchorPct}% below MAO)`, money(novAnchor)], ["Negotiation range (seller payout)", `${money(novAnchor)} → ${money(novMao)}`], ["Our fee at anchor", money(feeAtAnchor)]],
        note: "No holding costs (retail buyer). On novation we cover the SELLER's closing only (% of list) — the buyer pays their own. List conservatively to sell under 90 days; disclose we market higher to make it work.",
      };
    }
    if (tab === "creative") {
      const type = v("cType") || "Seller finance";
      // (rows assembled below; margin rows appended after the terms)
      const rows: [string, string][] = [["Structure", type]];
      if (type === "Subject-to") { rows.push(["Loan balance assumed", money(n("cLoan"))], ["Monthly payment (PITI)", money(n("cPmt"))]); }
      else { rows.push(["Agreed price", money(n("cPrice"))], ["Down to seller", money(n("cDown"))], ["Monthly to seller", money(n("cPmt"))], ["Term", v("cTerm") || "—"]); }
      rows.push(["Down we charge the end buyer", money(cBuyerDown)], ["Down markup we keep", money(cDownMarkup)], ["Our assignment fee", money(cFee)], ["🎯 Total margin (fee + down markup)", money(cMargin)]);
      return { title: "Creative (Seller-finance / Subject-to) Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}`, rows, note: "We DON'T buy on these terms — we assign them to an end buyer who wants them. We make our assignment fee PLUS the markup on the down payment (charge the end buyer a higher down than we owe the seller and keep the spread). They assume the exact terms agreed with the seller." };
    }
    if (tab === "note_land") {
      return {
        title: "Seller-Financing Note",
        comps: `<strong>Subject:</strong> ${esc(addr)}`,
        rows: [
          ["Sale price", money(sfPrice)], ["Down payment", money(sfDown)], ["Amount financed", money(sfPrincipal)],
          [`Rate / term`, `${sfRate}% · ${sfYears} yrs (${sfMonths} payments)`],
          ["🎯 Monthly payment", money2(sfMonthly)], ["Total interest earned", money(sfTotalInt)], ["Total you collect", money(sfDown + sfTotalPaid)],
        ],
        note: "Interest is calculated monthly on the remaining balance (standard amortization). The buyer pays you directly each month.",
      };
    }
    if (tab === "listing") {
      return {
        title: "Listing Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}`,
        rows: [["List price", money(lList)], [`Listing commission (${lComm}%)`, money(lList * (lComm / 100))], lFlat > 0 ? ["Flat marketing fee", money(lFlat)] : [`Referral / marketing fee (${lRef}% of commission)`, money(mktFee)], ["Our marketing fee", money(mktFee)]],
        note: "Standard agent-to-agent referral is 25% of the listing-side commission. A flat $2,500–$5,000 is also common — set whichever you use.",
      };
    }
    if (tab === "rental") {
      return {
        title: "Buy & Hold / Rental Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}`,
        rows: [["Purchase price", money(rPrice)], ["Monthly rent", money(rRent)], ["Gross annual rent", money(rGrossYr)], ["Operating expenses", money(rOpEx)], ["Net operating income (NOI)", money(rNoi)], ["Cap rate", `${rCapRate.toFixed(1)}%`], ["Gross yield", `${rGrossYield.toFixed(1)}%`], ["1% rule (rent ÷ price)", `${rOnePct.toFixed(2)}%`], [`🎯 Max offer at ${rTargetCap}% cap`, money(rMaxOffer)]],
        note: "Landlord / BRRRR lens. Cap rate = NOI ÷ price. The 1% rule (monthly rent ≥ 1% of price) is a quick screen. Max offer = NOI ÷ target cap rate.",
      };
    }
    {
      const comps = [1, 2, 3].map((i) => { const a = v(`comp${i}`); const p = v(`comp${i}p`); const d = v(`comp${i}d`); return a ? `${esc(a)}${p ? ` — $${esc(p)}` : ""}${d ? `, ${esc(d)} DOM` : ""}` : ""; }).filter(Boolean).join("<br>");
      return {
      title: "Flip / Wholetail Analysis", comps: `<strong>Subject:</strong> ${esc(addr)}${comps ? `<br><strong>ARV comps (price · days on market):</strong><br>${comps}` : ""}`,
      rows: [["ARV", money(arv)], ["Rehab", money(fRehab)], ["Commission + closing + carrying + HOA + PM", money(fComm + fClosing + fCarry + fHoaCost + n("fPm"))], ["Total property costs", money(fPropertyCosts)], ["Money cost (points + interest + fees)", money(fMoneyCost)], ["Total costs", money(fTotalCosts)], ["Minimum profit", money(fMinProfit)], ["🎯 Max Offer", money(fMao)], ["Profit at your purchase price", money(fProfit)]],
      note: "Buyer's-lens flip math. Max Offer = ARV + purchase credit − min profit − total costs. Wholetail = same math with a lighter rehab.",
    };
    }
  }

  const [rcCached, setRcCached] = useState(false); // last land pull came from the area cache (offer a fresh pull)
  async function pullRentcast(landMode: boolean, forceFresh = false) {
    const addr = v("subject");
    if (!addr.trim()) { setRcMsg("Enter the property address at the top first."); return; }
    setRcBusy(true); setRcCached(false);
    setRcMsg(landMode && !forceFresh ? "Checking area comps…" : "Pulling value + comps… (counts 1 of the 50/month)");
    try {
      const fd = new FormData();
      fd.set("address", addr);
      if (landMode) fd.set("land", "1");
      if (forceFresh) fd.set("fresh", "1");
      const r = await pullCompsAction(fd);
      if (!r.ok) { setRcMsg(`⚠️ ${r.error}`); return; }
      if (landMode) {
        if (r.value != null) setV("clEmv", String(r.value));
        const withAcres = (r.comps ?? []).filter((c) => c.price != null && c.acres != null).slice(0, 3);
        withAcres.forEach((c, i) => { setV(`clC${i + 1}`, String(c.price)); setV(`clC${i + 1}A`, String(c.acres)); });
        const head = `✅ Value $${r.value?.toLocaleString() ?? "—"} (range $${r.low?.toLocaleString() ?? "—"}–$${r.high?.toLocaleString() ?? "—"}) · ${withAcres.length} land comps filled`;
        if (r.cached) {
          setRcCached(true);
          const age = r.cachedAgeDays === 0 ? "today" : r.cachedAgeDays === 1 ? "1 day ago" : `${r.cachedAgeDays} days ago`;
          setRcMsg(`♻️ Area comps for ${r.cachedZip} (pulled ${age}) — no RentCast call used. ${head.replace("✅ ", "")}`);
        } else {
          setRcMsg(`${head} · saved for this ZIP · RentCast ${r.used}/${r.cap} used`);
        }
      } else {
        if (r.value != null) setV("arv", String(r.value));
        setRcMsg(`✅ ARV $${r.value?.toLocaleString() ?? "—"} (range $${r.low?.toLocaleString() ?? "—"}–$${r.high?.toLocaleString() ?? "—"}) · comps: ${(r.comps ?? []).map((c) => `${c.address.split(",")[0]} $${c.price?.toLocaleString()}`).slice(0, 3).join(" · ") || "none"} · RentCast ${r.used}/${r.cap} used`);
      }
    } finally { setRcBusy(false); }
  }

  function exportPdf() {
    // Capture the comp time NOW (state from stopTimer won't have flushed yet this tick).
    const compSeconds = timerRunning && timerStart != null ? Math.max(0, Math.round((Date.now() - timerStart) / 1000)) : timerFinal;
    const stamp = new Date();
    const compDate = stamp.toLocaleDateString(undefined, { year: "numeric", month: "long", day: "numeric" });
    const compTime = stamp.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    stopTimer(); // exporting = done comping → freeze the timer
    const r = buildReport();

    // Calibration loop: snapshot this underwrite (fire-and-forget) so
    // /admin/calibration can score predicted fee vs actual profit when it closes.
    const predFee =
      tab === "assignment" ? aFee : isNovTab ? nMinFee : tab === "developer" ? devFeeAtMao :
      tab === "cash_land" ? Math.max(0, clLandAvg - clMao) : tab === "creative" ? cMargin :
      tab === "listing" ? mktFee : 0;
    if (tab !== "note_land") saveUnderwrite({ tab, market: "", address: v("subject") || "", oppId: oppIdRef.current, mao: dealMax, fee: predFee, confidence: confPct, seconds: compSeconds ?? null }).catch(() => {});

    const w = window.open("", "_blank", "width=860,height=940");
    if (!w) return;

    const isAssign = tab === "assignment", isLand = tab === "cash_land", isDev = tab === "developer", isNov = isNovTab, isFlip = tab === "flip", isCreative = tab === "creative", isRental = tab === "rental";
    // The single headline number (MAO / max offer) — biggest thing on the page.
    const heroVal = isAssign ? cashMao : isLand ? clMao : isDev ? devMao : isNov ? novMao : isFlip ? fMao : isCreative ? cMargin : isRental ? rMaxOffer : mktFee;
    const heroLabel = isAssign ? "Cash (Homes) MAO · the most we offer the seller" : isLand ? "Cash (Land) MAO · max offer to seller" : isDev ? "Developer MAO · max offer to seller" : isNov ? "Novation MAO · max seller payout" : isFlip ? "Max Offer · flip MAO" : isCreative ? "Total margin to us" : isRental ? `Max offer at ${rTargetCap}% cap rate` : "Our marketing fee";
    const rLo = isAssign ? aAnchor : isLand ? clAnchor : isDev ? devAnchor : isNov ? novAnchor : 0;
    const rHi = isAssign ? cashMao : isLand ? clMao : isDev ? devMao : isNov ? novMao : 0;
    const feeAnchor = isAssign ? (flipperTarget - repairs - aHoa - aExtra - aAnchor) : isDev ? devFeeAtAnchor : isNov ? feeAtAnchor : 0;
    const feeMao = isAssign ? aFee : isDev ? devFeeAtMao : isNov ? nMinFee : 0;
    const valLabel = (isAssign || isFlip) ? "ARV (after-repair value)" : isLand ? "Avg area land sale" : isDev ? "Dispo price (land value)" : isNov ? "List price (similar-condition · EMV)" : "";
    const valVal = (isAssign || isFlip) ? arv : isLand ? clLandAvg : isDev ? devDispo : isNov ? nList : 0;

    // A colored decision box.
    type Tone = "navy" | "amber" | "green" | "slate" | "red";
    const TONES: Record<Tone, { bg: string; bd: string; lc: string; vc: string }> = {
      navy: { bg: "#eef2ff", bd: "#c7d2fe", lc: "#4338ca", vc: "#1e3a8a" },
      amber: { bg: "#fffbeb", bd: "#fde68a", lc: "#b45309", vc: "#b45309" },
      green: { bg: "#ecfdf5", bd: "#a7f3d0", lc: "#047857", vc: "#047857" },
      slate: { bg: "#f8fafc", bd: "#e2e8f0", lc: "#64748b", vc: "#0f172a" },
      red: { bg: "#fef2f2", bd: "#fecaca", lc: "#b91c1c", vc: "#b91c1c" },
    };
    const card = (label: string, value: string, tone: Tone, sub?: string) => {
      const t = TONES[tone];
      return `<div style="flex:1 1 160px;background:${t.bg};border:1px solid ${t.bd};border-radius:10px;padding:11px 14px">
        <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:${t.lc}">${esc(label)}</div>
        <div style="font-size:19px;font-weight:800;color:${t.vc};margin-top:2px">${esc(value)}</div>
        ${sub ? `<div style="font-size:10px;color:#94a3b8;margin-top:1px">${esc(sub)}</div>` : ""}
      </div>`;
    };

    let boxes: string[] = [];
    if (isAssign || isNov || isDev) {
      boxes = [
        // Range now leads the hero above — cards show the fee at each end + the anchor value.
        card("Your fee at the opening (anchor)", money(feeAnchor), "amber", "if they take your first number"),
        card("Your fee at the MAO", money(feeMao), "green", isDev ? "your spread at the top of the range" : "your minimum at the top of the range"),
        card(valLabel, money(valVal), "slate"),
      ];
    } else if (isLand) {
      boxes = [
        card("Avg area land sale", money(clLandAvg), "slate"),
        card("Offer target", `${clPct}% of land value`, "amber"),
        card("Cash (Land) MAO", money(clMao), "green", "max offer to the seller"),
      ];
    } else if (isFlip) {
      boxes = [
        card("Min profit kept", money(fMinProfit), "green"),
        card("ARV (after-repair value)", money(arv), "slate"),
        ...(n("fPurchase") > 0 ? [card("Profit at your purchase price", money(fProfit), fProfit > 0 ? "green" : "red")] : []),
      ];
    } else if (isCreative) {
      boxes = [card("Our assignment fee", money(cFee), "green"), card("Down markup we keep", money(cDownMarkup), "amber")];
    }
    const boxesHtml = boxes.length ? `<div style="display:flex;flex-wrap:wrap;gap:10px;margin:0 0 14px">${boxes.join("")}</div>` : "";

    // Seller's asking vs our max — a clear green/red callout.
    const askHtml = (showAsking && asking > 0 && dealMax > 0)
      ? `<div style="margin:0 0 12px;padding:10px 14px;border-radius:10px;font-weight:700;font-size:13px;${overAsk > 0 ? "background:#fef2f2;border:1px solid #fecaca;color:#b91c1c" : "background:#ecfdf5;border:1px solid #a7f3d0;color:#047857"}">Seller's asking: ${money(asking)} ${overAsk > 0 ? `— over your max by ${money(overAsk)} ⚠️` : `— within your max ✅`}</div>`
      : "";
    const acceptedHtml = (accepted > 0)
      ? `<div style="margin:0 0 12px;padding:10px 14px;border-radius:10px;font-weight:700;font-size:13px;background:#f0fdf4;border:1px solid #bbf7d0;color:#166534">If they accept ${money(accepted)} → ${esc(marginLabel.toLowerCase())}: ${money(profitAtAccepted)}</div>`
      : "";
    // Seller talking point (cash offer): what they'd have to SELL for on-market to net the same.
    const onMktHtml = (isAssign && cashMao > 0)
      ? `<div style="margin:0 0 12px;padding:11px 14px;border-radius:10px;background:#f0f9ff;border:1px solid #bae6fd;color:#075985;font-size:12.5px;line-height:1.5">
           <div style="font-weight:800;font-size:13px">🏷️ Same net on the open market: ${esc(money(onMktEqLo))} – ${esc(money(onMktEqHi))}</div>
           To actually walk away with this <b>${esc(money(cashMao))}</b> cash offer, you'd have to <b>sell for ${esc(money(onMktEqLo))}–${esc(money(onMktEqHi))}</b> on-market — the extra <b>${esc(money(onMktEqLo - cashMao))}–${esc(money(onMktEqHi - cashMao))}</b> goes to agent commission + closing (~8–10%), before months of showings, repairs, and no guarantee it sells. This cash offer nets the same — clean, fast, certain.
         </div>`
      : "";
    // Same seller talking point for the Developer / Land cash offer.
    const devMktHtml = (isDev && devMao > 0)
      ? `<div style="margin:0 0 12px;padding:11px 14px;border-radius:10px;background:#f0f9ff;border:1px solid #bae6fd;color:#075985;font-size:12.5px;line-height:1.5">
           <div style="font-weight:800;font-size:13px">🏷️ Same net on the open market: ${esc(money(devMktEqLo))} – ${esc(money(devMktEqHi))}</div>
           To actually net this <b>${esc(money(devMao))}</b> cash offer for the lot, you'd have to <b>sell for ${esc(money(devMktEqLo))}–${esc(money(devMktEqHi))}</b> with an agent — the extra <b>${esc(money(devMktEqLo - devMao))}–${esc(money(devMktEqHi - devMao))}</b> goes to commission + closing (~8–10%), before months on market. This cash offer nets the same — clean, fast, certain.
         </div>`
      : "";
    const roiHtml = (roi != null)
      ? `<div style="margin:0 0 12px;padding:10px 14px;border-radius:10px;font-weight:700;font-size:13px;${roi > 0 ? "background:#f0fdf4;border:1px solid #bbf7d0;color:#166534" : "background:#fef2f2;border:1px solid #fecaca;color:#b91c1c"}">📈 ROI: ${roi >= 0 ? "+" : ""}${roi.toFixed(0)}% — ${money(salePrice)} sale vs ${money(accepted)} under contract</div>`
      : "";

    const conflict = maoConflict ? `<div style="margin:0 0 14px;padding:10px 14px;border-radius:10px;background:#fffbeb;border:1px solid #fcd34d;color:#92400e;font-size:12px;font-weight:600">⚠️ Cash MAO (${esc(money(cashMao))}) is higher than the Novation MAO (${esc(money(novMao))}) — novation should usually allow a higher offer. Re-check the novation inputs.</div>` : "";

    // Full cost breakdown — minus the headline numbers already shown in boxes above.
    const detail = r.rows.filter(([l]) => !/🎯|anchor|negotiat/i.test(l));
    const rowsHtml = detail.map(([l, val], i) => `<tr style="background:${i % 2 ? "#f8fafc" : "#fff"}"><td style="padding:7px 12px;color:#475569">${esc(l)}</td><td style="padding:7px 12px;text-align:right;font-weight:700;color:#0f172a">${esc(val)}</td></tr>`).join("");

    // Repairs & condition — itemized justification for the offer, from what the underwriter
    // inputted. Heavy/major systems (roof, HVAC, water heater, foundation, windows) are
    // flagged so the seller sees exactly why the price is where it is.
    const majorItems = MAJOR.filter(([key]) => n(`maj_${key}`) > 0).map(([key, label]) => ({ label, cost: n(`maj_${key}`) }));
    const rehabBaseOnly = repairsCalc;
    const repairLine = (label: string, val: string, major = false) =>
      `<tr style="background:${major ? "#fff7ed" : "#fff"}"><td style="padding:7px 12px;color:${major ? "#9a3412" : "#475569"};font-weight:${major ? 700 : 400}">${major ? "🔨 " : ""}${esc(label)}${major ? ' <span style="font-size:9px;background:#fed7aa;color:#9a3412;padding:1px 5px;border-radius:6px;font-weight:700;text-transform:uppercase">major</span>' : ""}</td><td style="padding:7px 12px;text-align:right;font-weight:700;color:#0f172a">${esc(val)}</td></tr>`;
    const repairRows: string[] = [];
    for (const m of majorItems) repairRows.push(repairLine(m.label, money(m.cost), true));
    if (rehabBaseOnly > 0) repairRows.push(repairLine(`General / interior rehab${rehabDesc(v("rehabSf")) ? ` — ${rehabDesc(v("rehabSf"))}` : ""}`, money(rehabBaseOnly)));
    const repairsHtml = repairRows.length
      ? `<div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:#9a3412;margin:16px 0 4px">🔧 Repairs &amp; condition — justification for the price (per underwriter)</div>
         <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #fed7aa;border-radius:8px;overflow:hidden">
           ${repairRows.join("")}
           <tr style="background:#fff7ed;border-top:2px solid #fdba74"><td style="padding:8px 12px;font-weight:800;color:#9a3412">Total estimated repairs</td><td style="padding:8px 12px;text-align:right;font-weight:800;color:#9a3412">${esc(money(repairs))}</td></tr>
         </table>
         ${majorItems.length ? `<div style="font-size:11px;color:#9a3412;margin-top:5px">⚠️ Heavy/major systems needing work: <b>${majorItems.map((m) => esc(m.label)).join(", ")}</b>.</div>` : ""}`
      : "";

    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.title)}</title></head>
      <body style="font-family:system-ui,Arial,sans-serif;color:#0f172a;max-width:760px;margin:24px auto;padding:0 18px;-webkit-print-color-adjust:exact;print-color-adjust:exact">
        <div style="border-bottom:3px solid #0b1f3a;padding-bottom:8px;margin-bottom:6px">
          <div style="font-weight:800;font-size:18px;color:#0b1f3a">Freedom Offers — War Room</div>
          <div style="color:#64748b;font-size:13px">${esc(r.title)} · ${new Date().toLocaleDateString()}</div>
        </div>
        ${r.comps ? `<div style="margin:10px 0 12px;color:#334155;line-height:1.5;font-size:13px">${r.comps}</div>` : ""}
        <div style="background:#fff5f5;border:2px solid #fecaca;border-radius:14px;padding:18px 22px;margin:0 0 14px;text-align:center;-webkit-print-color-adjust:exact;print-color-adjust:exact">
          ${(rLo && rHi) ? `
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#b91c1c">🎯 Negotiation range — open low, work up</div>
          <div style="font-size:40px;font-weight:800;line-height:1.1;margin-top:4px;color:#dc2626">${esc(money(rLo))} <span style="color:#f87171">→</span> ${esc(money(rHi))}</div>
          <div style="font-size:12px;color:#991b1b;margin-top:5px">Open at ${esc(money(rLo))} · never go past ${esc(money(rHi))}</div>
          <div style="margin-top:11px;padding-top:9px;border-top:1px solid #fecaca;font-size:13px;color:#334155">${esc(heroLabel)}: <b style="font-size:17px;color:#dc2626">${esc(money(heroVal))}</b> <span style="color:#b91c1c">— your ceiling, never past it</span></div>
          ` : `
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#b91c1c">🎯 ${esc(heroLabel)}</div>
          <div style="font-size:42px;font-weight:800;line-height:1.1;margin-top:3px;color:#dc2626">${esc(money(heroVal))}</div>
          `}
        </div>
        ${conflict}
        ${boxesHtml}
        ${askHtml}
        ${onMktHtml}
        ${devMktHtml}
        ${acceptedHtml}
        ${roiHtml}
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.5px;color:#94a3b8;margin:4px 0 4px">How the number breaks down</div>
        <table style="width:100%;border-collapse:collapse;font-size:13px;border:1px solid #e2e8f0;border-radius:8px;overflow:hidden">${rowsHtml}</table>
        ${repairsHtml}
        ${r.note ? `<p style="margin-top:14px;color:#64748b;font-size:12px;font-style:italic">${esc(r.note)}</p>` : ""}
        ${confAll.length ? `<p style="margin-top:8px;font-size:11px;font-weight:700;color:${confPct >= 80 ? "#047857" : confPct >= 50 ? "#b45309" : "#b91c1c"}">🎯 Offer confidence: ${confPct}% (${confAll.filter((c) => c.ok).length}/${confAll.length} evidence + checks)</p>` : ""}
        ${(() => { const items = KILL_CHECKS[checksKey] ?? []; const missing = items.filter((_, ci) => v(`kc_${checksKey}_${ci}`) !== "1"); return missing.length ? `<p style="margin-top:8px;color:#b45309;font-size:11px;font-weight:700">⚠️ Unverified at export: ${esc(missing.join(" · "))}</p>` : items.length ? `<p style="margin-top:8px;color:#047857;font-size:11px;font-weight:700">✅ All pre-send checks confirmed</p>` : ""; })()}
        <div style="margin-top:22px;padding-top:8px;border-top:1px solid #e2e8f0;text-align:center;color:#94a3b8;font-size:11px;-webkit-print-color-adjust:exact;print-color-adjust:exact">
          ${repName ? `✍️ Underwritten by <b style="color:#475569">${esc(repName)}</b> &nbsp;·&nbsp; ` : ""}🗓️ Comped on <b style="color:#475569">${esc(compDate)}</b> at ${esc(compTime)}${compSeconds != null ? ` &nbsp;·&nbsp; ⏱ Underwrite time: <b style="color:#475569">${esc(mmss(compSeconds))}</b>` : ""}<br>
          <span style="color:#cbd5e1">Re-comp every ~30 days — values move as new sales hit the market.</span>
        </div>
      </body></html>`);
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 250);
  }

  const reqDiv = "sm:col-span-2 mt-1 border-t border-red-100 pt-2 text-[11px] font-bold uppercase tracking-wide text-red-500";
  const optDiv = "sm:col-span-2 mt-1 border-t border-amber-100 pt-2 text-[11px] font-bold uppercase tracking-wide text-amber-500";
  const goodDiv = "sm:col-span-2 mt-1 border-t border-emerald-100 pt-2 text-[11px] font-bold uppercase tracking-wide text-emerald-600";
  // Numbered step header — fields flow top-to-bottom in the same order as the math,
  // so someone bad at math can just fill the form downward and read the receipt.
  const stepDiv = (num: number, title: string, hint?: string) => (
    <div className="sm:col-span-2 mt-2 border-t border-slate-200 pt-2.5">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-navy text-[12px] font-extrabold text-white">{num}</span>
        <span className="text-[13px] font-extrabold text-brand-navy">{title}</span>
      </div>
      {hint && <p className="mt-0.5 pl-8 text-[11px] text-slate-400">{hint}</p>}
    </div>
  );
  // Reused under both comps sections — explains why comps are GREEN (hard facts).
  const compsNote = "🟢 Green = hard facts — real, recent closed sales in the area, not speculation or hopeful pricing. Pull them, then verify each on the MLS / county records before recording all 3. Never send an offer that isn't backed by comps.";
  const legend = (
    <div className="sm:col-span-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold text-slate-400">
      <span className="cursor-help text-red-600" title="Required to give an MAO">🔴 required</span>
      <span className="cursor-help text-amber-600" title="Optional — refines the number">🟡 optional</span>
      <span className="cursor-help text-emerald-600" title="Hard facts — actual closed sales, not speculation">🟢 hard facts</span>
    </div>
  );

  // Fee-floor reference: the minimum assignment / novation fee to aim for at each ARV
  // band, with the band matching the current ARV highlighted. Same fee applies to both
  // exits. Keeps reps from under-charging on a pricey house or over-charging (and
  // lowballing the seller) on a cheap one.
  const feeTierTable = (basis: number, basisLabel: string) => {
    const fee = feeForArv(basis);
    return (
      <div className="sm:col-span-2 rounded-lg bg-amber-50/60 px-3 py-2 ring-1 ring-amber-200">
        <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-amber-700">📐 Minimum fee to aim for, by {basisLabel}{basis > 0 ? ` — yours: ${tierLabel(basis)} → ${money(fee)}` : ""}</div>
        <div className="grid grid-cols-3 gap-1 text-[11px] sm:grid-cols-6">
          {FEE_TIER_ROWS.map(([band, f]) => {
            const active = basis > 0 && fee === f;
            return (
              <div key={band} className={`flex flex-col rounded px-1.5 py-1 text-center ${active ? "bg-emerald-600 font-bold text-white" : "bg-white text-slate-600 ring-1 ring-slate-200"}`}>
                <span className="text-[10px]">{band}</span>
                <span className="font-bold">{money(f)}</span>
              </div>
            );
          })}
        </div>
        <p className="mt-1 text-[10px] italic text-amber-700/80">The floor scales with the property value — don&apos;t leave money on a high-value deal, and don&apos;t force a lowball offer chasing an oversized fee on a cheap one.</p>
      </div>
    );
  };

  // Repeatable additional-cost rows — 1 by default, "+ add another" for more line items.
  const additionalCosts = (prefix: string, count: number, setCount: (n: number) => void) => (
    <>
      <div className={optDiv}>Additional costs (cash-for-keys, eviction, liens…)</div>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="sm:col-span-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Field k={`${prefix}${i}`} label={count > 1 ? `Extra cost ${i + 1} ($)` : "Extra cost ($)"} prefix="$" placeholder="0" req="opt" />
          <Field k={`${prefix}Note${i}`} label="What is it?" placeholder="e.g. cash for keys" req="opt" />
        </div>
      ))}
      <div className="sm:col-span-2 flex items-center gap-3">
        <button type="button" onClick={() => setCount(count + 1)} className="rounded-lg bg-slate-100 px-3 py-1.5 text-[11px] font-bold text-slate-600 hover:bg-slate-200">+ Add another cost</button>
        {count > 1 && <button type="button" onClick={() => setCount(count - 1)} className="text-[11px] font-semibold text-slate-400 hover:text-red-500">− Remove last</button>}
      </div>
    </>
  );

  // Big-ticket repair checklist — check what's needed; the cost folds into rehab.
  const majorRepairs = () => (
    <div className="sm:col-span-2 rounded-lg bg-slate-50 p-2.5 ring-1 ring-slate-200">
      <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-500">Major / big-ticket repairs — check what&apos;s needed (cost adjustable)</div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
        {MAJOR.map(([key, label, def]) => {
          const fk = `maj_${key}`;
          const on = v(fk) !== "";
          return (
            <div key={key} className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={on} onChange={() => setV(fk, on ? "" : String(def))} className="h-4 w-4" />
              <span className="flex-1 text-slate-600">{label}</span>
              <div className="relative w-24">
                <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-xs text-slate-400">$</span>
                <input inputMode="decimal" value={v(fk)} onChange={set(fk)} placeholder={String(def)} className={`${inputCls} py-1 pl-5 text-xs`} />
              </div>
            </div>
          );
        })}
      </div>
      {majorTotal > 0 && <div className="mt-1 text-right text-[11px] font-semibold text-emerald-600">+ {money(majorTotal)} added to the rehab</div>}
    </div>
  );

  return (
    <FieldCtx.Provider value={{ v, set }}>
    <SideCalc />
    <div className="space-y-4">
      <div className="rounded-2xl bg-white p-4 ring-1 ring-slate-200">
        <span className="mb-0.5 block text-[11px] font-semibold text-slate-500">📍 Subject property address</span>
        <input value={v("subject")} onChange={set("subject")} placeholder="123 Main St, San Diego, CA 92101" className={`${inputCls} w-full`} />
      </div>

      {/* Comp timer — auto-starts on the first field edit; only stops when the offer is exported */}
      <div className="flex flex-wrap items-center gap-3 rounded-2xl bg-slate-900 p-4 text-white">
        <span className="text-sm font-semibold">⏱️ Comp timer</span>
        <span className={`rounded-lg px-3 py-1 font-mono text-2xl font-bold tabular-nums ${timerRunning || timerFinal != null ? "bg-emerald-500/25 text-emerald-200" : "bg-white/10 text-white"}`}>{mmss(timerElapsed)}</span>
        {!timerRunning && timerFinal == null && (
          <span className="text-xs text-slate-300">Starts automatically the moment you enter your first field. It runs until you <b>Export to CRM</b>.</span>
        )}
        {timerRunning && (
          <span className="text-xs font-semibold text-emerald-300">● Timing… stops when you Export to CRM</span>
        )}
        {!timerRunning && timerFinal != null && (
          <>
            <span className="text-sm font-semibold text-emerald-300">✓ Comped in {mmss(timerFinal)}</span>
            <button type="button" onClick={resetTimer} className="ml-auto rounded-lg bg-emerald-500 px-3 py-2 text-sm font-semibold hover:bg-emerald-600">▶ Time another comp</button>
          </>
        )}
        <span className="w-full text-[11px] text-slate-400">Every underwrite is timed automatically — it starts when you begin entering fields and stops when you export the offer. The time + comp date print at the bottom of the PDF.</span>
      </div>

      <div className="space-y-2">
        {(["Land", "Homes"] as const).map((g) => (
          <div key={g} className="flex flex-wrap items-center gap-2">
            <span className="w-14 shrink-0 text-[11px] font-bold uppercase tracking-wide text-slate-400">{g === "Land" ? "🌱 Land" : "🏠 Homes"}</span>
            {TABS.filter((t) => t.group === g).map((t) => (
              <button key={t.key} type="button" onClick={() => setTab(t.key)} className={`rounded-xl px-4 py-2 text-sm font-semibold transition ${tab === t.key ? "bg-brand-navy text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200"}`}>{t.emoji} {t.label}</button>
            ))}
          </div>
        ))}
      </div>
      <div className="flex items-start gap-2">
        <button type="button" onClick={() => setV("__info", v("__info") === "1" ? "" : "1")} className="shrink-0 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-500 hover:bg-slate-200">ℹ️ {v("__info") === "1" ? "hide" : "how this exit works"}</button>
        {v("__info") === "1" && <p className="text-xs text-slate-500">{TABS.find((t) => t.key === tab)!.blurb}</p>}
      </div>

      {(tab === "assignment" || isNovTab) && (
        <details className="rounded-xl bg-white p-3 ring-1 ring-slate-200">
          <summary className="cursor-pointer text-xs font-bold text-slate-600 hover:text-brand-navy">⚖️ Wholesale vs Novation — which exit fits this deal?</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead><tr className="text-left text-slate-400">
                <th className="py-1 pr-3"> </th><th className="px-2">🤝 Wholesale (Assignment)</th><th className="px-2">📋 Novation</th>
              </tr></thead>
              <tbody>
                {EXIT_COMPARE.map(([f, w, n]) => (
                  <tr key={f} className="border-t border-slate-100 align-top">
                    <td className="py-1.5 pr-3 font-semibold text-slate-600">{f}</td>
                    <td className="px-2 text-slate-600">{w}</td>
                    <td className="px-2 text-slate-600">{n}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Inputs */}
        <div className="grid grid-cols-1 gap-3 rounded-2xl bg-white p-4 ring-1 ring-slate-200 sm:grid-cols-2">
          {tab === "assignment" && (
            <>
              {legend}
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-red-600">Market tier (% of ARV the end buyer supports)</span>
                <select value={marketPct} onChange={set("marketPct")} className={`${inputCls} border-red-300`}>{MARKET_TIERS.map(([val, l]) => <option key={val} value={val}>{l}</option>)}</select>
              </label>
              <details className="sm:col-span-2 rounded-lg bg-slate-50 p-2 ring-1 ring-slate-200">
                <summary className="cursor-pointer text-[11px] font-bold text-slate-600 hover:text-brand-navy">📍 Which market tier should I pick?</summary>
                <div className="mt-2 space-y-2">
                  {MARKET_GUIDE.map(([name, desc, ex]) => (
                    <div key={name} className="text-[11px] leading-snug">
                      <div className="font-bold text-slate-700">{name}</div>
                      <div className="text-slate-500">{desc}</div>
                      <div className="text-slate-400"><span className="font-semibold">e.g.</span> {ex}</div>
                    </div>
                  ))}
                  <p className="text-[10px] italic text-slate-400">Higher tier = more desirable market = offer a higher % of ARV (the flipper accepts a thinner margin because the resale is fast and certain).</p>
                  <div className="rounded-lg bg-emerald-50 px-2.5 py-2 text-[11px] leading-snug text-emerald-800 ring-1 ring-emerald-200">
                    <b>🏗️ Selling to a developer / tear-down buyer?</b> Go higher — <b>80–88%</b>. Developers pay MORE than flippers because they&apos;re buying the LOT (they&apos;re not backing out a rehab-and-resell margin). Using a flipper tier (70–75%) on a developer deal underprices the offer and gets a &quot;no&quot; from the seller. If the cash number still can&apos;t win the seller, pivot to <b>Novation</b> — it lets you offer them the most.
                  </div>
                </div>
              </details>
              <Field k="arv" label="ARV" prefix="$" placeholder="350,000" req="need" />
              {canPullComps && (
                <div className="sm:col-span-2">
                  <button type="button" disabled={rcBusy} onClick={() => pullRentcast(false)} className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-700 disabled:opacity-50">🔎 RentCast: pull ARV &amp; comps</button>
                  {rcMsg && <p className="mt-1 text-[11px] text-slate-500">{rcMsg}</p>}
                </div>
              )}
              {/* 🏡 ADU potential — adding an ADU raises the ARV, so we can offer more */}
              <div className="sm:col-span-2 rounded-lg bg-amber-50 p-2.5 ring-1 ring-amber-200">
                <label className="flex cursor-pointer items-center gap-2 text-[12px] font-bold text-amber-800">
                  <input type="checkbox" checked={aduOn} onChange={(e) => setV("aduOn", e.target.checked ? "1" : "")} className="h-4 w-4 accent-amber-600" />
                  🏡 This lot can add an ADU (raises the value → we can offer more)
                </label>
                {aduOn && (
                  <div className="mt-2 grid grid-cols-2 gap-2">
                    <Field k="aduAdd" label="ADU adds to ARV" prefix="$" placeholder="150,000" />
                    <Field k="aduCost" label="ADU build cost" prefix="$" placeholder="120,000" />
                    <div className="col-span-2 rounded-md bg-white px-2.5 py-1.5 text-[11px] leading-snug text-slate-600 ring-1 ring-amber-200">
                      ADU lifts the ARV to <b className="text-slate-800">{money(arvEff)}</b> and changes your max offer by <b className={aduUplift >= 0 ? "text-emerald-700" : "text-red-600"}>{aduUplift >= 0 ? "+" : ""}{money(aduUplift)}</b> <span className="text-slate-400">(added value × {marketPct}% − build cost). Only use if the buyer would actually build it.</span>
                    </div>
                  </div>
                )}
              </div>
              <div className="flex items-end gap-2">
                <div className="flex-1"><Field k="aFee" label="Assignment fee" prefix="$" placeholder={suggestedFee ? suggestedFee.toLocaleString() : "15,000"} req="need" /></div>
                {suggestedFee > 0 && <button type="button" onClick={() => setV("aFee", String(suggestedFee))} className="mb-0.5 shrink-0 rounded-lg bg-emerald-100 px-2.5 py-2 text-[11px] font-bold text-emerald-700 hover:bg-emerald-200" title={`Tiered minimum for ${tierLabel(arv)} ARV`}>Use {money(suggestedFee)}</button>}
              </div>
              {feeTierTable(arv, "ARV")}
              <div className={reqDiv}>Repairs (required) — square feet × condition</div>
              <Field k="sqft" label="Square feet" req="need" />
              <label><span className="mb-0.5 block text-[11px] font-semibold text-red-600">Condition ($/sf)</span>
                <select value={v("rehabSf")} onChange={set("rehabSf")} className={`${inputCls} border-red-300`}>{REHAB_LEVELS.map(([val, l]) => <option key={val || "x"} value={val}>{l}</option>)}</select>
              </label>
              {rehabDesc(v("rehabSf")) && <p className="sm:col-span-2 -mt-1 text-[11px] italic text-slate-500">📋 {rehabDesc(v("rehabSf"))}</p>}
              {majorRepairs()}
              <div className={optDiv}>Optional — refine the offer</div>
              <Field k="aHoa" label="HOA / special dues ($)" prefix="$" placeholder="0" req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">💡 No need to enter the flipper&apos;s holding or money costs — the market tier % already builds in their carry and profit. Detailed money-cost math lives on the Flip / Wholetail tab.</p>

              <button type="button" onClick={() => setV("aDblClose", aDblOn ? "" : "1")} className={`sm:col-span-2 rounded-xl px-4 py-2.5 text-left text-sm font-semibold ring-1 transition ${aDblOn ? "bg-amber-100 text-amber-900 ring-amber-300" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-amber-50"}`}>
                🔁 Double close? {aDblOn ? "ON — closing costs added below" : "Tap if the seller won't let us assign"}
                <span className="mt-0.5 block text-[11px] font-normal">{aDblOn ? `We cover the seller's closing on A→B + our seller-side on B→C (${DBL_PCT}% each) = ${money(aDblCost)} extra cost.` : "One tap recalculates the max offer with both closings we'd cover."}</span>
              </button>
              {additionalCosts("aExtra", aExtraN, setAExtraN)}
              <div className={goodDiv}>🟢 ARV comps (required · addr · sold $ · days on market)</div>
              <p className="sm:col-span-2 -mt-1 text-[11px] text-emerald-600">{compsNote}</p>
              {[1, 2, 3].map((i) => (
                <div key={i} className="sm:col-span-2 grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <Field k={`comp${i}`} label={`Comp ${i} address`} span={2} req="good" />
                  <Field k={`comp${i}p`} label="Sold $" prefix="$" req="good" />
                  <Field k={`comp${i}d`} label="DOM" req="good" />
                </div>
              ))}
            </>
          )}
          {tab === "developer" && (
            <>
              {legend}
              {stepDiv(1, "How are we pricing this lot?", "Know the builder's buy box → price from it (John's infill way). No box → comp what developers paid for lots (Lux way).")}
              <div className="sm:col-span-2 flex gap-2">
                <button type="button" onClick={() => setV("devMode", "buybox")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${devMode === "buybox" ? "bg-brand-navy text-white ring-brand-navy" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"}`}>🎯 Known buy box<span className="block text-[10px] font-normal opacity-80">box − our fee − closing</span></button>
                <button type="button" onClick={() => setV("devMode", "")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${devMode === "comps" ? "bg-brand-navy text-white ring-brand-navy" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"}`}>📊 Comp the lot<span className="block text-[10px] font-normal opacity-80">developer $/acre − spread</span></button>
              </div>
              {devMode === "buybox" && (<>
                <div className={reqDiv}>The builder&apos;s buy box — price first, work backward</div>
                <Field k="devBox" label="Buy-box price for a lot like this ($ — what the builder pays)" prefix="$" span={2} req="need" />
                <Field k="devBoxFee" label="Our fee ($ — infill standard 10–20k)" prefix="$" placeholder="15,000" req="opt" />
                <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">🎯 John&apos;s rule: lock it up at <b>buy-box price − our fee − closing</b>. Know the box BEFORE the seller call — it&apos;s on Vetted Buyers → land buy-box (Dalamar, Goodall, Goodwin…). A lot with no matching box is a comp exercise, not a deal.</p>
              </>)}
              {devMode === "comps" && (<>
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-red-600">Area has luxury new builds selling $2M+?</span>
                <select value={v("devLux") || "1"} onChange={set("devLux")} className={`${inputCls} border-red-300`}>
                  <option value="1">Yes — developers are building here</option>
                  <option value="">No — no developer demand (kill it)</option>
                </select>
              </label>
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-slate-500">Waterfront lot?</span>
                <select value={v("devWater")} onChange={set("devWater")} className={inputCls}>
                  <option value="">No</option>
                  <option value="1">Yes — use ONLY waterfront comps</option>
                </select>
              </label>
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-slate-500">View lot? (hilltop / ocean / city view)</span>
                <select value={v("devView")} onChange={set("devView")} className={inputCls}>
                  <option value="">No — standard lot</option>
                  <option value="1">Yes — use ONLY comps with the same view / hilltop</option>
                </select>
              </label>
              {devView && <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">👀 A view/hilltop drives a big price premium — every comp above must be the same style AND the same view (a flat lot won&apos;t compare).</p>}
              </>)}
              <Field k="devAsk" label="Seller's asking price ($)" prefix="$" placeholder="1,250,000" req="opt" />
              {/* Subject lot size + auto acres ↔ sq ft converter */}
              <div className="sm:col-span-2 grid grid-cols-3 gap-2">
                <Field k="devLotSize" label="Subject lot size" placeholder="0.42" req="good" span={2} />
                <label><span className="mb-0.5 block text-[11px] font-semibold text-emerald-600">Unit</span>
                  <select value={v("devLotUnit") || "acres"} onChange={set("devLotUnit")} className={`${inputCls} border-emerald-300`}>
                    <option value="acres">acres</option><option value="sqft">sq ft</option>
                  </select>
                </label>
              </div>
              {n("devLotSize") > 0 && <p className="sm:col-span-2 -mt-1 rounded-lg bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-700 ring-1 ring-emerald-100">📐 {acresLabel(n("devLotSize"), v("devLotUnit") || "acres")}</p>}
              <Field k="devBuild" label="Buildable area after setbacks / cul-de-sac — optional" span={2} req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">💡 Value the <b>buildable</b> land, not the paper lot. On a main road (3+ lanes / yellow center lines)? It&apos;s worth less.</p>

              {devMode === "comps" && (<>
              <div className={goodDiv}>🟢 Comps — what the DEVELOPER bought each lot for, by lot size</div>
              <p className="sm:col-span-2 -mt-1 text-[11px] text-emerald-600">Pull for-sale + sold comps near the subject. For each, open its <b>sale history</b> and use what the developer <b>PAID for the raw lot</b> before they built — <b>not</b> the current/sold price (that includes the build). Enter that price + the lot size; we turn it into $/acre and apply it to the subject lot. Year built isn&apos;t used in the math — it&apos;s just a double-check.</p>
              {[1, 2, 3].map((i) => {
                const c = devComp(i);
                return (
                  <div key={i} className="sm:col-span-2 rounded-lg border border-emerald-100 bg-emerald-50/30 p-2">
                    <div className="mb-1 flex items-center gap-2">
                      <span className="text-[11px] font-bold text-emerald-700">Comp {i}</span>
                      <select value={v(`devC${i}Status`) || "sold"} onChange={set(`devC${i}Status`)} className="rounded border border-emerald-200 bg-white px-1.5 py-0.5 text-[11px]">
                        <option value="sold">Sold</option><option value="forsale">For sale</option>
                      </select>
                      {c.perAcre > 0 && <span className="ml-auto rounded bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">{money(c.perAcre)}/acre</span>}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      <label className="col-span-2"><span className="mb-0.5 block text-[10px] font-semibold text-emerald-600">Developer bought lot for ($)</span><input inputMode="decimal" value={v(`devC${i}Price`)} onChange={set(`devC${i}Price`)} placeholder="raw-lot purchase $" className={inputCls} /></label>
                      <label><span className="mb-0.5 block text-[10px] font-semibold text-emerald-600">Lot size</span><input inputMode="decimal" value={v(`devC${i}Lot`)} onChange={set(`devC${i}Lot`)} placeholder="0.40" className={inputCls} /></label>
                      <label><span className="mb-0.5 block text-[10px] font-semibold text-emerald-600">Unit</span><select value={v(`devC${i}Unit`) || "acres"} onChange={set(`devC${i}Unit`)} className={inputCls}><option value="acres">acres</option><option value="sqft">sq ft</option></select></label>
                      <label><span className="mb-0.5 block text-[10px] font-semibold text-emerald-600">Bought in (year)</span><input inputMode="numeric" value={v(`devC${i}BuyYr`)} onChange={set(`devC${i}BuyYr`)} placeholder="2022" className={inputCls} /></label>
                      <label><span className="mb-0.5 block text-[10px] font-semibold text-slate-400">Year built (check)</span><input value={v(`devC${i}Yr`)} onChange={set(`devC${i}Yr`)} placeholder="optional" className={inputCls} /></label>
                      {c.yrs > 0 && <span className="col-span-2 self-center text-[10px] font-semibold text-emerald-600">📈 grown {c.yrs} yr{c.yrs > 1 ? "s" : ""} @ {Math.round(devGrow * 1000) / 10}%/yr → {money(c.perAcre)}/acre today</span>}
                    </div>
                  </div>
                );
              })}

              <Field k="devGrow" label="Market growth %/yr (auto-grows old comp buys to today)" suffix="%" placeholder="4.5" span={2} req="opt" />
              </>)}

              {devMode === "comps" && <div className={optDiv}>Set your fee spread + opening</div>}
              {devMode === "comps" ? (<label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-amber-600">Spread below dispo = your fee (Lux Blueprint target $100k–150k)</span>
                <select value={v("devSpread") || "100000"} onChange={set("devSpread")} className={`${inputCls} border-amber-200`}>
                  <option value="150000">$150,000 — safest, biggest fee</option>
                  <option value="100000">$100,000 — target</option>
                  <option value="50000">$50,000 — most aggressive (least we take)</option>
                </select>
              </label>) : null}

              {/* Only two developer structures exist (Jon 2026-09-27): assignment
                  (developer covers ALL closing costs, like the house cash offer)
                  or a double close (two escrows, we pay both seller sides). */}
              <div className="sm:col-span-2">
                <span className="mb-1 block text-[11px] font-semibold text-slate-500">Deal structure</span>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setV("devDblClose", "")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${!devDblOn ? "bg-brand-navy text-white ring-brand-navy" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"}`}>🏷 Assignment<span className="block text-[10px] font-normal opacity-80">developer covers all closings</span></button>
                  <button type="button" onClick={() => setV("devDblClose", "1")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${devDblOn ? "bg-amber-500 text-white ring-amber-500" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-amber-50"}`}>🔁 Double close<span className="block text-[10px] font-normal opacity-80">seller won&apos;t assign — {DBL_PCT}% × both escrows</span></button>
                </div>
              </div>
            </>
          )}
          {tab === "cash_land" && (
            <>
              {legend}
              {stepDiv(1, "The parcel", "What the seller wants and how big it is. Get their number FIRST — never comp blind.")}
              <Field k="clAsk" label="Seller's asking price ($)" prefix="$" placeholder="120,000" req="opt" />
              <Field k="clLot" label="Lot size (e.g. 0.25 ac / 10,000 sf)" span={2} req="opt" />
              {canPullComps && (
                <div className="sm:col-span-2">
                  <button type="button" disabled={rcBusy} onClick={() => pullRentcast(true)} className="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-sky-700 disabled:opacity-50">🔎 RentCast: pull land value &amp; comps</button>
                  <span className="ml-2 text-[10px] text-slate-400">reuses this ZIP&apos;s saved comps for free when available</span>
                  {rcMsg && <p className="mt-1 text-[11px] text-slate-500">{rcMsg}</p>}
                  {rcCached && !rcBusy && (
                    <button type="button" onClick={() => pullRentcast(true, true)} className="mt-1 text-[11px] font-semibold text-sky-600 underline hover:text-sky-700">↻ Pull fresh instead (uses 1 of the 50/month)</button>
                  )}
                </div>
              )}

              {stepDiv(2, "Are there SOLD land comps nearby?", "Sales in the area → comp them. Nothing sold nearby → go BLIND off the assessed value / EMV.")}
              <div className="sm:col-span-2 flex gap-2">
                <button type="button" onClick={() => setV("clMode", "")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${clMode === "comps" ? "bg-brand-navy text-white ring-brand-navy" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"}`}>📊 Sales in the area<span className="block text-[10px] font-normal opacity-80">comp the sold parcels</span></button>
                <button type="button" onClick={() => setV("clMode", "blind")} className={`flex-1 rounded-xl px-3 py-2.5 text-sm font-bold ring-1 transition ${clMode === "blind" ? "bg-brand-navy text-white ring-brand-navy" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-slate-100"}`}>🕶️ No sales nearby<span className="block text-[10px] font-normal opacity-80">blind: ⅓ of EMV / assessed</span></button>
              </div>
              {clMode === "comps" ? (
                <>
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="sm:col-span-2 grid grid-cols-[1.5fr_0.9fr_0.8fr] gap-2">
                      <Field k={`clC${i}`} label={`${["①", "②", "③"][i - 1]} Land sale — sold $`} prefix="$" req="good" />
                      <Field k={`clC${i}A`} label="Acres" req="good" />
                      <Field k={`clC${i}J`} label="Adjust" suffix="%" req="opt" />
                    </div>
                  ))}
                  <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">Adjust makes a comp match your land: <b>+10</b> if yours is better (road access, power, views), <b>−15</b> if yours is worse (landlocked, wet, odd shape). Leave 0 when they&apos;re alike. With acres entered, we price by <b>median adjusted $/acre × your acres</b> — comp against parcels close to your size ($/acre is not linear).</p>
                </>
              ) : (
                <>
                  <Field k="clAssessed" label="County assessed value ($ — the blind base)" prefix="$" span={2} req="need" />
                  <Field k="clEmv" label="Est. market value ($ — optional, used over assessed)" prefix="$" span={2} req="opt" />
                  <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">🕶️ Blind rule: with nothing sold nearby, offer ~⅓ of the best value estimate you have. The assessed value is the floor of truth; an EMV (Zillow/agent) refines it. Stay conservative — you can always come up.</p>
                </>
              )}

              {stepDiv(3, "Hunter's offer caps — the LOWEST wins", "The offer must pass every cap you can check: ~33% of value (all-in), under the county assessed value, and under the cheapest active listing.")}
              <Field k="clPct" label={`① Offer as % of ${clMode === "blind" ? "EMV / assessed" : "avg land value"}`} suffix="%" placeholder="33" req="opt" />
              <Field k="clCloseCost" label={closeCostN > 0 ? `Our closing cost (avg of ${closeCostN} actual closing${closeCostN === 1 ? "" : "s"})` : "Our closing cost (all-in rule)"} prefix="$" placeholder="1,500" req="opt" />
              {clMode === "comps" && <Field k="clAssessed" label="② County assessed value ($)" prefix="$" placeholder="from the assessor" req="good" />}
              <Field k="clCheapest" label={`${clMode === "comps" ? "③" : "②"} Cheapest ACTIVE listing ($)`} prefix="$" placeholder="Zillow, land nearby" req="good" />


              <button type="button" onClick={() => setV("clDblClose", clDblOn ? "" : "1")} className={`sm:col-span-2 rounded-xl px-4 py-2.5 text-left text-sm font-semibold ring-1 transition ${clDblOn ? "bg-amber-100 text-amber-900 ring-amber-300" : "bg-slate-50 text-slate-600 ring-slate-200 hover:bg-amber-50"}`}>
                🔁 Double close? {clDblOn ? "ON — closing costs added below" : "Tap if the seller won't let us assign"}
                <span className="mt-0.5 block text-[11px] font-normal">{clDblOn ? `We cover the seller's closing on A→B + our seller-side on B→C (${DBL_PCT}% each) = ${money(clDblCost)} extra cost.` : "One tap recalculates the max offer with both closings we'd cover."}</span>
              </button>
              <AcreQuickRef />
            </>
          )}
          {tab === "note_land" && (
            <>
              {legend}
              {stepDiv(1, "The note", "Sell the parcel on terms — the price, what they put down, and the note you carry.")}
              <Field k="sfPrice" label="Sale price" prefix="$" placeholder="25,000" req="need" />
              <Field k="sfDown" label="Down payment" prefix="$" placeholder="2,500" req="need" />
              <Field k="sfRate" label="Interest rate (per year)" suffix="%" placeholder="10" req="opt" />
              <Field k="sfYears" label="Term (years)" placeholder="5" req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">Interest is calculated monthly on the remaining balance (standard amortization). The buyer pays you directly each month.</p>
              <div className="sm:col-span-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => { setV("sfPrice", ""); setV("sfDown", ""); setV("sfRate", ""); setV("sfYears", ""); setV("sfAll", ""); }} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-600 hover:bg-slate-50">Reset to defaults</button>
                <button type="button" onClick={async () => { if (!sfRows.length) return; const txt = `Seller financing: ${money(sfPrice)} price, ${money(sfDown)} down, ${money(sfPrincipal)} financed at ${sfRate.toFixed(2)}% over ${sfYears} years = ${money2(sfMonthly)}/mo for ${sfRows.length} months (total interest ${money(sfTotalInt)}).`; try { await navigator.clipboard.writeText(txt); alert("Summary copied."); } catch { window.prompt("Copy this:", txt); } }} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-600 hover:bg-slate-50">📋 Copy summary</button>
                <button type="button" onClick={() => { if (!sfRows.length) return; const q = (x: string | number) => `"${String(x).replace(/"/g, '""')}"`; const lines: (string | number)[][] = [["Payment #", "Payment", "Principal", "Interest", "Balance"]]; sfRows.forEach((r) => lines.push([r.n, r.pay.toFixed(2), r.prin.toFixed(2), r.interest.toFixed(2), r.bal.toFixed(2)])); const csv = lines.map((r) => r.map(q).join(",")).join("\n"); const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = "seller-financing-schedule.csv"; a.click(); }} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[13px] font-medium text-slate-600 hover:bg-slate-50">⭳ Export schedule (CSV)</button>
              </div>
              <AcreQuickRef />
            </>
          )}
          {isNovTab && (
            <>
              {legend}
              {nPropType === "land" && <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">🌱 Land novation: we list the parcel at EMV backed by what has SOLD in the area. Expect <b>3–6 months minimum</b> on market — set the seller&apos;s timeline expectation up front. No sold comps = a blind listing (flagged below).</p>}
              <div className="sm:col-span-2 flex items-end gap-2">
                <div className="flex-1"><Field k="nList" label="List price (similar-condition value · EMV for land)" prefix="$" placeholder="420,000" req="need" /></div>
                {suggestedList > 0 && (
                  <button type="button" onClick={() => setV("nList", String(suggestedList))} className="mb-0.5 shrink-0 rounded-lg bg-emerald-100 px-3 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-200" title="Lowest comp — most conservative to sell under 90 days">Use {money(suggestedList)}</button>
                )}
              </div>
              {suggestedList > 0 && (
                <div className="sm:col-span-2 rounded-lg bg-emerald-50 px-3 py-2 ring-1 ring-emerald-200">
                  <div className="text-[11px] font-bold uppercase tracking-wide text-emerald-700">🏷️ Recommended MLS list price</div>
                  <div className="text-lg font-extrabold text-emerald-700">{money(suggestedList)}</div>
                  <div className="text-[11px] text-emerald-600">Your lowest as-is comp — list here to sell in under 90 days. Enter it as the list price above (or adjust).</div>
                </div>
              )}
              <div className="sm:col-span-2 flex items-end gap-2">
                <div className="flex-1"><Field k="nMinFee" label="Our minimum fee" prefix="$" placeholder={novSuggestedFee ? novSuggestedFee.toLocaleString() : "15,000"} req="need" /></div>
                {novSuggestedFee > 0 && <button type="button" onClick={() => setV("nMinFee", String(novSuggestedFee))} className="mb-0.5 shrink-0 rounded-lg bg-emerald-100 px-2.5 py-2 text-[11px] font-bold text-emerald-700 hover:bg-emerald-200" title={`Tiered minimum for ${tierLabel(novFeeBasis)} value`}>Use {money(novSuggestedFee)}</button>}
              </div>
              {feeTierTable(novFeeBasis, "similar-condition value (EMV for land)")}
              <Field k="nComm" label="Agent commission" suffix="%" placeholder="5" req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">📌 Baked in automatically: we use your full list price as the expected sale, and cover the seller-side closing ({nSellerClosePct}% — the market default) — never the buyer&apos;s.</p>
              <Field k="nReserve" label="Reserve — misc + lender repairs ($)" prefix="$" placeholder="0" req="opt" />
              <Field k="nRepairCredit" label="Buyer repair credit" prefix="$" req="opt" />
              <Field k="nHoa" label="Monthly HOA ($)" prefix="$" placeholder="0" req="opt" />
              <Field k="nHoldMonths" label="Months on market" placeholder="2" req="opt" />
              {additionalCosts("nExtra", nExtraN, setNExtraN)}
              <div className={goodDiv}>🟢 As-is comparables (required · addr · sold $ · days on market)</div>
              <p className="sm:col-span-2 -mt-1 text-[11px] text-emerald-600">{compsNote}</p>
              {[1, 2, 3].map((i) => (
                <div key={i} className="sm:col-span-2 grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <Field k={`nComp${i}`} label={`Comp ${i} address`} span={2} req="good" />
                  <Field k={`nComp${i}p`} label="Sold $" prefix="$" req="good" />
                  <Field k={`nComp${i}d`} label="DOM" req="good" />
                </div>
              ))}
            </>
          )}
          {tab === "creative" && (
            <>
              {legend}
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-slate-500">Structure</span>
                <select value={v("cType") || "Seller finance"} onChange={set("cType")} className={inputCls}><option>Seller finance</option><option>Subject-to</option></select>
              </label>
              <div className={reqDiv}>Terms agreed with the seller (we assign these — the end buyer assumes them)</div>
              {(v("cType") || "Seller finance") === "Subject-to" ? (
                <>
                  <Field k="cLoan" label="Loan balance assumed" prefix="$" req="need" />
                  <Field k="cPmt" label="Monthly payment (PITI)" prefix="$" req="need" />
                  <Field k="cDown" label="Down to seller (if any)" prefix="$" req="opt" />
                  <Field k="cTerm" label="Notes / term" req="opt" />
                </>
              ) : (
                <>
                  <Field k="cPrice" label="Agreed price" prefix="$" req="need" />
                  <Field k="cDown" label="Down to seller (if any)" prefix="$" req="need" />
                  <Field k="cPmt" label="Monthly to seller" prefix="$" req="need" />
                  <Field k="cTerm" label="Term (e.g. 60 mo / balloon 5yr)" req="need" />
                </>
              )}
              <div className={reqDiv}>Our money — assignment fee + down-payment markup</div>
              <p className="sm:col-span-2 -mt-1 text-[11px] text-slate-500">We collect a bigger down from the end buyer than we owe the seller and keep the spread (e.g. seller down $5k → tell the end buyer $10–15k), plus our assignment fee.</p>
              <Field k="cFee" label="Our assignment fee (to end buyer)" prefix="$" placeholder="15,000" req="need" />
              <Field k="cBuyerDown" label="Down we charge the end buyer" prefix="$" placeholder="15,000" req="need" />
              <div className={optDiv}>🎁 Can an end buyer cash-flow these terms?</div>
              <Field k="cRent" label="Market rent for this house ($/mo)" prefix="$" placeholder="2,400" req="good" />
              <Field k="cCFTarget" label="Cashflow the buyer needs ($/mo)" prefix="$" placeholder="300" req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">💡 The end buyer&apos;s max monthly = rent − their cashflow target. If the payment we locked is ABOVE that, the terms won&apos;t assign — renegotiate before signing. (Sub-to PITI covers taxes/insurance; on seller-finance P&amp;I, leave extra cushion.)</p>
            </>
          )}
          {tab === "listing" && (
            <>
              {legend}
              <Field k="lList" label="List price" prefix="$" span={2} req="need" />
              <Field k="lComm" label="Listing-side commission" suffix="%" placeholder="2.5" req="opt" />
              <Field k="lRef" label="Referral fee (% of commission)" suffix="%" placeholder="25" req="opt" />
              <Field k="lFlat" label="…or flat marketing fee (overrides)" prefix="$" span={2} placeholder="2,500" req="opt" />
            </>
          )}
          {tab === "flip" && (
            <>
              {legend}
              {stepDiv(1, "What's it worth fixed up?", "The ARV — what it sells for AFTER the flip. Back it with 3 real sold comps.")}
              <Field k="arv" label="ARV — fixed-up value" prefix="$" placeholder="350,000" span={2} req="need" />
              <p className="sm:col-span-2 -mt-1 text-[11px] text-emerald-600">{compsNote}</p>
              {[1, 2, 3].map((i) => (
                <div key={i} className="sm:col-span-2 grid grid-cols-1 gap-2 sm:grid-cols-4">
                  <Field k={`comp${i}`} label={`Comp ${i} address`} span={2} req="good" />
                  <Field k={`comp${i}p`} label="Sold $" prefix="$" req="good" />
                  <Field k={`comp${i}d`} label="DOM" req="good" />
                </div>
              ))}
              {stepDiv(2, "What will the repairs cost?", "Type a bid if you have one; otherwise sqft × condition estimates it. Tap the big-ticket items that apply.")}
              <Field k="fRehab" label="Contractor bid / known rehab cost ($ — optional)" prefix="$" span={2} req="need" />
              <Field k="sqft" label="Square feet" req="need" />
              <label><span className="mb-0.5 block text-[11px] font-semibold text-red-600">Condition ($/sf)</span>
                <select value={v("rehabSf")} onChange={set("rehabSf")} className={`${inputCls} border-red-300`}>{REHAB_LEVELS.map(([val, l]) => <option key={val || "x"} value={val}>{l}</option>)}</select>
              </label>
              {rehabDesc(v("rehabSf")) && <p className="sm:col-span-2 -mt-1 text-[11px] italic text-slate-500">📋 {rehabDesc(v("rehabSf"))}</p>}
              {majorRepairs()}
              {stepDiv(3, "What does it cost to hold & sell?", "Flippers average 4–6 months depending on the work, crew speed, market & listing season. Carry costs scale with the months you set.")}
              <Field k="fHold" label="Months they'll hold it (avg 4–6)" placeholder="6" req="opt" />
              <Field k="fComm" label="Realtor commission (% of ARV)" suffix="%" placeholder="3" req="opt" />
              <Field k="fClosing" label="Closing costs (% of ARV)" suffix="%" placeholder="2" req="opt" />
              <Field k="fCarry" label="Utilities / taxes / insurance (% of ARV per YEAR)" suffix="%" placeholder="2" req="opt" />
              <Field k="fHoa" label="Monthly HOA ($)" prefix="$" req="opt" />
              <Field k="fPm" label="Project manager / misc ($)" prefix="$" req="opt" />
              {stepDiv(4, "What does their money cost?", "Flippers almost never pay true cash — they use hard/private money. Leave the loan blank and we auto-assume 85% of the purchase + all of the rehab. Pick a lender preset to fill the rate, points & fee.")}
              <label className="sm:col-span-2"><span className="mb-0.5 block text-[11px] font-semibold text-slate-500">Lender preset (fills rate / points / fee)</span>
                <select value={v("fLender")} onChange={(e) => { const L = LENDERS[e.target.value]; setF((p) => ({ ...p, fLender: e.target.value, ...(L ? { fRate: L.rate, fPoints: L.points, fSvc: L.svc } : {}) })); }} className={inputCls}>
                  <option value="">— custom —</option>
                  {Object.keys(LENDERS).map((k) => <option key={k} value={k}>{k}</option>)}
                </select>
              </label>
              <Field k="fLoan" label="Loan amount (blank = auto-estimate)" prefix="$" req="opt" />
              <Field k="fRate" label="Interest rate" suffix="%" placeholder="10" req="opt" />
              <Field k="fPoints" label="Points" suffix="%" placeholder="1" req="opt" />
              <Field k="fSvc" label="Service fee ($)" prefix="$" req="opt" />
              <Field k="fGap" label="Gap loan amount ($)" prefix="$" req="opt" />
              <Field k="fGapRate" label="Gap interest rate" suffix="%" placeholder="15" req="opt" />
              {stepDiv(5, "What does the flipper need to make?", "Their minimum profit to say yes — plus any commission credit they get back at purchase.")}
              <Field k="fMinProfit" label="Flipper's minimum profit" prefix="$" placeholder="30,000" req="opt" />
              <Field k="fPurchCredit" label="Purchase commission credit ($)" prefix="$" req="opt" />
              <div className={optDiv}>Profit check (optional)</div>
              <Field k="fPurchase" label="Your purchase price ($)" prefix="$" span={2} req="opt" />
            </>
          )}
          {tab === "rental" && (
            <>
              {legend}
              {stepDiv(1, "The property", "What it costs and what it rents for. That's most of the math.")}
              <Field k="rPrice" label="Purchase price (defaults to ARV)" prefix="$" placeholder={arv ? arv.toLocaleString() : "350,000"} req="need" />
              <Field k="rRent" label="Expected monthly rent" prefix="$" placeholder="2,400" req="need" />
              {stepDiv(2, "What the landlord pays each year", "Taxes + insurance + HOA, plus the standard set-asides (defaults are industry-normal — leave them unless you know better).")}
              <Field k="rTax" label="Annual property tax ($ — blank = auto)" prefix="$" req="opt" />
              <Field k="rTaxRate" label="Tax rate %/yr (auto = price × this)" suffix="%" placeholder="1.0" req="opt" />
              <p className="sm:col-span-2 -mt-1 text-[10px] italic text-slate-400">💡 Taxes REASSESS at the sale price — don&apos;t trust the seller&apos;s old bill. Leave tax blank and we estimate price × the rate.</p>
              <Field k="rIns" label="Annual insurance ($)" prefix="$" req="opt" />
              <Field k="rHoa" label="Monthly HOA ($)" prefix="$" placeholder="0" req="opt" />
              <Field k="rVac" label="Vacancy set-aside" suffix="%" placeholder="5" req="opt" />
              <Field k="rMgmt" label="Property management" suffix="%" placeholder="8" req="opt" />
              <Field k="rMaint" label="Maintenance / capex" suffix="%" placeholder="8" req="opt" />
              {stepDiv(3, "What return does the buyer want?", "Their target cap rate. The max offer is the price where this deal still hits it.")}
              <Field k="rTargetCap" label="Target cap rate" suffix="%" placeholder="7" span={2} req="opt" />
              {stepDiv(4, "🎁 Wrap & assign — the terms we can lock up", "Lock seller-finance / sub-to terms, wrap them, assign to a cash-flowing end buyer. Our payment to the seller must sit BELOW their max — the gap is our monthly spread.")}
              <Field k="rWrapCF" label="End buyer's cashflow target ($/mo)" prefix="$" placeholder="300" req="opt" />
              <Field k="rSellerPmt" label="Our monthly payment on locked terms ($)" prefix="$" placeholder="0" req="opt" />
              {stepDiv(5, "🏦 BRRRR check — can they refi out?", "BRRRR buyers refinance at ~75% of ARV to pull their cash back. Price + rehab must fit under that or their money stays stuck in the deal.")}
              <Field k="rArv" label="ARV — fixed-up value ($)" prefix="$" placeholder={arv ? arv.toLocaleString() : "400,000"} req="opt" />
              <Field k="rRehab" label="Rehab cost ($)" prefix="$" placeholder="0" req="opt" />
            </>
          )}
        </div>

        {/* Results */}
        <div className="rounded-2xl bg-gradient-to-b from-slate-50 to-white p-4 ring-1 ring-slate-200">
          {/* Offer confidence — evidence + verifications, advisory */}
          {confAll.length > 0 && (
            <div className="mb-3 rounded-xl bg-white p-3 ring-1 ring-slate-200">
              <div className="flex items-center gap-3">
                <span className="text-[11px] font-extrabold uppercase tracking-wide text-slate-400">Offer confidence</span>
                <div className="h-2.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                  <div className={`h-full rounded-full transition-all ${confTone === "good" ? "bg-emerald-500" : confTone === "warn" ? "bg-amber-400" : "bg-red-400"}`} style={{ width: `${Math.max(4, confPct)}%` }} />
                </div>
                <span className={`text-sm font-extrabold tabular-nums ${confTone === "good" ? "text-emerald-600" : confTone === "warn" ? "text-amber-600" : "text-red-500"}`}>{confPct}%</span>
              </div>
              {confMissing.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {confMissing.slice(0, 4).map((m) => <span key={m} className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-500">+ {m}</span>)}
                  {confMissing.length > 4 && <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10.5px] font-semibold text-slate-400">+{confMissing.length - 4} more</span>}
                </div>
              )}
            </div>
          )}
          {(tab === "assignment" || isNovTab) && maoConflict && (
            <div className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-300">
              ⚠️ Cash MAO ({money(cashMao)}) is HIGHER than your Novation MAO ({money(novMao)}). Novation should usually let you offer the seller <em>more</em> than cash (no flipper margin or holding). Re-check the novation list price, commission, or fees — something&apos;s off.
            </div>
          )}
          {tab === "assignment" && (
            <>
              <MathReceipt
                title="Cash offer"
                rows={[
                  { text: `Fixed-up value (ARV) is ${money(arv)}. A flipper pays ${marketPct}% of that`, amount: money(flipperTarget) },
                  { text: "Take away the repair cost", amount: money(repairs), minus: true },
                  ...(aHoa + aExtra > 0 ? [{ text: "Take away HOA dues + extras (keys, liens…)", amount: money(aHoa + aExtra), minus: true }] : []),
                  { text: "Take away our assignment fee (what we earn)", amount: money(aFee), minus: true },
                ]}
                totalLabel="MAX OFFER to the seller"
                total={money(cashMao)}
                coach={cashMao > 0 ? `Never offer above ${money(cashMao)}. Open the conversation at ${money(aAnchor)} and work up.` : "Fill in ARV and repairs above to get your number."}
              />
              <Res label={`Flipper resale target (${marketPct}% of ARV)`} value={money(flipperTarget)} tone="muted" />
              <Res label="− Repairs" value={money(repairs)} tone="muted" />
              {aHoa > 0 && <Res label="− HOA / special dues" value={money(aHoa)} tone="muted" />}
              {extraItems("aExtra", aExtraN).map((x, i) => <Res key={i} label={`− ${x.note || "Additional cost"}`} value={money(x.amt)} tone="muted" />)}
              <Res label="− Assignment fee" value={money(aFee)} tone="muted" />
              <Res label="🎯 Cash MAO (max offer to seller)" value={money(cashMao)} tone={cashMao > 0 ? "navy" : "bad"} big />
              {aDblOn && (
                <div className="sm:col-span-2 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-amber-200">
                  <div className="text-[12px] font-bold text-amber-800">🔁 Double close — closing paid on BOTH escrows</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-amber-700">Seller&apos;s closing on A→B ({money(aDblBuy)}) + our seller-side on B→C ({money(aDblSell)}) at {DBL_PCT}% each = <b>{money(aDblCost)}</b> (vs $0 on an assignment). The end buyer pays their own closing. Offer the seller <b>{money(aDblMao)}</b> to keep the same fee — or hold the MAO and your fee drops by {money(aDblCost)}.</div>
                </div>
              )}
              {aDblOn && <Res label="🎯 Double-close MAO (offer this instead)" value={money(aDblMao)} tone={aDblMao > 0 ? "navy" : "bad"} big />}
              {cashMao > 0 && <Res label="Sanity check" value={`${pctOfArv(cashMao)} · ${aSaneWord}`} tone={aSaneTone} />}
              {cashMao > 0 && (
                <div className="sm:col-span-2 rounded-lg bg-sky-50 px-3 py-2 ring-1 ring-sky-200">
                  <div className="text-[12px] font-bold text-sky-800">🏷️ Same net on the open market: {money(onMktEqLo)} – {money(onMktEqHi)}</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-sky-700">To actually walk away with your <b>{money(cashMao)}</b> cash offer, they&apos;d have to <b>sell for {money(onMktEqLo)}–{money(onMktEqHi)}</b> on-market — the extra {money(onMktEqLo - cashMao)}–{money(onMktEqHi - cashMao)} is lost to agent commission + closing (~8–10%). And that&apos;s before months of showings, repairs, and no guarantee it sells. Your cash offer nets the same — clean, fast, certain.</div>
                </div>
              )}
              <Res label="⚓ Anchor (open here)" value={money(aAnchor)} tone="good" />
              <Res label="Negotiate" value={`${money(aAnchor)} → ${money(cashMao)}`} tone="muted" />
              {cashMao > 0 && <OfferLadder rungs={ladder(aAnchor, cashMao)} />}
            </>
          )}
          {tab === "developer" && (
            <>
              {devMode === "comps" && !devLux && <div className="sm:col-span-2 rounded-lg bg-red-50 px-3 py-2 text-[11px] font-semibold text-red-700 ring-1 ring-red-300">🚫 No $2M+ luxury new builds here → no developer demand. Mark this deal dead.</div>}
              {devCompsDisagree && (
                <div className="sm:col-span-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-300">
                  ⚠️ Your comps DISAGREE — {money(Math.min(...devPerAcres))}/acre vs {money(Math.max(...devPerAcres))}/acre (more than 2×). The average is meaningless until you explain the outlier: wrong lot size, permits/plans in the price, waterfront vs not, or a different pocket. Verify or drop it before trusting this number.
                </div>
              )}
              <MathReceipt
                title={devMode === "buybox" ? "Developer offer — from the buy box" : "Developer offer — from comps"}
                rows={devMode === "buybox"
                  ? [
                      { text: "The builder's buy-box price for a lot like this", amount: money(devBox) },
                      { text: "Take away our fee", amount: money(devBoxFee), minus: true },

                    ]
                  : [
                      { text: `What developers pay per acre here (avg of your comps${devCompRows.some((c) => c.yrs > 0) ? ", grown to today" : ""})`, amount: devAvgPerAcre > 0 ? `${money(devAvgPerAcre)}/ac` : "—" },
                      { text: `× the subject's ${devSubjAcres > 0 ? devSubjAcres.toFixed(2) : "—"} acres = what we can SELL the lot for (dispo)`, amount: money(devDispo) },
                      { text: "Take away our spread — that gap IS our fee", amount: money(devSpread), minus: true },
                    ]}
                totalLabel={devMode === "buybox" ? "LOCK IT UP AT (max offer)" : "MAX OFFER to the seller"}
                total={money(devMao)}
                coach={devMao > 0
                  ? devMode === "buybox"
                    ? `Open at ${money(devAnchor)} and never pass ${money(devMao)} — every dollar under the box price above ${money(devBoxFee)} is extra fee. Assignment: the developer covers all closing costs.`
                    : `Open at ${money(devAnchor)} (fee ${money(devFeeAtAnchor)}) and never pass ${money(devMao)}. Aim six figures — floor $50k.`
                  : devMode === "buybox" ? "Enter the builder's buy-box price to get your lock-up number." : "Enter the lot size and 2–3 developer lot-purchase comps to get your number."}
              />
              {devMode === "comps" && (<>
              <Res label="Subject lot" value={devSubjAcres > 0 ? `${devSubjAcres.toFixed(2)} acres` : "—"} tone="muted" />
              {[1, 2, 3].map((i) => { const c = devComp(i); return c.perAcre > 0 ? <Res key={i} label={`Comp ${i} — ${(v(`devC${i}Status`) || "sold") === "forsale" ? "for sale" : "sold"} (developer $/acre)`} value={`${money(c.perAcre)}/acre`} tone="muted" /> : null; })}
              <Res label="Avg developer $/acre" value={devAvgPerAcre > 0 ? `${money(devAvgPerAcre)}/acre` : "—"} tone={devAvgPerAcre > 0 ? "navy" : "bad"} />
              <Res label="🎯 Dispo price (land value = $/acre × lot)" value={money(devDispo)} tone={devDispo > 0 ? "navy" : "bad"} big />
              <Res label="− Spread (your fee)" value={money(devSpread)} tone="muted" />
              </>)}
              {devMode === "buybox" && (<>
              <Res label="🎯 Builder's buy-box price" value={money(devBox)} tone={devBox > 0 ? "navy" : "bad"} big />
              <Res label="− Our fee" value={money(devBoxFee)} tone="muted" />
              </>)}
              <Res label="🎯 Developer MAO (max offer to seller)" value={money(devMao)} tone={devMao > 0 ? "navy" : "bad"} big />
              {devDblOn && (
                <div className="sm:col-span-2 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-amber-200">
                  <div className="text-[12px] font-bold text-amber-800">🔁 Double close — closing paid on BOTH escrows</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-amber-700">Seller&apos;s closing on A→B ({money(devDblBuy)}) + our seller-side on B→C ({money(devDblSell)}) at {DBL_PCT}% each = <b>{money(devDblCost)}</b>. The developer pays their own closing. Offer the seller <b>{money(devDblMao)}</b> to keep the same spread.</div>
                </div>
              )}
              {devDblOn && <Res label="🎯 Double-close MAO (offer this instead)" value={money(devDblMao)} tone={devDblMao > 0 ? "navy" : "bad"} big />}
              {devDispo > 0 && <Res label="Sanity check" value={`fee ${money(devFeeAtMao)} · ${devSaneWord}`} tone={devSaneTone} />}
              {devMao > 0 && (
                <div className="sm:col-span-2 rounded-lg bg-sky-50 px-3 py-2 ring-1 ring-sky-200">
                  <div className="text-[12px] font-bold text-sky-800">🏷️ Same net on the open market: {money(devMktEqLo)} – {money(devMktEqHi)}</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-sky-700">To net your <b>{money(devMao)}</b> cash offer for the lot, they&apos;d have to <b>sell for {money(devMktEqLo)}–{money(devMktEqHi)}</b> with an agent — the extra {money(devMktEqLo - devMao)}–{money(devMktEqHi - devMao)} is lost to commission + closing (~8–10%), before months on market. Your cash offer nets the same — clean, fast, certain.</div>
                </div>
              )}
              <Res label="⚓ Anchor (open here)" value={money(devAnchor)} tone="good" />
              <Res label="Your fee at anchor" value={money(devFeeAtAnchor)} tone="good" />
              <Res label="Negotiate (offer to seller)" value={`${money(devAnchor)} → ${money(devMao)}`} tone="muted" />
              {devMao > 0 && <OfferLadder rungs={ladder(devAnchor, devMao)} />}
              {devOverAsk > 0 && <div className="sm:col-span-2 rounded-lg bg-red-50 px-3 py-2 text-[11px] font-semibold text-red-700 ring-1 ring-red-200">Seller asking {money(devAsk)} — {money(devOverAsk)} over your max. If they won&apos;t come down, it&apos;s likely dead.</div>}
              {devMode === "comps" && devWater && <div className="sm:col-span-2 rounded-lg bg-sky-50 px-3 py-2 text-[11px] text-sky-700 ring-1 ring-sky-200">🌊 Waterfront — make sure every comp above is also waterfront, or the number will be too high.</div>}
              {devMode === "comps" && devView && <div className="sm:col-span-2 rounded-lg bg-sky-50 px-3 py-2 text-[11px] text-sky-700 ring-1 ring-sky-200">👀 View / hilltop — make sure every comp is the same style AND the same view (hilltop/ocean/city). A flat or no-view lot will pull the number off.</div>}
            </>
          )}
          {tab === "cash_land" && (
            <>
              {clCompWarn && <div className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-300 sm:col-span-2">⚠️ {clCompWarn}</div>}
              {clPerAcre && clEmvHi > clEmvLo && (
                <div className="mb-2 rounded-xl bg-white p-3 ring-2 ring-brand-navy/20 sm:col-span-2">
                  <div className="mb-1.5 text-[11px] font-extrabold uppercase tracking-wide text-brand-navy">🎚 EMV range → offer range (Hunter&apos;s way)</div>
                  {(() => {
                    const span = clEmvHi - clEmvLo;
                    const pos = (x: number) => `${Math.max(0, Math.min(100, ((x - clEmvLo) / span) * 100))}%`;
                    return (
                      <div className="relative mb-1 mt-4 h-2.5 rounded-full bg-gradient-to-r from-emerald-300 via-amber-300 to-sky-300">
                        {[
                          { x: clEmvLo, l: "low", why: "Priced at your lowest adjusted comp. Use this when you're setting an offer or need a fast sale." },
                          { x: clEmvLikely, l: "likely", why: "The median comp — the middle of the pack, not pulled around by one odd sale. Your working EMV." },
                          { x: clEmvHi, l: "high", why: "Your highest adjusted comp. A ceiling for a patient seller-financed listing, not an offer basis." },
                        ].map((t) => (
                          <div key={t.l} className="absolute -top-4 -translate-x-1/2 cursor-help text-center" title={t.why} style={{ left: pos(t.x) }}>
                            <div className="text-[9px] font-bold uppercase text-slate-400">{t.l}</div>
                            <div className="mx-auto h-4 w-0.5 bg-slate-500" style={{ marginTop: 1 }} />
                          </div>
                        ))}
                        {clAsk > 0 && clAsk >= clEmvLo * 0.5 && clAsk <= clEmvHi * 1.5 && (
                          <div className="absolute -bottom-5 -translate-x-1/2 text-[9px] font-bold text-red-500" style={{ left: pos(Math.max(clEmvLo, Math.min(clEmvHi, clAsk))) }}>▲ ask</div>
                        )}
                      </div>
                    );
                  })()}
                  <div className="mt-6 flex items-center justify-between text-[12px] font-bold tabular-nums text-slate-700">
                    <span>{money(clEmvLo)}</span><span className="text-brand-navy">{money(clEmvLikely)}</span><span>{money(clEmvHi)}</span>
                  </div>
                  <p className="mt-1.5 text-[10px] leading-snug text-slate-400">Your MAO below is built on the <b>LIKELY</b> value — one set of offer numbers, in the ladder. Strong comps at the high end? The absolute ceiling is <b>{money(clOfferHi)}</b> ({clPct}% of the high EMV, caps applied) — only for a parcel you&apos;d list cheapest-on-market and still profit. More (and closer) comps = a tighter range.</p>
                </div>
              )}
              <MathReceipt
                title={clMode === "blind" ? "Blind land offer (no sales nearby)" : "Land cash offer"}
                rows={[
                  clMode === "blind"
                    ? { text: `Blind base — the ${clBaseLabel}`, amount: money(clValueBase) }
                    : clPerAcre
                      ? { text: `Median adjusted $/acre (${money(clMedPpa)}) × your ${clSubjAcres.toFixed(2)} acres = the LIKELY value (EMV)`, amount: money(clEmvLikely) }
                      : { text: `Average of your ${clComps.length || 3} sold land comps`, amount: money(clLandAvg) },
                  { text: `Take ${clPct}% of it (the deep-discount rule) minus ~${money(clCloseCost)} closing`, amount: money(clThird) },
                  ...(clAssessed > 0 && !(clMode === "blind" && clEmv <= 0) ? [{ text: "Cap: never above the county assessed value", amount: money(clAssessed) }] : []),
                  ...(clCheapest > 0 ? [{ text: "Cap: never above the cheapest active listing", amount: money(clCheapest) }] : []),
                ]}
                totalLabel="MAX OFFER (lowest cap wins)"
                total={money(clMao)}
                coach={clMao > 0
                  ? `Bound by the ${clBind}. Open at ${money(clAnchor)} — never accept a price on call #1.${clMode === "comps" && (clAssessed <= 0 || clCheapest <= 0) ? " ⚠️ Hunter's rule wants all 3 caps — add the assessed value and cheapest listing." : ""}${clMode === "blind" ? " 🕶️ Blind number — verify access/flood before contract, and re-comp the moment a sale shows up." : ""}`
                  : clMode === "blind" ? "Enter the county assessed value (or an EMV) to get your blind number." : "Enter 2–3 sold land comps above to get your number."}
              />
              <Res label="🎯 Cash (Land) MAO — max offer" value={money(clMao)} tone={clMao > 0 ? "navy" : "bad"} big />
              {clDblOn && (
                <div className="sm:col-span-2 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-amber-200">
                  <div className="text-[12px] font-bold text-amber-800">🔁 Double close — closing paid on BOTH escrows</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-amber-700">Seller&apos;s closing on A→B ({money(clDblBuy)}) + our seller-side on B→C ({money(clDblSell)}) at {DBL_PCT}% each = <b>{money(clDblCost)}</b>. The end buyer pays their own closing. Offer the seller <b>{money(clDblMao)}</b> to keep the same margin.</div>
                </div>
              )}
              {clDblOn && <Res label="🎯 Double-close MAO (offer this instead)" value={money(clDblMao)} tone={clDblMao > 0 ? "navy" : "bad"} big />}
              {clLandAvg > 0 && <Res label="Sanity check" value={clSaneWord} tone={clSaneTone} />}
              <Res label="⚓ Anchor (open here)" value={money(clAnchor)} tone="good" />
              {clMao > 0 && <OfferLadder rungs={ladder(clAnchor, clMao)} />}
              {clOverAsk > 0 && <div className="sm:col-span-2 rounded-lg bg-red-50 px-3 py-2 text-[11px] font-semibold text-red-700 ring-1 ring-red-200">Seller asking {money(clAsk)} — {money(clOverAsk)} over your max. If they won&apos;t come down, likely dead.</div>}
              {clBand && (
                <div className={`sm:col-span-2 rounded-lg px-3 py-2 ring-1 ${clBand.tone === "emerald" ? "bg-emerald-50 ring-emerald-200" : clBand.tone === "amber" ? "bg-amber-50 ring-amber-200" : "bg-sky-50 ring-sky-200"}`}>
                  <div className={`text-[12px] font-bold ${clBand.tone === "emerald" ? "text-emerald-800" : clBand.tone === "amber" ? "text-amber-800" : "text-sky-800"}`}>
                    🪜 Deal structure — seller&apos;s ask is {(clAskPct * 100).toFixed(1)}% of the land value ({clBand.label} of EMV): <span className="uppercase">{clBand.what}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] leading-snug text-slate-600">{clBand.why} <span className="text-slate-400">(⅓ of EMV = {money(clValueBase / 3)} · ½ = {money(clValueBase / 2)}. 33% and 50% count as the lower band.)</span>{clBand.tone === "sky" && !clDblOn ? " Tap the 🔁 Double close button on the left to price it." : ""}</div>
                </div>
              )}
            </>
          )}
          {tab === "note_land" && (
            <>
              <MathReceipt
                title="Seller-financing note"
                rows={[
                  { text: `Sale price ${money(sfPrice)} minus the down payment`, amount: money(sfDown), minus: true },
                  { text: "= the amount you finance (the note)", amount: money(sfPrincipal) },
                  { text: `Amortized at ${sfRate}%/yr over ${sfMonths || 0} monthly payments`, amount: money2(sfMonthly) + "/mo" },
                ]}
                totalLabel="TOTAL YOU COLLECT (down + all payments)"
                total={money(sfDown + sfTotalPaid)}
                coach={sfRows.length ? `You earn ${money(sfTotalInt)} in interest on top of the price — paid off ${sfPayoff.toLocaleDateString("en-US", { month: "short", year: "numeric" })}. Interest accrues monthly on the remaining balance.` : "Enter a price above the down payment and a term to see the schedule."}
              />
              <Res label="Monthly payment" value={money2(sfMonthly)} tone={sfMonthly > 0 ? "navy" : "bad"} big />
              <Res label="Amount financed" value={money(sfPrincipal)} tone="muted" />
              <Res label="Total interest earned" value={money(sfTotalInt)} tone="good" />
              <Res label="Total you collect" value={money(sfDown + sfTotalPaid)} tone="navy" big />
              <Res label={sfMonths ? `${sfMonths} payments` : "—"} value={sfMonths ? `paid off ${sfPayoff.toLocaleDateString("en-US", { month: "short", year: "numeric" })}` : "enter a term"} tone="muted" />
              {sfRows.length > 0 && (
                <div className="sm:col-span-2">
                  <div className="overflow-x-auto rounded-lg ring-1 ring-slate-200">
                    <table className="w-full border-collapse text-[12px]">
                      <thead><tr className="bg-slate-50 text-left text-[10px] uppercase tracking-wide text-slate-500"><th className="px-2 py-1.5">#</th><th className="px-2 py-1.5">Payment</th><th className="px-2 py-1.5">Principal</th><th className="px-2 py-1.5">Interest</th><th className="px-2 py-1.5">Balance</th></tr></thead>
                      <tbody>
                        {(() => {
                          const shown = sfShowAll ? sfRows : sfRows.slice(0, 12);
                          let yp = 0, yi = 0;
                          return shown.flatMap((r, i) => {
                            yp += r.prin; yi += r.interest;
                            const yearEnd = r.n % 12 === 0 || i === shown.length - 1;
                            const out = [
                              <tr key={r.n} className="border-t border-slate-100"><td className="px-2 py-1">{r.n}</td><td className="px-2 py-1 tabular-nums">{money2(r.pay)}</td><td className="px-2 py-1 tabular-nums">{money2(r.prin)}</td><td className="px-2 py-1 tabular-nums">{money2(r.interest)}</td><td className="px-2 py-1 tabular-nums">{money2(r.bal)}</td></tr>,
                            ];
                            if (yearEnd) { out.push(<tr key={"y" + r.n} className="border-t border-slate-100 bg-slate-50 font-bold text-slate-500"><td className="px-2 py-1">Year {Math.ceil(r.n / 12)}{r.n % 12 ? " (partial)" : ""}</td><td className="px-2 py-1"></td><td className="px-2 py-1 tabular-nums">{money2(yp)}</td><td className="px-2 py-1 tabular-nums">{money2(yi)}</td><td className="px-2 py-1 tabular-nums">{money2(r.bal)}</td></tr>); yp = 0; yi = 0; }
                            return out;
                          });
                        })()}
                      </tbody>
                    </table>
                  </div>
                  {sfRows.length > 12 && (
                    <button type="button" onClick={() => setV("sfAll", sfShowAll ? "" : "1")} className="mt-2 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-600 hover:bg-slate-50">
                      {sfShowAll ? "Show first 12 only" : `Show all ${sfRows.length} payments`}
                    </button>
                  )}
                </div>
              )}
            </>
          )}
          {isNovTab && (
            <>
              {nBlindListing && (
                <div className="sm:col-span-2 mb-2 rounded-lg bg-amber-50 px-3 py-2 text-[11px] font-semibold text-amber-800 ring-1 ring-amber-300">
                  🕶️ BLIND LISTING — no sold land comps entered. You&apos;re listing and hoping it sells: price conservatively, expect a longer market time than 3–6 months, and warn the seller. Add sold comps the moment any appear.
                </div>
              )}
              <MathReceipt
                title={nPropType === "land" ? "Land novation (list it)" : "Novation offer"}
                rows={[
                  { text: "Expected sale price", amount: money(nExpectedSale) },
                  { text: `Take away the agent's commission (${nComm}%)`, amount: money(nExpectedSale * (nComm / 100)), minus: true },
                  { text: `Take away seller closing costs (${nSellerClosePct}%)`, amount: money(nSellerClose), minus: true },
                  ...(nRepairCredit + nHoaCost + nExtra + nReserve > 0 ? [{ text: "Take away repair credit + HOA + extras + reserve", amount: money(nRepairCredit + nHoaCost + nExtra + nReserve), minus: true }] : []),
                  { text: "Take away our fee (what we earn)", amount: money(nMinFee), minus: true },
                ]}
                totalLabel="MAX we can pay the seller"
                total={money(novMao)}
                coach={novMao > 0 ? `The seller can walk away with up to ${money(novMao)}. Open at ${money(novAnchor)} — every dollar below max is extra fee for us.${nPropType === "land" ? ` 🌱 Timeline talk: 3–6 months minimum on market (carry modeled at ${nHoldMonths} mo).` : ""}` : "Enter the list price and fee above to get your number."}
              />
              {/* Simplified (Jon 2026-10-21): just the MAO, what we make, and the fees
                  (in the receipt above). Removed the 95%-of-list / best-case / sanity
                  rows — too many numbers. */}
              {suggestedList > 0 && <Res label="🏷️ Recommended list price" value={money(suggestedList)} tone="good" />}
              <Res label="🎯 Novation MAO (max seller payout)" value={money(novMao)} tone={novMao > 0 ? "navy" : "bad"} big />
              <Res label="💰 Our fee (what we earn)" value={novMao > 0 && feeAtAnchor > nMinFee ? `${money(nMinFee)} – ${money(feeAtAnchor)}` : money(nMinFee)} tone="good" />
              {novMao > 0 && <OfferLadder rungs={ladder(novAnchor, novMao)} />}
            </>
          )}
          {tab === "creative" && (
            <>
              <Res label="Structure" value={v("cType") || "Seller finance"} tone="muted" />
              <Res label="Assignment fee" value={money(cFee)} tone="muted" />
              <Res label={`Down markup (buyer ${money(cBuyerDown)} − seller ${money(cDown)})`} value={money(cDownMarkup)} tone={cDownMarkup > 0 ? "good" : "muted"} />
              <Res label="🎯 Total margin to us" value={money(cMargin)} tone={cMargin > 0 ? "good" : "muted"} big />
              {cCashflow != null && (
                <div className={`sm:col-span-2 mt-1 rounded-lg px-3 py-2 ring-1 ${cTermsOk ? "bg-emerald-50 ring-emerald-200" : "bg-red-50 ring-red-200"}`}>
                  <div className={`text-[12px] font-bold ${cTermsOk ? "text-emerald-800" : "text-red-800"}`}>
                    {cTermsOk ? "🎁 ✅ These terms will assign" : "🎁 🚫 Terms too rich — the end buyer can't cash-flow them"}
                  </div>
                  <div className={`mt-0.5 text-[11px] leading-snug ${cTermsOk ? "text-emerald-700" : "text-red-700"}`}>
                    Rent {money(cRentN)} − our locked payment {money(cPmtN)} = <b>{money(cCashflow)}/mo</b> for the buyer (they need {money(cCFTarget)}).
                    {cTermsOk ? ` Max payment that still assigns: ${money(cMaxPmt)}.` : ` Renegotiate the monthly below ${money(cMaxPmt)} before signing.`}
                  </div>
                </div>
              )}
              <p className="mt-2 text-[11px] text-slate-400">We don&apos;t buy on these terms — we assign them to an end buyer who wants them. We make the assignment fee + the spread on the down payment; they assume the exact agreed terms.</p>
            </>
          )}
          {tab === "listing" && (
            <>
              <Res label="Listing commission" value={money(lList * (lComm / 100))} tone="muted" />
              <Res label="🎯 Our marketing / referral fee" value={money(mktFee)} tone={mktFee > 0 ? "good" : "muted"} big />
              <p className="mt-2 text-[11px] text-slate-400">Typical: 25% of the listing-side commission (industry-standard referral), or a flat $2,500–$5,000.</p>
            </>
          )}
          {tab === "flip" && (
            <>
              <MathReceipt
                title="Flip / Wholetail offer"
                rows={[
                  { text: `Start with the fixed-up value (ARV)${n("fPurchCredit") > 0 ? ` + ${money(n("fPurchCredit"))} purchase credit` : ""}`, amount: money(arv + n("fPurchCredit")) },
                  { text: "Take away the repair cost", amount: money(fRehab), minus: true },
                  { text: `Take away hold & sell costs (commission, closing, carry, HOA over ${fHold} mo)`, amount: money(fPropertyCosts - fRehab), minus: true },
                  ...(fMoneyCost > 0 ? [{ text: `Take away their hard-money cost${fLoanAuto ? ` (auto: ${money(fLoan)} loan ≈ 85% of purchase + rehab)` : " (points + interest + fees)"}`, amount: money(fMoneyCost), minus: true }] : []),
                  { text: "Take away the flipper's minimum profit", amount: money(fMinProfit), minus: true },
                ]}
                totalLabel="MAX OFFER (flip MAO)"
                total={money(fMao)}
                coach={fMao > 0 ? `A flipper can pay up to ${money(fMao)} and still make their ${money(fMinProfit)}. Never contract above it.` : "Fill in the ARV and repairs above to get your number."}
              />
              <Res label="Total property costs" value={money(fPropertyCosts)} tone="muted" />
              {fLoanAuto && fLoan > 0 && <Res label="Assumed hard-money loan (85% purchase + rehab)" value={money(fLoan)} tone="muted" />}
              <Res label="Total money cost" value={money(fMoneyCost)} tone="muted" />
              <Res label="Total costs" value={money(fTotalCosts)} tone="muted" />
              <Res label="− Minimum profit" value={money(fMinProfit)} tone="muted" />
              <Res label="🎯 Max Offer (flip MAO)" value={money(fMao)} tone={fMao > 0 ? "navy" : "bad"} big />
              {n("fPurchase") > 0 && <Res label="Profit at your purchase price" value={money(fProfit)} tone={fProfit > 0 ? "good" : "bad"} />}
            </>
          )}
          {tab === "rental" && (
            <>
              <MathReceipt
                title="Buy & Hold offer"
                rows={[
                  { text: `Rent ${money(rRent)}/mo × 12 months = a year of rent`, amount: money(rGrossYr) },
                  { text: `Take away taxes, insurance, HOA, vacancy, management & repairs`, amount: money(rOpEx), minus: true },
                  { text: `What's left is the yearly profit (NOI) — divide it by the buyer's ${rTargetCap}% target return`, amount: money(rNoi) },
                ]}
                totalLabel={`MAX OFFER at ${rTargetCap}% cap`}
                total={money(rMaxOffer)}
                coach={rMaxOffer > 0 ? `A landlord wanting ${rTargetCap}% back per year can pay up to ${money(rMaxOffer)}. Quick screen: rent should be ≥1% of price (this deal: ${rOnePct.toFixed(2)}%).` : "Enter the monthly rent above to get your number."}
              />
              {rTaxAuto && <Res label={`Est. property tax (reassessed: price × ${rTaxRate}%)`} value={`${money(rTax)}/yr`} tone="muted" />}
              <Res label="Gross annual rent" value={money(rGrossYr)} tone="muted" />
              <Res label="− Operating expenses" value={money(rOpEx)} tone="muted" />
              <Res label="Net operating income (NOI)" value={money(rNoi)} tone="muted" />
              <Res label="Cap rate" value={rPrice > 0 ? `${rCapRate.toFixed(1)}%` : "—"} tone={rCapRate >= rTargetCap && rCapRate > 0 ? "good" : "bad"} />
              <Res label="Gross yield" value={rPrice > 0 ? `${rGrossYield.toFixed(1)}%` : "—"} tone="muted" />
              <Res label="1% rule (rent ÷ price)" value={rPrice > 0 ? `${rOnePct.toFixed(2)}%` : "—"} tone={rOnePct >= 1 ? "good" : "bad"} />
              <Res label={`🎯 Max offer at ${rTargetCap}% cap`} value={money(rMaxOffer)} tone={rMaxOffer > 0 ? "navy" : "bad"} big />
              {rNoi > 0 && (
                <div className="sm:col-span-2 mt-1 rounded-lg bg-violet-50 px-3 py-2 ring-1 ring-violet-200">
                  <div className="text-[12px] font-bold text-violet-800">🎁 Wrap &amp; assign — the terms to lock up</div>
                  <div className="mt-1 space-y-0.5 text-[12px] text-violet-700">
                    <div>Monthly profit (NOI ÷ 12): <b>{money(rNoi / 12)}</b> − end buyer&apos;s cashflow <b>{money(rWrapCF)}</b> =</div>
                    <div className="text-sm font-extrabold text-violet-900">Max monthly payment (P&amp;I) the end buyer can pay us: {money(rMaxWrapPmt)}</div>
                    <div className="text-[11px] text-violet-500">Taxes, insurance &amp; HOA are already counted inside NOI — this ceiling is principal + interest only.</div>
                    {rSellerPmt > 0 ? (
                      <div>Our locked payment to the seller is <b>{money(rSellerPmt)}</b> → monthly spread on the wrap: <b className={rWrapSpread > 0 ? "text-emerald-700" : "text-red-600"}>{money(rWrapSpread)}/mo</b>{rWrapSpread <= 0 ? " — locked terms are TOO HIGH, negotiate the payment down" : ""}</div>
                    ) : (
                      <div>Lock up seller terms with a monthly payment <b>below {money(rMaxWrapPmt)}</b> — every dollar under it is our monthly spread.</div>
                    )}
                  </div>
                </div>
              )}
              {rBrrrOk !== null && (
                <div className={`sm:col-span-2 mt-1 rounded-lg px-3 py-2 ring-1 ${rBrrrOk ? "bg-emerald-50 ring-emerald-200" : "bg-red-50 ring-red-200"}`}>
                  <div className={`text-[12px] font-bold ${rBrrrOk ? "text-emerald-800" : "text-red-800"}`}>
                    {rBrrrOk ? "🏦 ✅ BRRRR-able" : "🏦 🚫 Won't refi out"} — all-in {money(rAllIn)} vs 75% of ARV = {money(rRefiLimit)}
                  </div>
                  <div className={`mt-0.5 text-[11px] leading-snug ${rBrrrOk ? "text-emerald-700" : "text-red-700"}`}>
                    {rBrrrOk
                      ? `The buyer can refinance at 75% of the ${money(rArv)} ARV and pull their cash back out — a real BRRRR exit. Room to spare: ${money(rRefiLimit - rAllIn)}.`
                      : `Price + rehab exceeds the 75%-of-ARV refi by ${money(rAllIn - rRefiLimit)} — their cash stays stuck in the deal. Lower the price, or pitch it as a plain rental, not a BRRRR.`}
                  </div>
                </div>
              )}
              <p className="mt-2 text-[11px] text-slate-400">Cap rate = NOI ÷ price. The 1% rule (monthly rent ≥ 1% of price) is a quick screen. Max offer = NOI ÷ the buyer&apos;s target cap rate.</p>
            </>
          )}
        </div>
      </div>

      {/* Deal outcome moved to the Closing Calculator (Jon 2026-09-25) — actuals
          are logged there at close and scored against this underwrite. */}
      {/* Advisory pre-send checks — recommend, never block (per Jon). */}
      {KILL_CHECKS[checksKey] && (() => {
        const items = KILL_CHECKS[checksKey];
        const done = items.filter((_, i) => v(`kc_${checksKey}_${i}`) === "1").length;
        const allDone = done === items.length;
        return (
          <div className={`rounded-xl border-2 p-3.5 ${allDone ? "border-emerald-200 bg-emerald-50/50" : "border-amber-200 bg-amber-50/50"}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className={`text-sm font-extrabold ${allDone ? "text-emerald-800" : "text-amber-900"}`}>
                {allDone ? "✅ All pre-send checks confirmed" : `🛑 Before you send — ${done}/${items.length} confirmed`}
              </span>
              <span className="text-[11px] text-slate-400">Advisory only — export always works</span>
            </div>
            <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
              {items.map((label, i) => {
                const on = v(`kc_${checksKey}_${i}`) === "1";
                return (
                  <button key={i} type="button" onClick={() => setV(`kc_${checksKey}_${i}`, on ? "" : "1")}
                    className={`flex items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-[12.5px] font-medium transition ${on ? "border-emerald-300 bg-white text-slate-500 line-through decoration-emerald-400" : "border-amber-300 bg-white text-slate-700 hover:border-amber-400"}`}>
                    <span className="text-sm leading-none">{on ? "✅" : "⬜"}</span>{label}
                  </button>
                );
              })}
            </div>
            {!allDone && <p className="mt-2 text-[11.5px] font-semibold text-amber-800">⚠️ {items.length - done} unverified — double-check before the offer goes out (the PDF will note it).</p>}
          </div>
        );
      })()}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={exportPdf} className="rounded-lg bg-brand-gold px-5 py-2.5 text-sm font-bold text-brand-navy hover:opacity-90">📄 Export to CRM (PDF) — stops the timer</button>
        <span className="text-[11px] text-slate-400">Opens a clean report — choose “Save as PDF”, then upload to REI Reply.</span>
      </div>
      <p className="text-[11px] text-slate-400">Estimates only — confirm comps, repair scope, and title before making an offer. Next up: Wholetail, Flip, and Luxury assignment tabs.</p>
    </div>
    </FieldCtx.Provider>
  );
}
