"use client";
// GHL-style softphone (Jon 2026-10-07: "make it as similar to GoHighLevel").
// Keypad · Recents · Contacts · Queue tabs, a "Calling From" selector with
// automatic local presence (dials from our Telnyx number closest to the
// contact's area code), and it answers "fo-call" events from opportunity
// cards so every 📞 in the CRM rings through the browser — never tel:.
import { useEffect, useRef, useState } from "react";
import { logBrowserCallAction, dialerOutcomeQuickAction, logCallTypeKpiAction } from "@/app/crm/actions";
import { quietHoursWarning } from "@/lib/npa-tz";
import { geoForPhone } from "@/lib/npa-geo";
import { localTimeForPhone } from "@/lib/npa-tz";

type CallState = "idle" | "connecting" | "ringing" | "active" | "error";
type NumHealth = { rate: number | null; calls: number; tone: "good" | "warn" | "bad" | "new" };
type PhoneData = {
  numbers: string[]; defaultFrom: string;
  health?: Record<string, NumHealth>; // inbound answer-rate proxy per line — which number is safe to dial from
  usage?: Record<string, { calls: number; texts: number; callCap: number; textCap: number; tone: "good" | "warn" | "bad" }>; // today's outbound volume vs cap (keyed by 10-digit)
  recents: Array<{ name: string; phone: string; contactId: string; when: string; body: string }>;
  contacts: Array<{ id: string; name: string; phone: string }>;
  queue: Array<{ oppId: string; contactId: string; name: string; phone: string; title: string; due: string }>;
};
type Ctx = { phone: string; name?: string; oppId?: string; contactId?: string; address?: string; dir?: "in" | "out"; secs?: number };

const areaCode = (e164: string) => e164.replace(/\D/g, "").replace(/^1/, "").slice(0, 3);
// "City, ST" → "ST" (empty for toll-free / unknown NPAs)
const stateOf = (e164: string) => { const g = geoForPhone(e164); if (!g || g === "Toll-free") return ""; return (g.split(",")[1] || "").trim().toUpperCase(); };
// Order caller IDs the way Jon reads them (2026-11-09): toll-free first, then by time
// zone West→East (CA → AZ → Central TN/TX → FL), then state, then the number itself.
const isTollFree = (e164: string) => geoForPhone(e164) === "Toll-free";
function sortCallerIds(nums: string[]): string[] {
  return [...nums].sort((a, b) => {
    const ta = isTollFree(a) ? 0 : 1, tb = isTollFree(b) ? 0 : 1;
    if (ta !== tb) return ta - tb;                              // toll-free first
    const ra = localTimeForPhone(a)?.rank ?? 0, rb = localTimeForPhone(b)?.rank ?? 0;
    if (ra !== rb) return rb - ra;                              // higher rank = further west → first
    const sa = stateOf(a), sb = stateOf(b);
    if (sa !== sb) return sa.localeCompare(sb);
    return a.localeCompare(b);
  });
}

// 🔁 Local-presence rotation (Jon 2026-10-27): remember which of OUR lines we've
// already used to call each lead, so a 2nd/3rd UNANSWERED attempt dials from a
// FRESH number — same city/state first, else any other. Resets the moment the lead
// actually answers, so a future sequence starts from the closest line again.
// Device-local (localStorage), auto-expires after 7 days.
const ROT_KEY = "fo_from_rotation_v1";
type RotStore = Record<string, { nums: string[]; at: number }>;
const leadKey = (to: string) => to.replace(/\D/g, "").slice(-10);
const readRot = (): RotStore => { try { const r = JSON.parse(localStorage.getItem(ROT_KEY) || "{}") as RotStore; const cut = Date.now() - 7 * 86400000; let dirty = false; for (const k of Object.keys(r)) if ((r[k]?.at ?? 0) < cut) { delete r[k]; dirty = true; } if (dirty) localStorage.setItem(ROT_KEY, JSON.stringify(r)); return r; } catch { return {}; } };
const usedFor = (to: string): string[] => { try { return readRot()[leadKey(to)]?.nums ?? []; } catch { return []; } };
const recordFrom = (to: string, fromN: string) => { if (!fromN) return; try { const r = readRot(); const k = leadKey(to); const prev = r[k]?.nums ?? []; r[k] = { nums: [fromN, ...prev.filter((n) => n !== fromN)].slice(0, 8), at: Date.now() }; localStorage.setItem(ROT_KEY, JSON.stringify(r)); } catch { /* ignore */ } };
const clearRot = (to: string) => { try { const r = readRot(); delete r[leadKey(to)]; localStorage.setItem(ROT_KEY, JSON.stringify(r)); } catch { /* ignore */ } };

// 🔔 Outbound ringback tones (Jon 2026-10-29: "make it less annoying — show me softer ones").
// Each uses a gentle attack/release instead of a hard on/off, so it's easy on the ears.
type RingTone = "soft" | "warm" | "pulse" | "classic" | "silent";
/** Start the chosen ringback on ctx+gain. Returns a timer to clear on stop (always non-null). */
function startRingback(ctx: AudioContext, gain: GainNode, tone: RingTone): ReturnType<typeof setInterval> {
  if (tone === "silent") return setInterval(() => {}, 999999);
  const cfg = ({
    classic: { freqs: [440, 480], vol: 0.075, on: 2, period: 6000, type: "sine" as OscillatorType },
    soft: { freqs: [440], vol: 0.04, on: 1.3, period: 4200, type: "sine" as OscillatorType },
    warm: { freqs: [330, 392], vol: 0.045, on: 1.6, period: 4800, type: "triangle" as OscillatorType },
    pulse: { freqs: [432], vol: 0.038, on: 1.9, period: 3600, type: "sine" as OscillatorType },
  } as const)[tone];
  for (const f of cfg.freqs) { const o = ctx.createOscillator(); o.type = cfg.type; o.frequency.value = f; o.connect(gain); o.start(); }
  const pulse = () => {
    const t = ctx.currentTime;
    gain.gain.cancelScheduledValues(t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(cfg.vol, t + 0.2);           // soft fade-in
    gain.gain.setValueAtTime(cfg.vol, t + cfg.on - 0.3);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + cfg.on);    // soft fade-out
  };
  pulse();
  return setInterval(pulse, cfg.period);
}

// 🔔 Short rising double-beep the moment an outbound call connects — the "they answered"
// cue (Jon 2026-11-02). Essential when the ringback is set to Silent, but a nice confirm
// always. Uses its own throwaway AudioContext so it never clashes with the ringback.
function playConnectBeep() {
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AC();
    const beep = (t0: number, f: number) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.22, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.2);
      o.connect(g); g.connect(ctx.destination); o.start(t0); o.stop(t0 + 0.22);
    };
    const now = ctx.currentTime;
    beep(now, 880); beep(now + 0.22, 1174.66);
    setTimeout(() => { try { ctx.close(); } catch { /* done */ } }, 800);
  } catch { /* no audio — the UI still flips to green */ }
}

// 🔇 Mute confirmation cue (Jon 2026-11-05: "play a sound so we know they can't hear us").
// Plays ONLY to our own speakers (its own throwaway AudioContext → our output), never into
// the call. Low two-tone descending = muted; higher ascending = live again.
function playMuteCue(muted: boolean) {
  try {
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AC();
    const beep = (t0: number, f: number) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.25, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.18);
      o.connect(g); g.connect(ctx.destination); o.start(t0); o.stop(t0 + 0.2);
    };
    const now = ctx.currentTime;
    if (muted) { beep(now, 520); beep(now + 0.18, 380); }   // descending = you're off
    else { beep(now, 520); beep(now + 0.18, 740); }          // ascending = you're back on
    setTimeout(() => { try { ctx.close(); } catch { /* done */ } }, 700);
  } catch { /* no audio — the banner still shows */ }
}

// 🎚 Dialer ring sound (owner-only pref, device-local): pulse vs silent-while-waiting.
type RingMode = "pulse" | "silent";
const RING_MODE_KEY = "fo_ring_mode";
// ⏱ Auto-hang an UNANSWERED outbound call after this many seconds — automatic for everyone,
// no picker (Jon 2026-11-02). 20s ≈ ~3 rings: catches almost everyone who'll answer and lands
// just before mobile voicemail (~25-30s), without the long 30s dead time. Safely above the 8s
// abandoned-call floor. Tweak this one number if answer rates look low.
const AUTO_RING_OUT = 20;

