"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Campaign, CampaignLead, CampaignSchedule, CampaignStep, TextingHealth } from "@/lib/sms-campaigns-types";
import { campaignSteps, CAMPAIGN_PURPOSES, purposeMeta } from "@/lib/sms-campaigns-types";
import {
  createCampaignAction, saveCampaignAction, setCampaignStatusAction, deleteCampaignAction,
  sendNowAction, promoteLeadAction, setCampaignPoolAction,
} from "@/app/campaigns/actions";

type Line = { number: string; d10: string; connection: string; inPool: boolean };
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmtPhone = (p: string) => (p.length === 10 ? `(${p.slice(0, 3)}) ${p.slice(3, 6)}-${p.slice(6)}` : p);
const statusTone: Record<string, string> = {
  draft: "bg-slate-100 text-slate-600", scheduled: "bg-blue-100 text-blue-700",
  sending: "bg-amber-100 text-amber-700", paused: "bg-slate-200 text-slate-700", done: "bg-emerald-100 text-emerald-700",
};
const pct = (n: number) => `${Math.round(n * 100)}%`;

function parseCsv(t: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cur = ""; let q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && t[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}

export default function CampaignManager({ me, campaigns, selectedId, inbox, pool, smsLines, reps, health }: {
  me: { owner: boolean; name: string };
  campaigns: Campaign[]; selectedId: string; inbox: CampaignLead[];
  pool: string[]; smsLines: Line[]; reps: string[]; health: TextingHealth;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const sel = campaigns.find((c) => c.id === selectedId) ?? null;
  const [msg, setMsg] = useState("");

  return (
    <div className="mx-auto max-w-6xl space-y-4 pb-16">
      <div>
        <h1 className="text-2xl font-black text-slate-800">📣 Text Campaigns</h1>
        <p className="mt-1 text-sm text-slate-500">
          Multi-step text blasts on a schedule — <b>separate</b> from the Seller CRM. Rotates across a dedicated number
          pool, sticks each lead to their number, any reply stops the sequence and lands in the inbox to <b>Promote</b>.
        </p>
      </div>

      {msg && <div className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700">{msg}</div>}

      <HealthCard h={health} />
      <PoolCard me={me} pool={pool} smsLines={smsLines} onMsg={setMsg} />

      <div className="grid gap-4 lg:grid-cols-[340px_1fr]">
        <div className="space-y-3">
          <CreateCard onMsg={setMsg} onCreated={(id) => router.push(`/campaigns?c=${id}`)} />
          <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
            <div className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-400">Campaigns ({campaigns.length})</div>
            {campaigns.length === 0 && <div className="py-6 text-center text-sm text-slate-400">No campaigns yet.</div>}
            <div className="space-y-1.5">
              {campaigns.map((c) => (
                <Link key={c.id} href={`/campaigns?c=${c.id}`} className={`block rounded-xl border px-3 py-2 ${c.id === selectedId ? "border-brand-navy bg-slate-50" : "border-slate-200 hover:bg-slate-50"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-bold text-slate-800">{purposeMeta(c.purpose)?.emoji ?? "📣"} {c.name}</span>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${statusTone[c.status]}`}>{c.status}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-slate-500">
                    <span>{c.stats.total} leads</span>
                    <span className="text-emerald-600">{c.stats.sent} sent</span>
                    <span className="text-blue-600">{c.stats.replied} replies</span>
                    {c.stats.hot > 0 && <span className="font-bold text-rose-600">🔥 {c.stats.hot}</span>}
                    <span className="text-slate-400">{campaignSteps(c).length}-step</span>
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </div>

        <div className="space-y-4">
          {!sel && <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-400">Select or create a campaign.</div>}
          {sel && <CampaignPanel key={sel.id} c={sel} inbox={inbox} reps={reps} poolReady={pool.length > 0} pending={pending} start={start} onMsg={setMsg} router={router} />}
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── health (DirectREI's numbers table, better) ─────────────────────────
function HealthCard({ h }: { h: TextingHealth }) {
  const [open, setOpen] = useState(false);
  const t = h.totals;
  const toneClr = { good: "bg-emerald-500", warn: "bg-amber-500", bad: "bg-rose-500" };
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="text-sm font-bold text-slate-800">📊 Texting health</div>
        <button onClick={() => setOpen((o) => !o)} className="text-[12px] font-semibold text-blue-600">{open ? "Hide numbers" : `Show ${t.liveLines} numbers`}</button>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
        {([["Numbers", `${t.liveLines}/${t.poolSize}`, "text-slate-800"], ["Sent today", `${t.sentToday}/${t.capToday}`, "text-slate-800"], ["In sequence", t.active, "text-amber-600"], ["Replies", t.replied, "text-blue-600"], ["Reply rate", pct(t.replyRate), "text-blue-600"], ["Delivered", pct(t.deliveredRate), "text-emerald-600"]] as const).map(([k, v, cls]) => (
          <div key={k} className="rounded-xl border border-slate-100 bg-slate-50 p-2 text-center"><div className={`text-base font-black ${cls}`}>{v}</div><div className="text-[10px] uppercase tracking-wide text-slate-400">{k}</div></div>
        ))}
      </div>
      {t.poolSize === 0 && <div className="mt-2 text-[12px] font-semibold text-amber-700">No numbers in the campaign pool yet — set it below.</div>}
      {open && (
        <div className="mt-3 space-y-1">
          {h.numbers.map((n) => (
            <div key={n.d10} className="flex items-center gap-2 text-[12px]">
              <span className="w-32 font-semibold text-slate-800">{fmtPhone(n.d10)}</span>
              <span className="w-28 truncate text-slate-400">{n.label}</span>
              <div className="h-2 flex-1 overflow-hidden rounded-full bg-slate-100"><div className={`h-full ${toneClr[n.tone]}`} style={{ width: pct(Math.min(1, n.cap ? n.sentToday / n.cap : 0)) }} /></div>
              <span className="w-16 text-right tabular-nums text-slate-600">{n.sentToday}/{n.cap}</span>
              <span className="w-14 text-right text-[10px] font-bold uppercase" style={{ color: n.tone === "good" ? "#059669" : n.tone === "warn" ? "#d97706" : "#e11d48" }}>{n.live ? n.tone : "offline"}</span>
            </div>
          ))}
          <div className="pt-1 text-[11px] text-slate-400">Per-number caps protect each line from a carrier spam flag. Counts reset at 8:00 AM PT (matches Phone Health).</div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── number pool ─────────────────────────
function PoolCard({ me, pool, smsLines, onMsg }: { me: { owner: boolean }; pool: string[]; smsLines: Line[]; onMsg: (s: string) => void }) {
  const [open, setOpen] = useState(pool.length === 0);
  const [sel, setSel] = useState<Set<string>>(new Set(pool));
  const [saving, startSave] = useTransition();
  const toggle = (d: string) => setSel((s) => { const n = new Set(s); n.has(d) ? n.delete(d) : n.add(d); return n; });
  return (
    <div className={`rounded-2xl border p-4 shadow-sm ${pool.length === 0 ? "border-amber-300 bg-amber-50" : "border-slate-200 bg-white"}`}>
      <div className="flex items-center justify-between">
        <div>
          <div className="text-sm font-bold text-slate-800">📟 Campaign number pool {pool.length === 0 && <span className="text-amber-700">— not set yet</span>}</div>
          <div className="text-[12px] text-slate-500">
            {pool.length > 0
              ? `Rotates across ${pool.length} number${pool.length === 1 ? "" : "s"} (sticky per lead). Seller-CRM conversations never use these, so a blast can't spam-flag a deal line.`
              : "Pick numbers used ONLY for mass campaigns — sending is blocked until at least one is set (protects your deal numbers)."}
          </div>
        </div>
        {me.owner && <button onClick={() => setOpen((o) => !o)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50">{open ? "Close" : "Edit pool"}</button>}
      </div>
      {!me.owner && pool.length === 0 && <div className="mt-2 text-[12px] font-semibold text-amber-700">Ask Jon (owner) to set the campaign number pool.</div>}
      {open && me.owner && (
        <div className="mt-3">
          {smsLines.length === 0 && <div className="text-[12px] text-slate-500">No live SMS lines found on Telnyx right now.</div>}
          <div className="mb-2 flex gap-2 text-[11px]">
            <button onClick={() => setSel(new Set(smsLines.map((l) => l.d10)))} className="rounded border border-slate-300 px-2 py-1 font-semibold text-slate-600">Select all</button>
            <button onClick={() => setSel(new Set())} className="rounded border border-slate-300 px-2 py-1 font-semibold text-slate-600">Clear</button>
            <span className="self-center text-slate-400">{sel.size} of {smsLines.length} selected</span>
          </div>
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {smsLines.map((l) => (
              <label key={l.d10} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] ${sel.has(l.d10) ? "border-brand-navy bg-slate-50" : "border-slate-200"}`}>
                <input type="checkbox" checked={sel.has(l.d10)} onChange={() => toggle(l.d10)} />
                <span className="font-semibold text-slate-800">{fmtPhone(l.d10)}</span>
                <span className="ml-auto truncate text-[10px] text-slate-400">{l.connection}</span>
              </label>
            ))}
          </div>
          <button disabled={saving} onClick={() => startSave(async () => { const r = await setCampaignPoolAction([...sel]); onMsg(r.ok ? `✓ Campaign pool saved — ${r.count} number(s).` : (r.error || "save failed")); })} className="mt-3 rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white hover:opacity-90 disabled:opacity-50">{saving ? "Saving…" : `Save pool (${sel.size})`}</button>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── sequence editor (shared) ─────────────────────────
function SequenceEditor({ steps, onChange }: { steps: CampaignStep[]; onChange: (s: CampaignStep[]) => void }) {
  const set = (i: number, patch: Partial<CampaignStep>) => onChange(steps.map((s, idx) => (idx === i ? { ...s, ...patch } : s)));
  const add = () => onChange([...steps, { sms: "", delayDays: (steps[steps.length - 1]?.delayDays ?? 0) + 3 }]);
  const remove = (i: number) => onChange(steps.filter((_, idx) => idx !== i));
  return (
    <div className="space-y-2">
      {steps.map((s, i) => (
        <div key={i} className="rounded-lg border border-slate-200 p-2">
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[11px] font-bold text-slate-600">SMS {i + 1} · {i === 0 ? "sends on enroll (Day 0)" : <>Day <input type="number" min={1} value={s.delayDays} onChange={(e) => set(i, { delayDays: Math.max(1, +e.target.value) })} className="w-14 rounded border border-slate-300 px-1 py-0.5 text-[11px]" /> after enroll</>}</span>
            {steps.length > 1 && <button onClick={() => remove(i)} className="text-[11px] font-bold text-rose-500">Remove</button>}
          </div>
          <textarea value={s.sms} onChange={(e) => set(i, { sms: e.target.value })} rows={2} placeholder={i === 0 ? "Hi {first}, open to a cash offer on {address}?" : "Follow-up message…"} className="w-full rounded border border-slate-300 px-2 py-1.5 text-sm" />
          <div className="text-[10px] text-slate-400">{s.sms.length}/900{i === 0 ? " · “Reply STOP to opt out.” auto-added" : ""}</div>
        </div>
      ))}
      <button onClick={add} className="rounded-lg border border-slate-300 px-3 py-1 text-[11px] font-bold text-slate-600 hover:bg-slate-50">+ Add step</button>
      <div className="text-[11px] text-slate-400">Tokens <code>{"{first}"}</code> <code>{"{name}"}</code> <code>{"{address}"}</code>. Any reply stops the rest. Use <code>{"{Hi|Hey|Hello}"}</code> spintax + Vary wording so no two texts match.</div>
    </div>
  );
}

// ───────────────────────── create (pick a purpose → starter sequence loads) ─────────────────────────
function CreateCard({ onMsg, onCreated }: { onMsg: (s: string) => void; onCreated: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [purpose, setPurpose] = useState("land_sellers");
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [steps, setSteps] = useState<CampaignStep[]>(CAMPAIGN_PURPOSES[0].steps);
  const [touched, setTouched] = useState(false); // did the user hand-edit the sequence?
  const [vary, setVary] = useState(true);
  const [cap, setCap] = useState(150);
  const [busy, start] = useTransition();
  const pm = purposeMeta(purpose);

  // switching purpose loads that template's starter sequence (unless the user edited it)
  function pick(key: string) {
    setPurpose(key);
    const meta = purposeMeta(key);
    if (meta && !touched) setSteps(meta.steps.map((s) => ({ ...s })));
  }

  function reset() { setOpen(false); setName(""); setGoal(""); setTouched(false); setPurpose("land_sellers"); setSteps(CAMPAIGN_PURPOSES[0].steps); }

  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
      {!open ? (
        <button onClick={() => setOpen(true)} className="w-full rounded-xl bg-brand-navy px-4 py-2 text-sm font-bold text-white hover:opacity-90">+ New campaign</button>
      ) : (
        <div className="space-y-2.5">
          <div>
            <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-400">1 · What's this campaign for?</div>
            <div className="grid grid-cols-2 gap-1.5">
              {CAMPAIGN_PURPOSES.map((p) => (
                <button key={p.key} onClick={() => pick(p.key)} className={`rounded-lg border px-2 py-1.5 text-left ${purpose === p.key ? "border-brand-navy bg-slate-50" : "border-slate-200 hover:bg-slate-50"}`}>
                  <div className="text-[12px] font-bold text-slate-800">{p.emoji} {p.label}</div>
                  <div className="text-[10px] leading-tight text-slate-400">{p.blurb}</div>
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-400">2 · Name &amp; goal</div>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={`${pm?.label ?? ""} — Dec`} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
            <input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={pm?.goalHint ?? "Goal for this campaign"} className="mt-1.5 w-full rounded-lg border border-slate-300 px-3 py-2 text-[13px]" />
          </div>
          <div>
            <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-slate-400">3 · Message sequence</div>
            <SequenceEditor steps={steps} onChange={(s) => { setTouched(true); setSteps(s); }} />
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[12px] text-slate-600">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={vary} onChange={(e) => setVary(e.target.checked)} /> Vary wording</label>
              <label className="flex items-center gap-1.5">Cap/number/day <input type="number" min={0} value={cap} onChange={(e) => setCap(Math.max(0, +e.target.value))} className="w-16 rounded border border-slate-300 px-2 py-1" /></label>
            </div>
          </div>
          <div className="flex gap-2">
            <button disabled={busy || !name.trim()} onClick={() => start(async () => { const r = await createCampaignAction({ name, purpose, goal, steps, varyWording: vary, perNumberCap: cap }); if (r.ok && r.id) { onMsg(`✓ Created “${name}”. Now upload leads in the Contacts tab.`); reset(); onCreated(r.id); } else onMsg(r.error || "failed"); })} className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">{busy ? "Creating…" : "Create campaign"}</button>
            <button onClick={reset} className="rounded-lg border border-slate-300 px-4 py-1.5 text-xs font-bold text-slate-600">Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── selected campaign — tabbed workspace (DirectREI-style) ─────────────────────────
type Tab = "overview" | "contacts" | "messages" | "schedule" | "replies";

function CampaignPanel({ c, inbox, reps, poolReady, pending, start, onMsg, router }: {
  c: Campaign; inbox: CampaignLead[]; reps: string[]; poolReady: boolean;
  pending: boolean; start: (fn: () => void) => void; onMsg: (s: string) => void; router: ReturnType<typeof useRouter>;
}) {
  const [tab, setTab] = useState<Tab>("overview");
  const [steps, setSteps] = useState<CampaignStep[]>(campaignSteps(c));
  const [vary, setVary] = useState(!!c.varyWording);
  const [cap, setCap] = useState(c.perNumberCap || 150);
  const [sch, setSch] = useState<CampaignSchedule>(c.schedule);
  const [goal, setGoal] = useState(c.goal || "");
  const [up, setUp] = useState<{ busy: boolean; done: number; added: number; dupes: number; suppressed: number; invalid: number } | null>(null);
  const pm = purposeMeta(c.purpose);
  const S = c.stats;

  async function handleFile(file: File) {
    const text = await file.text();
    const rows = parseCsv(text);
    if (rows.length < 2) { onMsg("CSV looks empty."); return; }
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const find = (...keys: string[]) => head.findIndex((h) => keys.some((k) => h.includes(k)));
    const pi = find("phone", "mobile", "cell", "number");
    const ni = find("name", "owner", "first");
    const ai = find("address", "property", "situs", "site");
    if (pi < 0) { onMsg("No phone column found in CSV."); return; }
    const data = rows.slice(1).map((r) => ({ phone: (r[pi] || "").trim(), name: ni >= 0 ? (r[ni] || "").trim() : "", address: ai >= 0 ? (r[ai] || "").trim() : "" })).filter((r) => r.phone);
    let added = 0, dupes = 0, suppressed = 0, invalid = 0, done = 0;
    setUp({ busy: true, done: 0, added: 0, dupes: 0, suppressed: 0, invalid: 0 });
    for (let i = 0; i < data.length; i += 400) {
      const chunk = data.slice(i, i + 400);
      try {
        const res = await fetch("/api/admin/sms-campaigns/import", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ campaignId: c.id, rows: chunk }) });
        const j = await res.json();
        if (j.ok) { added += j.added; dupes += j.dupes; suppressed += j.suppressed; invalid += j.invalid; }
      } catch { /* keep going */ }
      done += chunk.length;
      setUp({ busy: i + 400 < data.length, done, added, dupes, suppressed, invalid });
    }
    onMsg(`✓ Imported ${added} new · ${dupes} dup · ${suppressed} DNC-suppressed · ${invalid} bad numbers.`);
    router.refresh();
  }

  const TABS: [Tab, string, string | number][] = [
    ["overview", "📋 Overview", ""],
    ["contacts", "👥 Contacts", S.total || ""],
    ["messages", "✍️ Messages", `${campaignSteps(c).length}`],
    ["schedule", "🗓 Schedule", ""],
    ["replies", "💬 Replies", inbox.length || ""],
  ];

  return (
    <div className="rounded-2xl border border-slate-200 bg-white shadow-sm">
      {/* header */}
      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-slate-100 p-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-lg font-black text-slate-800">{pm?.emoji ?? "📣"} {c.name}</h2>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${statusTone[c.status]}`}>{c.status}</span>
          </div>
          <div className="text-[11px] text-slate-400">{pm ? `${pm.label} · ` : ""}{campaignSteps(c).length}-step · {c.varyWording ? "varied wording" : "fixed wording"} · created {new Date(c.createdAt).toLocaleDateString()}</div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {c.status !== "scheduled" && <button disabled={pending} onClick={() => start(async () => { await setCampaignStatusAction(c.id, "scheduled"); onMsg("✓ Scheduled — sends in its window."); router.refresh(); })} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Schedule on</button>}
          {(c.status === "scheduled" || c.status === "sending") && <button disabled={pending} onClick={() => start(async () => { await setCampaignStatusAction(c.id, "paused"); onMsg("⏸ Paused."); router.refresh(); })} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 disabled:opacity-50">Pause</button>}
          <button disabled={pending || !poolReady || S.active === 0} title={!poolReady ? "Set a campaign number pool first" : ""} onClick={() => start(async () => { const r = await sendNowAction(c.id, 50); onMsg(r.ok ? `📤 Sent ${(r as { sent?: number }).sent ?? 0}${(r as { reason?: string }).reason ? ` — ${(r as { reason?: string }).reason}` : ""}.` : (r.error || "failed")); router.refresh(); })} className="rounded-lg bg-brand-navy px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Send wave now (50)</button>
          <button disabled={pending} onClick={() => { if (confirm(`Delete “${c.name}” and all its leads? This cannot be undone.`)) start(async () => { await deleteCampaignAction(c.id); onMsg("Deleted."); router.push("/campaigns"); }); }} className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-bold text-rose-600 disabled:opacity-50">Delete</button>
        </div>
      </div>

      {/* tab bar */}
      <div className="flex gap-1 overflow-x-auto border-b border-slate-100 px-2 pt-2">
        {TABS.map(([k, label, badge]) => (
          <button key={k} onClick={() => setTab(k)} className={`shrink-0 rounded-t-lg border-b-2 px-3 py-2 text-[13px] font-bold ${tab === k ? "border-brand-navy text-brand-navy" : "border-transparent text-slate-400 hover:text-slate-600"}`}>
            {label}{badge !== "" && <span className="ml-1 rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">{badge}</span>}
          </button>
        ))}
      </div>

      <div className="p-4">
        {/* OVERVIEW */}
        {tab === "overview" && (
          <div className="space-y-4">
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
              {([["Total", S.total, "text-slate-800"], ["In seq", S.active, "text-amber-600"], ["Sent", S.sent, "text-emerald-600"], ["Replies", S.replied, "text-blue-600"], ["🔥 Hot", S.hot, "text-rose-600"], ["Opt-out", S.optout, "text-slate-400"]] as const).map(([k, v, cls]) => (
                <div key={k} className="rounded-xl border border-slate-100 bg-slate-50 p-2 text-center"><div className={`text-lg font-black ${cls}`}>{v}</div><div className="text-[10px] uppercase tracking-wide text-slate-400">{k}</div></div>
              ))}
            </div>
            <div>
              <div className="text-sm font-bold text-slate-800">🎯 Goal</div>
              <div className="text-[12px] text-slate-500">What a win looks like for this campaign — keeps it pointed at one purpose.</div>
              <div className="mt-2 flex flex-wrap gap-2">
                <input value={goal} onChange={(e) => setGoal(e.target.value)} placeholder={pm?.goalHint ?? "e.g. 10 motivated sellers this month"} className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-2 text-[13px]" />
                <button disabled={pending} onClick={() => start(async () => { await saveCampaignAction(c.id, { goal }); onMsg("✓ Goal saved."); router.refresh(); })} className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Save goal</button>
              </div>
            </div>
            <div className="rounded-xl bg-slate-50 p-3 text-[12px] text-slate-500">
              <b>Flow:</b> Contacts (upload CSV) → Messages (sequence) → Schedule (window) → Schedule on. Replies stop the sequence and land in the <b>Replies</b> tab to Promote into the Seller CRM.
            </div>
          </div>
        )}

        {/* CONTACTS */}
        {tab === "contacts" && (
          <div className="space-y-2">
            <div className="text-sm font-bold text-slate-800">👥 Upload leads (CSV)</div>
            <div className="text-[12px] text-slate-500">Needs a <b>phone</b> column; name &amp; address optional. Deduped within the campaign, DNC-suppressed, never added to the CRM. No 5k cap.</div>
            <label className="mt-1 inline-block cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">
              Choose CSV
              <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.currentTarget.value = ""; }} />
            </label>
            {up && <span className="ml-3 text-[12px] font-semibold text-slate-600">{up.busy ? `Uploading… ${up.done}` : `Done — ${up.added} added, ${up.dupes} dup, ${up.suppressed} DNC, ${up.invalid} bad`}</span>}
            <div className="mt-2 grid grid-cols-3 gap-2 sm:grid-cols-6">
              {([["Total", S.total], ["Queued", S.queued], ["Sent", S.sent], ["Dup", (S as { dup?: number }).dup ?? 0], ["Suppressed", S.suppressed], ["Promoted", S.promoted]] as const).map(([k, v]) => (
                <div key={k} className="rounded-xl border border-slate-100 bg-slate-50 p-2 text-center"><div className="text-base font-black text-slate-700">{v}</div><div className="text-[10px] uppercase tracking-wide text-slate-400">{k}</div></div>
              ))}
            </div>
          </div>
        )}

        {/* MESSAGES */}
        {tab === "messages" && (
          <div className="space-y-2">
            <div className="text-sm font-bold text-slate-800">✍️ Message sequence</div>
            <SequenceEditor steps={steps} onChange={setSteps} />
            <div className="flex flex-wrap items-center gap-3 text-[12px] text-slate-600">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={vary} onChange={(e) => setVary(e.target.checked)} /> Vary wording</label>
              <label className="flex items-center gap-1.5">Cap/number/day <input type="number" min={0} value={cap} onChange={(e) => setCap(Math.max(0, +e.target.value))} className="w-16 rounded border border-slate-300 px-2 py-1" /></label>
            </div>
            <button disabled={pending} onClick={() => start(async () => { await saveCampaignAction(c.id, { steps, varyWording: vary, perNumberCap: cap }); onMsg("✓ Sequence saved."); router.refresh(); })} className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Save sequence</button>
          </div>
        )}

        {/* SCHEDULE */}
        {tab === "schedule" && (
          <div className="space-y-2">
            <div className="text-sm font-bold text-slate-800">🗓 Send window</div>
            <div className="flex flex-wrap gap-1">
              {DOW.map((d, i) => (
                <button key={d} onClick={() => setSch((s) => ({ ...s, days: s.days.includes(i) ? s.days.filter((x) => x !== i) : [...s.days, i].sort() }))} className={`rounded-lg px-2 py-1 text-[11px] font-bold ${sch.days.includes(i) ? "bg-brand-navy text-white" : "bg-slate-100 text-slate-500"}`}>{d}</button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-slate-600">
              <span>Send</span>
              <input type="number" min={0} max={23} value={sch.startHour} onChange={(e) => setSch((s) => ({ ...s, startHour: Math.max(0, Math.min(23, +e.target.value)) }))} className="w-14 rounded border border-slate-300 px-2 py-1" />
              <span>to</span>
              <input type="number" min={0} max={23} value={sch.endHour} onChange={(e) => setSch((s) => ({ ...s, endHour: Math.max(0, Math.min(23, +e.target.value)) }))} className="w-14 rounded border border-slate-300 px-2 py-1" />
              <span>PT · cap</span>
              <input type="number" min={0} value={sch.dailyCap} onChange={(e) => setSch((s) => ({ ...s, dailyCap: Math.max(0, +e.target.value) }))} className="w-20 rounded border border-slate-300 px-2 py-1" />
              <span>/day</span>
            </div>
            <button disabled={pending} onClick={() => start(async () => { await saveCampaignAction(c.id, { schedule: sch }); onMsg("✓ Window saved."); router.refresh(); })} className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Save window</button>
            <div className={`mt-1 rounded-xl p-3 text-[12px] ${poolReady ? "bg-slate-50 text-slate-500" : "bg-amber-50 text-amber-700"}`}>
              {poolReady ? "Sends rotate across the campaign number pool (sticky per lead) inside this window. Edit the pool up top." : "⚠ No campaign number pool set — sending is blocked until the owner sets one (pool card up top)."}
            </div>
          </div>
        )}

        {/* REPLIES */}
        {tab === "replies" && (
          <div className="space-y-1.5">
            <div className="text-sm font-bold text-slate-800">💬 Replies ({inbox.length})</div>
            <div className="text-[12px] text-slate-500">A reply stops the sequence. These are NOT seller leads until you Promote them. STOP auto-opts-out (hidden).</div>
            {inbox.length === 0 && <div className="py-6 text-center text-sm text-slate-400">No replies yet.</div>}
            {inbox.map((l) => <ReplyRow key={l.p} c={c} l={l} reps={reps} pending={pending} start={start} onMsg={onMsg} router={router} />)}
          </div>
        )}
      </div>
    </div>
  );
}

function ReplyRow({ c, l, reps, pending, start, onMsg, router }: {
  c: Campaign; l: CampaignLead; reps: string[]; pending: boolean;
  start: (fn: () => void) => void; onMsg: (s: string) => void; router: ReturnType<typeof useRouter>;
}) {
  const [rep, setRep] = useState("");
  const hot = l.rc === "hot";
  return (
    <div className={`flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 ${hot ? "border-rose-200 bg-rose-50" : "border-slate-200"}`}>
      <span className="text-sm">{hot ? "🔥" : "💬"}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-sm font-bold text-slate-800">{l.n || fmtPhone(l.p)} <a href={`tel:+1${l.p}`} className="text-[11px] font-semibold text-blue-600">{fmtPhone(l.p)}</a></div>
        <div className="truncate text-[12px] text-slate-600">“{l.r}”</div>
        {l.a && <div className="truncate text-[11px] text-slate-400">{l.a}</div>}
      </div>
      <select value={rep} onChange={(e) => setRep(e.target.value)} className="rounded border border-slate-300 px-2 py-1 text-[11px]">
        <option value="">Assign to…</option>
        {reps.map((r) => <option key={r} value={r}>{r}</option>)}
      </select>
      <button disabled={pending} onClick={() => start(async () => { const r = await promoteLeadAction(c.id, l.p, rep); const e = r as { reason?: string; error?: string }; onMsg(r.ok ? `✓ Promoted to Seller CRM${rep ? ` → ${rep}` : ""}.` : (e.reason || e.error || "failed")); router.refresh(); })} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-bold text-white disabled:opacity-50">Promote → CRM</button>
    </div>
  );
}
