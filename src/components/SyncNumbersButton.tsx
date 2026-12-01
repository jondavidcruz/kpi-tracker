"use client";
import { useState } from "react";

// 🔄 "Sync numbers" — force-refresh the number list from Telnyx so the War Room / Direct REI pickers use
// exactly what's assigned right now (Jon 2026-12-01). Click after adding/deleting/moving a number.
export default function SyncNumbersButton() {
  const [state, setState] = useState<"idle" | "syncing" | "done" | "err">("idle");
  const [msg, setMsg] = useState("");
  async function sync() {
    setState("syncing"); setMsg("");
    try {
      const r = await fetch("/api/admin/sync-numbers", { method: "POST" });
      const j = await r.json();
      if (j.ok) {
        setState("done");
        setMsg(`✓ Synced — ${j.counts?.warRoom ?? 0} War Room · ${j.counts?.directRei ?? 0} Direct REI${j.porting ? ` · ${j.porting} porting` : ""}`);
        setTimeout(() => window.location.reload(), 900); // reload so the lists reflect the fresh set
      } else { setState("err"); setMsg(j.error || "sync failed"); }
    } catch { setState("err"); setMsg("network error"); }
  }
  return (
    <span className="inline-flex items-center gap-2">
      <button onClick={sync} disabled={state === "syncing"} className="rounded-lg bg-brand-navy px-3 py-1.5 text-xs font-bold text-white hover:bg-brand-navy-700 disabled:opacity-50">
        {state === "syncing" ? "Syncing…" : "🔄 Sync numbers"}
      </button>
      {msg && <span className={`text-[11px] font-semibold ${state === "err" ? "text-red-600" : "text-emerald-600"}`}>{msg}</span>}
    </span>
  );
}