export default function DialPad({ floating = false, owner = false }: { floating?: boolean; owner?: boolean } = {}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"keypad" | "recents" | "contacts" | "queue">("keypad");
  const [num, setNum] = useState("");
  const [from, setFrom] = useState<string>("auto");
  const [data, setData] = useState<PhoneData | null>(null);
  const [search, setSearch] = useState("");
  const [state, setState] = useState<CallState>("idle");
  const [msg, setMsg] = useState("");
  // 🎚 Ring sound pref — OWNER ONLY (Jon 2026-11-02: "for the girls I don't want them to not
  // hear that they're calling"). The team always rings (pulse); only the owner can go silent.
  const [ringMode, setRingMode] = useState<RingMode>("pulse");
  const ringModeRef = useRef<RingMode>("pulse");
  const noAnswerRef = useRef(false); // set when ring-out auto-hangs an unanswered call
  useEffect(() => { ringModeRef.current = owner ? ringMode : "pulse"; }, [ringMode, owner]);
  useEffect(() => {
    if (!owner) return;
    try { const m = localStorage.getItem(RING_MODE_KEY); if (m === "silent" || m === "pulse") setRingMode(m); } catch { /* fine */ }
  }, [owner]);
  const [secs, setSecs] = useState(0);
  const [muted, setMuted] = useState(false);
  const [autoNext, setAutoNext] = useState(false);
  const [qi, setQi] = useState(0);
  const [onCall, setOnCall] = useState<Ctx | null>(null);
  // 📤 The caller-ID number actually used for THIS call (Jon 2026-10-27: show From→To while
  // dialing + on the timeline, since "auto" doesn't say which of our numbers got picked).
  const [liveFrom, setLiveFrom] = useState<string>("");
  const lastFromRef = useRef<string>("");
  // 📌 Per-lead "sticky line": the number we used on a prior 2-min+ conversation, from
  // the server (call history). If present we call back from it and DON'T rotate.
  const stickyRef = useRef<Map<string, string>>(new Map());
  // The disposition the rep picked — the "what kind of call" KPI picker only opens on "talked"
  // (Jon 2026-10-27: don't show both at once — you only categorize a call you actually talked on).
  const [dispoOutcome, setDispoOutcome] = useState<string | null>(null);
  const [lastCall, setLastCall] = useState<Ctx | null>(null); // outcome strip target
  // 🛡 Stops the same disposition firing twice for one call (Jon 2026-11-05: logged 6×).
  // "Talked" keeps the panel open for the KPI picker, so re-clicking it re-submitted.
  const dispoSentRef = useRef<string>("");
  const [incoming, setIncoming] = useState<{ number: string; name?: string; deptLabel?: string } | null>(null);
  const [answeredBy, setAnsweredBy] = useState<{ agent: string; caller: string } | null>(null);
  const [micOk, setMicOk] = useState<boolean | null>(null); // null = unknown
  const claimUntilRef = useRef(0); // while fresh, the next native ring auto-answers here
  const ringStartRef = useRef(0); // when THIS inbound call began ringing — a claim must be newer
  const meFirstRef = useRef("");
  const mePosRef = useRef("");
  const [typeLogged, setTypeLogged] = useState("");
  // after a ring ends without ME answering, find out who took it (brief race
  // with the webhook write, so wait a beat)
  const checkWhoAnswered = () => {
    setTimeout(async () => {
      try {
        const r = await fetch("/api/crm/callerid?last=1", { cache: "no-store" });
        const j = (await r.json()) as { at?: string; agent?: string; from?: string; callerName?: string };
        if (j.at && j.agent && Date.now() - Date.parse(j.at) < 90_000) {
          setAnsweredBy({ agent: `${j.agent[0].toUpperCase()}${j.agent.slice(1)}`, caller: j.callerName || j.from || "" });
          setTimeout(() => setAnsweredBy(null), 8000);
        }
      } catch { /* cosmetic */ }
    }, 1500);
  };
  // 📣 cross-tab ring (Jon 2026-10-12: Sharyn heard her OTHER tab ringing but
  // saw nothing on the tab she was looking at): the leader tab broadcasts
  // incoming calls to every sibling tab; any tab can answer/decline remotely.
  // 📲 Inbound ringing in another tab. `name` is the caller (or a status line); `number` and
  // `deptLabel` show stacked under it so nothing gets cut off (Jon 2026-11-04).
  const [remoteIncoming, setRemoteIncoming] = useState<{ name: string; number?: string; deptLabel?: string } | null>(null);
  // 🔕 Per-WINDOW call mute (Jon 2026-10-29): with several windows open, set the ones you
  // don't want ringing to "muted" so only your chosen window rings. Stored in sessionStorage
  // = per tab/window (localStorage would mute every tab). Muted windows show no banner, no
  // ring; the call still rings on the non-muted window.
  const [callsMuted, setCallsMuted] = useState(false);
  const callsMutedRef = useRef(false);
  useEffect(() => { try { setCallsMuted(sessionStorage.getItem("fo_calls_muted") === "1"); } catch { /* ok */ } }, []);
  useEffect(() => { callsMutedRef.current = callsMuted; try { sessionStorage.setItem("fo_calls_muted", callsMuted ? "1" : "0"); } catch { /* ok */ } }, [callsMuted]);
  const [standby, setStandby] = useState(false);
  const bcRef = useRef<BroadcastChannel | null>(null);
  const [lineOk, setLineOk] = useState(false); // 🟢 socket registered = inbound will ring here
  const incomingCallRef = useRef<{ answer: () => void; hangup: () => void } | null>(null);
  // 🚫 Callers I just DECLINED → auto-silence any re-ring of the same call to my tab for
  // a short window, so a reject passes the call on instead of ringing me again (Jon 2026-10-28).
  const declinedRef = useRef<Map<string, number>>(new Map());
  const DECLINE_SILENCE_MS = 45_000;
  const readyRef = useRef(false);
  const connectingRef = useRef<Promise<unknown> | null>(null);
  const clientRef = useRef<{ disconnect: () => void } | null>(null);
  const callRef = useRef<{ hangup: () => void; muteAudio: () => void; unmuteAudio: () => void; dtmf?: (digit: string) => void } | null>(null);
  const [dtmfTrail, setDtmfTrail] = useState("");
  // 🔊 Local keypad feedback (Jon 2026-10-26): play the real DTMF dual-tone + flash the
  // pressed key so it mirrors a physical phone. (The call's own dtmf() still sends the tone
  // to the far end for phone trees; this is the sound + light the CALLER hears/sees.)
  const audioCtxRef = useRef<AudioContext | null>(null);
  const [pressedKey, setPressedKey] = useState<string | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playDtmf = (k: string) => {
    const F: Record<string, [number, number]> = {
      "1": [697, 1209], "2": [697, 1336], "3": [697, 1477],
      "4": [770, 1209], "5": [770, 1336], "6": [770, 1477],
      "7": [852, 1209], "8": [852, 1336], "9": [852, 1477],
      "*": [941, 1209], "0": [941, 1336], "#": [941, 1477],
    };
    const pair = F[k]; if (!pair) return;
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = audioCtxRef.current ?? (audioCtxRef.current = new AC());
      if (ctx.state === "suspended") void ctx.resume();
      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.18, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      gain.connect(ctx.destination);
      for (const freq of pair) { const o = ctx.createOscillator(); o.type = "sine"; o.frequency.value = freq; o.connect(gain); o.start(now); o.stop(now + 0.24); }
    } catch { /* no audio context — stay silent, UI still flashes */ }
  };
  const flashKey = (k: string) => { setPressedKey(k); if (pressTimer.current) clearTimeout(pressTimer.current); pressTimer.current = setTimeout(() => setPressedKey(null), 160); };
  const dialStartRef = useRef(0); // when the attempt began (ring OR answer)
  const [endConfirm, setEndConfirm] = useState(false);
  // 🕐 Device-clock skew vs the server (Jon 2026-10-24): a wrong computer clock
  // made Michelle's calls get falsely blocked by the quiet-hours guard. We measure
  // the offset and correct the guard with it. (The visible "fix your clock" banner
  // was removed 2026-11-03 — it stuck around after Michelle fixed her clock; the
  // correction below already keeps calls from being wrongly blocked.)
  const [, setClockSkew] = useState(0); // serverNow - clientNow, ms — kept to trigger re-render on measure
  const clockSkewRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startRef = useRef(0);
  const recStartedRef = useRef(false); // 🎙 did we already start recording this outbound call?
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const keepAliveRef = useRef<HTMLAudioElement | null>(null);
  // 🔇 anti-discard: Chrome's Memory Saver unloads idle tabs, killing the
  // phone socket — THE reason inbound went user_busy while the tab sat idle
  // (Jon 2026-10-09). A looping near-silent tone marks the tab as "playing
  // audio", which exempts it from discard. Starts on registration; if
  // autoplay is blocked, retries on the first click anywhere.
  const keepTabAlive = () => {
    try {
      if (keepAliveRef.current) return;
      // ⚠️ NEVER a looping audio FILE here: a zero-length looping clip made the
      // browser seek forever — pegged CPUs, froze tabs, dropped Jon's Meet
      // (2026-10-09). A live silent oscillator stream costs ~nothing.
      const ctx = new AudioContext();
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      g.gain.value = 0.0001; // inaudible, but counts as "playing audio" → no tab discard
      const dst = ctx.createMediaStreamDestination();
      osc.connect(g); g.connect(dst); osc.start();
      const a = new Audio();
      a.srcObject = dst.stream;
      keepAliveRef.current = a;
      a.play().catch(() => {
        const once = () => { a.play().catch(() => {}); ctx.resume().catch(() => {}); document.removeEventListener("pointerdown", once); };
        document.addEventListener("pointerdown", once);
      });
    } catch { /* tab discard protection is best-effort */ }
  };
  const autoNextRef = useRef(false);
  const qiRef = useRef(0);
  const dataRef = useRef<PhoneData | null>(null);
  const stateRef = useRef<CallState>("idle");
  autoNextRef.current = autoNext; qiRef.current = qi; dataRef.current = data; stateRef.current = state;

  // 🔔 Audible ringback while we wait (Telnyx early media often stays silent
  // until answer): classic US dual-tone 440+480 Hz, 2s on / 4s off.
  const ringCtx = useRef<{ ctx: AudioContext; gain: GainNode; timer: ReturnType<typeof setInterval> } | null>(null);
  useEffect(() => {
    const stop = () => {
      if (!ringCtx.current) return;
      clearInterval(ringCtx.current.timer);
      try { ringCtx.current.ctx.close(); } catch { /* done */ }
      ringCtx.current = null;
    };
    if (state === "ringing" || state === "connecting" || incoming) {
      if (ringCtx.current) return;
      try {
        const ctx = new AudioContext();
        const gain = ctx.createGain();
        gain.gain.value = 0;
        gain.connect(ctx.destination);
        let timer: ReturnType<typeof setInterval>;
        if (incoming) {
          // 📲 INCOMING ringtone (Jon 2026-10-11: "an actual ringtone — calming
          // but alerting", not the outbound ringback): a soft 4-note chime,
          // E5→G#5→B5→E6, bell-like envelopes, repeating every 2.6s.
          const chime = () => {
            const notes = [659.25, 830.61, 987.77, 1318.51];
            notes.forEach((f, i) => {
              const t0 = ctx.currentTime + i * 0.22;
              const o = ctx.createOscillator();
              const g = ctx.createGain();
              o.type = "sine"; o.frequency.value = f;
              g.gain.setValueAtTime(0, t0);
              g.gain.linearRampToValueAtTime(0.14, t0 + 0.03);
              g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.6);
              o.connect(g); g.connect(ctx.destination);
              o.start(t0); o.stop(t0 + 0.65);
            });
          };
          chime();
          timer = setInterval(chime, 2600);
        } else {
          // 🔔 outbound ringback — "pulse" by default, or fully Silent if this device opted
          // out (Jon 2026-11-02: "silent ring, then a beep when they answer, so we don't hear
          // ringing all day"). The connect-beep below gives the audible answer cue.
          timer = startRingback(ctx, gain, ringModeRef.current === "silent" ? "silent" : "pulse");
        }
        ringCtx.current = { ctx, gain, timer };
      } catch { /* no audio context — silent ring */ }
    } else stop();
    return stop;
  }, [state, incoming]);

  // let the auto-updater know a call is live (never reload mid-call)
  useEffect(() => {
    (window as unknown as { __fo_on_call?: boolean }).__fo_on_call = state !== "idle" || !!incoming || !!remoteIncoming;
  }, [state, incoming, remoteIncoming]);

  const load = async (q = "") => {
    try {
      const r = await fetch(`/api/crm/phone${q ? `?q=${encodeURIComponent(q)}` : ""}`);
      if (r.ok) { const j = await r.json() as PhoneData; dataRef.current = j; setData(j); return j; } // set the ref NOW so a call fired before render can pick a from-number
    } catch { /* panel still dials */ }
    return null;
  };
  useEffect(() => { if (open && !data) load(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 🕐 measure the clock skew (round-trip compensated). RE-measures every 60s and
  // returns the fresh value, so when a rep FIXES their clock the warning clears on
  // its own and a call always uses the current offset — not a stale one from page
  // load (Jon 2026-10-24: Michelle fixed her clock but the tab still said 3h off).
  const measureSkew = async (): Promise<number> => {
    try {
      const t0 = Date.now();
      const r = await fetch("/api/now", { cache: "no-store" });
      if (!r.ok) return clockSkewRef.current;
      const { now } = await r.json();
      const t1 = Date.now();
      const skew = now - (t0 + (t1 - t0) / 2); // server - client midpoint
      if (Number.isFinite(skew)) { clockSkewRef.current = skew; setClockSkew(skew); return skew; }
    } catch { /* offline — keep last known */ }
    return clockSkewRef.current;
  };
  useEffect(() => {
    measureSkew();
    // 💸 Clock drift doesn't change minute-to-minute — re-check every 10 min, not every 60s, so
    // /api/now isn't hit by every user on every page all day (Vercel free-tier economy, Jon
    // 2026-10-26). A call re-reads the current offset regardless, so this is just the safety net.
    const id = setInterval(measureSkew, 600_000);
    // 🔄 Re-measure the instant the rep comes back to the tab — so after they fix their
    // computer clock in System Settings and click back, the warning clears right away
    // instead of lingering up to 10 min (Jon 2026-10-27: Michelle's still showed 3h off).
    const onFocus = () => { if (document.visibilityState === "visible") measureSkew(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => { clearInterval(id); window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // opportunity-card 📞 buttons land here
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent).detail as Ctx;
      d.phone = String(d.phone || "").replace(/\.\d+$/, ""); // drop ".0" import artifact
      setOpen(true);
      setTab("keypad");
      setNum(d.phone);
      if (!dataRef.current) load();
      if (d.phone) loadSticky(d.phone).catch(() => {}); // 📌 warm the sticky-line cache
      setTimeout(() => call(d), 350);
    };
    window.addEventListener("fo-call", h);
    return () => window.removeEventListener("fo-call", h);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pick the caller-ID number. "auto" = the one closest to the lead (same area
  // code); if NONE is close, we still pick one — our default line, else the first
  // available — so a call never silently fails for lack of a nearby number (Jon
  // 2026-10-24). A manually-chosen number is used as-is, but still falls back to an
  // available number if that pick isn't in our list.
  // 📌 Ask the server whether we've had a real conversation (answered call ≥2 min) with
  // this lead; if so it returns the line we used — call back from it, no rotation. Cached
  // per lead so repeated dials don't refetch.
  const loadSticky = async (to: string): Promise<string> => {
    const k = leadKey(to);
    if (stickyRef.current.has(k)) return stickyRef.current.get(k) || "";
    try {
      const r = await fetch(`/api/crm/callerid?stick=${encodeURIComponent(to)}`, { cache: "no-store" });
      const j = (await r.json()) as { from?: string };
      const f = typeof j?.from === "string" ? j.from : "";
      stickyRef.current.set(k, f);
      return f;
    } catch { stickyRef.current.set(k, ""); return ""; }
  };

  const pickFrom = (to: string): string | undefined => {
    const d = dataRef.current;
    const nums = d?.numbers ?? [];
    if (from !== "auto") return from; // a manually-chosen line is used as-is
    if (!nums.length) return d?.defaultFrom || undefined; // nothing loaded/available → let Telnyx use the line default
    // 📌 Sticky line wins: a lead we actually talked to gets called back from the same
    // number (they saved it) — never rotated.
    const sticky = stickyRef.current.get(leadKey(to));
    if (sticky && nums.includes(sticky)) return sticky;
    const ac = areaCode(to);
    const st = stateOf(to);
    // 🔁 Rotate off the lines we've ALREADY used on this lead (unanswered attempts),
    // preferring a fresh same-city line, then a fresh same-state line, then any fresh
    // number. If every line's been used, cycle — just don't repeat the last one.
    const used = usedFor(to);
    const fresh = (n: string) => !used.includes(n);
    return nums.find((n) => areaCode(n) === ac && fresh(n))                    // 1) same city/area code, unused
      ?? (st ? nums.find((n) => stateOf(n) === st && fresh(n)) : undefined)    // 2) same state, unused
      ?? nums.find(fresh)                                                       // 3) any unused number
      ?? nums.filter((n) => n !== used[0]).find((n) => areaCode(n) === ac)      // 4) all used → same area, not the last one
      ?? nums.find((n) => n !== used[0])                                        // 5) any, just not the last one
      ?? (d?.defaultFrom && nums.includes(d.defaultFrom) ? d.defaultFrom : undefined)
      ?? nums[0];                                                               // never fail
  };

  const finish = (ctx: Ctx | null) => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
    const dur = startRef.current ? Math.round((Date.now() - startRef.current) / 1000) : 0;
    startRef.current = 0;
    // 🚫 Just ended an inbound call → silence a Telnyx re-ring of the same caller for a
    // short window, so ending it doesn't ring again a couple seconds later (Jon 2026-10-29).
    if (ctx?.dir === "in" && ctx?.phone) { const k = leadKey(ctx.phone); declinedRef.current.set(k, Date.now()); setTimeout(() => declinedRef.current.delete(k), DECLINE_SILENCE_MS + 1000); }
    setState("idle"); setMuted(false); setSecs(0); setOnCall(null); setDtmfTrail(""); recStartedRef.current = false;
    if (ctx?.oppId || ctx?.contactId || ctx?.phone) { dispoSentRef.current = ""; setLastCall({ ...ctx, secs: dur }); } // keypad dials get the strip too (Jon 2026-10-09); reset the dispo-dedup guard for the new call
    if (ctx?.phone || ctx?.contactId) {
      // log EVERY call — keypad dials included; the server find-or-creates the
      // contact so it shows in Conversations recents (Jon 2026-10-08)
      const fd = new FormData();
      fd.set("oppId", ctx.oppId ?? "");
      fd.set("contactId", ctx.contactId ?? "");
      fd.set("secs", String(dur));
      fd.set("to", ctx.phone ?? "");
      fd.set("from", ctx.dir === "in" ? "" : lastFromRef.current);
      logBrowserCallAction(fd).catch(() => {});
      // 📞 Tell the board a call just happened on this lead so it can keep the card
      // visible until it's been called TWICE, then sink it (Jon 2026-11-17: "we always
      // call them two times before moving on"). Board-initiated calls carry an oppId.
      if (ctx.oppId) { try { window.dispatchEvent(new CustomEvent("fo-call-ended", { detail: { oppId: ctx.oppId } })); } catch { /* ok */ } }
    }
    setMsg(dur ? `Ended · ${Math.floor(dur / 60)}m ${dur % 60}s` : (noAnswerRef.current ? "📵 No answer" : "Call ended"));
    noAnswerRef.current = false;
    // power mode: auto-advance the queue
    if (autoNextRef.current && dataRef.current?.queue.length) {
      const next = qiRef.current + 1;
      if (next < dataRef.current.queue.length) {
        setQi(next);
        const t = dataRef.current.queue[next];
        setMsg(`Next: ${t.name} in 3s…`);
        setTimeout(() => { if (autoNextRef.current) call({ phone: t.phone, name: t.name, oppId: t.oppId, contactId: t.contactId }); }, 3000);
      } else { setAutoNext(false); setMsg("🎉 Queue finished"); }
    }
  };

  // 👑 ONE phone per browser (Jon 2026-10-09): multiple War Room tabs were
  // logging into the same Telnyx credential and kicking each other off every
  // few minutes — the line was mid-reconnect whenever a call arrived, so
  // inbound hit user_busy instantly. A Web Lock elects ONE leader tab to hold
  // the phone; the rest stand down. Dialing from another tab steals the lock.
  const leaderRef = useRef(false);
  const releaseRef = useRef<(() => void) | null>(null);
  const holdLock = (steal: boolean) => {
    if (!("locks" in navigator)) { leaderRef.current = true; return Promise.resolve(); }
    return new Promise<void>((acquired) => {
      navigator.locks.request("fo_dialer_leader", steal ? { steal: true } : {}, async () => {
        leaderRef.current = true;
        setStandby(false);
        try { localStorage.setItem("fo_phone_hb", String(Date.now())); } catch { /* fine */ }
        acquired();
        ensureClient().catch(() => {});
        await new Promise<void>((res) => { releaseRef.current = res; });
      }).catch(() => {
        // our lock was STOLEN (user dialed from another tab) → stand down and
        // queue up again so we take over if that tab ever closes
        leaderRef.current = false;
        setStandby(true);
        try { (clientRef.current as { disconnect?: () => void } | null)?.disconnect?.(); } catch { /* gone */ }
        clientRef.current = null; readyRef.current = false; setLineOk(false);
        acquired();
        holdLock(false);
      });
    });
  };

  // One persistent connection: dialing uses it AND it keeps listening for
  // INBOUND calls (sellers calling our number ring right here in the browser).
  const ensureClient = async (): Promise<unknown> => {
    if (!leaderRef.current) throw new Error("phone is live in another tab");
    if (clientRef.current && readyRef.current) return clientRef.current;
    if (connectingRef.current) return connectingRef.current;
    connectingRef.current = (async () => {
      const tr = await fetch("/api/telnyx/token", { method: "POST" });
      const tj = (await tr.json()) as { token?: string; error?: string };
      if (!tr.ok || !tj.token) throw new Error(tj.error ?? "token failed");
      const { TelnyxRTC } = await import("@telnyx/webrtc");
      // prefetchIceCandidates: without it some networks sit in ICE gathering
      // for ~30s before the INVITE leaves the browser — Jon's "didn't ring on
      // my phone until 30 seconds later" (2026-10-08).
      const client = new TelnyxRTC({ login_token: tj.token, prefetchIceCandidates: true } as ConstructorParameters<typeof TelnyxRTC>[0]);
      clientRef.current = client as never;
      await new Promise<void>((resolve, reject) => {
        const to = setTimeout(() => reject(new Error("connect timeout")), 12000);
        client.on("telnyx.ready", () => { clearTimeout(to); readyRef.current = true; setLineOk(true); fetch("/api/telnyx/presence", { method: "POST" }).catch(() => {}); keepTabAlive(); resolve(); });
        client.on("telnyx.error", (e: unknown) => { setMsg(String((e as { message?: string })?.message ?? e).slice(0, 120)); });
        client.on("telnyx.socket.close", () => {
          readyRef.current = false; setLineOk(false); connectingRef.current = null;
          // kicked off the line (e.g. another window took it over) → the
          // pending INVITE will never resolve here; stop the ringing UI/chime
          incomingCallRef.current = null;
          setIncoming(null);
        });
        client.on("telnyx.notification", (n: { type: string; call?: { state?: string; direction?: string; remoteStream?: MediaStream; options?: { remoteCallerNumber?: string }; answer?: () => void; hangup?: () => void } }) => {
          if (n.type !== "callUpdate" || !n.call) return;
          const cs = n.call.state ?? "";
          const inbound = n.call.direction === "inbound";
          if (inbound && cs === "ringing") {
            // 🚫 I just declined this caller → silently hang up the re-ring so it passes
            // to someone else and doesn't ring me again (Jon 2026-10-28).
            const ringNum = n.call.options?.remoteCallerNumber ?? "unknown";
            const declinedAt = declinedRef.current.get(ringNum);
            if (declinedAt && Date.now() - declinedAt < DECLINE_SILENCE_MS) {
              try { n.call.hangup?.(); } catch { /* already gone */ }
              return;
            }
            incomingCallRef.current = n.call as never;
            ringStartRef.current = Date.now(); // stamp this ring so only a claim filed AFTER it can auto-answer
            // ⚡ cross-profile answer: if I click Answer in ANOTHER browser
            // window (different profile), it files a claim — this ringing
            // client sees it within 2s and picks up here (audio plays via
            // this computer either way). The claim must be for THIS ring (newer
            // than ringStart): a stale claim from a PRIOR call was auto-answering
            // the next one on the previous answerer's browser, stealing it from
            // whoever actually clicked (Jon 2026-10-21: one rep clicked, another connected).
            const claimPoll = setInterval(async () => {
              if (!incomingCallRef.current) { clearInterval(claimPoll); return; }
              try {
                const r = await fetch("/api/crm/callerid?claim=1", { cache: "no-store" });
                const j = (await r.json()) as { at?: string; agent?: string };
                if (j.at && j.agent === meFirstRef.current && Date.now() - Date.parse(j.at) < 12_000 && Date.parse(j.at) >= ringStartRef.current - 1500) {
                  clearInterval(claimPoll);
                  try { await navigator.mediaDevices.getUserMedia({ audio: true }); } catch { setMicOk(false); return; }
                  try { (incomingCallRef.current as { answer?: () => void } | null)?.answer?.(); setOnCall({ phone: "inbound", dir: "in" }); } catch { /* raced */ }
                }
              } catch { /* next tick */ }
            }, 2_000);
            setTimeout(() => clearInterval(claimPoll), 35_000);
            const number = n.call.options?.remoteCallerNumber ?? "unknown";
            // 🔕 This window is muted → don't ring/show it here, but still tell the other
            // windows so your chosen (non-muted) window rings (Jon 2026-10-29).
            if (!callsMutedRef.current) { setIncoming({ number }); setOpen(true); }
            try { bcRef.current?.postMessage({ t: "incoming", number }); } catch { /* same-tab only */ }
            // 🏷 caller-ID: swap the raw number for the CRM name on every tab
            fetch(`/api/crm/callerid?num=${encodeURIComponent(number)}`, { cache: "no-store" }).then(async (r) => {
              const j = (await r.json().catch(() => ({}))) as { name?: string; deptLabel?: string };
              if (j.name || j.deptLabel) {
                if (!callsMutedRef.current) setIncoming((cur) => (cur && cur.number === number ? { ...cur, name: j.name ?? cur.name, deptLabel: j.deptLabel } : cur));
                try { bcRef.current?.postMessage({ t: "incoming", number, name: j.name, deptLabel: j.deptLabel }); } catch { /* fine */ }
              }
            }).catch(() => {});
            return;
          }
          if (cs === "active") {
            setIncoming(null);
            if (!startRef.current) {
              startRef.current = Date.now();
              timerRef.current = setInterval(() => setSecs(Math.round((Date.now() - startRef.current) / 1000)), 1000);
            }
            setState("active"); setMsg("");
            // 🔔 "they answered" beep — the audible cue, especially with Silent ring (Jon 2026-11-02).
            if (onCallRef.current?.dir === "out") playConnectBeep();
            // 🔁 Lead answered → reset their line rotation so a future sequence starts
            // from the closest line again (the rotation is only for chasing no-answers).
            if (onCallRef.current?.dir === "out" && onCallRef.current?.phone) clearRot(onCallRef.current.phone);
            if (audioRef.current && n.call.remoteStream) { audioRef.current.srcObject = n.call.remoteStream; audioRef.current.play().catch(() => {}); }
            // 🎙 outbound WebRTC calls aren't recorded by the webhook reliably —
            // start recording here the moment it connects (Jon 2026-10-13). The
            // server also starts it as a fallback; a 2nd record_start is a no-op.
            if (onCallRef.current?.dir === "out" && !recStartedRef.current) {
              const grabId = (): string => {
                const cc = callRef.current as unknown as { telnyxIDs?: { telnyxCallControlId?: string }; options?: { telnyxCallControlId?: string }; id?: string } | null;
                return cc?.telnyxIDs?.telnyxCallControlId || cc?.options?.telnyxCallControlId || cc?.id || "";
              };
              const fire = (ccId: string) => { if (ccId && !recStartedRef.current) { recStartedRef.current = true; fetch("/api/telnyx/record", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ callControlId: ccId }) }).catch(() => {}); } };
              const id0 = grabId();
              if (id0) fire(id0);
              else setTimeout(() => { if (stateRef.current === "active") fire(grabId()); }, 1500); // id not ready yet → retry once
            }
          }
          if (cs === "active" || ["hangup", "destroy"].includes(cs)) {
            try { bcRef.current?.postMessage({ t: "incoming-clear" }); } catch { /* fine */ }
          }
          if (["hangup", "destroy"].includes(cs)) {
            if (inbound && incomingCallRef.current) { incomingCallRef.current = null; setIncoming(null); checkWhoAnswered(); }
            finish(onCallRef.current);
          }
        });
        client.connect();
      });
      return client;
    })();
    try { return await connectingRef.current; } finally { if (!readyRef.current) connectingRef.current = null; }
  };
  const onCallRef = useRef<Ctx | null>(null);
  useEffect(() => { onCallRef.current = onCall; }, [onCall]);
  // 📞 report busy the instant a call goes active / ends (Jon 2026-10-13) so the
  // next inbound call skips me while I'm on the phone — no 45s heartbeat lag.
  useEffect(() => {
    if (!leaderRef.current || !readyRef.current) return;
    fetch("/api/telnyx/presence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ busy: state === "active" }) }).catch(() => {});
  }, [state]);
  // connect in the background so inbound calls ring even before first use,
  // and keep the registration alive (tokens/sockets expire quietly).
  useEffect(() => {
    holdLock(false); // leader election — the winning tab connects inside
    // 🎤 proactive mic check: answering is impossible without it
    try {
      (navigator.permissions?.query({ name: "microphone" as PermissionName }) as Promise<PermissionStatus>)?.then((st) => {
        setMicOk(st.state === "granted");
        st.onchange = () => setMicOk(st.state === "granted");
      }).catch(() => {});
    } catch { /* older browser — the answer-time prompt still covers it */ }
    fetch("/api/crm/mystats", { cache: "no-store" }).then(async (r) => {
      if (!r.ok) return;
      const j = (await r.json()) as { who?: string; position?: string };
      if (j.who) meFirstRef.current = j.who.toLowerCase();
      mePosRef.current = j.position ?? "";
    }).catch(() => {});
    // standby detection: still not the leader after 1.5s = another tab has
    // the phone; this tab shows a blue dot + remote answer banners instead
    const standbyT = setTimeout(() => { if (!leaderRef.current) setStandby(true); }, 1500);
    // cross-tab channel: leader announces rings, any tab can answer/decline
    try {
      const bc = new BroadcastChannel("fo_phone");
      bcRef.current = bc;
      bc.onmessage = (ev: MessageEvent<{ t?: string; number?: string }>) => {
        const m = ev.data ?? {};
        if (m.t === "incoming" && !leaderRef.current && !callsMutedRef.current) { const mm = m as { name?: string; deptLabel?: string }; setRemoteIncoming({ name: mm.name || m.number || "unknown", number: mm.name ? m.number : undefined, deptLabel: mm.deptLabel }); setOpen(true); }
        if (m.t === "incoming-clear") { setRemoteIncoming((cur) => { if (cur) checkWhoAnswered(); return null; }); }
        if (m.t === "answer" && leaderRef.current) answerIncomingRef.current?.();
        if (m.t === "decline" && leaderRef.current) declineIncomingRef.current?.();
      };
    } catch { /* older browser — leader-tab-only ringing */ }
    // Chrome freezes timers + sockets in background tabs — the #1 reason
    // inbound went user_busy (Jon 2026-10-08). Re-register the second the tab
    // wakes, plus a tighter 60s heartbeat while visible.
    // While CONNECTED, ping presence so inbound ring-all knows this browser is
    // awake and dials it; while disconnected, keep trying to re-register.
    const keep = setInterval(() => {
      if (!leaderRef.current) {
        // 🧟 frozen-leader takeover (Jon 2026-10-12: Sharyn's ring vanished —
        // a paused tab held her phone lock): the leader stamps a heartbeat;
        // if it goes stale, a standby tab seizes the line.
        try {
          const hb = Number(localStorage.getItem("fo_phone_hb") || 0);
          if (hb && Date.now() - hb > 150_000) { localStorage.setItem("fo_phone_hb", String(Date.now())); holdLock(true); }
        } catch { /* no storage */ }
        return;
      }
      try { localStorage.setItem("fo_phone_hb", String(Date.now())); } catch { /* fine */ }
      if (!readyRef.current) ensureClient().catch(() => {});
      // report busy=true while on an ACTIVE call so inbound ring-all skips me
      else fetch("/api/telnyx/presence", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ busy: stateRef.current === "active" }) }).catch(() => {});
    }, 45_000);
    const wake = () => { if (leaderRef.current && !readyRef.current) ensureClient().catch(() => {}); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    // ☎️ poll-carried ring: works across browsers/profiles where the
    // BroadcastChannel can't reach (Jon 2026-10-12 — Sharyn's case)
    const onRing = (ev: Event) => {
      const d = (ev as CustomEvent<{ from?: string; name?: string; at?: string }>).detail ?? {};
      const age = d.at ? Date.now() - Date.parse(d.at) : 99_000;
      if (age > 32_000) return;
      // 🔕 This window is muted (not "Rings here") → don't pop the incoming UI here.
      // The poll-carried ring was the one path that ignored the mute setting, so the
      // popup showed on every screen regardless (Jon 2026-11-05). Matches the native
      // ring (line ~536) and BroadcastChannel (line ~623) gating.
      if (callsMutedRef.current) return;
      if (incomingCallRef.current) return; // this tab is ringing natively already
      setRemoteIncoming((cur) => cur ?? { name: d.name || d.from || "unknown", number: d.name ? d.from : undefined });
      setOpen(true);
      setTimeout(() => setRemoteIncoming(null), Math.max(3_000, 32_000 - age));
    };
    window.addEventListener("fo-ring", onRing);
    return () => { releaseRef.current?.(); clearInterval(keep); clearTimeout(standbyT); try { bcRef.current?.close(); } catch { /* fine */ } document.removeEventListener("visibilitychange", wake); window.removeEventListener("focus", wake); window.removeEventListener("online", wake); window.removeEventListener("fo-ring", onRing); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const answerIncoming = async () => {
    // 🎤 the #1 silent answer-killer: no mic permission (Sharyn 2026-10-12) —
    // ask for it explicitly so the browser PROMPTS instead of failing quietly
    try { await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch {
      setMsg("🎤 MICROPHONE BLOCKED — the call can't connect. Click the 🔒 padlock by the address bar → Microphone → Allow, then answer again.");
      setMicOk(false);
      return;
    }
    setMicOk(true);
    try { (incomingCallRef.current as { answer: () => void } | null)?.answer(); setOnCall({ phone: incoming?.number ?? "", dir: "in" }); } catch { /* gone */ }
  };
  const declineIncoming = () => {
    // remember this caller so Telnyx re-offering the SAME call doesn't ring me again
    const num = incoming?.number || (incomingCallRef.current as { options?: { remoteCallerNumber?: string } } | null)?.options?.remoteCallerNumber;
    if (num) { declinedRef.current.set(num, Date.now()); setTimeout(() => declinedRef.current.delete(num), DECLINE_SILENCE_MS + 1000); }
    try { incomingCallRef.current?.hangup(); } catch { /* gone */ }
    incomingCallRef.current = null; setIncoming(null);
    try { bcRef.current?.postMessage({ t: "incoming-clear" }); } catch { /* fine */ }
  };
  // refs so the BroadcastChannel handler (bound once on mount) always calls
  // the latest versions
  const answerIncomingRef = useRef(answerIncoming);
  const declineIncomingRef = useRef(declineIncoming);
  answerIncomingRef.current = answerIncoming;
  declineIncomingRef.current = declineIncoming;
  const remoteAnswer = async () => {
    try { bcRef.current?.postMessage({ t: "answer" }); } catch { /* no channel */ }
    // 🎤 secure the mic NOW (user gesture) so the auto-answer can't fail on it
    try { await navigator.mediaDevices.getUserMedia({ audio: true }); setMicOk(true); }
    catch { setMicOk(false); setRemoteIncoming({ name: "🎤 mic blocked — padlock icon → Microphone → Allow, then answer again" }); setTimeout(() => setRemoteIncoming(null), 8000); return; }
    // take the phone line over INTO THIS TAB and have the server re-ring us here
    claimUntilRef.current = Date.now() + 25_000;
    try { if (!leaderRef.current) await holdLock(true); } catch { /* proceed */ }
    ensureClient().catch(() => {});
    fetch("/api/crm/callerid", { method: "POST" }).catch(() => {});
    setRemoteIncoming({ name: `✅ answering — connecting the call to THIS window…` });
    setTimeout(() => setRemoteIncoming(null), 6000);
  };
  const remoteDecline = () => { try { bcRef.current?.postMessage({ t: "decline" }); } catch { /* no channel */ } setRemoteIncoming(null); };

  const call = async (ctx: Ctx) => {
    // strip a trailing ".0" (spreadsheet-import artifact — e.g. "8184424145.0")
    // BEFORE cleaning, or the "0" after the dot sticks to the number (Jon 2026-10-24)
    const to = ctx.phone.replace(/\.\d+$/, "").replace(/[^+\d]/g, "");
    if (to.replace(/\D/g, "").length < 10) { setMsg("enter a full number"); return; }
    // 🕘 quiet-hours guard: 9pm–8am where the OWNER lives — by phone area code AND their
    // MAILING address (Jon 2026-11-05: a land lead's property may be in FL but the owner lives
    // in CA; quiet hours follow the person, not the property). Checked SERVER-SIDE (authoritative
    // time + the contact's mailing address from the DB), with a client area-code fallback if the
    // request fails so a network blip can't let an after-hours call through.
    let quiet: string | null = null;
    try {
      const r = await fetch(`/api/crm/quiet-check?phone=${encodeURIComponent(to)}&contactId=${encodeURIComponent(ctx.contactId ?? "")}`, { cache: "no-store" });
      if (r.ok) quiet = (await r.json()).quiet ?? null;
      else { const skew = await measureSkew(); quiet = quietHoursWarning(to, undefined, undefined, Date.now() + skew); }
    } catch { const skew = await measureSkew(); quiet = quietHoursWarning(to, undefined, undefined, Date.now() + skew); }
    if (quiet) { setState("error"); setMsg(quiet); setTimeout(() => { setState("idle"); setMsg(""); }, 7000); return; }
    setOnCall({ ...ctx, dir: "out" }); setState("connecting"); setMsg(`Calling ${ctx.name ?? to}…`);
    dialStartRef.current = Date.now(); setEndConfirm(false);
    try {
      // make sure our from-numbers are loaded (a call fired from a card 📞 before the
      // panel ever opened had no numbers → callerNumber undefined → silent no-dial). Jon 2026-10-24
      if (!dataRef.current?.numbers?.length) await load();
      // dialing from a standby tab → steal the phone from the leader tab first
      if (!leaderRef.current) { setMsg("Taking the line from your other tab…"); await holdLock(true); }
      const client = (await ensureClient()) as { newCall: (o: object) => unknown };
      setState("ringing");
      await loadSticky(to); // 📌 pin the line if we've already had a real conversation
      const from = pickFrom(to);
      lastFromRef.current = from ?? ""; setLiveFrom(from ?? "");
      if (from && ctx.dir !== "in") recordFrom(to, from); // 🔁 remember this line for the lead's next unanswered attempt
      const opts: { destinationNumber: string; callerNumber?: string; audio: boolean; video: boolean } = { destinationNumber: to, audio: true, video: false };
      if (from) opts.callerNumber = from; // omit entirely if we truly have none → Telnyx uses the connection's default line (still dials)
      callRef.current = client.newCall(opts) as never;
    } catch (e) { setState("error"); setMsg(String(e).slice(0, 120)); }
  };

  const hangup = () => {
    // 💸 HARD 8-second floor (Jon 2026-10-08, after Telnyx's abandoned-call
    // surcharge notice): a ringing or live call CANNOT be ended before 8s —
    // no override. Hanging up while ringing is exactly what Telnyx counts as
    // an "abandoned call", so the button simply counts down. Connecting /
    // failed states (no billable call yet) still end instantly.
    const elapsed = dialStartRef.current ? Date.now() - dialStartRef.current : 99_000;
    if (elapsed < 8_000 && (stateRef.current === "active" || stateRef.current === "ringing")) {
      const left = Math.ceil((8_000 - elapsed) / 1000);
      setEndConfirm(true);
      setMsg(`🔒 ${left}s — ending early counts as an abandoned call (Telnyx surcharge). Hold on…`);
      setTimeout(() => { setEndConfirm(false); setMsg(""); }, 8_000 - elapsed + 200);
      return;
    }
    setEndConfirm(false);
    // Red stop must ALWAYS end it — even mid-connect before a call object
    // exists (that was the dead button): hang up if we can, then force-finish.
    try { callRef.current?.hangup(); } catch { /* already gone */ }
    callRef.current = null;
    setTimeout(() => { if (stateRef.current !== "idle") finish(onCall); }, 800);
    if (!callRef.current && (stateRef.current === "connecting" || stateRef.current === "error")) finish(onCall);
  };
  // 📼 Drop the saved voicemail into an answering machine, then it hangs up itself.
  const dropVoicemail = async () => {
    const phone = onCallRef.current?.phone;
    if (!phone) return;
    setMsg("📼 dropping your voicemail…");
    try {
      const r = await fetch("/api/telnyx/vmdrop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: phone }) });
      if (!r.ok) { const j = (await r.json().catch(() => ({}))) as { error?: string }; setMsg(`📼 VM drop failed: ${j.error ?? r.status}`); return; }
      try { callRef.current?.muteAudio?.(); } catch { /* best-effort */ }
      setMsg("📼 voicemail playing — the call hangs up by itself, you're free");
    } catch { setMsg("📼 VM drop failed — network"); }
  };
  // ⏱ Ring-out: auto-hang an UNANSWERED outbound call at AUTO_RING_OUT seconds so you get a fast
  // "No answer" instead of a full 30s of ringing (Jon 2026-11-02). Automatic for everyone.
  useEffect(() => {
    if (state !== "ringing") return;
    if (onCallRef.current?.dir === "in") return; // outbound only
    const t = setTimeout(() => {
      if (stateRef.current !== "ringing") return;
      noAnswerRef.current = true;
      try { callRef.current?.hangup(); } catch { /* already gone */ }
      callRef.current = null;
      setTimeout(() => { if (stateRef.current !== "idle") finish(onCallRef.current); }, 600);
    }, AUTO_RING_OUT * 1000);
    return () => clearTimeout(t);
  }, [state]);

  const toggleMute = () => {
    // Works for BOTH directions: outbound calls live in callRef, answered inbound calls in
    // incomingCallRef (Jon 2026-11-05 — mute was wired for outbound only).
    const c = (callRef.current ?? incomingCallRef.current) as { muteAudio?: () => void; unmuteAudio?: () => void } | null;
    if (!c?.muteAudio) return;
    const next = !muted;
    if (next) c.muteAudio(); else c.unmuteAudio?.();
    setMuted(next); playMuteCue(next);
  };
  // Mid-call, keypad presses must be TOUCH-TONES (phone trees, extensions,
  // "press 1" voicemail menus) — not edits to the dial box.
  const key = (k: string) => {
    playDtmf(k); flashKey(k); // sound + light on every press, like a real keypad
    if (callRef.current && (stateRef.current === "active" || stateRef.current === "ringing")) {
      try { callRef.current.dtmf?.(k); } catch { /* tone lost, keep UI honest anyway */ }
      setDtmfTrail((v) => (v + k).slice(-20));
    } else setNum((v) => v + k);
  };

  const TabBtn = ({ id, icon, label }: { id: typeof tab; icon: string; label: string }) => (
    <button onClick={() => { setTab(id); if (id === "contacts" || id === "recents" || id === "queue") load(search); }} className={`flex flex-1 flex-col items-center gap-0.5 rounded-lg py-1.5 text-[9px] font-bold ${tab === id ? "bg-slate-100 text-slate-800" : "text-slate-400 hover:text-slate-600"}`}>
      <span className="text-[15px]">{icon}</span>{label}
    </button>
  );

  return (
    // floating = the ONE global phone: top-right on every page (Jon 2026-10-08
    // — "keep it in the top right"), ringing no matter what section you're in.
    <span className={floating ? "fixed right-4 top-3 z-50" : "relative"}>
      <audio ref={audioRef} autoPlay style={{ display: "none" }} />
      <button onClick={() => setOpen((v) => !v)} title={lineOk ? "Phone — line connected, inbound rings here" : leaderRef.current ? "Phone — reconnecting… inbound will NOT ring this tab yet" : "Phone is live in another War Room tab — dialing here takes it over"} className={`relative grid place-items-center rounded-full ${floating ? "h-10 w-10 text-base shadow-lg ring-2 ring-white/70" : "h-8 w-8 text-sm"} ${state === "active" ? "bg-emerald-500 text-white" : incoming ? "animate-pulse bg-emerald-500 text-white" : "bg-emerald-600 text-white hover:bg-emerald-700"}`}>
        📞
        <span className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white ${lineOk ? "bg-emerald-400" : standby ? "bg-sky-400" : "bg-amber-400 animate-pulse"}`} />
      </button>
      {/* 📣 Big, unmissable "someone else answered" banner so you don't double-dial a lead that
          a teammate already picked up (Jon 2026-10-27 — the old tiny badge was easy to miss). */}
      {answeredBy && (
        <div className="fixed left-1/2 top-16 z-[60] -translate-x-1/2 rounded-2xl bg-emerald-600 px-6 py-3 text-center text-white shadow-2xl ring-2 ring-emerald-300">
          <div className="flex items-center gap-2 text-base font-black"><span className="text-xl">✅</span> {answeredBy.agent} answered this call</div>
          {answeredBy.caller && <div className="mt-0.5 text-[13px] font-semibold text-emerald-50">from {answeredBy.caller}</div>}
        </div>
      )}
      {open && (
        <span className={`absolute z-50 flex w-[300px] flex-col overflow-hidden rounded-2xl bg-white shadow-2xl ring-1 ring-slate-200 ${floating ? "right-0 top-12" : "right-0 top-10"}`}>
          {/* header: Calling From */}
          <span className="flex items-center justify-between gap-2 border-b border-slate-100 px-3.5 py-2.5">
            <span>
              <span className="block text-[13px] font-extrabold text-slate-800">Calling From</span>
              <select value={from} onChange={(e) => setFrom(e.target.value)} className="mt-0.5 w-52 rounded-md border border-slate-200 px-1.5 py-1 text-[13px] font-semibold text-slate-700">
                <option value="auto">📍 Closest to the contact (auto · rotates on no-answer)</option>
                {sortCallerIds(data?.numbers ?? []).map((n) => {
                  const g = geoForPhone(n); const h = data?.health?.[n];
                  const u = data?.usage?.[n.replace(/\D/g, "").slice(-10)];
                  const dot = (t?: string) => (t === "good" ? "🟢" : t === "warn" ? "🟡" : t === "bad" ? "🔴" : "");
                  const vol = u ? ` · ${dot(u.tone)} 📞${u.calls}/${u.callCap} 💬${u.texts}/${u.textCap}` : "";
                  const hl = !h ? "" : h.tone === "new" ? "" : ` · ${h.rate}% ans`;
                  return <option key={n} value={n}>{n}{g ? ` — ${g}` : ""}{vol}{hl}</option>;
                })}
              </select>
              {(() => {
                if (from === "auto") return null;
                const u = data?.usage?.[from.replace(/\D/g, "").slice(-10)];
                const h = data?.health?.[from];
                if (!u && !h) return null;
                const over = !!u && (u.calls >= u.callCap || u.texts >= u.textCap);
                const toneCls = over ? "text-red-600" : u?.tone === "warn" ? "text-amber-600" : "text-slate-500";
                return (
                  <span title="Today's outbound volume on this line vs a carrier-safe daily cap. Keep a line out of the red so it doesn't get spam-flagged — rest it or rotate to a greener number. Full board: /phone-health" className="mt-1 block text-[10px] font-semibold">
                    {u && <span className={toneCls}>📞 {u.calls}/{u.callCap} calls · 💬 {u.texts}/{u.textCap} texts today{over ? " · ⛔ at cap — rest / rotate" : ""}</span>}
                    {h && h.rate != null && <span className="ml-1 text-slate-400">· {h.rate}% answer</span>}
                  </span>
                );
              })()}
            </span>
            <span className="flex items-center gap-1.5">
              <button onClick={() => setCallsMuted((v) => !v)} title={callsMuted ? "This window is MUTED for calls — incoming calls ring in your other window. Click to make this window ring." : "Mute calls on THIS window so only your other window rings (handy with multiple screens open)."} className={`rounded-lg px-2 py-1 text-[11px] font-bold ${callsMuted ? "bg-slate-200 text-slate-500" : "bg-emerald-100 text-emerald-700"}`}>{callsMuted ? "🔕 Muted" : "🔔 Rings here"}</button>
              <button onClick={() => setOpen(false)} className="text-slate-300 hover:text-slate-500">✕</button>
            </span>
          </span>

          {/* 🎚 Ring sound — OWNER ONLY (Jon 2026-11-02). The team always rings; only the owner
              can switch to Silent (no ringing while waiting; a beep still fires on answer). */}
          {owner && (
            <span className="flex items-center gap-1.5 border-b border-slate-100 bg-slate-50/60 px-3.5 py-1.5 text-[11px] font-semibold text-slate-500">
              🔔 Ring sound
              <select
                value={ringMode}
                onChange={(e) => { const v = e.target.value as RingMode; setRingMode(v); try { localStorage.setItem(RING_MODE_KEY, v); } catch { /* fine */ } }}
                title="Silent = no ringing while you wait; you'll hear a short beep the moment they answer. Only you see this option."
                className="rounded-md border border-slate-200 bg-white px-1 py-0.5 text-[11px] font-bold text-slate-700"
              >
                <option value="pulse">Pulse (hear it ring)</option>
                <option value="silent">🔇 Silent + answer beep</option>
              </select>
            </span>
          )}

          {callsMuted && (
            <span className="block border-b border-slate-200 bg-slate-50 px-3.5 py-2 text-[11px] font-semibold text-slate-500">
              🔕 Calls are <b>muted on this window</b> — they&apos;ll ring in whichever window is set to <b>🔔 Rings here</b>. (Per-window setting.)
            </span>
          )}

          {incoming && (
            <span className="flex items-center gap-2 bg-emerald-600 px-3.5 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-[10px] font-bold uppercase tracking-wide text-emerald-100">📲 Incoming call</span>
                <span className="block truncate text-sm font-extrabold text-white">{incoming.name ?? incoming.number}</span>
                {incoming.name && <span className="block truncate text-[10px] font-semibold text-emerald-100">{incoming.number}</span>}
                {incoming.deptLabel && <span className="mt-0.5 inline-block rounded bg-white/25 px-1.5 py-0.5 text-[10px] font-bold text-white">{incoming.deptLabel}</span>}
              </span>
              <button onClick={answerIncoming} className="grid h-10 w-10 place-items-center rounded-full bg-white text-lg text-emerald-700 shadow hover:bg-emerald-50" title="Answer">📞</button>
              <button onClick={declineIncoming} className="grid h-10 w-10 place-items-center rounded-full bg-red-600 text-lg text-white shadow hover:bg-red-700" title="Decline">⏹</button>
            </span>
          )}
          {!incoming && remoteIncoming && (() => {
            const isStatus = /^(✅|🎤)/.test(remoteIncoming.name);
            return (
              <span className="flex items-center gap-2 bg-emerald-600 px-3.5 py-2.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-[10px] font-bold uppercase tracking-wide text-emerald-100">📲 Incoming call{isStatus ? "" : " — ringing in your other tab"}</span>
                  <span className="block truncate text-sm font-extrabold text-white">{remoteIncoming.name}</span>
                  {!isStatus && remoteIncoming.number && <span className="block truncate text-[11px] font-semibold text-emerald-100">📞 {remoteIncoming.number}</span>}
                  {!isStatus && remoteIncoming.deptLabel && <span className="mt-0.5 inline-block rounded bg-white/25 px-1.5 py-0.5 text-[10px] font-bold text-white">{remoteIncoming.deptLabel}</span>}
                </span>
                {!isStatus && <>
                  <button onClick={remoteAnswer} className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white text-lg text-emerald-700 shadow hover:bg-emerald-50" title="Answer (connects in your other tab)">📞</button>
                  <button onClick={remoteDecline} className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-red-600 text-lg text-white shadow hover:bg-red-700" title="Decline">⏹</button>
                </>}
              </span>
            );
          })()}
          {/* live call bar — caller ID only (Jon 2026-11-05: no buttons here; mute/hangup/VM
              all live in the bottom control row). Name shown big + full, not truncated. */}
          {state !== "idle" && (
            <span className="relative mb-4 block bg-emerald-50 px-3.5 py-2.5 ring-1 ring-emerald-200">
              <span className="block text-base font-extrabold leading-tight text-emerald-900">
                {state === "active" ? `🟢 ${onCall?.name ?? onCall?.phone}` : `📡 ${state} — ${onCall?.name ?? onCall?.phone ?? ""}`}
              </span>
              {state === "active" && (
                <span className="mt-0.5 block text-[12px] font-bold text-emerald-700">{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")}{dtmfTrail ? <> · <span className="rounded bg-white px-1 py-0.5 font-mono text-[10px] text-slate-500 ring-1 ring-slate-200">⌨ {dtmfTrail}</span></> : ""}</span>
              )}
              {onCall?.dir !== "in" && liveFrom && (
                <span className="block truncate text-[10px] font-semibold text-emerald-600">📤 from {liveFrom}{geoForPhone(liveFrom) ? ` (${geoForPhone(liveFrom)})` : ""} → {onCall?.phone}</span>
              )}
              {endConfirm && <span className="mt-1 block text-[9px] font-bold text-red-600">🔒 under 8s — abandoned calls get surcharged; the call can be ended at 0:08</span>}
            </span>
          )}
          {/* 📋 Call disposition (GHL-style, Jon 2026-10-08): shows after EVERY
              call ends, whatever tab is open — pick what happened. */}
          {lastCall && state === "idle" && (
            <span className="mx-2 mb-1 mt-1 flex flex-col gap-1 rounded-xl bg-amber-50 px-2.5 py-2 ring-1 ring-amber-200">
              <span className="text-[10px] font-bold text-amber-800">📋 Disposition — {lastCall.name ?? lastCall.phone}:</span>
              <span className="flex flex-wrap gap-1">
                {([["no_answer", "📵 No Answer"], ["voicemail", "📼 Voicemail"], ["follow_up", "🔁 Follow Up"], ["appointment", "📅 Appt Set"], ["talked", "✅ Talked"], ["not_interested", "🚫 Not Interested"], ["wrong_number", "❌ Wrong #"]] as const).map(([k, l]) => (
                  <button key={k} onClick={() => {
                    // skip if this exact disposition was already sent for this call
                    const sendKey = `${lastCall.contactId ?? lastCall.phone ?? ""}:${k}`;
                    if (dispoSentRef.current === sendKey) { if (!(k === "talked" && (lastCall.secs ?? 0) >= 60)) { setLastCall(null); setDispoOutcome(null); } return; }
                    dispoSentRef.current = sendKey;
                    const fd = new FormData();
                    fd.set("oppId", lastCall.oppId ?? "");
                    fd.set("contactId", lastCall.contactId ?? "");
                    fd.set("to", lastCall.phone ?? "");
                    fd.set("outcome", k);
                    dialerOutcomeQuickAction(fd).catch(() => {});
                    // Only "Talked" (on a real ≥60s call) opens the call-type KPI picker; every
                    // other outcome just logs + closes (Jon 2026-10-27).
                    if (k === "talked" && (lastCall.secs ?? 0) >= 60) { setDispoOutcome("talked"); }
                    else { setLastCall(null); setDispoOutcome(null); setTimeout(() => load(), 800); }
                  }} className={`rounded-md px-2 py-1 text-[10px] font-bold ring-1 hover:bg-slate-100 ${dispoOutcome === k ? "bg-emerald-100 text-emerald-700 ring-emerald-300" : "bg-white text-slate-700 ring-slate-200"}`}>{l}</button>
                ))}
                <button onClick={() => { setLastCall(null); setDispoOutcome(null); }} className="ml-auto text-[10px] text-slate-400 hover:text-slate-600">skip</button>
              </span>
              {/* Only reps on a scorecard see the KPI picker — the owner/admin/managers aren't
                  tracked, so don't show it (Jon 2026-10-27: "do you even need my numbers?"). */}
              {dispoOutcome === "talked" && ["dispositions", "acquisitions", "cc_lm"].includes(mePosRef.current) && (
                <span className="mt-1 flex flex-col gap-1 border-t border-amber-200/60 pt-1.5">
                  <span className="text-[10px] font-bold text-amber-800">🏷 What kind of call was it? <span className="font-semibold text-amber-600">(counts your KPI automatically)</span></span>
                  {typeLogged === lastCall.phone ? (
                    <span className="text-[10px] font-bold text-emerald-600">✅ logged to your scorecard</span>
                  ) : (
                    <span className="flex flex-wrap gap-1">
                      {(mePosRef.current === "dispositions"
                        ? ([["buyer_convo", "🤝 Buyer Convo"], ["buyer_vetted", "✅ Buyer Vetted"]] as const)
                        : mePosRef.current === "acquisitions" || mePosRef.current === "cc_lm"
                        ? ([["process", "☎️ Process Call"], ["followup", "🔁 Follow-Up"], ["offer", "💰 Offer Call"]] as const)
                        : ([["process", "☎️ Process Call"], ["followup", "🔁 Follow-Up"], ["offer", "💰 Offer Call"], ["buyer_convo", "🤝 Buyer Convo"], ["buyer_vetted", "✅ Buyer Vetted"]] as const)
                      ).map(([k, l]) => (
                        <button key={k} onClick={async () => {
                          const fd = new FormData();
                          fd.set("type", k); fd.set("to", lastCall.phone ?? "");
                          const res = await logCallTypeKpiAction(fd).catch(() => ({ ok: false as const, error: "network" }));
                          if (res.ok) { setTypeLogged(lastCall.phone ?? "y"); setMsg(`✅ ${res.label}`); }
                          else setMsg(`⚠️ ${res.error ?? "couldn't log the KPI"}`);
                        }} className="rounded-md bg-white px-2 py-1 text-[10px] font-bold text-amber-800 ring-1 ring-amber-300 hover:bg-amber-100">{l}</button>
                      ))}
                    </span>
                  )}
                </span>
              )}
            </span>
          )}
          {msg && <span className="px-3.5 py-1 text-[10px] font-semibold text-amber-700">{msg}</span>}

          {/* body */}
          <span className="max-h-[360px] min-h-[280px] overflow-y-auto px-3.5 py-2.5">
            {tab === "keypad" && (
              <span className="flex flex-col items-center gap-2">
                <input value={num} onChange={(e) => setNum(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && state === "idle") call({ phone: num }); }} placeholder="+1 (555) 123-4567" className="w-full rounded-xl border border-slate-200 px-3 py-2 text-center text-base font-bold tracking-wider" />
                {/* 🔢 live touch-tone readout during a call — see the keys you've sent (Jon 2026-10-26) */}
                {state === "active" && dtmfTrail && <span className="font-mono text-[12px] tracking-widest text-emerald-600">⌨ {dtmfTrail}</span>}
                <span className="grid w-full grid-cols-3 gap-2">
                  {["1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"].map((k) => (
                    <button key={k} onClick={() => key(k)} className={`mx-auto grid h-12 w-12 place-items-center rounded-full text-lg font-semibold transition-transform duration-75 active:scale-90 ${pressedKey === k ? "scale-90 bg-emerald-500 text-white ring-2 ring-emerald-300" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>{k}</button>
                  ))}
                </span>
                {/* 🔇 Big mute banner so you KNOW they can't hear you (Jon 2026-11-05) */}
                {state === "active" && muted && (
                  <span className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-amber-500 px-2 py-1 text-[11px] font-extrabold text-white">🔇 YOU&apos;RE MUTED — they can&apos;t hear you</span>
                )}
                <span className="flex w-full items-center justify-center gap-3 pt-1">
                  {state === "active" && (
                    <button onClick={toggleMute} title={muted ? "You're muted — click to unmute" : "Mute your mic so they can't hear you"} className={`grid h-12 w-12 place-items-center rounded-full text-xl shadow ${muted ? "animate-pulse bg-amber-500 text-white ring-2 ring-amber-300" : "bg-slate-100 text-slate-700 hover:bg-slate-200"}`}>{muted ? "🔇" : "🎙"}</button>
                  )}
                  {/* 📼 Voicemail drop — next to mute (Jon 2026-11-05) */}
                  {state === "active" && onCall?.phone && (
                    <button onClick={dropVoicemail} title="Hit an answering machine? Plays your saved voicemail script into the call and hangs up for you (edit the script on the Dialer tab)" className="grid h-12 w-12 place-items-center rounded-full bg-violet-600 text-base font-bold text-white shadow hover:bg-violet-700">📼</button>
                  )}
                  {state === "idle" ? (
                    <button onClick={() => call({ phone: num })} className="grid h-12 w-12 place-items-center rounded-full bg-emerald-500 text-xl text-white hover:bg-emerald-600">📞</button>
                  ) : (
                    <button onClick={hangup} title="End the call" className="grid h-12 w-12 place-items-center rounded-full bg-red-600 text-xl text-white shadow hover:bg-red-700">⏹</button>
                  )}
                  <button onClick={() => setNum((v) => v.slice(0, -1))} className="grid h-10 w-10 place-items-center rounded-full bg-slate-100 text-slate-500 hover:bg-slate-200">⌫</button>
                </span>
              </span>
            )}
            {tab === "recents" && (
              <span className="flex flex-col gap-1">
                {(data?.recents ?? []).map((r, i) => (
                  <button key={i} onClick={() => r.phone && call({ phone: r.phone, name: r.name, contactId: r.contactId })} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-50">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-indigo-50 text-[10px] font-extrabold text-indigo-600">{r.name.split(" ").map((x) => x[0]).join("").slice(0, 2).toUpperCase()}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-bold text-slate-800">{r.name}</span>
                      <span className="block text-[10px] text-slate-400">{r.phone} · {new Date(r.when).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>
                    </span>
                    <span className="text-emerald-500">📞</span>
                  </button>
                ))}
                {!data?.recents.length && <span className="py-8 text-center text-xs text-slate-400">No calls yet today.</span>}
              </span>
            )}
            {tab === "contacts" && (
              <span className="flex flex-col gap-1">
                <input value={search} onChange={(e) => { setSearch(e.target.value); load(e.target.value); }} placeholder="🔎 Search for contacts" className="mb-1 w-full rounded-xl border border-slate-200 px-3 py-1.5 text-xs" />
                {(data?.contacts ?? []).map((c) => (
                  <button key={c.id} onClick={() => call({ phone: c.phone, name: c.name, contactId: c.id })} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-50">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-violet-50 text-[10px] font-extrabold text-violet-600">{c.name.split(" ").map((x) => x[0]).join("").slice(0, 2).toUpperCase()}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-bold text-slate-800">{c.name}</span>
                      <span className="block text-[10px] text-slate-400">{c.phone}</span>
                    </span>
                    <span className="text-emerald-500">📞</span>
                  </button>
                ))}
              </span>
            )}
            {tab === "queue" && (
              <span className="flex flex-col gap-1">
                {/* 📼 my voicemail-drop script (spoken into answering machines) */}
                <details className="mb-1 rounded-xl bg-violet-50 px-2.5 py-1.5 ring-1 ring-violet-200">
                  <summary className="cursor-pointer text-[10px] font-bold text-violet-800">📼 My voicemail script — one click leaves it on answering machines</summary>
                  <VmScriptEditor />
                </details>
                <span className="mb-1 flex items-center justify-between rounded-xl bg-emerald-50 px-2.5 py-1.5 ring-1 ring-emerald-200">
                  <span className="text-[10px] font-bold text-emerald-800">⚡ Power mode: auto-dials the next lead when you hang up</span>
                  <button onClick={() => { const on = !autoNext; setAutoNext(on); if (on && data?.queue[qi] && state === "idle") { const t = data.queue[qi]; call({ phone: t.phone, name: t.name, oppId: t.oppId, contactId: t.contactId }); } }} className={`rounded-md px-2 py-0.5 text-[10px] font-bold ${autoNext ? "bg-emerald-600 text-white" : "bg-white text-slate-600 ring-1 ring-slate-200"}`}>{autoNext ? "ON" : "OFF"}</button>
                </span>
                {(data?.queue ?? []).map((t, i) => (
                  <button key={t.oppId} onClick={() => { setQi(i); call({ phone: t.phone, name: t.name, oppId: t.oppId, contactId: t.contactId }); }} className={`flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-50 ${i === qi && autoNext ? "bg-emerald-50 ring-1 ring-emerald-200" : ""}`}>
                    <span className="w-4 text-[10px] font-extrabold text-slate-400">{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-bold text-slate-800">{t.name}</span>
                      <span className="block truncate text-[10px] text-slate-400">{t.title} · due {t.due}</span>
                    </span>
                    <span className="text-emerald-500">📞</span>
                  </button>
                ))}
                {!data?.queue.length && <span className="py-8 text-center text-xs text-slate-400">Queue clear 🎉 Follow-ups land here when due.</span>}
                <span className="pt-1 text-center text-[9px] text-slate-400">One line at a time. Mass triple-line dialing stays in Direct REI (carrier compliance).</span>
              </span>
            )}
          </span>

          {micOk === false && (
            <button
              onClick={async () => { try { await navigator.mediaDevices.getUserMedia({ audio: true }); setMicOk(true); setMsg(""); } catch { setMsg("🎤 Still blocked — click the 🔒 padlock by the address bar → Microphone → Allow."); } }}
              className="mx-2 mb-1 rounded-xl bg-red-600 px-3 py-2 text-left text-[11px] font-extrabold text-white hover:bg-red-700"
            >🎤 Microphone is OFF in this browser — calls can ring but can&apos;t be ANSWERED. Tap here to enable it.</button>
          )}
          {/* bottom tabs — GHL style */}
          <span className="flex gap-1 border-t border-slate-100 px-2 py-1.5">
            <TabBtn id="recents" icon="🕐" label="Recents" />
            <TabBtn id="contacts" icon="👤" label="Contacts" />
            <TabBtn id="keypad" icon="🔢" label="Keypad" />
            <TabBtn id="queue" icon="⚡" label="Dialer" />
          </span>
          {/* 💡 what the dot means (Jon 2026-10-12: team-facing legend) */}
          <span className="flex items-center justify-center gap-2.5 border-t border-slate-50 bg-slate-50/60 px-2 py-1 text-[8px] font-bold text-slate-400">
            <span><span className="mr-0.5 inline-block h-1.5 w-1.5 rounded-full bg-emerald-400" /> rings here</span>
            <span><span className="mr-0.5 inline-block h-1.5 w-1.5 rounded-full bg-sky-400" /> rings in your other tab</span>
            <span><span className="mr-0.5 inline-block h-1.5 w-1.5 rounded-full bg-amber-400" /> reconnecting</span>
          </span>
        </span>
      )}
    </span>
  );
}

// 📼 per-rep voicemail-drop script editor (lives on the Dialer tab)
function VmScriptEditor() {
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  useEffect(() => {
    fetch("/api/telnyx/vmdrop").then(async (r) => {
      if (!r.ok) return;
      const j = (await r.json()) as { text?: string };
      if (j.text) setText(j.text);
    }).catch(() => {});
  }, []);
  return (
    <span className="mt-1.5 flex flex-col gap-1.5">
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={4} maxLength={600} className="w-full rounded-lg border border-violet-200 bg-white px-2 py-1.5 text-[11px]" />
      <span className="flex items-center gap-2">
        <button
          onClick={async () => {
            const r = await fetch("/api/telnyx/vmdrop", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) }).catch(() => null);
            setSaved(r?.ok ? "✓ saved" : "save failed");
            setTimeout(() => setSaved(""), 2500);
          }}
          className="rounded-md bg-violet-600 px-2.5 py-1 text-[10px] font-bold text-white hover:bg-violet-700"
        >Save script</button>
        {saved && <span className="text-[10px] font-bold text-emerald-600">{saved}</span>}
        <span className="text-[9px] text-slate-400">a natural voice reads this into the machine when you hit 📼 VM on a call</span>
      </span>
    </span>
  );
}
