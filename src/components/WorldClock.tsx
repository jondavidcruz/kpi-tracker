"use client";
// 🕑 World clock for the markets we actually operate in + the Philippines team
// (Jon 2026-10-20). Default = a compact strip with the STATES under each zone so
// nobody has to Google which market a zone is. Click it to expand into an
// Apple-clock-style panel: full zone name, states, big time, date, and the
// offset from the team (PT). Collapsed/expanded choice is remembered per viewer.
import { useEffect, useState } from "react";

// Only the zones we do deals in. PT = our team's clock too.
const ZONES: { abbr: string; flag?: string; zone: string; tz: string; states: string; short: string }[] = [
  { abbr: "PT", zone: "Pacific", tz: "America/Los_Angeles", states: "California", short: "CA" },
  { abbr: "CT", zone: "Central", tz: "America/Chicago", states: "Texas · Tennessee · Oklahoma", short: "TX·TN·OK" },
  { abbr: "ET", zone: "Eastern", tz: "America/New_York", states: "Florida", short: "FL" },
  { abbr: "PH", flag: "🇵🇭", zone: "Philippines", tz: "Asia/Manila", states: "Manila — Sharyn & Michelle", short: "Team PH" },
];

const LS_KEY = "wr_worldclock_open";

// minutes east of PT for a given tz, "right now" — for the "+3h" style hint
function offsetFromPT(tz: string, now: number): number {
  const d = new Date(now);
  const mins = (z: string) => {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: z, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(d);
    const h = Number(p.find((x) => x.type === "hour")?.value ?? 0);
    const m = Number(p.find((x) => x.type === "minute")?.value ?? 0);
    return h * 60 + m;
  };
  let diff = mins(tz) - mins("America/Los_Angeles");
  if (diff > 720) diff -= 1440;
  if (diff < -720) diff += 1440;
  return diff;
}

