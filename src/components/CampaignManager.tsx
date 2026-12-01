"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { Campaign, CampaignLead, CampaignSchedule } from "@/lib/sms-campaigns-types";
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

// ─── minimal CSV parse (client) ───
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

export default function CampaignManager({ me, campaigns, selectedId, inbox, pool, smsLines, reps }: {
  me: { owner: boolean; name: string };
  campaigns: Campaign[]; selectedId: string; inbox: CampaignLead[];
  pool: string[]; smsLines: Line[]; reps: string[];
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
          Mass-text big lead lists on a schedule — <b>completely separate</b> from the Seller CRM. Leads here never
          become CRM contacts. A reply lands in the campaign inbox; one click <b>Promotes</b> a hot lead into the CRM.
        </p>
      </div>

      {msg && <div className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700">{msg}</div>}

      <PoolCard me={me} pool={pool} smsLines={smsLines} onMsg={setMsg} />

      <div className="grid gap-4 lg:grid-cols-[320px_1fr]">
        {/* LEFT: list + create */}
        <div className="space-y-3">
          <CreateCard onMsg={setMsg} onCreated={(id) => router.push(`/campaigns?c=${id}`)} />
          <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
            <div className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-400">Campaigns ({campaigns.length})</div>
            {campaigns.length === 0 && <div className="py-6 text-center text-sm text-slate-400">No campaigns yet.</div>}
            <div className="space-y-1.5">
              {campaigns.map((c) => (
                <Link key={c.id} href={`/campaigns?c=${c.id}`} className={`block rounded-xl border px-3 py-2 ${c.id === selectedId ? "border-brand-navy bg-slate-50" : "border-slate-200 hover:bg-slate-50"}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-bold text-slate-800">{c.name}</span>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${statusTone[c.status]}`}>{c.status}</span>
                  </div>
                  <div className="mt-1 flex gap-3 text-[11px] text-slate-500">
                    <span>{c.stats.total} leads</span>
                    <span className="text-emerald-600">{c.stats.sent} sent</span>
                    <span className="text-blue-600">{c.stats.replied} replies</span>
                    {c.stats.hot > 0 && <span className="font-bold text-rose-600">🔥 {c.stats.hot}</span>}
                  </div>
                </Link>
              ))}
            </div>
          </div>
        </div>

        {/* RIGHT: selected campaign */}
        <div className="space-y-4">
          {!sel && <div className="rounded-2xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-400">Select or create a campaign.</div>}
          {sel && <CampaignPanel key={sel.id} c={sel} inbox={inbox} reps={reps} poolReady={pool.length > 0} pending={pending} start={start} onMsg={setMsg} router={router} />}
        </div>
      </div>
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
              ? `${pool.length} number${pool.length === 1 ? "" : "s"} reserved for blasts. Seller-CRM conversations never use these, so a blast can't spam-flag a deal line.`
              : "Pick numbers used ONLY for mass campaigns — sending is blocked until at least one is set (protects your deal numbers)."}
          </div>
        </div>
        {me.owner && <button onClick={() => setOpen((o) => !o)} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50">{open ? "Close" : "Edit pool"}</button>}
      </div>
      {!me.owner && pool.length === 0 && <div className="mt-2 text-[12px] font-semibold text-amber-700">Ask Jon (owner) to set the campaign number pool.</div>}
      {open && me.owner && (
        <div className="mt-3">
          {smsLines.length === 0 && <div className="text-[12px] text-slate-500">No live SMS lines found on Telnyx right now.</div>}
          <div className="grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {smsLines.map((l) => (
              <label key={l.d10} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-[12px] ${sel.has(l.d10) ? "border-brand-navy bg-slate-50" : "border-slate-200"}`}>
                <input type="checkbox" checked={sel.has(l.d10)} onChange={() => toggle(l.d10)} />
                <span className="font-semibold text-slate-800">{fmtPhone(l.d10)}</span>
                <span className="ml-auto truncate text-[10px] text-slate-400">{l.connection}</span>
              </label>
            ))}
          </div>
          <button
            disabled={saving}
            onClick={() => startSave(async () => { const r = await setCampaignPoolAction([...sel]); onMsg(r.ok ? `✓ Campaign pool saved — ${r.count} number(s).` : (r.error || "save failed")); })}
            className="mt-3 rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white hover:opacity-90 disabled:opacity-50">
            {saving ? "Saving…" : `Save pool (${sel.size})`}
          </button>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── create ─────────────────────────
function CreateCard({ onMsg, onCreated }: { onMsg: (s: string) => void; onCreated: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [template, setTemplate] = useState("Hi {first}, are you open to a cash offer on {address}? No obligation.");
  const [busy, start] = useTransition();
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-3 shadow-sm">
      {!open ? (
        <button onClick={() => setOpen(true)} className="w-full rounded-xl bg-brand-navy px-4 py-2 text-sm font-bold text-white hover:opacity-90">+ New campaign</button>
      ) : (
        <div className="space-y-2">
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Campaign name (e.g. TX Land — Dec)" className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <textarea value={template} onChange={(e) => setTemplate(e.target.value)} rows={4} className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <div className="text-[11px] text-slate-400">Tokens: <code>{"{first}"}</code> <code>{"{name}"}</code> <code>{"{address}"}</code>. “Reply STOP to opt out.” is auto-added. {template.length}/870</div>
          <div className="flex gap-2">
            <button disabled={busy || !name.trim()} onClick={() => start(async () => { const r = await createCampaignAction({ name, template }); if (r.ok && r.id) { onMsg(`✓ Created “${name}”. Now upload leads.`); setOpen(false); setName(""); onCreated(r.id); } else onMsg(r.error || "failed"); })} className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">{busy ? "Creating…" : "Create"}</button>
            <button onClick={() => setOpen(false)} className="rounded-lg border border-slate-300 px-4 py-1.5 text-xs font-bold text-slate-600">Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────── selected campaign panel ─────────────────────────
function CampaignPanel({ c, inbox, reps, poolReady, pending, start, onMsg, router }: {
  c: Campaign; inbox: CampaignLead[]; reps: string[]; poolReady: boolean;
  pending: boolean; start: (fn: () => void) => void; onMsg: (s: string) => void; router: ReturnType<typeof useRouter>;
}) {
  const [tpl, setTpl] = useState(c.template);
  const [sch, setSch] = useState<CampaignSchedule>(c.schedule);
  const [up, setUp] = useState<{ busy: boolean; done: number; added: number; dupes: number; suppressed: number; invalid: number } | null>(null);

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

  const S = c.stats;
  return (
    <>
      {/* header + controls */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2"><h2 className="text-lg font-black text-slate-800">{c.name}</h2><span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${statusTone[c.status]}`}>{c.status}</span></div>
            <div className="text-[11px] text-slate-400">Created {new Date(c.createdAt).toLocaleDateString()} by {c.createdBy}</div>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {c.status !== "scheduled" && <button disabled={pending} onClick={() => start(async () => { await setCampaignStatusAction(c.id, "scheduled"); onMsg("✓ Scheduled — it'll send in its window."); router.refresh(); })} className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Schedule on</button>}
            {(c.status === "scheduled" || c.status === "sending") && <button disabled={pending} onClick={() => start(async () => { await setCampaignStatusAction(c.id, "paused"); onMsg("⏸ Paused."); router.refresh(); })} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold text-slate-700 disabled:opacity-50">Pause</button>}
            <button disabled={pending || !poolReady || S.queued === 0} title={!poolReady ? "Set a campaign number pool first" : ""} onClick={() => start(async () => { const r = await sendNowAction(c.id, 50); onMsg(r.ok ? `📤 Sent ${(r as {sent?:number}).sent ?? 0}${(r as {reason?:string}).reason ? ` — ${(r as {reason?:string}).reason}` : ""}.` : (r.error || "failed")); router.refresh(); })} className="rounded-lg bg-brand-navy px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">Send wave now (50)</button>
            <button disabled={pending} onClick={() => { if (confirm(`Delete “${c.name}” and all its leads? This cannot be undone.`)) start(async () => { await deleteCampaignAction(c.id); onMsg("Deleted."); router.push("/campaigns"); }); }} className="rounded-lg border border-rose-200 px-3 py-1.5 text-xs font-bold text-rose-600 disabled:opacity-50">Delete</button>
          </div>
        </div>
        {/* stats */}
        <div className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-6">
          {([["Total", S.total, "text-slate-800"], ["Queued", S.queued, "text-slate-500"], ["Sent", S.sent, "text-emerald-600"], ["Replies", S.replied, "text-blue-600"], ["🔥 Hot", S.hot, "text-rose-600"], ["Opt-out", S.optout, "text-slate-400"]] as const).map(([k, v, cls]) => (
            <div key={k} className="rounded-xl border border-slate-100 bg-slate-50 p-2 text-center"><div className={`text-lg font-black ${cls}`}>{v}</div><div className="text-[10px] uppercase tracking-wide text-slate-400">{k}</div></div>
          ))}
        </div>
      </div>

      {/* upload */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="text-sm font-bold text-slate-800">📥 Upload leads (CSV)</div>
        <div className="text-[12px] text-slate-500">Needs a <b>phone</b> column; name & address optional. Deduped within the campaign, DNC-suppressed, never added to the CRM. No 5k cap.</div>
        <label className="mt-2 inline-block cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50">
          Choose CSV
          <input type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.currentTarget.value = ""; }} />
        </label>
        {up && <span className="ml-3 text-[12px] font-semibold text-slate-600">{up.busy ? `Uploading… ${up.done}` : `Done — ${up.added} added, ${up.dupes} dup, ${up.suppressed} DNC, ${up.invalid} bad`}</span>}
      </div>

      {/* message + schedule editors */}
      <div className="grid gap-4 md:grid-cols-2">
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-sm font-bold text-slate-800">✍️ Message</div>
          <textarea value={tpl} onChange={(e) => setTpl(e.target.value)} rows={5} className="mt-2 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm" />
          <div className="text-[11px] text-slate-400">Tokens <code>{"{first}"}</code> <code>{"{name}"}</code> <code>{"{address}"}</code>. “Reply STOP to opt out.” auto-added. {tpl.length}/870</div>
          <button disabled={pending} onClick={() => start(async () => { await saveCampaignAction(c.id, { template: tpl }); onMsg("✓ Message saved."); router.refresh(); })} className="mt-2 rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Save message</button>
        </div>
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
          <div className="text-sm font-bold text-slate-800">🗓 Schedule</div>
          <div className="mt-2 flex flex-wrap gap-1">
            {DOW.map((d, i) => (
              <button key={d} onClick={() => setSch((s) => ({ ...s, days: s.days.includes(i) ? s.days.filter((x) => x !== i) : [...s.days, i].sort() }))} className={`rounded-lg px-2 py-1 text-[11px] font-bold ${sch.days.includes(i) ? "bg-brand-navy text-white" : "bg-slate-100 text-slate-500"}`}>{d}</button>
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2 text-[12px] text-slate-600">
            <span>Send</span>
            <input type="number" min={0} max={23} value={sch.startHour} onChange={(e) => setSch((s) => ({ ...s, startHour: Math.max(0, Math.min(23, +e.target.value)) }))} className="w-14 rounded border border-slate-300 px-2 py-1" />
            <span>to</span>
            <input type="number" min={0} max={23} value={sch.endHour} onChange={(e) => setSch((s) => ({ ...s, endHour: Math.max(0, Math.min(23, +e.target.value)) }))} className="w-14 rounded border border-slate-300 px-2 py-1" />
            <span>PT · cap</span>
            <input type="number" min={0} value={sch.dailyCap} onChange={(e) => setSch((s) => ({ ...s, dailyCap: Math.max(0, +e.target.value) }))} className="w-20 rounded border border-slate-300 px-2 py-1" />
            <span>/day</span>
          </div>
          <button disabled={pending} onClick={() => start(async () => { await saveCampaignAction(c.id, { schedule: sch }); onMsg("✓ Schedule saved."); router.refresh(); })} className="mt-2 rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white disabled:opacity-50">Save schedule</button>
        </div>
      </div>

      {/* inbox */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="text-sm font-bold text-slate-800">📥 Replies ({inbox.length})</div>
        <div className="text-[12px] text-slate-500">Replies stay here — they are NOT seller leads until you Promote them. STOP replies auto-opt-out (hidden).</div>
        {inbox.length === 0 && <div className="py-6 text-center text-sm text-slate-400">No replies yet.</div>}
        <div className="mt-2 space-y-1.5">
          {inbox.map((l) => <ReplyRow key={l.p} c={c} l={l} reps={reps} pending={pending} start={start} onMsg={onMsg} router={router} />)}
        </div>
      </div>
    </>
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