export default function WorldClock() {
  const [now, setNow] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [skew, setSkew] = useState(0); // serverNow - deviceNow (ms)
  // 🕰 Next US Daylight Saving change (PH doesn't observe it) — computed client-side after mount.
  const [dst, setDst] = useState<{ when: string; type: "spring" | "fall"; days: number; soon: boolean } | null>(null);
  useEffect(() => {
    import("@/lib/dst").then(({ nextUsDstChange, dstReminder }) => {
      const c = nextUsDstChange();
      const r = dstReminder(c);
      setDst({ when: r.when, type: c.type, days: c.daysUntil, soon: c.daysUntil <= 21 });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    // 🧭 Anchor to SERVER time, not the device clock (Jon 2026-10-24). We run from
    // PST and a rep's laptop can be badly wrong (Michelle's was ~12h off, flipping
    // AM/PM). All zones are derived from the server instant so the clock is right
    // even on a broken machine — the Philippines column is a reference, never the base.
    let sk = 0;
    const tick = () => setNow(Date.now() + sk);
    (async () => {
      try {
        const t0 = Date.now();
        const r = await fetch("/api/now", { cache: "no-store" });
        if (r.ok) { const { now: sv } = await r.json(); const t1 = Date.now(); sk = sv - (t0 + (t1 - t0) / 2); setSkew(sk); }
      } catch { /* offline — fall back to device time */ }
      tick();
    })();
    try { setOpen(localStorage.getItem(LS_KEY) === "1"); } catch { /* private mode */ }
    tick();
    const id = setInterval(tick, 20_000);
    return () => clearInterval(id);
  }, []);
  const clockOff = Math.abs(skew) > 5 * 60_000;

  const toggle = () => setOpen((v) => { const n = !v; try { localStorage.setItem(LS_KEY, n ? "1" : "0"); } catch { /* ignore */ } return n; });

  // Split "10:51 AM" → { hm: "10:51", ap: "AM" } so AM/PM renders as a small, uniform
  // suffix on every zone — otherwise the two-digit-hour zones (ET/PH) wrap the AM onto a
  // second line and look like they have a huge AM/PM (Jon 2026-11-05).
  const timeParts = (tz: string): { hm: string; ap: string } => {
    if (now == null) return { hm: "—", ap: "" };
    const p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).formatToParts(now);
    const hh = p.find((x) => x.type === "hour")?.value ?? "";
    const mm = p.find((x) => x.type === "minute")?.value ?? "";
    const ap = p.find((x) => x.type === "dayPeriod")?.value ?? "";
    return { hm: `${hh}:${mm}`, ap };
  };
  const dayStr = (tz: string) => (now == null ? "" : new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(now));
  const offStr = (tz: string) => {
    if (now == null) return "";
    const o = offsetFromPT(tz, now);
    if (o === 0) return "team time";
    const h = o / 60;
    return `${h > 0 ? "+" : ""}${Number.isInteger(h) ? h : h.toFixed(1)}h vs PT`;
  };

  if (open) {
    // 🗂 Apple-clock-style expanded panel
    return (
      <div className="mt-2.5 rounded-lg bg-white/5 ring-1 ring-white/10">
        <button onClick={toggle} title="Collapse the clock" className="flex w-full items-center justify-between px-2.5 pt-2 pb-1 text-[9px] font-bold uppercase tracking-wider text-brand-navy-300 hover:text-white">
          <span>🕑 Market clocks</span><span>▾ hide</span>
        </button>
        <div className="space-y-0.5 px-1.5 pb-1.5">
          {ZONES.map((z) => (
            <div key={z.abbr} className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-white/5">
              <span className="w-7 shrink-0 text-center text-[11px] font-black text-white">{z.flag ?? z.abbr}</span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] font-bold leading-tight text-white">{z.states}</div>
                <div className="truncate text-[8.5px] font-medium leading-tight text-brand-navy-300">{z.zone} · {offStr(z.tz)}</div>
              </div>
              <div className="shrink-0 text-right">
                <div className="whitespace-nowrap text-[12px] font-extrabold tabular-nums leading-tight text-white">
                  {timeParts(z.tz).hm}<span className="ml-0.5 text-[8px] font-bold text-brand-navy-300">{timeParts(z.tz).ap}</span>
                </div>
                <div className="text-[8px] font-medium leading-tight text-brand-navy-300">{dayStr(z.tz)}</div>
              </div>
            </div>
          ))}
        </div>
        {dst && (
          <div className="border-t border-white/10 px-2.5 py-1.5 text-[9px] leading-snug text-amber-200/90">
            🕰 US Daylight Saving: <b>{dst.when}</b> ({dst.soon ? `in ${dst.days}d — ` : ""}{dst.type === "spring" ? "spring forward" : "fall back"}). 🇵🇭 PH doesn&apos;t change — set alarms {dst.type === "spring" ? "1h earlier" : "1h later"}.
          </div>
        )}
      </div>
    );
  }

  // 🔻 compact strip (default) — state codes under each zone so it's never ambiguous
  return (
    <button onClick={toggle} title="Click to expand — see states, dates & offsets" className="mt-2.5 block w-full rounded-lg bg-white/5 px-1.5 py-1.5 text-left ring-1 ring-white/10 hover:bg-white/10">
      <div className="grid grid-cols-4 gap-1">
        {ZONES.map((z) => (
          <div key={z.abbr} className="text-center leading-tight">
            <div className="text-[8.5px] font-bold uppercase tracking-wide text-brand-navy-300">{z.flag ?? z.abbr}</div>
            <div className="whitespace-nowrap text-[11px] font-extrabold tabular-nums text-white">
              {timeParts(z.tz).hm}<span className="ml-0.5 text-[7px] font-bold text-brand-navy-300">{timeParts(z.tz).ap}</span>
            </div>
            <div className="truncate text-[7.5px] font-semibold text-brand-navy-300">{z.short}</div>
          </div>
        ))}
      </div>
      {clockOff && <div className="mt-1 text-center text-[7.5px] font-bold leading-tight text-amber-300">⚠ Your PC clock is wrong — showing the real (server) time. Fix: turn on auto date &amp; time.</div>}
    </button>
  );
}
