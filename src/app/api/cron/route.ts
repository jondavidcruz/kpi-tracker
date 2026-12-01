import { NextResponse } from "next/server";
import { runScheduledChecks, sendShiftStartSpeedReminders, sendPostLunchSpeedReminders } from "@/lib/alerts";
import { SPEED_CHECKS_CATEGORY } from "@/lib/speed-checks";
import { rollupResearchKpis } from "@/lib/research-kpis";
import { getSettings } from "@/lib/data";
import { todayStr } from "@/lib/date";
import { db } from "@/lib/db";
import { buildBackup, readBackupRecipients } from "@/lib/backup";
import { reportWeek, missingReporters } from "@/lib/stoplight";
import { APP_URL } from "@/lib/site";
import { sendEmailWithAttachment, sendTeamChat, sendEmailTo, sendTimecardChat, postChatWebhook } from "@/lib/notify";
import { upcomingCulture, prettyMMDD, whenLabel, ordinal } from "@/lib/culture";
import { sendCallCoverageChat } from "@/lib/call-coverage";
import { autoCloseAbandonedSessions } from "@/lib/timeclock";
import { sendHuddleBrief, sendHuddleNudge } from "@/lib/huddle-brief";
import { writeDay, writeOpps, writeActivity } from "@/lib/crm-sync";
import { migrateRecordingsToDrive } from "@/lib/recording-migrate";
import { sendLeaksReport } from "@/lib/diagnostics";
import { sendBottleneckReport } from "@/lib/bottleneck";
import { sendBuyerBoxReport } from "@/lib/buyer-report";

// Current America/Los_Angeles hour (0–23) + weekday (0=Sun…6=Sat), DST-safe.
function laNow(): { hour: number; dow: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "2-digit",
    hour12: false,
    weekday: "short",
  }).formatToParts(new Date());
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? "0") % 24;
  const wd = parts.find((p) => p.type === "weekday")?.value ?? "Mon";
  const dow = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[wd] ?? 1;
  return { hour, dow };
}

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Scheduled alert check. Vercel Cron calls this with
 * `Authorization: Bearer $CRON_SECRET`. For manual runs you can pass
 * `?secret=$CRON_SECRET` and optionally `?date=YYYY-MM-DD&force=1`.
 */
export async function POST(request: Request) { return GET(request); }

export async function GET(request: Request) {
  const url = new URL(request.url);
  const secret = process.env.CRON_SECRET;

  if (secret) {
    const auth = request.headers.get("authorization");
    const fromHeader = auth === `Bearer ${secret}`;
    const fromQuery = url.searchParams.get("secret") === secret;
    if (!fromHeader && !fromQuery) {
      return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    }
  }

  const date = url.searchParams.get("date") ?? undefined;
  const force = url.searchParams.get("force") === "1";
  const weekly = url.searchParams.get("weekly") === "1";
  const review = url.searchParams.get("review") === "1";

  // One-shot dispo scorecard cleanup (Jon 2026-10-01): hide Flipper Conversations
  // + Deals Comped (deactivate — history kept), rename Developer Conversations →
  // Buyer Conversations (one KPI for all buyer types: developers + flippers).
  if (url.searchParams.get("dispokpis") === "1") {
    const hidFlipper = await db.kpi.updateMany({ where: { key: "buyer_conversations" }, data: { active: false } });
    const hidComped = await db.kpi.updateMany({ where: { key: "deals_comped" }, data: { active: false } });
    const renamed = await db.kpi.updateMany({
      where: { key: "dev_conversations" },
      data: { name: "Buyer Conversations", definition: "Real conversations with buyers of any type — developers, builders, fix & flippers (call ≥1 min or substantive back-and-forth)." },
    });
    const after = await db.kpi.findMany({ where: { key: { in: ["buyer_conversations", "deals_comped", "dev_conversations"] } }, select: { key: true, name: true, active: true } });
    return NextResponse.json({ ok: true, hidFlipper: hidFlipper.count, hidComped: hidComped.count, renamed: renamed.count, after });
  }

  // CRM mapping diagnostic — who exists in REI Reply and whose userIds actually
  // appear on recent TYPE_CALL messages (bounded scan, ~30 conversations). Built
  // to answer why Sharyn's talk time doesn't auto-feed while Marie's does.
  if (url.searchParams.get("crmdiag") === "1") {
    const { listCrmUsers, searchConversations, getMessages } = await import("@/lib/reireply");
    const users = await listCrmUsers();
    const conv = await searchConversations({ limit: "30" });
    const callsByUser: Record<string, { calls: number; talkSec: number; lastCall: string }> = {};
    let msgScanned = 0;
    if (conv.ok) {
      const convs = (conv.body as { conversations?: Array<{ id: string }> }).conversations ?? [];
      for (const c of convs) {
        const m = await getMessages(c.id);
        if (!m.ok) continue;
        const mb = m.body as { messages?: unknown[] | { messages?: unknown[] } };
        const list: unknown[] = Array.isArray(mb?.messages) ? (mb.messages as unknown[]) : ((mb?.messages as { messages?: unknown[] })?.messages ?? []);
        for (const raw of list) {
          const msg = raw as { dateAdded?: string; userId?: string; messageType?: string; meta?: { call?: { duration?: number } } };
          msgScanned++;
          if (msg.messageType !== "TYPE_CALL") continue;
          const uid = String(msg.userId ?? "(none)");
          const e = (callsByUser[uid] ??= { calls: 0, talkSec: 0, lastCall: "" });
          e.calls++;
          e.talkSec += Number(msg.meta?.call?.duration ?? 0) || 0;
          const dt = String(msg.dateAdded ?? "");
          if (dt > e.lastCall) e.lastCall = dt;
        }
      }
    }
    return NextResponse.json({ ok: true, crmUsers: users.users, msgScanned, callsByUser });
  }

  // Live key check — proves each newly-added API key actually works (never
  // echoes a key). Run after adding env vars + redeploying.
  if (url.searchParams.get("keycheck") === "1") {
    const out: Record<string, { set: boolean; works?: boolean; detail?: string }> = {};
    out.REGRID_API_KEY = { set: !!process.env.REGRID_API_KEY };
    if (out.REGRID_API_KEY.set) {
      try {
        const { parcelByApn } = await import("@/lib/geo/parcels");
        const pc = await parcelByApn("402116252014", "FL", "Charlotte"); // Port Charlotte sample APN
        out.REGRID_API_KEY.works = !!pc;
        out.REGRID_API_KEY.detail = pc ? `${pc.address || "parcel found"} · ${pc.acres ?? "?"} ac · zone ${pc.zoning || "?"}` : "key accepted but APN lookup empty — check plan includes API";
      } catch (e) { out.REGRID_API_KEY.works = false; out.REGRID_API_KEY.detail = String(e).slice(0, 320); }
    }
    out.GOOGLE_MAPS_API_KEY = { set: !!process.env.GOOGLE_MAPS_API_KEY };
    if (out.GOOGLE_MAPS_API_KEY.set) {
      try {
        const r = await fetch(`https://maps.googleapis.com/maps/api/geocode/json?address=Murfreesboro%2C+TN&key=${process.env.GOOGLE_MAPS_API_KEY}`, { cache: "no-store" });
        const j = (await r.json()) as { status?: string; error_message?: string };
        out.GOOGLE_MAPS_API_KEY.works = j.status === "OK";
        out.GOOGLE_MAPS_API_KEY.detail = j.status === "OK" ? "geocoding OK" : `${j.status}: ${j.error_message ?? ""}`.slice(0, 140);
      } catch (e) { out.GOOGLE_MAPS_API_KEY.works = false; out.GOOGLE_MAPS_API_KEY.detail = String(e).slice(0, 120); }
    }
    out.RENTCAST_API_KEY = { set: !!process.env.RENTCAST_API_KEY };
    if (out.RENTCAST_API_KEY.set) {
      try {
        const { rentcastValue, rentcastUsage } = await import("@/lib/rentcast");
        const est = await rentcastValue("2118 Old Fort Pkwy, Murfreesboro, TN 37129", "keycheck");
        const u = await rentcastUsage();
        out.RENTCAST_API_KEY.works = est.value != null || est.comps.length > 0;
        out.RENTCAST_API_KEY.detail = `value $${est.value?.toLocaleString() ?? "?"} · ${est.comps.length} comps · usage ${u.used}/${u.cap} this month`;
      } catch (e) { out.RENTCAST_API_KEY.works = false; out.RENTCAST_API_KEY.detail = String(e).slice(0, 200); }
    }
    out.REIAI_API_KEY = { set: !!process.env.REIAI_API_KEY, detail: process.env.REIAI_API_KEY ? "key saved — waiting on their API docs to wire comps" : undefined };
    out.DEALMACHINE_API_KEY = { set: !!process.env.DEALMACHINE_API_KEY };
    if (out.DEALMACHINE_API_KEY.set) {
      try {
        const r = await fetch("https://api.dealmachine.com/public/v1/leads/?limit=1", { headers: { Authorization: `Bearer ${process.env.DEALMACHINE_API_KEY}` }, cache: "no-store", signal: AbortSignal.timeout(15000) });
        const j = (await r.json().catch(() => ({}))) as { data?: unknown[]; total?: number; error?: unknown };
        out.DEALMACHINE_API_KEY.works = r.ok;
        out.DEALMACHINE_API_KEY.detail = r.ok ? `connected · ${Array.isArray(j.data) ? `${j.total ?? j.data.length}+ leads visible` : "ok"}` : `status ${r.status}: ${JSON.stringify(j).slice(0, 120)}`;
      } catch (e) { out.DEALMACHINE_API_KEY.works = false; out.DEALMACHINE_API_KEY.detail = String(e).slice(0, 120); }
      // v2 API check (property search/count — for the War Room research tool)
      try { const { dmPing } = await import("@/lib/dealmachine"); const p = await dmPing(); (out as Record<string, unknown>).DEALMACHINE_V2 = { works: p.countOk, detail: p.detail }; } catch (e) { (out as Record<string, unknown>).DEALMACHINE_V2 = { works: false, detail: String(e).slice(0, 120) }; }
    }
    out.DIRECTREI_API_KEY = { set: !!process.env.DIRECTREI_API_KEY };
    // Env-name discovery (names ONLY, never values) — finds what Jon called a
    // freshly added key, e.g. the REI AI one.
    (out as Record<string, unknown>).envNamesMatchingREI = Object.keys(process.env).filter((k) => /REI|RENTCAST|REGRID|TWILIO|TELNYX|DEALMACHINE|MAPS|GEMINI|ANTHROPIC/i.test(k)).sort();
    // Phone providers (feed /phone-health + /compliance): live round-trips.
    try {
      const { telcoEnvStatus, telnyxHealth } = await import("@/lib/telco");
      const env = telcoEnvStatus();
      out.TELNYX = { set: env.telnyx };
      if (out.TELNYX.set) { const h = await telnyxHealth(); out.TELNYX.works = h.connected; out.TELNYX.detail = h.connected ? `${h.numbers ?? 0} numbers · ${h.issues.length ? h.issues.length + " issues" : "healthy"}` : (h.reason ?? "").slice(0, 140); }
    } catch (e) { (out as Record<string, unknown>).telcoError = String(e).slice(0, 120); }
    if (out.DIRECTREI_API_KEY.set) {
      const { directReiWhoami } = await import("@/lib/directrei");
      const r = await directReiWhoami();
      out.DIRECTREI_API_KEY.works = r.ok;
      out.DIRECTREI_API_KEY.detail = r.ok ? `connected: ${JSON.stringify(r.body).slice(0, 120)}` : `status ${r.status}: ${JSON.stringify(r.body).slice(0, 120)}`;
    }
    return NextResponse.json({ ok: true, keys: out });
  }

  // Direct REI shape probe — object KEYS + counts only (no contact PII), so we
  // can build the real sync against their actual response format.
  if (url.searchParams.get("dreidiag") === "1") {
    const { directReiConfigured, directReiWhoami, directReiContacts, directReiCampaigns, directReiDeals } = await import("@/lib/directrei");
    if (!directReiConfigured()) return NextResponse.json({ ok: false, hint: "DIRECTREI_API_KEY not set in Vercel yet" });
    const shape = (v: unknown): unknown => {
      if (Array.isArray(v)) return { array: v.length, itemKeys: v[0] && typeof v[0] === "object" ? Object.keys(v[0] as object) : typeof v[0] };
      if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, Array.isArray(x) ? `array(${x.length})${x[0] && typeof x[0] === "object" ? ":" + Object.keys(x[0] as object).join(",") : ""}` : typeof x]));
      return typeof v;
    };
    const [me2, contacts, campaigns, dealsR] = await Promise.all([directReiWhoami(), directReiContacts({ limit: "200" }), directReiCampaigns(), directReiDeals()]);
    if (url.searchParams.get("deep") === "1") {
      // Classification probe: campaign names/channels + distinct contact status
      // values + reply-field coverage. No names/emails/phones returned.
      const camps = ((campaigns.body as { rows?: Array<{ id: string; name: string; channel: string; paused: boolean }> })?.rows ?? []);
      const rows = ((contacts.body as { rows?: Array<Record<string, unknown>> })?.rows ?? []);
      const statuses: Record<string, number> = {};
      const types: Record<string, number> = {};
      let withReply = 0, optedOut = 0;
      const byCampaign: Record<string, { contacts: number; replied: number }> = {};
      for (const c of rows) {
        statuses[String(c.status ?? "")] = (statuses[String(c.status ?? "")] ?? 0) + 1;
        types[String(c.contact_type ?? "")] = (types[String(c.contact_type ?? "")] ?? 0) + 1;
        if (c.last_reply_at) withReply++;
        if (c.sms_opted_out_at || c.email_opted_out_at) optedOut++;
        const cid = String(c.campaign_id ?? "");
        const e = (byCampaign[cid] ??= { contacts: 0, replied: 0 });
        e.contacts++; if (c.last_reply_at) e.replied++;
      }
      return NextResponse.json({
        ok: true,
        campaigns: camps.map((c) => ({ name: c.name, channel: c.channel, paused: c.paused, seller: /seller/i.test(c.name), buyer: /buyer/i.test(c.name), ...byCampaign[c.id] })),
        contactSample: { count: rows.length, statuses, types, withReply, optedOut },
        contactFieldSample: rows[0] ? Object.fromEntries(Object.entries(rows[0]).filter(([k]) => ["status", "contact_type", "role", "needs_attention", "last_reply_at", "last_sent", "emails_sent", "added_date", "source", "market"].includes(k)) ) : null,
      });
    }
    return NextResponse.json({ ok: true, me: { status: me2.status, body: me2.ok ? me2.body : shape(me2.body) }, contacts: { status: contacts.status, shape: shape(contacts.body) }, campaigns: { status: campaigns.status, shape: shape(campaigns.body) }, deals: { status: dealsR.status, shape: shape(dealsR.body) } });
  }

  // One-shot glance cleanup (Jon 2026-10-04): refunds trio joins PPL Leads on
  // row one, Text Responses heads its own row, Land Offers/Contracts retire
  // (the offer trail lives in the per-rep rollups now).
  if (url.searchParams.get("glancefix") === "1") {
    const order = [
      "PPL Leads (Purchased/Inbound)", "Lead Refunds Requested", "Lead Refunds Approved", "Lead Refunds Rejected",
      "Text Responses", "Mailers Sent", "Mail Responses", "SMS Conversations (Land)",
    ];
    const results: Record<string, string> = {};
    for (let i = 0; i < order.length; i++) {
      const r = await db.kpi.updateMany({ where: { name: order[i], scope: "team" }, data: { sortOrder: 10 + i } });
      results[order[i]] = r.count ? `sortOrder ${10 + i}` : "NOT FOUND";
    }
    for (const key of ["land_offers_made", "land_contracts_signed"]) {
      const r = await db.kpi.updateMany({ where: { key }, data: { active: false } });
      results[key] = r.count ? "deactivated" : "NOT FOUND";
    }
    const textKpi = await db.kpi.findFirst({ where: { name: "Text Responses", scope: "team" }, select: { key: true, id: true } });
    return NextResponse.json({ ok: true, results, textResponsesKey: textKpi?.key ?? null });
  }

  // Glance round 2 (Jon 2026-10-04): land SMS KPI retired; Text Responses
  // splits into Seller/Buyer SMS replies, both machine-fed from Direct REI.
  if (url.searchParams.get("glancefix2") === "1") {
    const results: Record<string, string> = {};
    const r1 = await db.kpi.updateMany({ where: { key: "land_sms_convos" }, data: { active: false } });
    results.land_sms_convos = r1.count ? "deactivated" : "NOT FOUND";
    const r2 = await db.kpi.updateMany({ where: { key: "text_responses" }, data: { name: "Seller SMS Replies", emoji: "💬", sortOrder: 14, definition: "Auto-counted: replies to Direct REI SELLER text campaigns today (opt-outs excluded)." } });
    results.text_responses = r2.count ? "renamed Seller SMS Replies" : "NOT FOUND";
    const existing = await db.kpi.findUnique({ where: { key: "buyer_sms_replies" } });
    if (!existing) {
      await db.kpi.create({ data: { key: "buyer_sms_replies", name: "Buyer SMS Replies", emoji: "💬", category: "blue", unit: "count", scope: "team", roleKey: "", cadence: "daily", goalKind: "tracked", sortOrder: 15, definition: "Auto-counted: replies to Direct REI BUYER text campaigns today (opt-outs excluded)." } });
      results.buyer_sms_replies = "created";
    } else results.buyer_sms_replies = "already exists";
    await db.kpi.updateMany({ where: { name: "Mailers Sent", scope: "team" }, data: { sortOrder: 16 } });
    await db.kpi.updateMany({ where: { name: "Mail Responses", scope: "team" }, data: { sortOrder: 17 } });
    return NextResponse.json({ ok: true, results });
  }

  // Retire the Developer Outreach KPI (Jon 2026-10-06: redundant — Direct REI
  // runs the outreach now; research touches keep logging underneath).
  if (url.searchParams.get("dispokpis2") === "1") {
    const r = await db.kpi.updateMany({ where: { key: "developers_contacted" }, data: { active: false } });
    return NextResponse.json({ ok: true, developers_contacted: r.count ? "deactivated" : "NOT FOUND" });
  }

  // Direct REI phone-endpoint probe: does their API expose numbers/calls at all?
  if (url.searchParams.get("dreiphones") === "1") {
    const { directReiConfigured } = await import("@/lib/directrei");
    if (!directReiConfigured()) return NextResponse.json({ ok: false, hint: "key not set" });
    const BASE = process.env.DIRECTREI_API_BASE || "https://vrgnjfatqasljgzrhyub.supabase.co/functions/v1/api/v1";
    const probe = async (path: string) => {
      try {
        const r = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${process.env.DIRECTREI_API_KEY}` }, cache: "no-store", signal: AbortSignal.timeout(12000) });
        return { path, status: r.status, keys: r.ok ? Object.keys((await r.json().catch(() => ({}))) as object).slice(0, 10) : undefined };
      } catch (e) { return { path, status: 0, err: String(e).slice(0, 60) }; }
    };
    const results = await Promise.all(["/numbers", "/phone_numbers", "/phones", "/calls", "/call_logs", "/messages", "/health/phones"].map(probe));
    return NextResponse.json({ ok: true, results });
  }

  // One-time import of the dispo follow-up Excel (Agents & Buyers + Developer
  // Lead Feedback sheets, parsed 2026-10-06). Dry-run by default; &commit=1
  // writes. Dedupes against existing buyers by email → phone → name.
  if (url.searchParams.get("dispoexcel") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const data = (await import("@/lib/dispo-excel-import.json")).default as {
      contacts: Array<{ name: string; phone: string; email: string; status: string; feedback: string; followupStatus: string; results: string; rep: string; date: string }>;
      feedback: Array<{ seller: string; address: string; ask: string; developer: string; feedback: string }>;
    };
    const existing = await db.marketContact.findMany({ select: { id: true, name: true, email: true, phone: true } });
    const digits = (x: string) => x.replace(/\D/g, "");
    const norm = (x: string) => x.trim().toLowerCase();
    const byEmail = new Map(existing.filter((e) => e.email).map((e) => [norm(e.email), e]));
    const byPhone = new Map(existing.filter((e) => digits(e.phone).length >= 10) .map((e) => [digits(e.phone).slice(-10), e]));
    const byName = new Map(existing.map((e) => [norm(e.name), e]));
    const typeMap: Record<string, string> = { Developer: "developer", Agent: "agent", "JV Partner": "jv_partner" };
    const isIntent = (t: string) => /no answer|call |call$|follow|tomorrow|monday|thursday|sleeping/i.test(t);
    const report = { created: [] as string[], matched: [] as string[], touches: 0, dealSends: 0, skipped: [] as string[] };
    for (const c of data.contacts) {
      if (!c.name || !typeMap[c.status]) { if (c.name) report.skipped.push(`${c.name} (status "${c.status}")`); continue; }
      const match = (c.email && byEmail.get(norm(c.email))) || (digits(c.phone).length >= 10 && byPhone.get(digits(c.phone).slice(-10))) || byName.get(norm(c.name));
      const intent = isIntent(c.followupStatus);
      const nextFollowUp = intent ? new Date(Date.parse((c.date || new Date().toISOString().slice(0, 10)) + "T12:00:00Z") + 3 * 86400000).toISOString().slice(0, 10) : "";
      const notes = [c.feedback, intent ? `follow-up: ${c.followupStatus}` : "", c.results].filter(Boolean).join(" · ");
      if (match) {
        report.matched.push(c.name);
        if (commit) {
          const { updateBuyer, logTouch } = await import("@/lib/buyers/write");
          await updateBuyer(match.id, { ...(nextFollowUp ? { nextFollowUp } : {}), lastContacted: c.date || undefined }, c.rep || "excel-import", { action: "excel_import" });
          if (notes) { await logTouch(match.id, { channel: "call", note: notes.slice(0, 300) }, c.rep || "excel-import"); report.touches++; }
        }
      } else {
        report.created.push(`${c.name} (${typeMap[c.status]})`);
        if (commit) {
          const row = await db.marketContact.create({ data: {
            name: c.name, phone: c.phone, email: c.email, type: typeMap[c.status],
            vetStage: "vetted", vetStatus: c.followupStatus && !intent ? "" : "contacted",
            market: !intent && c.followupStatus ? c.followupStatus.slice(0, 80) : "",
            lastContacted: c.date || "", nextFollowUp, outreachLog: notes ? `${c.date || ""}: ${notes}`.slice(0, 1000) : "",
          } });
          if (notes) { const { logTouch } = await import("@/lib/buyers/write"); await logTouch(row.id, { channel: "call", note: notes.slice(0, 300) }, c.rep || "excel-import"); report.touches++; }
        }
      }
    }
    // Developer deal feedback → touches + a DealSend per LAND deal each
    // developer was sent (Jon 2026-10-06: the girls must see which developer
    // got which deal). Historical deals missing from the board are created as
    // archived (dead + inactive) anchor rows — invisible everywhere except as
    // the deal the send points at.
    const buyers2 = await db.marketContact.findMany({ select: { id: true, name: true } });
    const byName2 = new Map(buyers2.map((b) => [norm(b.name), b]));
    const deals = await db.deal.findMany({ select: { id: true, address: true, contractPrice: true } });
    // tiny edit-distance so "Adam Homes" still finds "Adams Homes"
    const lev1 = (a: string, b: string) => {
      if (a === b) return true;
      if (Math.abs(a.length - b.length) > 1) return false;
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] !== b[i]) return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
      }
      return true;
    };
    const squash = (x: string) => norm(x).replace(/[^a-z0-9]/g, "");
    const findDev = (name: string) => {
      const first = norm(name.split("\n")[0]);
      if (!first) return undefined;
      return (
        byName2.get(first) ??
        [...byName2.entries()].find(([n]) => n.includes(first) || first.includes(n))?.[1] ??
        [...byName2.entries()].find(([n]) => lev1(squash(n), squash(first)))?.[1]
      );
    };
    // deal matcher: street number, else distinctive street-name token
    const streetToken = (addr: string) => (addr.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((t) => !["north", "south", "street", "drive", "circle", "avenue", "court", "place", "charlotte", "springs", "coral", "beach", "valley", "county"].includes(t))[0] ?? "";
    const matchDeal = (addr: string) => {
      const num = (addr.match(/\d{3,}/) ?? [""])[0];
      if (num) { const d = deals.find((d) => d.address.includes(num)); if (d) return d; }
      const tok = streetToken(addr);
      return tok ? deals.find((d) => d.address.toLowerCase().includes(tok)) : undefined;
    };
    const createdDealByAddr = new Map<string, { id: string; address: string; contractPrice: number | null }>();
    const dealLinks: string[] = [];
    for (const f of data.feedback) {
      if (!f.developer) continue;
      const dev = findDev(f.developer);
      if (!dev) { report.skipped.push(`feedback: no buyer "${f.developer.split("\n")[0]}"`); continue; }
      const note = `${f.address}${f.ask ? ` (ask ${f.ask.slice(0, 40)})` : ""} — ${f.feedback}`.slice(0, 400);
      const pass = /not interested|no offer|pass|full of/i.test(f.feedback);
      const reason = /road|utilit|electric|flood|scrub|area|undevelop/i.test(f.feedback) ? "area" : /price|offer|\$/.test(f.feedback) ? "price" : "other";
      if (commit) {
        const { logTouch } = await import("@/lib/buyers/write");
        await logTouch(dev.id, { channel: "email", outcome: pass ? "pass" : "replied", note }, "excel-import");
        report.touches++;
      }
      // one DealSend per address line ("addr - Reason: Flood Zone" lines included)
      const lines = f.address.split(/\n/).map((l) => l.replace(/\s*-\s*Reason:.*$/i, "").trim()).filter((l) => l.length > 5);
      for (const line of lines) {
        let deal = matchDeal(line) ?? createdDealByAddr.get(squash(line));
        let createdHere = false;
        if (!deal) {
          createdHere = true;
          const askNum = Number((f.ask ?? "").replace(/[^0-9.]/g, "")) || null;
          if (commit) {
            const row = await db.deal.create({ data: { address: line, status: "dead", active: false, askingPrice: askNum, notes: "Imported from dispo follow-up Excel — historical land-deal send record.", source: "excel-import" } });
            deal = { id: row.id, address: row.address, contractPrice: null };
          } else {
            deal = { id: "would-create", address: line, contractPrice: null };
          }
          createdDealByAddr.set(squash(line), deal);
        }
        dealLinks.push(`${dev.name} ← ${deal.address}${createdHere ? " (new archived deal)" : ""}${pass ? ` [pass:${reason}]` : ""}`);
        if (commit && deal.id !== "would-create") {
          // idempotent: never duplicate an excel-import send for the same pair
          const dup = await db.dealSend.findFirst({ where: { dealId: deal.id, buyerId: dev.id, actor: "excel-import" }, select: { id: true } });
          if (dup) continue;
          const { logDealSend, setDealSendOutcome } = await import("@/lib/buyers/feedback");
          const sendId = await logDealSend({ dealId: deal.id, buyerId: dev.id, channel: "email", floorPrice: deal.contractPrice, actor: "excel-import" });
          await setDealSendOutcome(sendId, { outcome: pass ? "pass" : "", passReason: pass ? reason : "", note: f.feedback.slice(0, 300) }, "excel-import");
        }
        report.dealSends++;
      }
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", wouldCreate: report.created.length, wouldMatch: report.matched.length, touches: report.touches, dealSends: report.dealSends, newArchivedDeals: createdDealByAddr.size, dealLinks, created: report.created, matched: report.matched, skipped: report.skipped });
  }

  // 📅 CRM appointment alarms — piggybacks on EVERY cron hit (≈20/day), so a
  // reminder lands in the huddle chat within the hour before the appointment.
  try {
    const soon = await db.crmAppointment.findMany({ where: { remindedAt: null, at: { gte: new Date(), lte: new Date(Date.now() + 75 * 60_000) } }, take: 10 });
    if (soon.length) {
      const { sendHuddleChat } = await import("@/lib/notify");
      const { sendSellerApptReminder } = await import("@/lib/appt-invite");
      for (const a of soon) {
        const mins = Math.max(1, Math.round((a.at.getTime() - Date.now()) / 60_000));
        await sendHuddleChat(`⏰ *Appointment in ${mins}m* — ${a.title} (${a.withWho})${a.note ? ` · ${a.note}` : ""}\n${APP_URL}/crm/${a.oppId}`);
        // ⏰ also text the SELLER a same-day reminder (cuts no-shows) — scrubbed + quiet-hours safe.
        if (a.contactId) await sendSellerApptReminder({ id: a.id, oppId: a.oppId, contactId: a.contactId, at: a.at, note: a.note, withWho: a.withWho }).catch(() => {});
        await db.crmAppointment.update({ where: { id: a.id }, data: { remindedAt: new Date() } });
      }
    }
  } catch { /* alarms never break a cron */ }

  // 🔁 No-show recovery (Jon 2026-11-11): an appointment whose time passed 2–26h ago, not marked
  // done and with NO inbound reply from the seller since, gets ONE rebook text with a booking link
  // so the lead doesn't die on a missed call. Idempotent via the __appt_recovered__ resource set.
  try {
    const now = Date.now();
    const past = await db.crmAppointment.findMany({ where: { at: { gte: new Date(now - 26 * 3_600_000), lte: new Date(now - 2 * 3_600_000) }, contactId: { not: "" } }, take: 25 });
    if (past.length) {
      const recRow = await db.resource.findFirst({ where: { category: "__appt_recovered__" } }).catch(() => null);
      let recovered: string[] = [];
      try { recovered = recRow?.description ? JSON.parse(recRow.description) : []; } catch { recovered = []; }
      const recSet = new Set(recovered);
      const { readApptDone } = await import("@/lib/appt-done");
      const done = await readApptDone();
      const { sendNoShowRecovery } = await import("@/lib/appt-invite");
      let changed = false;
      for (const a of past) {
        if (recSet.has(a.id) || done.has(a.id)) continue;
        // skip if the seller already engaged since the appointment time (inbound sms/email)
        const replied = await db.crmEvent.findFirst({ where: { contactId: a.contactId, kind: { in: ["sms", "email"] }, body: { startsWith: "⬅️" }, at: { gte: a.at } }, select: { id: true } }).catch(() => null);
        if (replied) { recSet.add(a.id); changed = true; continue; }
        const sent = await sendNoShowRecovery({ id: a.id, oppId: a.oppId, contactId: a.contactId, at: a.at, note: a.note, withWho: a.withWho }).catch(() => false);
        recSet.add(a.id); changed = true; // mark regardless so we never double-text a no-show
        if (sent && a.withWho) {
          const today = new Date().toISOString().slice(0, 10);
          await db.crmTask.create({ data: { oppId: a.oppId, contactId: a.contactId, title: `🔁 No-show follow-up — ${a.title.slice(0, 60)} (rebook link sent)`, due: today, assignedTo: a.withWho.split(" ")[0], createdBy: "appt-noshow" } }).catch(() => {});
        }
      }
      if (changed) {
        const description = JSON.stringify([...recSet].slice(-1000));
        if (recRow) await db.resource.update({ where: { id: recRow.id }, data: { description } }).catch(() => {});
        else await db.resource.create({ data: { title: "appt-recovered", category: "__appt_recovered__", url: "", description } }).catch(() => {});
      }
    }
  } catch { /* recovery never breaks a cron */ }

  // One-time: register the Resend webhook so opens/clicks land on timelines.
  if (url.searchParams.get("resendhook") === "1") {
    const key = process.env.RESEND_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "RESEND_API_KEY missing" });
    const res = await fetch("https://api.resend.com/webhooks", {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint: `${APP_URL}/api/resend/events`, events: ["email.opened", "email.clicked", "email.bounced", "email.complained"] }),
    });
    const body = (await res.json().catch(() => ({}))) as { id?: string; secret?: string; signing_secret?: string; message?: string };
    if (res.ok && body.id) {
      const row = await db.resource.findFirst({ where: { category: "__resend_hook__" } });
      const description = JSON.stringify({ id: body.id, secret: body.secret ?? body.signing_secret ?? "" });
      if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
      else await db.resource.create({ data: { title: "resend-hook", category: "__resend_hook__", url: "", description } });
    }
    return NextResponse.json({ ok: res.ok, status: res.status, id: body.id ?? null, hasSecret: !!(body.secret ?? body.signing_secret), note: res.ok ? "Enable open/click tracking on the domain in Resend → Domains for opens to fire." : (body.message ?? "register failed — can also be added by hand in Resend → Webhooks") });
  }

  // 📧 Email-sequence runner (the in-house Direct REI drip). Daily: sends the
  // step that's due, auto-stops the moment a lead has replied, logs everything.
  if (url.searchParams.get("seqrun") === "1") {
    const { readSequences, readSeqState, writeSeqState, fillTemplate } = await import("@/lib/crm-templates");
    const { sendEmailTo } = await import("@/lib/notify");
    const { logCrmEvent } = await import("@/lib/crm");
    const today = new Date().toISOString().slice(0, 10);
    const seqs = await readSequences();
    const state = await readSeqState();
    let sent = 0, stopped = 0, completed = 0;
    for (const [oppId, st] of Object.entries(state)) {
      if (st.nextYmd > today) continue;
      const opp = await db.crmOpportunity.findUnique({ where: { id: oppId }, include: { contact: true } });
      const seq = seqs.find((x) => x.id === st.seqId);
      if (!opp || !seq || opp.archivedAt || ["dead", "signed", "contract_sent"].includes(opp.stage)) { delete state[oppId]; continue; }
      // reply-stop: any inbound message since enrollment kills the drip
      const replied = await db.crmEvent.findFirst({ where: { contactId: opp.contactId, kind: { in: ["sms", "email"] }, body: { startsWith: "⬅️" }, at: { gte: new Date(st.startedYmd + "T00:00:00Z") } }, select: { id: true } });
      if (replied) {
        delete state[oppId];
        stopped++;
        await db.crmTask.create({ data: { contactId: opp.contactId, oppId, title: "📬 They replied — sequence stopped, call them!", due: today, assignedTo: opp.assignedTo, createdBy: "sequence" } }).catch(() => {});
        await logCrmEvent({ contactId: opp.contactId, oppId, kind: "system", body: "Sequence auto-stopped — the lead replied 🎉", actor: "sequence" });
        continue;
      }
      const step = seq.steps[st.step];
      if (!step) { delete state[oppId]; completed++; continue; }
      const vars = { name: opp.contact.name, rep: (opp.assignedTo || "our team").split(" ")[0] };
      const { scrubOwnerIdentity } = await import("@/lib/scrub-identity");
      const subject = scrubOwnerIdentity(fillTemplate(step.subject, vars));
      const bodyHtml = `<p>${scrubOwnerIdentity(fillTemplate(step.body, vars)).replace(/\n/g, "<br>")}</p>`;
      const ok = await sendEmailTo([st.email], subject, bodyHtml, undefined, process.env.CASCADE_REPLY_TO || "info@freedom-offers.com");
      await logCrmEvent({ contactId: opp.contactId, oppId, kind: "email", body: `➡️ Us (sequence ${st.step + 1}/${seq.steps.length}): ${fillTemplate(step.subject, vars)}${ok ? "" : " (SEND FAILED)"}`, actor: "sequence" });
      if (ok) sent++;
      const nextStep = seq.steps[st.step + 1];
      if (nextStep) {
        st.step += 1;
        st.nextYmd = new Date(Date.parse(st.startedYmd + "T12:00:00Z") + nextStep.day * 86400000).toISOString().slice(0, 10);
      } else {
        delete state[oppId];
        completed++;
        await logCrmEvent({ contactId: opp.contactId, oppId, kind: "system", body: `Sequence "${seq.name}" completed — all ${seq.steps.length} emails sent`, actor: "sequence" });
      }
    }
    await writeSeqState(state);
    return NextResponse.json({ ok: true, enrolled: Object.keys(state).length, sent, stopped, completed });
  }

  // 🧾 Daily CRM digest per rep → huddle chat (stale leads can't hide).
  if (url.searchParams.get("crmdigest") === "1") {
    const { sendHuddleChat } = await import("@/lib/notify");
    const today = new Date().toISOString().slice(0, 10);
    const reps = await db.user.findMany({ where: { active: true, position: { in: ["acquisitions", "cc_lm", "dispositions"] } }, select: { name: true } });
    const lines = ["🧲 *Seller CRM — morning digest*"];
    for (const r of reps) {
      const [open, fuDue, tasksDue, quiet] = await Promise.all([
        db.crmOpportunity.count({ where: { assignedTo: r.name, archivedAt: null } }),
        db.crmOpportunity.count({ where: { assignedTo: r.name, archivedAt: null, nextFollowUp: { not: "", lte: today } } }),
        db.crmTask.count({ where: { assignedTo: r.name, doneAt: null, due: { not: "", lte: today } } }),
        db.crmOpportunity.count({ where: { assignedTo: r.name, archivedAt: null, stage: { notIn: ["nurture", "dead", "signed"] }, updatedAt: { lte: new Date(Date.now() - 3 * 86400000) } } }),
      ]);
      if (!open) continue;
      lines.push(`• *${r.name.split(" ")[0]}*: ${open} leads · 📞 ${fuDue} follow-ups due · ⏰ ${tasksDue} tasks due${quiet ? ` · 🕸 ${quiet} quiet 3d+` : ""}`);
    }
    lines.push(`${APP_URL}/crm`);
    const sent = await sendHuddleChat(lines.join("\n"));
    return NextResponse.json({ ok: true, sent });
  }

  // 🧽 Strip HTML out of already-imported notes (display is clean either way;
  // this fixes the stored text). Run until changed=0.
  if (url.searchParams.get("notesclean") === "1") {
    const { stripHtml } = await import("@/lib/crm-shared");
    const rows = await db.crmEvent.findMany({ where: { body: { contains: "<" } }, select: { id: true, body: true }, take: 400 });
    let changed = 0;
    for (const r of rows) {
      if (!/<[a-zA-Z!\/]/.test(r.body)) continue; // only HTML-tag-like text — never munch a literal "<"
      const clean = stripHtml(r.body).slice(0, 2000);
      if (clean !== r.body) { await db.crmEvent.update({ where: { id: r.id }, data: { body: clean } }); changed++; }
    }
    return NextResponse.json({ ok: true, scanned: rows.length, changed });
  }

  // 📝 GHL notes backfill — contacts imported without notes get them here
  // (time-guarded; run repeatedly until done=0 remaining).
  if (url.searchParams.get("ghlnotes") === "1") {
    const { ghlGet } = await import("@/lib/reireply");
    const deadline = Date.now() + 45_000;
    const candidates = await db.crmContact.findMany({ where: { ghlId: { not: "" }, archivedAt: null }, select: { id: true, ghlId: true }, orderBy: { createdAt: "desc" }, take: 400 });
    let checked = 0, notes = 0, withNotes = 0;
    for (const c of candidates) {
      if (Date.now() > deadline) break;
      const has = await db.crmEvent.findFirst({ where: { contactId: c.id, actor: "GHL import" }, select: { id: true } });
      if (has) { withNotes++; continue; }
      checked++;
      const nres = await ghlGet(`/contacts/${c.ghlId}/notes`);
      const nbody = nres.body as { notes?: Array<{ body?: string; dateAdded?: string }> };
      const list = (nbody.notes ?? []).slice(0, 50);
      if (!list.length) {
        await db.crmEvent.create({ data: { contactId: c.id, kind: "system", body: "GHL: no notes on file", actor: "GHL import", at: new Date() } }).catch(() => {});
        continue;
      }
      const { stripHtml } = await import("@/lib/crm-shared");
      for (const n of list) {
        if (!n.body) continue;
        await db.crmEvent.create({ data: { contactId: c.id, kind: "note", body: stripHtml(String(n.body)).slice(0, 2000), actor: "GHL import", at: n.dateAdded ? new Date(n.dateAdded) : new Date() } }).catch(() => {});
        notes++;
      }
    }
    return NextResponse.json({ ok: true, checkedThisRun: checked, notesImported: notes, alreadyDone: withNotes, remaining: Math.max(0, candidates.length - withNotes - checked) });
  }

  // 💬 Sync GHL texts + emails onto each CRM lead's timeline (Jon 2026-10-07:
  // "all emails and texts synced to each lead"). Dedupes by GHL message id;
  // time-guarded for the 60s cap; cron runs it 4×/day while GHL stays live.
  if (url.searchParams.get("crmmsgsync") === "1") {
    const { searchConversations, getMessages } = await import("@/lib/reireply");
    const deadline = Date.now() + 45_000;
    // round-robin: least-recently-synced first; touching updatedAt after a
    // sync sends the contact to the back of the queue, so every lead gets
    // covered across the day's runs.
    const contacts = await db.crmContact.findMany({ where: { ghlId: { not: "" }, archivedAt: null }, orderBy: { updatedAt: "asc" }, take: Number(url.searchParams.get("n")) || 40, select: { id: true, ghlId: true } });
    let scanned = 0, inserted = 0;
    for (const c of contacts) {
      if (Date.now() > deadline) break;
      await db.crmContact.update({ where: { id: c.id }, data: { updatedAt: new Date() } }).catch(() => {});
      const convs = await searchConversations({ contactId: c.ghlId });
      const cb = convs.body as { conversations?: Array<{ id?: string }> };
      const convIds = (cb.conversations ?? []).map((x) => String(x.id ?? "")).filter(Boolean).slice(0, 3);
      if (!convIds.length) continue;
      // existing message ids for this contact (cheap dedupe set)
      const prior = await db.crmEvent.findMany({ where: { contactId: c.id, kind: { in: ["sms", "email"] } }, select: { meta: true }, take: 500 });
      const seen = new Set(prior.map((e) => (e.meta as { msgId?: string } | null)?.msgId).filter(Boolean));
      for (const convId of convIds) {
        if (Date.now() > deadline) break;
        const mres = await getMessages(convId);
        const mb = mres.body as { messages?: { messages?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> };
        const list = (Array.isArray(mb.messages) ? mb.messages : mb.messages?.messages) ?? [];
        for (const m of list.slice(0, 25)) {
          scanned++;
          const type = String(m.messageType ?? m.type ?? "");
          const isSms = /SMS|TYPE_SMS/i.test(type);
          const isEmail = /EMAIL/i.test(type);
          if (!isSms && !isEmail) continue;
          const msgId = String(m.id ?? "");
          if (!msgId || seen.has(msgId)) continue;
          const dir = String(m.direction ?? "");
          const bodyTxt = String(m.body ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
          if (!bodyTxt) continue;
          await db.crmEvent.create({ data: {
            contactId: c.id, kind: isSms ? "sms" : "email",
            body: `${dir === "inbound" ? "⬅️ Seller" : "➡️ Us"}: ${bodyTxt}`,
            meta: { msgId, dir, via: "ghl" } as never, actor: "ghl-sync",
            at: m.dateAdded ? new Date(String(m.dateAdded)) : new Date(),
          } }).catch(() => {});
          // 🚫 STOP / hostile reply → auto-DNC (Jon 2026-10-08)
          if (dir === "inbound" && isSms) {
            try {
              const { DNC_REGEX, dncContact } = await import("@/lib/crm-dnc");
              if (DNC_REGEX.test(bodyTxt)) await dncContact(c.id, `inbound text matched the STOP/hostile filter: "${bodyTxt.slice(0, 80)}"`);
            } catch { /* guard never breaks sync */ }
          }
          seen.add(msgId); inserted++;
        }
      }
    }
    return NextResponse.json({ ok: true, contactsChecked: contacts.length, messagesScanned: scanned, inserted });
  }

  // 📬 Resend tracking (?resendtrack=1): flip open+click tracking ON for our
  // sending domain via API (the punch-list toggle Jon never had to click) —
  // opens/clicks then land on lead timelines through /api/resend/events.
  if (url.searchParams.get("resendtrack") === "1") {
    const key = process.env.RESEND_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no RESEND_API_KEY" });
    const H = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    const list = await fetch("https://api.resend.com/domains", { headers: H, cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    const domains = ((list as { data?: Array<{ id: string; name: string }> }).data ?? []);
    const results: Record<string, string> = {};
    for (const d of domains) {
      const r = await fetch(`https://api.resend.com/domains/${d.id}`, {
        method: "PATCH", headers: H,
        body: JSON.stringify({ open_tracking: true, click_tracking: true }),
      }).catch(() => null);
      results[d.name] = r?.ok ? "tracking ON" : `failed ${r?.status ?? "network"}`;
    }
    return NextResponse.json({ ok: true, results });
  }

  // 📅 Holiday → Google Calendar reconcile (?holidaysync=1, daily cron — Jon 2026-11-16).
  // Ensures every upcoming team day-off holiday (the default-off majors + manager overrides) has an
  // all-day event on the shared "Time Off" calendar, and removes any that flipped to a working day.
  // Manager toggles sync instantly; this catches the defaults nobody toggled + the year rollover.
  if (url.searchParams.get("holidaysync") === "1") {
    const { reconcileHolidayCalendar, gcalConfigured } = await import("@/lib/gcal");
    if (!gcalConfigured()) return NextResponse.json({ ok: false, job: "holidaysync", error: "gcal not configured" });
    const r = await reconcileHolidayCalendar().catch(() => null);
    return NextResponse.json({ ok: true, job: "holidaysync", ...(r ?? { added: 0, removed: 0 }) });
  }

  // 📨 Weekend drip run (?drips=1 — Jon 2026-11-16: "add weekend drip runs"). The base daily cron
  // only fires Mon–Fri, so hot sequences (10 Days of Hell, cold re-engagement) went dark all
  // weekend. This runs ONLY the drip engine (nothing else), scheduled Sat + Sun. Quiet-hours
  // (9pm–8am by area code + address) and the per-line carrier caps are enforced inside runDueDrips,
  // so weekend sends stay safe. Idempotent: a step advances before it sends, so overlap can't double-fire.
  if (url.searchParams.get("drips") === "1") {
    const { runDueDrips } = await import("@/lib/drip");
    const r = await runDueDrips(200).catch((e) => ({ error: String(e).slice(0, 140) }));
    return NextResponse.json({ ok: true, job: "drips", ...r });
  }

  // 📣 Mass-texting campaign waves (?smsblast=1, weekday daytime cron): send the next throttled wave of
  // any scheduled/sending campaign inside its send window, from the campaign-only number pool, with
  // full compliance (scrub + quiet-hours + DNC + per-line caps). A big list drains over many waves.
  if (url.searchParams.get("smsblast") === "1") {
    const { runCampaignWave } = await import("@/lib/sms-campaign-send");
    const r = await runCampaignWave().catch((e) => ({ error: String(e).slice(0, 140) }));
    return NextResponse.json({ ok: true, job: "smsblast", ...r });
  }

  // 📡 Telnyx spend (?telnyxspend=1, daily cron): month-to-date cost from
  // detail records (voice + messaging, covers War Room AND Direct REI lines),
  // current balance, and a straight-line monthly projection → Resource
  // __telnyx_spend__ for the P&L card.
  if (url.searchParams.get("telnyxspend") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const tx = async (path: string) => {
      const res = await fetch(`https://api.telnyx.com/v2${path}`, { headers: { Authorization: `Bearer ${key}` }, cache: "no-store" });
      return (await res.json().catch(() => ({}))) as { data?: unknown; meta?: { total_pages?: number } };
    };
    const sumKind = async (recordType: string) => {
      let total = 0, count = 0, short = 0;
      for (let page = 1; page <= 5; page++) {
        const j = await tx(`/detail_records?filter[record_type]=${recordType}&filter[date_range]=this_month&page[size]=1000&page[number]=${page}`);
        const rows = (j.data ?? []) as Array<{ cost?: string | number; rate?: string | number; call_sec?: number; billed_sec?: number; duration?: number; call_duration?: number }>;
        for (const r of rows) {
          total += Math.abs(Number(r.cost ?? 0)) || 0; count++;
          const secs = Number(r.call_sec ?? r.billed_sec ?? r.call_duration ?? r.duration ?? NaN);
          if (!Number.isNaN(secs) && secs <= 6) short++;
        }
        if (rows.length < 1000) break;
      }
      return { total, count, short };
    };
    const [msg, voice, balRes] = await Promise.all([
      sumKind("messaging"), sumKind("voice"),
      fetch("https://api.telnyx.com/v2/balance", { headers: { Authorization: `Bearer ${key}` }, cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
    ]);
    const bal = (balRes as { data?: { balance?: string; currency?: string } }).data;
    const day = new Date().getUTCDate();
    const daysInMonth = new Date(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 0).getDate();
    const mtd = msg.total + voice.total;
    const snapshot = {
      at: new Date().toISOString(),
      month: new Date().toISOString().slice(0, 7),
      sms: { cost: Number(msg.total.toFixed(2)), count: msg.count },
      voice: { cost: Number(voice.total.toFixed(2)), count: voice.count },
      // 💸 Telnyx surcharges accounts whose calls ≤6s exceed 15% of volume
      shortCalls: { count: voice.short, pct: voice.count ? Number(((voice.short / voice.count) * 100).toFixed(1)) : 0 },
      mtd: Number(mtd.toFixed(2)),
      projected: Number(((mtd / Math.max(1, day)) * daysInMonth).toFixed(2)),
      balance: bal?.balance != null ? Number(bal.balance) : null,
    };
    const row = await db.resource.findFirst({ where: { category: "__telnyx_spend__" } });
    const description = JSON.stringify(snapshot);
    if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
    else await db.resource.create({ data: { title: "telnyx-spend", category: "__telnyx_spend__", url: "", description } });
    // 💳 Low-balance alert (Jon 2026-10-14). Telnyx auto-renews, so this ping is a
    // heads-up as it runs down. Runs once/day with the spend snapshot, so a low
    // balance re-pings daily until it's topped up. Posts to the phone-health space.
    const balAlerts: string[] = [];
    if (snapshot.balance != null) {
      if (snapshot.balance < 20) balAlerts.push(`🔴 Telnyx low: *$${snapshot.balance.toFixed(2)}* — auto-renew should refill it; confirm it fired.`);
      else if (snapshot.balance < 50) balAlerts.push(`🟡 Telnyx getting low: *$${snapshot.balance.toFixed(2)}* (auto-renew on — just a heads-up).`);
    }
    if (balAlerts.length) {
      try { const { postToSpace } = await import("@/lib/chat-spaces"); await postToSpace("phonehealth", `💳 *Carrier balance check*\n${balAlerts.join("\n")}`); } catch { /* best-effort */ }
    }
    return NextResponse.json({ ok: true, ...snapshot, balAlerts });
  }

  // 💸 ONE end-of-day Telnyx spend post (Jon 2026-11-13: "I just want to see it ONE time, end of
  // the day — total spend for that shift," not the repeated posts). Idempotent: dedupes by local
  // day so it posts at most once per day even if the cron fires more than once. Spend is read off
  // the sampled balance curve (recharge-aware), scoped to today. Posts to the comms / phone-health
  // space only — NOT the KPI room (chat-channels rule).
  if (url.searchParams.get("telnyxeod") === "1") {
    const { snapshotTelnyxBalance, readSnaps, spendForLocalDay, getTelnyxBalance } = await import("@/lib/telnyx-billing");
    const settings = await getSettings();
    const tz = settings.orgTimezone || "America/Los_Angeles";
    const day = date ?? todayStr(tz);
    await snapshotTelnyxBalance(true).catch(() => null); // force an end-of-day balance point
    const postedRow = await db.resource.findFirst({ where: { category: "__telnyx_eod_posted__" } });
    if (!force && postedRow?.description === day) return NextResponse.json({ ok: true, job: "telnyxeod", skipped: "already posted today", day });
    const rep = spendForLocalDay(await readSnaps(), tz, day);
    const bal = await getTelnyxBalance().catch(() => null);
    const spend = rep.totalSpend;
    const lines = [
      `💸 *Telnyx — today's shift spend*`,
      `Spent *$${spend.toFixed(2)}* today${rep.samples >= 2 ? "" : " (few samples — rough estimate)"}.`,
    ];
    if (bal?.balance != null) lines.push(`Balance now $${bal.balance.toFixed(2)} (auto-recharges to $100).`);
    if (rep.recharges.length) lines.push(`🔁 ${rep.recharges.length} auto-recharge${rep.recharges.length === 1 ? "" : "s"} hit today.`);
    lines.push(`📊 Full burn rate & month-to-date: War Room → Comms Guardian / Admin → Telnyx.`);
    const text = lines.join("\n");
    let posted = false;
    try { const { postToSpace } = await import("@/lib/chat-spaces"); posted = await postToSpace("phonehealth", text); } catch { /* best-effort */ }
    if (posted) {
      if (postedRow) await db.resource.update({ where: { id: postedRow.id }, data: { description: day } });
      else await db.resource.create({ data: { title: "telnyx-eod-posted", category: "__telnyx_eod_posted__", url: "", description: day } });
    }
    return NextResponse.json({ ok: true, job: "telnyxeod", day, spend, posted, balance: bal?.balance ?? null, samples: rep.samples });
  }

  // 🗑 Stage removal (?stagedrop=1&match=<regex>&commit=1): delete matching
  // stages from every pipeline in __crm_pipelines__; leads sitting in them
  // move to the pipeline's regular appointment stage (or the stage before).
  if (url.searchParams.get("stagedrop") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const rxStr = url.searchParams.get("match") || "ip apt";
    const rx = new RegExp(rxStr, "i");
    const row = await db.resource.findFirst({ where: { category: "__crm_pipelines__" } });
    if (!row?.description) return NextResponse.json({ ok: false, error: "no __crm_pipelines__" });
    let pls: Array<{ name: string; stages: Array<{ key: string; label: string }> }> = [];
    try { pls = JSON.parse(row.description); } catch { return NextResponse.json({ ok: false, error: "bad pipelines json" }); }
    const report: Record<string, { removed: string[]; movedTo: string; leadsMoved: number }> = {};
    for (const p of pls) {
      const drop = p.stages.filter((s) => rx.test(s.label) || rx.test(s.key));
      if (!drop.length) continue;
      const keep = p.stages.filter((s) => !drop.includes(s));
      // destination: the surviving regular apt stage, else the stage before the dropped one
      const dest = keep.find((s) => /apt|appointment/i.test(s.label) && !rx.test(s.label))
        ?? keep[Math.max(0, p.stages.indexOf(drop[0]) - 1)] ?? keep[0];
      let moved = 0;
      for (const d of drop) {
        const n = await db.crmOpportunity.count({ where: { pipeline: p.name, stage: d.key, archivedAt: null } });
        moved += n;
        if (commit && dest) await db.crmOpportunity.updateMany({ where: { pipeline: p.name, stage: d.key }, data: { stage: dest.key } });
      }
      if (commit) p.stages = keep;
      report[p.name] = { removed: drop.map((d) => d.label), movedTo: dest?.label ?? "?", leadsMoved: moved };
    }
    if (commit) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(pls) } });
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", report });
  }

  // 📝 PandaDoc template probe (?pdtplprobe=1): dump both offer templates'
  // field names + signer roles so draft pre-fill maps Jon's 5 essentials
  // exactly (address, APN, seller net, seller name).
  if (url.searchParams.get("pdtplprobe") === "1") {
    const { pandadocConfigured, getTemplateDetails, PANDADOC_TEMPLATES } = await import("@/lib/pandadoc");
    if (!pandadocConfigured()) return NextResponse.json({ ok: false, error: "PANDADOC_API_KEY not set in Vercel" });
    const out: Record<string, unknown> = {};
    for (const [kind, tpl] of Object.entries(PANDADOC_TEMPLATES)) {
      const det = await getTemplateDetails(tpl.id);
      const b = det.body as { name?: string; roles?: Array<{ name?: string }>; fields?: Array<{ field_id?: string; merge_field?: string; name?: string; type?: string; assigned_to?: { name?: string } }>; tokens?: Array<{ name?: string }> };
      out[kind] = det.ok ? {
        template: b.name,
        roles: (b.roles ?? []).map((r) => r.name),
        fields: (b.fields ?? []).map((f) => ({ id: f.field_id, merge: f.merge_field, label: f.name, type: f.type })),
        tokens: (b.tokens ?? []).map((t) => t.name),
      } : { error: `${det.status}: ${JSON.stringify(det.body).slice(0, 200)}` };
    }
    return NextResponse.json({ ok: true, templates: out });
  }

  // 💾 Off-site backup (?fullbackup=1, daily cron): the ENTIRE database as
  // gzipped JSON into a private "War Room Backups" folder on the Google
  // Shared Drive — survives Vercel/Supabase dying, costs none of our server
  // space (it's the Workspace storage), readable only by the service account.
  if (url.searchParams.get("fullbackup") === "1") {
    const { gdriveConfigured, ensureSubfolder, uploadToFolder, driveRootId } = await import("@/lib/gdrive");
    if (!gdriveConfigured()) return NextResponse.json({ ok: false, error: "Google Drive not configured" });
    try {
      const { buildBackup } = await import("@/lib/backup");
      const { gzipSync } = await import("zlib");
      const backup = await buildBackup();
      const json = JSON.stringify(backup);
      const gz = gzipSync(Buffer.from(json));
      // Shared Drive root (service accounts have no My Drive quota)
      const folder = await ensureSubfolder(await driveRootId(), "War Room Backups");
      const name = `war-room-${new Date().toISOString().slice(0, 10)}.json.gz`;
      const up = await uploadToFolder(folder, name, new Uint8Array(gz), "application/gzip");
      return NextResponse.json({ ok: true, file: name, bytes: gz.length, rawBytes: json.length, driveId: up.id });
    } catch (e) {
      return NextResponse.json({ ok: false, error: String(e).slice(0, 300) }, { status: 500 });
    }
  }

  // 🔬 Stage report (?stagereport=1): pipeline × stage × count ground truth
  // (diagnosing the 27-vs-112 board mismatch).
  if (url.searchParams.get("stagereport") === "1") {
    const rows = await db.crmOpportunity.groupBy({ by: ["pipeline", "stage"], where: { archivedAt: null }, _count: { _all: true } });
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const pl = r.pipeline || "War Room";
      out[pl] = out[pl] ?? {};
      out[pl][r.stage] = r._count._all;
    }
    const plRow = await db.resource.findFirst({ where: { category: "__crm_pipelines__" } });
    let plDef: unknown = null; try { plDef = plRow?.description ? JSON.parse(plRow.description) : null; } catch { /* raw */ }
    return NextResponse.json({ ok: true, dbCounts: out, pipelineDefinitions: plDef });
  }

  // 📈 Perf & data-growth watchdog (?perfsnap=1, daily cron — Jon 2026-10-08:
  // "the system has to be lightning fast and protected 100%"). Snapshots row
  // counts, side-store sizes and two live query timings; keeps a 90-day trend
  // in __perf_snapshots__ and drops a 🛠 Jon task when something balloons.
  if (url.searchParams.get("perfsnap") === "1") {
    const t0 = Date.now();
    const [opps, contacts, events, tasksN, appts, mkt, touches, resources] = await Promise.all([
      db.crmOpportunity.count(), db.crmContact.count(), db.crmEvent.count(), db.crmTask.count(),
      db.crmAppointment.count(), db.marketContact.count(), db.buyerTouch.count(),
      db.resource.findMany({ where: { category: { startsWith: "__" } }, select: { category: true, description: true } }),
    ]);
    const tCounts = Date.now() - t0;
    // live timing probes: the two pages the team actually feels
    const tb0 = Date.now();
    await db.crmOpportunity.groupBy({ by: ["stage"], where: { archivedAt: null }, _count: { _all: true } });
    const tBoard = Date.now() - tb0;
    const tv0 = Date.now();
    await db.marketContact.findMany({ where: { archivedAt: null, vetStage: { notIn: ["vetted", "active"] } }, select: { id: true }, take: 2000 });
    const tVet = Date.now() - tv0;
    const stores: Record<string, number> = {};
    let storeTotal = 0;
    for (const r of resources) { const kb = Math.round((r.description?.length ?? 0) / 1024); stores[r.category] = (stores[r.category] ?? 0) + kb; storeTotal += kb; }
    const snap = { at: new Date().toISOString(), rows: { opps, contacts, events, tasks: tasksN, appts, mkt, touches }, storeKb: storeTotal, bigStores: Object.fromEntries(Object.entries(stores).filter(([, v]) => v > 100)), ms: { counts: tCounts, board: tBoard, vetting: tVet } };
    const PERF_CAT = "__perf_snapshots__";
    const row = await db.resource.findFirst({ where: { category: PERF_CAT } });
    let hist: Array<typeof snap> = [];
    try { hist = row?.description ? JSON.parse(row.description) : []; } catch { hist = []; }
    const weekAgo = hist.find((h) => Date.now() - new Date(h.at).getTime() > 6.5 * 86400_000);
    hist.unshift(snap); hist = hist.slice(0, 90);
    if (row) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(hist) } });
    else await db.resource.create({ data: { title: "perf-snapshots", category: PERF_CAT, url: "", description: JSON.stringify(hist) } });
    // alarms → 🛠 Jon task (dup-guarded)
    const alarms: string[] = [];
    if (tBoard > 1500) alarms.push(`CRM board count query took ${tBoard}ms`);
    if (tVet > 1500) alarms.push(`Buyer Research query took ${tVet}ms`);
    const bigStore = Object.entries(stores).find(([, v]) => v > 800);
    if (bigStore) alarms.push(`side-store ${bigStore[0]} is ${bigStore[1]}KB — needs a trim/offload`);
    if (weekAgo) {
      for (const [k, v] of Object.entries(snap.rows)) {
        const old = (weekAgo.rows as Record<string, number>)[k] ?? 0;
        if (old > 500 && v > old * 2) alarms.push(`${k} doubled in a week (${old} → ${v})`);
      }
    }
    if (alarms.length) {
      const title = `🛠 Perf watchdog: ${alarms[0]}${alarms.length > 1 ? ` (+${alarms.length - 1} more)` : ""}`;
      const jon = await db.user.findFirst({ where: { active: true, name: { startsWith: "Jon", mode: "insensitive" } }, select: { name: true } });
      const dup = await db.crmTask.findFirst({ where: { title, doneAt: null } });
      if (!dup) await db.crmTask.create({ data: { oppId: "", contactId: "", title, due: new Date().toISOString().slice(0, 10), assignedTo: jon?.name ?? "Jon Cruz", createdBy: "perf-watchdog" } });
    }
    return NextResponse.json({ ok: true, snap, alarms });
  }

  // 📡 Comms probe (?commstest=1&phone=+1…&email=…): fires a REAL test SMS
  // and/or email and returns the providers' raw verdicts — the timeline only
  // said "SEND FAILED" with no reason (Jon 2026-10-09).
  if (url.searchParams.get("commstest") === "1") {
    const out: Record<string, unknown> = {};
    const phone = (url.searchParams.get("phone") ?? "").replace(/[^+\d]/g, "");
    const email = (url.searchParams.get("email") ?? "").trim();
    if (phone && process.env.TELNYX_API_KEY) {
      const from = process.env.TELNYX_SMS_FROM || process.env.TELNYX_CALLER_ID;
      const r = await fetch("https://api.telnyx.com/v2/messages", {
        method: "POST", headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: phone, text: "War Room comms test ✅ (ignore)" }),
      }).catch(() => null);
      out.sms = r ? `${r.status}: ${(await r.text().catch(() => "")).slice(0, 220)}` : "network error";
    }
    if (email) {
      const { sendEmailTo, getChannelConfig } = await import("@/lib/notify");
      const base = await getChannelConfig();
      const e1: { msg?: string } = {};
      const ok1 = await sendEmailTo([email], "War Room email test (default from)", "<p>test — default sender ✅</p>", base, undefined, e1);
      const e2: { msg?: string } = {};
      const ok2 = await sendEmailTo([email], "War Room email test (rep from)", "<p>test — rep-identity sender ✅</p>", { ...base, emailFrom: "Jon Cruz <jon@freedom-offers.com>" }, undefined, e2);
      out.emailDefaultFrom = ok1 ? "✅ sent" : `❌ ${e1.msg}`;
      out.emailRepFrom = ok2 ? "✅ sent" : `❌ ${e2.msg}`;
    }
    return NextResponse.json({ ok: true, ...out });
  }

  // 🔀 Auto-assign by pipeline (?assignbypipeline=1[&commit=1]): Michelle's
  // pipeline → Michelle, Nick's → Nick; blank/"War Room" new leads → Michelle's
  // acquisitions pipeline. Dispo pipelines: fill BLANK owners with Sharyn (keep
  // existing Sharyn/Marie). Jon 2026-10-13.
  if (url.searchParams.get("assignbypipeline") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const OWN: Record<string, string> = { "🔥 AQM: Michelle Lagudas": "Michelle Lagudas", "🎓 JrAQ: Nick Fair": "Nicholas Fair" };
    // Dispo deal pipelines matched by pattern (emoji-tolerant) instead of stale
    // hardcoded names, so blank owners on the CURRENT dispo pipelines get Sharyn.
    const { isDispoDealPipeline } = await import("@/lib/dispo-buyers");
    const opps = await db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { id: true, pipeline: true, assignedTo: true } });
    const changes: Array<{ id: string; from: string; pipeline: string; to: string; movedPipe?: string }> = [];
    for (const o of opps) {
      // blank / War Room → Michelle's acquisitions pipeline, assigned Michelle
      if (!o.pipeline || o.pipeline === "War Room") {
        changes.push({ id: o.id, from: o.assignedTo, pipeline: o.pipeline || "(blank)", to: "Michelle Lagudas", movedPipe: "🔥 AQM: Michelle Lagudas" });
        continue;
      }
      const forced = OWN[o.pipeline];
      if (forced && o.assignedTo !== forced) { changes.push({ id: o.id, from: o.assignedTo, pipeline: o.pipeline, to: forced }); continue; }
      if (isDispoDealPipeline(o.pipeline) && !o.assignedTo.trim()) changes.push({ id: o.id, from: "(blank)", pipeline: o.pipeline, to: "Sharyn Kayle" });
    }
    if (commit) {
      for (const c of changes) await db.crmOpportunity.update({ where: { id: c.id }, data: { assignedTo: c.to, ...(c.movedPipe ? { pipeline: c.movedPipe } : {}) } }).catch(() => {});
    }
    return NextResponse.json({ ok: true, committed: commit, wouldChange: changes.length, byTo: changes.reduce((m, c) => { m[c.to] = (m[c.to] ?? 0) + 1; return m; }, {} as Record<string, number>), sample: changes.slice(0, 12) });
  }

  // 🩹 Fix invisible leads (?fixstages=1[&commit=1]): any opp whose stage
  // isn't a valid column of its pipeline gets remapped to the best-matching
  // column (token overlap), else the pipeline's first stage. Jon 2026-10-13:
  // the re-sync left ~31 land/acq leads in orphan stages → off the board.
  if (url.searchParams.get("fixstages") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { readPipelines } = await import("@/lib/crm");
    const pipes = await readPipelines();
    const colsByPipe: Record<string, Array<{ key: string }>> = {};
    for (const p of pipes) colsByPipe[p.name] = p.stages.map((st) => ({ key: st.key }));
    const toks = (k: string) => new Set(k.split(/[_\s]+/).filter((t) => t.length > 2));
    const bestMatch = (stage: string, cols: Array<{ key: string }>) => {
      const st = toks(stage);
      let best = "", score = 0;
      for (const c of cols) {
        const ct = toks(c.key);
        let overlap = 0;
        for (const t of st) if (ct.has(t)) overlap++;
        if (overlap > score) { score = overlap; best = c.key; }
      }
      return score > 0 ? best : (cols[0]?.key ?? stage);
    };
    const opps = await db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { id: true, pipeline: true, stage: true } });
    const changes: Array<{ id: string; pipeline: string; from: string; to: string }> = [];
    for (const o of opps) {
      const cols = colsByPipe[o.pipeline];
      if (!cols) continue;
      if (cols.some((c) => c.key === o.stage)) continue; // already visible
      const to = bestMatch(o.stage, cols);
      if (to && to !== o.stage) changes.push({ id: o.id, pipeline: o.pipeline, from: o.stage, to });
    }
    if (commit) for (const c of changes) await db.crmOpportunity.update({ where: { id: c.id }, data: { stage: c.to } }).catch(() => {});
    return NextResponse.json({ ok: true, committed: commit, fixed: changes.length, map: changes.reduce((m, c) => { const k = `${c.from} → ${c.to}`; m[k] = (m[k] ?? 0) + 1; return m; }, {} as Record<string, number>) });
  }

  // 🩺 Stage visibility diag (?stagediag=1): per pipeline, which opp stages
  // are NOT valid columns → those leads are invisible on the board.
  if (url.searchParams.get("stagediag") === "1") {
    const { readPipelines } = await import("@/lib/crm");
    const pipes = await readPipelines();
    const validByPipe: Record<string, Set<string>> = {};
    for (const p of pipes) validByPipe[p.name] = new Set(p.stages.map((st) => st.key));
    const opps = await db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { pipeline: true, stage: true } });
    const out: Record<string, { total: number; byStage: Record<string, number>; orphanStages: Record<string, number> }> = {};
    for (const o of opps) {
      const pn = o.pipeline || "(blank)";
      out[pn] ??= { total: 0, byStage: {}, orphanStages: {} };
      out[pn].total++;
      out[pn].byStage[o.stage] = (out[pn].byStage[o.stage] ?? 0) + 1;
      const valid = validByPipe[pn];
      if (!valid || !valid.has(o.stage)) out[pn].orphanStages[o.stage] = (out[pn].orphanStages[o.stage] ?? 0) + 1;
    }
    return NextResponse.json({ ok: true, perPipeline: out, validColumns: Object.fromEntries(Object.entries(validByPipe).map(([k, v]) => [k, [...v]])) });
  }

  // 🔢 WarRoom opp counts by pipeline (?pipecount=1): confirms where imported
  // dispo/acq opps actually landed vs what the board queries.
  if (url.searchParams.get("pipecount") === "1") {
    const opps = await db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { pipeline: true, assignedTo: true } });
    const byPipe: Record<string, number> = {};
    for (const o of opps) byPipe[o.pipeline || "(blank)"] = (byPipe[o.pipeline || "(blank)"] ?? 0) + 1;
    return NextResponse.json({ ok: true, totalOpen: opps.length, byPipeline: byPipe });
  }

  // 👤 Set a user's role (?setrole=1&who=sharyn&role=rep): admin|manager|rep.
  // Jon 2026-10-13: admins = Jon, Enrico, Viktoriia, Marie only.
  if (url.searchParams.get("setrole") === "1") {
    const who = (url.searchParams.get("who") ?? "").trim();
    const role = (url.searchParams.get("role") ?? "").trim();
    if (!who || !["admin", "manager", "rep"].includes(role)) return NextResponse.json({ ok: false, error: "need who + role(admin|manager|rep)" });
    const u = await db.user.findFirst({ where: { active: true, name: { startsWith: who, mode: "insensitive" } }, select: { id: true, name: true, role: true } });
    if (!u) return NextResponse.json({ ok: false, error: `no active user starting "${who}"` });
    await db.user.update({ where: { id: u.id }, data: { role } });
    return NextResponse.json({ ok: true, user: u.name, was: u.role, now: role });
  }

  // 🔎 Comms access diag (?commsdiag=1): the saved per-rep map + what each
  // active rep effectively gets, so "why can X still see the phone" is answerable.
  if (url.searchParams.get("commsdiag") === "1") {
    const { readCommsMap, commsFor } = await import("@/lib/crm-comms");
    const [map, users] = await Promise.all([
      readCommsMap(),
      db.user.findMany({ where: { active: true }, select: { id: true, name: true, role: true, position: true } }),
    ]);
    const effective = [];
    for (const u of users) effective.push({ name: u.name, role: u.role, position: u.position, effective: await commsFor(u as never) });
    return NextResponse.json({ ok: true, savedMap: map, effective });
  }

  // 📞 Number porting status (?portstatus=1): live Telnyx porting orders +
  // every number currently on the Telnyx account — the Nov 7 Twilio shutdown
  // checklist (Jon 2026-10-12).
  if (url.searchParams.get("portstatus") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const [po, nums] = await Promise.all([
      fetch("https://api.telnyx.com/v2/porting_orders?page[size]=50", { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json()).catch(() => ({})),
      fetch("https://api.telnyx.com/v2/phone_numbers?page[size]=250", { headers: { Authorization: `Bearer ${key}` } }).then((r) => r.json()).catch(() => ({})),
    ]);
    const orders = ((po as { data?: Array<Record<string, unknown>> }).data ?? []).map((o) => ({
      id: o.id, status: (o.status as { value?: string })?.value ?? o.status, numbers: (o.phone_numbers as Array<{ phone_number?: string }> | undefined)?.map((n) => n.phone_number) ?? [],
      focDate: o.requested_foc_date ?? o.foc_date ?? null, created: o.created_at,
    }));
    const numbers = ((nums as { data?: Array<{ phone_number?: string; status?: string; connection_name?: string }> }).data ?? []).map((n) => ({ number: n.phone_number, status: n.status, connection: n.connection_name }));
    return NextResponse.json({ ok: true, portingOrders: orders, telnyxNumbers: numbers });
  }

  // 🎙 One-off: assign "record your voicemail" to every active teammate
  // (?vmtasks=1, dup-guarded) — Jon 2026-10-12.
  if (url.searchParams.get("vmtasks") === "1") {
    const users = await db.user.findMany({ where: { active: true }, select: { name: true } });
    const title = "🎙 Record your voicemail drop — My Account → 📼 My voicemail drop (takes 2 minutes)";
    let created = 0;
    for (const u of users) {
      if (/cortana/i.test(u.name)) continue;
      const dup = await db.crmTask.findFirst({ where: { title, assignedTo: u.name, doneAt: null } });
      if (dup) continue;
      await db.crmTask.create({ data: { oppId: "", contactId: "", title, due: new Date().toISOString().slice(0, 10), assignedTo: u.name, createdBy: "warroom" } });
      created++;
    }
    return NextResponse.json({ ok: true, created, of: users.length });
  }

  // ✏️ KPI display rename (?kpirename=1&from=…&to=…): changes a KPI's shown
  // name only — keys/targets/entries all hang off the id, so nothing breaks.
  if (url.searchParams.get("kpirename") === "1") {
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!from || !to) return NextResponse.json({ ok: false, error: "need from & to" });
    const rows = await db.kpi.findMany({ where: { name: { equals: from, mode: "insensitive" } }, select: { id: true, name: true } });
    for (const r of rows) await db.kpi.update({ where: { id: r.id }, data: { name: to } });
    return NextResponse.json({ ok: true, renamed: rows.length, from, to });
  }

  // ☎️ SIP-URI unlock (?sipallow=1): credential connections ship with SIP-URI
  // calling DISABLED — so ring-all's dials to sip:gencred…@sip.telnyx.com were
  // rejected instantly (user_busy) even with the browser registered, while
  // outbound worked fine. "internal" = only our own account can dial them.
  if (url.searchParams.get("sipallow") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    if (!cfg.connId) return NextResponse.json({ ok: false, error: "no credential connection in cfg" });
    const get1 = await fetch(`https://api.telnyx.com/v2/credential_connections/${cfg.connId}`, { headers: { Authorization: `Bearer ${key}` } });
    const gb = (await get1.json()) as { data?: Record<string, unknown> };
    const before = gb.data?.sip_uri_calling_preference ?? "(field missing)";
    const patch = await fetch(`https://api.telnyx.com/v2/credential_connections/${cfg.connId}`, {
      method: "PATCH", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sip_uri_calling_preference: "internal" }),
    });
    const pb = (await patch.json().catch(() => ({}))) as { data?: Record<string, unknown>; errors?: unknown };
    return NextResponse.json({ ok: patch.ok, before, after: pb.data?.sip_uri_calling_preference ?? null, error: patch.ok ? undefined : JSON.stringify(pb.errors ?? pb).slice(0, 300) });
  }

  // 🧹 Address scrub (?addrscrub=1 dry-run / &commit=1 applies): normalizes
  // every live opportunity title into "street, City, ST zip" — kills doubled
  // zips, repeated city/state and trailing USA from the GHL import. Originals
  // are archived in __addr_scrub_log__ (archive-never-delete).
  if (url.searchParams.get("addrscrub") === "1") {
    const { normalizeAddress } = await import("@/lib/address");
    const commit = url.searchParams.get("commit") === "1";
    const opps = await db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { id: true, title: true } });
    // the 📍 line on cards is CrmContact.address — scrub it with the same brush
    const contacts = await db.crmContact.findMany({ where: { address: { not: "" } }, select: { id: true, address: true } });
    const changes = [
      ...opps.map((o) => ({ kind: "opp" as const, id: o.id, from: o.title, to: normalizeAddress(o.title) })),
      ...contacts.map((c) => ({ kind: "contact" as const, id: c.id, from: c.address, to: normalizeAddress(c.address) })),
    ].filter((c) => c.to && c.to !== c.from);
    if (commit && changes.length) {
      for (const c of changes) {
        if (c.kind === "opp") await db.crmOpportunity.update({ where: { id: c.id }, data: { title: c.to } }).catch(() => {});
        else await db.crmContact.update({ where: { id: c.id }, data: { address: c.to } }).catch(() => {});
      }
      try {
        const row = await db.resource.findFirst({ where: { category: "__addr_scrub_log__" } });
        const prev: unknown[] = row?.description ? JSON.parse(row.description) : [];
        const entry = { at: new Date().toISOString(), changed: changes.length, originals: changes.map((c) => ({ id: c.id, from: c.from })) };
        const description = JSON.stringify([entry, ...prev].slice(0, 5));
        if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
        else await db.resource.create({ data: { title: "addr-scrub-log", category: "__addr_scrub_log__", url: "", description } });
      } catch { /* log is best-effort */ }
    }
    return NextResponse.json({ ok: true, committed: commit, totalOpps: opps.length, totalContacts: contacts.length, wouldChange: changes.length, sample: changes.slice(0, 15).map((c) => `[${c.kind}] ${c.from} → ${c.to}`) });
  }

  // 📱 Bell thread-open diagnostics (?belltest=1[&cid=…]): runs the exact
  // logic behind GET /api/crm/unread?thread= server-side and reports any
  // error — Jon's "clicking a text does nothing" (2026-10-09).
  if (url.searchParams.get("belltest") === "1") {
    try {
      let cid = url.searchParams.get("cid") ?? "";
      if (!cid) {
        const ev = await db.crmEvent.findFirst({ where: { kind: "sms" }, orderBy: { at: "desc" }, select: { contactId: true } });
        cid = ev?.contactId ?? "";
      }
      if (!cid) return NextResponse.json({ ok: false, error: "no sms thread found at all" });
      const contact = await db.crmContact.findUnique({ where: { id: cid }, select: { id: true, name: true, phone: true } });
      if (!contact) return NextResponse.json({ ok: false, error: "contact not found", cid });
      const [opp, sms] = await Promise.all([
        db.crmOpportunity.findFirst({ where: { contactId: cid, archivedAt: null }, select: { id: true } }),
        db.crmEvent.findMany({ where: { contactId: cid, kind: "sms" }, orderBy: { at: "desc" }, take: 12 }),
      ]);
      const { setConvRead } = await import("@/lib/conv-read");
      await setConvRead([cid], true);
      return NextResponse.json({ ok: true, cid, name: contact.name, oppId: opp?.id ?? "", historyCount: sms.length });
    } catch (e) {
      return NextResponse.json({ ok: false, error: String(e).slice(0, 400) });
    }
  }

  // 🧠 AI engine health (?aitest=1): pings Claude and Gemini with a 1-word
  // prompt and reports which engines answer — instant billing/key diagnosis.
  if (url.searchParams.get("aitest") === "1") {
    const out: Record<string, string> = {};
    if (process.env.ANTHROPIC_API_KEY) {
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 10, messages: [{ role: "user", content: "Reply with exactly: OK" }] }),
          signal: AbortSignal.timeout(15000),
        });
        out.claude = r.ok ? "✅ working" : `❌ ${r.status}: ${(await r.text().catch(() => "")).slice(0, 180)}`;
      } catch (e) { out.claude = `❌ ${String(e).slice(0, 120)}`; }
    } else out.claude = "no key";
    if (process.env.GEMINI_API_KEY) {
      const model = url.searchParams.get("gmodel") || "gemini-3.8-flash";
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${process.env.GEMINI_API_KEY}`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: "Reply with exactly: OK" }] }], generationConfig: { maxOutputTokens: 200 } }),
          signal: AbortSignal.timeout(40000),
        });
        const bodyTxt = (await r.text().catch(() => "")).slice(0, 400);
        out.gemini = r.ok ? `✅ working (${model}): ${bodyTxt.slice(0, 160)}` : `❌ ${r.status}: ${bodyTxt.slice(0, 180)}`;
      } catch (e) { out.gemini = `❌ ${String(e).slice(0, 120)}`; }
      if (url.searchParams.get("models") === "1") {
        try {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=60&key=${process.env.GEMINI_API_KEY}`, { signal: AbortSignal.timeout(15000) });
          const j = (await r.json()) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
          out.models = (j.models ?? []).filter((m) => m.supportedGenerationMethods?.includes("generateContent")).map((m) => (m.name ?? "").replace("models/", "")).join(", ").slice(0, 1500);
        } catch (e) { out.models = `❌ ${String(e).slice(0, 120)}`; }
      }
    } else out.gemini = "no key";
    return NextResponse.json({ ok: true, ...out });
  }

  // 🔑 Service-account info (?gsainfo=1): client_email + the numeric client_id
  // that Google Admin's domain-wide delegation entry must match.
  if (url.searchParams.get("gsainfo") === "1") {
    try {
      const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "{}");
      return NextResponse.json({ ok: true, client_email: sa.client_email ?? null, client_id: sa.client_id ?? null });
    } catch { return NextResponse.json({ ok: false, error: "bad SA json" }); }
  }

  // ☎ Phone-format scrub (?phonescrub=1[&commit=1]) — DRY RUN by default.
  // Lists live contacts whose phone isn't +1XXXXXXXXXX and what toE164US would
  // make of them (spreadsheet "…099.0" pastes, "1-xxx", bare 10-digit). Only
  // with &commit=1 does it rewrite — and ONLY the ones it can normalize with
  // certainty; anything else (intl, short) is left untouched. Originals are
  // kept in __phone_scrub_log__ (archive-never-delete). crm-enhancer 2026-10-19.
  if (url.searchParams.get("phonescrub") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { toE164US, prettyPhone } = await import("@/lib/crm-shared");
    const rows = await db.crmContact.findMany({ where: { archivedAt: null, phone: { not: "" } }, select: { id: true, name: true, phone: true, altPhone: true, source: true, assignedTo: true }, take: 40000 });
    const OK = /^\+1\d{10}$/;
    const plan: Array<{ id: string; name: string; owner: string; from: string; to: string; nameTo?: string; alt?: { from: string; to: string } }> = [];
    const unfixable: Array<{ id: string; name: string; phone: string }> = [];
    for (const c of rows) {
      const item: (typeof plan)[number] = { id: c.id, name: c.name, owner: c.assignedTo, from: c.phone, to: c.phone };
      let touched = false;
      if (!OK.test(c.phone)) {
        const fixed = toE164US(c.phone);
        if (fixed) { item.to = fixed; touched = true; } else { unfixable.push({ id: c.id, name: c.name, phone: c.phone }); }
      }
      // a contact NAMED after a garbled paste ("3056076099.0") gets a readable placeholder
      if (/^[\d()+\-.\s]+$/.test(c.name.trim()) && /\.\d+$/.test(c.name.trim())) { item.nameTo = prettyPhone(item.to); touched = true; }
      if (c.altPhone && !OK.test(c.altPhone)) { const f2 = toE164US(c.altPhone); if (f2) { item.alt = { from: c.altPhone, to: f2 }; touched = true; } }
      if (touched) plan.push(item);
    }
    let changed = 0;
    if (commit && plan.length) {
      for (const p of plan) {
        await db.crmContact.update({ where: { id: p.id }, data: { ...(p.to !== p.from ? { phone: p.to } : {}), ...(p.nameTo ? { name: p.nameTo } : {}), ...(p.alt ? { altPhone: p.alt.to } : {}) } }).catch(() => null);
        changed++;
      }
      const row = await db.resource.findFirst({ where: { category: "__phone_scrub_log__" } });
      let log: unknown[] = [];
      try { log = row?.description ? JSON.parse(row.description) : []; } catch { log = []; }
      log.push({ at: new Date().toISOString(), changed: plan });
      const description = JSON.stringify(log.slice(-20));
      if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
      else await db.resource.create({ data: { title: "phone-scrub-log", category: "__phone_scrub_log__", url: "", description } });
    }
    return NextResponse.json({ ok: true, commit, scanned: rows.length, fixable: plan.length, changed, unfixable: unfixable.length, plan: plan.slice(0, 200), unfixableSample: unfixable.slice(0, 50) });
  }

  // 🔍 CRM data-quality audit (?crmqa=1[&days=14]) — READ-ONLY report the
  // crm-enhancer runs nightly: duplicate contacts by phone, working leads with
  // no next action (no follow-up date + no open task), leads quiet N+ days in a
  // working stage, contacts with no phone/email. Nothing is changed here.
  if (url.searchParams.get("crmqa") === "1") {
    const staleDays = Math.max(3, Number(url.searchParams.get("days") ?? 14) || 14);
    const { DNC_PIPELINE } = await import("@/lib/crm-dnc");
    const PARKED = /(dead|died|lost|won|closed|nurture|dnc|not interested|do not|archived|cold)/i;
    const last10 = (p: string) => (p || "").replace(/\D/g, "").slice(-10);
    const [contacts, opps, openTasks] = await Promise.all([
      db.crmContact.findMany({ where: { archivedAt: null }, select: { id: true, name: true, phone: true, altPhone: true, email: true, assignedTo: true }, take: 40000 }),
      db.crmOpportunity.findMany({ where: { archivedAt: null }, select: { id: true, title: true, contactId: true, pipeline: true, stage: true, assignedTo: true, nextFollowUp: true, createdAt: true }, take: 40000 }),
      db.crmTask.findMany({ where: { doneAt: null }, select: { oppId: true, contactId: true } }),
    ]);
    // duplicates by phone (last 10 digits; alt phones count too)
    const byPhone = new Map<string, Array<{ id: string; name: string; owner: string }>>();
    for (const c of contacts) for (const p of [c.phone, c.altPhone]) {
      const k = last10(p); if (k.length < 10) continue;
      const arr = byPhone.get(k) ?? []; if (!arr.some((x) => x.id === c.id)) arr.push({ id: c.id, name: c.name, owner: c.assignedTo }); byPhone.set(k, arr);
    }
    const dupes = [...byPhone.entries()].filter(([, a]) => a.length > 1).map(([phone, a]) => ({ phone, contacts: a })).slice(0, 100);
    const noContactInfo = contacts.filter((c) => last10(c.phone).length < 10 && last10(c.altPhone).length < 10 && !c.email.includes("@")).length;
    // working leads = not parked + not DNC pipeline
    const working = opps.filter((o) => o.pipeline !== DNC_PIPELINE && !PARKED.test(o.stage) && !PARKED.test(o.pipeline));
    const taskOpp = new Set(openTasks.map((t) => t.oppId).filter(Boolean));
    const taskContact = new Set(openTasks.map((t) => t.contactId).filter(Boolean));
    const today = new Date(Date.now() - 7 * 3600_000).toISOString().slice(0, 10);
    const noAction = working.filter((o) => !o.nextFollowUp && !taskOpp.has(o.id) && !taskContact.has(o.contactId));
    const overdueFollowUp = working.filter((o) => o.nextFollowUp && o.nextFollowUp.slice(0, 10) < today);
    // stale = no HUMAN touch (note/call/sms/email/appt) in N days — system +
    // stage rows are excluded because the GHL sync stamps every lead daily.
    const since = new Date(Date.now() - staleDays * 86400_000);
    const recent = await db.crmEvent.groupBy({ by: ["oppId"], where: { at: { gte: since }, oppId: { not: "" }, kind: { in: ["note", "call", "sms", "email", "appt"] } }, _count: { _all: true } });
    const recentSet = new Set(recent.map((r) => r.oppId));
    const stale = working.filter((o) => !recentSet.has(o.id) && o.createdAt < since);
    const perOwner = (list: typeof working) => { const m: Record<string, number> = {}; for (const o of list) m[o.assignedTo || "(unassigned)"] = (m[o.assignedTo || "(unassigned)"] ?? 0) + 1; return m; };
    const perStage = (list: typeof working) => { const m: Record<string, number> = {}; for (const o of list) { const k = `${o.pipeline || "War Room"} › ${o.stage}`; m[k] = (m[k] ?? 0) + 1; } return Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 25)); };
    const brief = (list: typeof working, n = 40) => list.slice(0, n).map((o) => ({ id: o.id, title: o.title.slice(0, 50), owner: o.assignedTo, pipeline: o.pipeline, stage: o.stage, nextFollowUp: o.nextFollowUp }));
    return NextResponse.json({
      ok: true, staleDays, today,
      totals: { contacts: contacts.length, opps: opps.length, working: working.length, openTasks: openTasks.length },
      duplicatesByPhone: { groups: dupes.length, sample: dupes.slice(0, 30) },
      noContactInfo,
      noNextAction: { count: noAction.length, perOwner: perOwner(noAction), perStage: perStage(noAction), sample: brief(noAction) },
      overdueFollowUp: { count: overdueFollowUp.length, perOwner: perOwner(overdueFollowUp), sample: brief(overdueFollowUp, 20) },
      stale: { count: stale.length, perOwner: perOwner(stale), perStage: perStage(stale), sample: brief(stale) },
    });
  }

  // 🧾 Receipts scanner (?receiptscan=1[&as=info@…][&days=2][&dry=1]): reads
  // info@ via Gmail DWD, finds subscription receipts/invoices (known vendor or
  // receipt-ish subject + $ amount or PDF), posts ONE summary to the receipts
  // Chat room, logs to __receipts_log__. Also chained onto the daily offerscan.
  if (url.searchParams.get("receiptscan") === "1") {
    const { scanReceipts } = await import("@/lib/gmail-receipts");
    const mailboxes = (url.searchParams.get("as") ?? "info@freedom-offers.com").split(",").map((s) => s.trim()).filter(Boolean);
    const out = await scanReceipts({ mailboxes, days: Number(url.searchParams.get("days") ?? 2) || 2, post: url.searchParams.get("dry") !== "1", debug: url.searchParams.get("debug") === "1" });
    return NextResponse.json({ ok: true, ...out });
  }

  // 💵 Offer capture (?offerscan=1, daily cron — live now that Gmail API is
  // enabled): scans the dispo inboxes for buyer emails with $ amounts, matches
  // them to live DS deals by address, racks the offer on the opportunity
  // (formData.__offers) + rack-&-stack task + stamps the vetted buyer's log.
  if (url.searchParams.get("offerscan") === "1") {
    const { scanOffers } = await import("@/lib/gmail-offers");
    const boxes = (url.searchParams.get("as") ?? "info@freedom-offers.com,sharyn@freedom-offers.com,marie@freedom-offers.com").split(",").map((s) => s.trim()).filter(Boolean);
    const out = await scanOffers(boxes);
    // 🧾 daily receipts sweep rides the same cron (info@ only, best-effort)
    let receipts: unknown = null;
    try { const { scanReceipts } = await import("@/lib/gmail-receipts"); receipts = await scanReceipts({}); } catch (e) { receipts = { error: String(e).slice(0, 150) }; }
    return NextResponse.json({ ok: true, ...out, receipts });
  }

  // 📬 Gmail DWD test (?gmailtest=1&as=info@freedom-offers.com): mints a
  // delegated token and reads the mailbox profile — proves the Admin-console
  // delegation entry is correct before the offer-scan ships.
  if (url.searchParams.get("gmailtest") === "1") {
    const asUser = url.searchParams.get("as") || "info@freedom-offers.com";
    try {
      const crypto = await import("crypto");
      const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "{}");
      const now = Math.floor(Date.now() / 1000);
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = enc({ alg: "RS256", typ: "JWT" });
      const claims = enc({ iss: sa.client_email, sub: asUser, scope: "https://www.googleapis.com/auth/gmail.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
      const signer = crypto.createSign("RSA-SHA256");
      signer.update(`${head}.${claims}`); signer.end();
      const sig = signer.sign(sa.private_key).toString("base64url");
      const tok = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${sig}` }) }).then((r) => r.json());
      if (!tok.access_token) return NextResponse.json({ ok: false, step: "token", error: JSON.stringify(tok).slice(0, 250) });
      const prof = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { Authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
      return NextResponse.json({ ok: !!prof.emailAddress, profile: prof });
    } catch (e) { return NextResponse.json({ ok: false, error: String(e).slice(0, 200) }); }
  }

  // 🎯 Generic per-rep goal override (?settarget=1&who=michelle&key=connected_calls&value=20)
  if (url.searchParams.get("settarget") === "1") {
    const who = (url.searchParams.get("who") ?? "").toLowerCase();
    const key2 = url.searchParams.get("key") ?? "";
    const value2 = Number(url.searchParams.get("value"));
    if (!who || !key2 || !Number.isFinite(value2)) return NextResponse.json({ ok: false, error: "who, key, value required" });
    const u2 = await db.user.findFirst({ where: { active: true, name: { startsWith: who, mode: "insensitive" } }, select: { id: true, name: true } });
    const kpi2 = await db.kpi.findFirst({ where: { OR: [{ key: key2 }, { name: { equals: key2, mode: "insensitive" } }] }, select: { id: true, name: true } });
    if (!u2 || !kpi2) return NextResponse.json({ ok: false, error: `${!u2 ? "user" : "kpi"} not found` });
    const ex2 = await db.target.findFirst({ where: { kpiId: kpi2.id, userId: u2.id, period: null } });
    if (ex2) await db.target.update({ where: { id: ex2.id }, data: { goalValue: value2 } });
    else await db.target.create({ data: { kpiId: kpi2.id, userId: u2.id, period: null, goalValue: value2 } });
    return NextResponse.json({ ok: true, user: u2.name, kpi: kpi2.name, goal: value2 });
  }

  // 📱 Nick's manual-dial targets (?nicktargets=1): he's on an iPhone with
  // no dialer (new acq members don't get system licenses) — the 140/100
  // auto-dialer goals were impossible. Standing per-rep overrides.
  // Jon 2026-10-14: Nick dropped to a 4h shift (8am–12pm). First tried 0.8×
  // (48/12) but Jon says he already hits ~60 dials in a day and wants the goal
  // to PUSH him — so it's set as a stretch ABOVE his usual: 70 dials / 16 connects.
  if (url.searchParams.get("nicktargets") === "1") {
    const nick = await db.user.findFirst({ where: { active: true, OR: [{ name: { startsWith: "Nick", mode: "insensitive" } }, { name: { startsWith: "Nicholas", mode: "insensitive" } }] }, select: { id: true, name: true } });
    if (!nick) return NextResponse.json({ ok: false, error: "no Nick user" });
    const GOALS: Record<string, number> = { outbound_calls: 70, connected_calls: 16 };
    const set: Record<string, number> = {};
    for (const [key, goalValue] of Object.entries(GOALS)) {
      const kpi = await db.kpi.findUnique({ where: { key }, select: { id: true } });
      if (!kpi) continue;
      const existing = await db.target.findFirst({ where: { kpiId: kpi.id, userId: nick.id, period: null } });
      if (existing) await db.target.update({ where: { id: existing.id }, data: { goalValue } });
      else await db.target.create({ data: { kpiId: kpi.id, userId: nick.id, period: null, goalValue } });
      set[key] = goalValue;
    }
    return NextResponse.json({ ok: true, user: nick.name, set });
  }

  // 👋 Kyle Brown onboarding (?setupkyle=1): Jon creates the login in Admin → Team
  // (name/email/password — that part is his to do); THEN this op sets Kyle up as an
  // acquisitions rep and gives him "only underwriting + KPI tracker + scripts, plus
  // whatever Nick has" (Jon 2026-10-14). Access = MIRROR Nick's navHidden, then force
  // the 3 named pages visible. If Nick has no restriction on file (sees everything),
  // fall back to the standard new-rep template so a brand-new hire doesn't start wide
  // open — and flag it so Jon can hand-pick extras. New-hire dial goals set low
  // (no auto-dialer, 4h Mon/Wed/Fri). Idempotent — safe to re-run.
  if (url.searchParams.get("setupkyle") === "1") {
    const { defaultNewRepNavHidden, parseNavHidden, NAV_GROUPS, isPathHidden } = await import("@/lib/navItems");
    const kyle = await db.user.findFirst({ where: { name: { startsWith: "Kyle", mode: "insensitive" } }, select: { id: true, name: true } });
    if (!kyle) return NextResponse.json({ ok: false, error: "No Kyle user yet — create Kyle Brown's login in Admin → Team (name, email, password) first, then hit this again." });
    const nick = await db.user.findFirst({ where: { active: true, OR: [{ name: { startsWith: "Nick", mode: "insensitive" } }, { name: { startsWith: "Nicholas", mode: "insensitive" } }] }, select: { navHidden: true, name: true } });
    const ALWAYS_VISIBLE = ["/underwriting", "/entry", "/report", "/scripts"]; // Kyle's named pages
    let hidden = parseNavHidden(nick?.navHidden);
    let mirroredFrom = nick?.name ?? "Nick";
    let note = "mirrored Nick's access";
    if (hidden.length === 0) { // Nick unrestricted → don't open Kyle wide; use the safe new-rep template
      hidden = parseNavHidden(defaultNewRepNavHidden());
      note = `${mirroredFrom} has no page restriction on file (sees everything) — started Kyle on the standard new-rep set instead; tell me which extra pages to add.`;
      mirroredFrom = "new-rep template";
    }
    hidden = hidden.filter((h) => !ALWAYS_VISIBLE.includes(h)); // guarantee the 3 named pages are visible
    // onboarding:true locks Kyle to the newbie basics (ONBOARDING_NAV) until Jon
    // certifies him; navHidden (acquisitions access) takes over once onboarding is off.
    await db.user.update({ where: { id: kyle.id }, data: { position: "acquisitions", role: "rep", active: true, accessMarketing: false, onboarding: true, navHidden: JSON.stringify(hidden) } });
    // starter dial goals for a new, no-dialer 4h Mon/Wed/Fri hire
    const KGOALS: Record<string, number> = { outbound_calls: 40, connected_calls: 8 };
    const goals: Record<string, number> = {};
    for (const [key, goalValue] of Object.entries(KGOALS)) {
      const kpi = await db.kpi.findUnique({ where: { key }, select: { id: true } });
      if (!kpi) continue;
      const existing = await db.target.findFirst({ where: { kpiId: kpi.id, userId: kyle.id, period: null } });
      if (existing) await db.target.update({ where: { id: existing.id }, data: { goalValue } });
      else await db.target.create({ data: { kpiId: kpi.id, userId: kyle.id, period: null, goalValue } });
      goals[key] = goalValue;
    }
    const visible = NAV_GROUPS.flatMap((g) => g.items).filter((i) => !isPathHidden(i.href, hidden)).map((i) => i.label);
    return NextResponse.json({ ok: true, user: kyle.name, position: "acquisitions", mirroredFrom, note, goals, visiblePages: visible });
  }

  // 🏛 Migrate existing systemic/leadership tasks off Jon's personal list onto the
  // shared "🏛 Leadership" queue (Jon 2026-10-15) so Jon, Enrico, Viktoriia & Marie
  // all see them. One-time; idempotent (re-running just re-matches any stragglers).
  if (url.searchParams.get("leadtasks") === "1") {
    const { LEADERSHIP_ASSIGNEE } = await import("@/lib/auth");
    const open = await db.crmTask.findMany({ where: { doneAt: null, createdBy: "flag-watch", OR: [{ title: { startsWith: "📉 Systemic KPI miss" } }, { title: { startsWith: "🔁 Copy-paste flag reasons" } }] }, select: { id: true, assignedTo: true } });
    let moved = 0;
    for (const t of open) {
      if (t.assignedTo !== LEADERSHIP_ASSIGNEE) { await db.crmTask.update({ where: { id: t.id }, data: { assignedTo: LEADERSHIP_ASSIGNEE } }); moved++; }
    }
    return NextResponse.json({ ok: true, moved, total: open.length });
  }

  // 🧹 One-shot: clear the backlog of auto-generated "Systemic KPI miss" + "Copy-paste flag"
  // leadership tasks (Jon 2026-11-04 — these are retired in favor of the /kpi-audit flags view).
  // Marks them done (never destroyed) so the leadership queue empties in one shot.
  if (url.searchParams.get("clearflagtasks") === "1") {
    const r = await db.crmTask.updateMany({
      where: { doneAt: null, createdBy: "flag-watch", OR: [{ title: { startsWith: "📉 Systemic KPI miss" } }, { title: { startsWith: "🔁 Copy-paste flag reasons" } }] },
      data: { doneAt: new Date(), doneBy: "flag-cleanup" },
    });
    return NextResponse.json({ ok: true, cleared: r.count });
  }

  // 🔒 Lock acquisitions reps to "just sales" (?lockacq=1) — hide dispositions,
  // developer sourcing, the dispo land play, and the business structure from
  // acquisitions/cc_lm reps (Jon 2026-10-16). Adds to their navHidden; doesn't
  // touch managers or dispo. (Onboarding reps are already locked to the basics.)
  if (url.searchParams.get("lockacq") === "1") {
    const { parseNavHidden } = await import("@/lib/navItems");
    const ACQ_HIDE = [
      "/deals", "/crm/dealboard", "/marketing", "/vetting", "/closing-calc", // dispositions
      "/lead-sourcing", // developer sourcing
      "/land-master", "/playbooks", // dispo land play / strategy (now C-suite anyway)
      "/vto", "/leadership", "/issues", "/meeting", "/blueprint", "/rocks", // business structure / EOS
      "/analytics", "/lead-roi", "/kpi-sources", "/internet", // money/analytics
      "/compliance", "/phone-health", "/email-health", "/alerts", "/pip", "/onboarding", "/benchmarks",
    ];
    const reps = await db.user.findMany({ where: { active: true, role: "rep", position: { in: ["acquisitions", "cc_lm"] } }, select: { id: true, name: true, navHidden: true } });
    const touched: string[] = [];
    for (const r of reps) {
      const cur = new Set(parseNavHidden(r.navHidden));
      ACQ_HIDE.forEach((h) => cur.add(h));
      await db.user.update({ where: { id: r.id }, data: { navHidden: JSON.stringify([...cur]) } });
      touched.push(r.name);
    }
    return NextResponse.json({ ok: true, lockedReps: touched });
  }

  // 🧠 Store the Predictive Index assessment link (?setpilink=1&url=...) so the
  // welcome email auto-includes it for every new hire (Jon 2026-10-16).
  if (url.searchParams.get("setpilink") === "1") {
    const u = (url.searchParams.get("url") ?? "").trim();
    if (!/^https?:\/\//i.test(u)) return NextResponse.json({ ok: false, error: "bad url" });
    const row = await db.resource.findFirst({ where: { category: "__pi_link__" } });
    if (row) await db.resource.update({ where: { id: row.id }, data: { url: u } });
    else await db.resource.create({ data: { title: "predictive-index-link", category: "__pi_link__", url: u, description: "" } });
    return NextResponse.json({ ok: true, url: u });
  }

  // ✉️ Remove email(s) from the admin report recipient lists (?rmrecipients=1&emails=a@x,b@y)
  // — Jon 2026-10-15: drop his + Marie's personal emails from the daily KPI "Daily Results".
  if (url.searchParams.get("rmrecipients") === "1") {
    const drop = (url.searchParams.get("emails") ?? "").split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!drop.length) return NextResponse.json({ ok: false, error: "no emails" });
    const row = await db.settings.findUnique({ where: { id: 1 } });
    if (!row) return NextResponse.json({ ok: false, error: "no settings" });
    const clean = (v: string | null | undefined) => (v ?? "").split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean).filter((e) => !drop.includes(e.toLowerCase())).join(", ");
    const weeklyEmailRecipients = clean(row.weeklyEmailRecipients);
    const alertEmailRecipients = clean(row.alertEmailRecipients);
    await db.settings.update({ where: { id: 1 }, data: { weeklyEmailRecipients, alertEmailRecipients } });
    return NextResponse.json({ ok: true, removed: drop, weeklyEmailRecipients, alertEmailRecipients });
  }

  // 🕒 Force the org/schedule timezone to Pacific (Jon 2026-10-15: "all schedule
  // times in PST, going off California, not EST"). Updates the live Settings row so
  // every shift/timecard/availability calc (which read settings.orgTimezone) is PT.
  if (url.searchParams.get("setpactz") === "1") {
    const row = await db.settings.findUnique({ where: { id: 1 } });
    if (row) await db.settings.update({ where: { id: 1 }, data: { orgTimezone: "America/Los_Angeles" } });
    else await db.settings.create({ data: { id: 1, orgTimezone: "America/Los_Angeles" } });
    return NextResponse.json({ ok: true, orgTimezone: "America/Los_Angeles", had: !!row });
  }

  // 📝 Auto-file signed HR/contractor PandaDocs to the roster (Jon 2026-10-15:
  // "remove this process where I have to manually upload"). Completed PandaDocs
  // whose name carries a team member's name + "agreement/contractor" are downloaded
  // and saved as a TeamDoc on that person's roster card. Dedupes by PandaDoc id.
  if (url.searchParams.get("pdhrpull") === "1") {
    const { pandadocConfigured, listCompletedDocs, downloadDocPdf } = await import("@/lib/pandadoc");
    if (!pandadocConfigured()) return NextResponse.json({ ok: false, error: "no PANDADOC_API_KEY" });
    const { gdriveConfigured, uploadToDrivePrivate } = await import("@/lib/gdrive");
    const users = await db.user.findMany({ where: { active: true }, select: { id: true, name: true } });
    const to = new Date().toISOString();
    const from = new Date(Date.now() - 30 * 86400_000).toISOString();
    const list = await listCompletedDocs(from, to);
    const docs = ((list.body as { results?: Array<{ id: string; name?: string }> }).results ?? []).slice(0, 25);
    const syncedRow = await db.resource.findFirst({ where: { category: "__pdhr_synced__" } });
    let synced: string[] = [];
    try { synced = syncedRow?.description ? JSON.parse(syncedRow.description) : []; } catch { synced = []; }
    const seen = new Set(synced);
    const filed: string[] = [];
    for (const doc of docs) {
      if (seen.has(doc.id)) continue;
      const name = doc.name ?? "";
      if (!/agreement|contractor|contract|nda|offer letter/i.test(name)) continue;
      // match a team member whose full OR first name appears in the doc name
      const u = users.find((x) => name.toLowerCase().includes(x.name.toLowerCase()) || name.toLowerCase().includes(`(${x.name.split(" ")[0].toLowerCase()}`));
      if (!u) continue;
      seen.add(doc.id);
      try {
        const dl = await downloadDocPdf(doc.id);
        if (!dl || dl.length === 0) continue;
        const pdf = Buffer.from(dl); // normalize to a Buffer for Drive + Prisma Bytes
        const label = /independent contractor/i.test(name) ? "Independent Contractor Agreement" : name.slice(0, 80);
        let driveId: string | null = null;
        if (gdriveConfigured()) { try { driveId = await uploadToDrivePrivate(`${u.name} - ${label}.pdf`, pdf, "application/pdf"); } catch { driveId = null; } }
        const td = await db.teamDoc.create({ data: { userId: u.id, label, filename: `${label}.pdf`, contentType: "application/pdf", size: pdf.length, data: driveId ? Buffer.from([]) : pdf, uploadedBy: "PandaDoc (auto)" } });
        if (driveId) { const { setDriveFile } = await import("@/lib/drive-store"); await setDriveFile(`doc:${td.id}`, driveId); }
        filed.push(`${u.name}: ${label}`);
      } catch { /* skip this doc */ }
    }
    const desc = JSON.stringify([...seen].slice(-500));
    if (syncedRow) await db.resource.update({ where: { id: syncedRow.id }, data: { description: desc } });
    else await db.resource.create({ data: { title: "pdhr-synced", category: "__pdhr_synced__", url: "", description: desc } });
    return NextResponse.json({ ok: true, filed, scanned: docs.length });
  }

  // 💤 Stale buyer sends → "no reply" after 72h (?stalesends=1, daily). Sends that never
  // got an outcome sat blank forever, so the tire-kicker flag and the Friday "gone dark"
  // list only filled if someone set no-reply by hand. Flips them + queues ONE follow-up
  // task per deal for the dispo rep. Never deletes; a later real reply overwrites.
  if (url.searchParams.get("stalesends") === "1") {
    const { setDealSendOutcome } = await import("@/lib/buyers/feedback");
    const cutoff = new Date(Date.now() - 72 * 3600_000);
    const stale = await db.dealSend.findMany({ where: { outcome: "", sentAt: { lt: cutoff } }, select: { id: true, dealId: true, buyerId: true, sentAt: true }, orderBy: { sentAt: "asc" }, take: 60 }).catch(() => []);
    if (!stale.length) return NextResponse.json({ ok: true, flipped: 0, tasks: 0 });
    const dealIds = [...new Set(stale.map((s) => s.dealId))];
    const deals = await db.deal.findMany({ where: { id: { in: dealIds } }, select: { id: true, address: true, assignedTo: true, status: true, soldDate: true } }).catch(() => []);
    const dealById = new Map(deals.map((d) => [d.id, d]));
    let flipped = 0;
    for (const s of stale) {
      try { await setDealSendOutcome(s.id, { outcome: "no_reply" }, "auto-72h"); flipped++; } catch (e) { console.error("stalesends", s.id, e); }
    }
    const today = new Date(Date.now() - 7 * 3600_000).toISOString().slice(0, 10);
    let tasks = 0;
    for (const dealId of dealIds) {
      const d = dealById.get(dealId);
      if (!d || d.status === "dead" || d.soldDate) continue; // flipped silently — no follow-up on dead/sold deals
      const mine = stale.filter((s) => s.dealId === dealId);
      const newest = Math.max(...mine.map((s) => s.sentAt.getTime()));
      if (Date.now() - newest > 14 * 86400_000) continue; // historical backlog: flip only, don't nag
      const n = mine.length;
      const title = `Follow up: ${n} buyer${n > 1 ? "s" : ""} went quiet on ${d.address} (no reply in 72h)`;
      const dup = await db.crmTask.findFirst({ where: { title, doneAt: null } }).catch(() => null);
      if (dup) continue;
      await db.crmTask.create({ data: { oppId: "", contactId: "", title, due: today, assignedTo: d.assignedTo || "Sharyn Kayle", createdBy: "stale-sends" } }).catch(() => null);
      tasks++;
    }
    return NextResponse.json({ ok: true, flipped, tasks, remaining: stale.length === 60 ? "more next run" : 0 });
  }

  // 🏆 Auto-award a certificate for every closed deal (Jon 2026-10-15: "they get a
  // certificate for every deal they close" — Air Force style). Dedupes by deal id.
  if (url.searchParams.get("dealcerts") === "1") {
    const { awardCert } = await import("@/lib/certs");
    const deals = await db.deal.findMany({ where: { soldDate: { not: "" } }, select: { id: true, address: true, assignedTo: true, soldDate: true } }).catch(() => []);
    const users = await db.user.findMany({ where: { active: true }, select: { id: true, name: true } });
    const byFirst = new Map(users.map((u) => [u.name.trim().split(/\s+/)[0].toLowerCase(), u]));
    let awarded = 0;
    for (const d of deals) {
      const first = (d.assignedTo ?? "").trim().split(/\s+/)[0]?.toLowerCase();
      const u = first ? byFirst.get(first) : null;
      if (!u) continue;
      const ok = await awardCert(u.id, `Deal Closed — ${d.address}`, `Closed a deal on ${d.address} (${d.soldDate}). Every close earns one.`, "deal", `deal_${d.id}`);
      if (ok) awarded++;
    }
    return NextResponse.json({ ok: true, awarded, deals: deals.length });
  }

  // 🗺 Seed the Roadmap page with the CRM deal-velocity backlog (Jon 2026-10-15:
  // "do roadmap doc in roadmap page"). Idempotent — dedupes by title.
  if (url.searchParams.get("seedroadmap") === "1") {
    const items: Array<{ title: string; detail: string; category: string }> = [
      { title: "Speed-to-Lead call bridge (auto-ring rep → bridge to seller)", detail: "On a new lead, ring the on-duty acquisitions rep's softphone → on answer auto-dial the seller + context SMS. Biggest acquisitions time-to-contact win; built on the Telnyx stack.", category: "Automation" },
      { title: "Auto-packet + auto-cascade the moment a deal is marked Signed", detail: "Stage change to Signed fires offer-packet generation + arms the buyer cascade (with a review-before-blast guard). Collapses signed→packet-out lag to seconds.", category: "Automation" },
      { title: "Missed-call → instant text-back", detail: "Any unanswered inbound seller call auto-sends a recovery SMS. Table-stakes; recovers leads that would evaporate.", category: "Automation" },
      { title: "AI inbound auto-responder + generative quick-replies (SMS/email)", detail: "Claude/Gemini sends a context-aware first reply on inbound seller texts (auto-ack for new sellers, draft-for-approval after) so sellers stay engaged in the first minutes.", category: "Automation" },
      { title: "Buyer-intelligence ranking upgrade to the cascade", detail: "Rank vetted buyers by ACTUAL recent matching purchases (acreage/county/price band/exit) so the most-likely-to-close buyer sees the deal first.", category: "Analytics" },
      { title: "AI call scoring / acquisitions coaching scorecard", detail: "Extend Gemini transcription to score each call (rapport, motivation, price anchoring, next-step, talk-ratio) and surface a coaching tile.", category: "Training" },
      { title: "Pipeline-velocity & stage-aging analytics", detail: "Time-in-stage, stuck-deal flags, stage→stage conversion from existing timestamps — see exactly where sellers stall.", category: "Analytics" },
      { title: "One-tap e-sign send for the purchase agreement", detail: "Generate the land purchase agreement from the deal and send for e-signature in one click, status flowing back onto the deal.", category: "Process" },
      { title: "Buyer engagement tracking (opens/clicks/claim/pass) on the deal", detail: "Show per deal which buyers opened the packet, clicked, claimed or passed — so dispo re-blasts or calls the warm buyers fast.", category: "Analytics" },
    ];
    const existing = await db.roadmapItem.findMany({ select: { title: true } });
    const have = new Set(existing.map((r) => r.title.toLowerCase()));
    let added = 0; let sort = 1000;
    for (const it of items) {
      if (have.has(it.title.toLowerCase())) continue;
      await db.roadmapItem.create({ data: { title: it.title, detail: it.detail, category: it.category, status: "todo", sortOrder: sort++ } });
      added++;
    }
    return NextResponse.json({ ok: true, added, total: items.length });
  }

  // 🔤 Rename Nick Fair → Nicholas Fair everywhere (Jon 2026-10-15). User + profile +
  // every assignedTo string on leads/tasks/deals, so nothing orphans. Idempotent.
  if (url.searchParams.get("renamenick") === "1") {
    const OLD = "Nick Fair", NEW = "Nicholas Fair";
    const user = await db.user.findFirst({ where: { name: OLD } });
    if (user) await db.user.update({ where: { id: user.id }, data: { name: NEW } });
    await db.teamProfile.updateMany({ where: { name: OLD }, data: { name: NEW } });
    const [o, t, d] = await Promise.all([
      db.crmOpportunity.updateMany({ where: { assignedTo: OLD }, data: { assignedTo: NEW } }),
      db.crmTask.updateMany({ where: { assignedTo: OLD }, data: { assignedTo: NEW } }),
      db.deal.updateMany({ where: { assignedTo: OLD }, data: { assignedTo: NEW } }),
    ]);
    return NextResponse.json({ ok: true, renamedUser: !!user, opps: o.count, tasks: t.count, deals: d.count });
  }
  // ✅ Accept ALL proposed AI Updates (?acceptall=1) → the nightly optimizer auto-builds
  // the safe ones (Jon 2026-10-15: "start all ai updates").
  if (url.searchParams.get("acceptall") === "1") {
    const r = await db.suggestion.updateMany({ where: { status: "proposed" }, data: { status: "accepted" } });
    return NextResponse.json({ ok: true, accepted: r.count });
  }

  // 📋 List ACCEPTED AI Updates for the nightly builder agent (?acceptedupdates=1).
  if (url.searchParams.get("acceptedupdates") === "1") {
    const rows = await db.suggestion.findMany({ where: { status: "accepted" }, select: { id: true, title: true, rationale: true, category: true, impact: true, effort: true }, orderBy: { createdAt: "asc" }, take: 40 }).catch(() => []);
    return NextResponse.json({ ok: true, count: rows.length, suggestions: rows });
  }
  // ✅ Set an AI Update's status (?suggestionset=1&id=..&status=done&note=..) — for the builder agent to mark built.
  if (url.searchParams.get("suggestionset") === "1") {
    const id = url.searchParams.get("id") ?? "";
    const status = url.searchParams.get("status") ?? "";
    const note = (url.searchParams.get("note") ?? "").slice(0, 400);
    if (!id || !["proposed", "accepted", "declined", "done"].includes(status)) return NextResponse.json({ ok: false, error: "bad id/status" });
    const s = await db.suggestion.findUnique({ where: { id } }).catch(() => null);
    if (!s) return NextResponse.json({ ok: false, error: "no suggestion" });
    await db.suggestion.update({ where: { id }, data: { status, ...(note ? { note } : {}) } });
    return NextResponse.json({ ok: true, id, status });
  }

  // 🔐 Add/update a shared software login (?addsoftware=1, POST JSON) — encrypts the
  // password at rest (AES via VAULT_KEY) so the welcome email can include shared
  // logins (Eric Cline, REI AI, …). Password rides in the POST body, never a URL.
  if (url.searchParams.get("addsoftware") === "1") {
    const { vaultConfigured, encryptSecret } = await import("@/lib/crypto");
    if (!vaultConfigured()) return NextResponse.json({ ok: false, error: "no VAULT_KEY — add logins via the /software page instead" });
    let b: { name?: string; category?: string; url?: string; loginEmail?: string; pw?: string; accessList?: string } = {};
    try { b = await request.json(); } catch { /* no body */ }
    const name = (b.name ?? "").trim();
    if (!name) return NextResponse.json({ ok: false, error: "no name" });
    const secret = b.pw ? encryptSecret(b.pw) : "";
    const data = { name, category: b.category ?? "Other", url: b.url ?? "", loginEmail: b.loginEmail ?? "", accessList: b.accessList ?? "", ...(secret ? { secret } : {}) };
    const existing = await db.software.findFirst({ where: { name } });
    if (existing) await db.software.update({ where: { id: existing.id }, data });
    else await db.software.create({ data });
    return NextResponse.json({ ok: true, name, hasSecret: !!secret });
  }

  // 🎫 Ticket status setter (?ticketset=1&id=..&status=..&note=..) — lets the
  // nightly ticket-fixer agent flip an approved ticket to in_progress/resolved and
  // leave a resolution note (e.g. the commit it shipped) after building the fix.
  // Bearer-gated like every agent op. Jon 2026-10-15: "build the approval trigger."
  if (url.searchParams.get("ticketset") === "1") {
    const id = url.searchParams.get("id") ?? "";
    const status = url.searchParams.get("status") ?? "";
    const note = (url.searchParams.get("note") ?? "").slice(0, 600);
    if (!id || !["approved", "in_progress", "resolved", "declined"].includes(status)) return NextResponse.json({ ok: false, error: "bad id/status" });
    const t = await db.ticket.findUnique({ where: { id } });
    if (!t) return NextResponse.json({ ok: false, error: "no ticket" });
    await db.ticket.update({ where: { id }, data: { status, ...(note ? { adminNote: note } : {}) } });
    return NextResponse.json({ ok: true, id, status });
  }

  // 📎 Signed-doc puller (?pdpull=1, daily cron): PandaDoc completed docs from
  // the last 7 days → signed PDF saved to the Shared Drive "Deal Files"
  // folder → 📎 file event on the matching OPPORTUNITY (metadata.oppId from
  // our drafts, else address-match on the doc name). Storage SOP: files live
  // on Drive, never in Vercel/Supabase.
  if (url.searchParams.get("pdpull") === "1") {
    const { pandadocConfigured, listCompletedDocs, getDocDetails, downloadDocPdf } = await import("@/lib/pandadoc");
    if (!pandadocConfigured()) return NextResponse.json({ ok: false, error: "no PANDADOC_API_KEY" });
    const { gdriveConfigured, ensureSubfolder, uploadToFolder, driveRootId } = await import("@/lib/gdrive");
    if (!gdriveConfigured()) return NextResponse.json({ ok: false, error: "no Drive" });
    const { logCrmEvent } = await import("@/lib/crm");
    const to = new Date().toISOString();
    const from = new Date(Date.now() - 7 * 86400_000).toISOString();
    const list = await listCompletedDocs(from, to);
    const docs = ((list.body as { results?: Array<{ id: string; name?: string; date_completed?: string }> }).results ?? []).slice(0, 15);
    // Jon's existing ACTIVE DEALS folder (one subfolder per deal) —
    // files land inside the matching deal's folder, created if missing.
    const DEALS_PARENT = "1pfZAlmeoaa3lkP7lboWHeHkppgFjc7Ub";
    const { listFolder } = await import("@/lib/gdrive");
    const dealFolders = await listFolder(DEALS_PARENT).catch(() => []);
    const folderFor = async (label: string) => {
      const token = (label.match(/\d{2,6}\s+[A-Za-z][A-Za-z0-9 .']{2,24}/)?.[0] ?? label).trim().toLowerCase();
      const hitNum = token.match(/\d{2,6}/)?.[0];
      const hit = dealFolders.find((f) => f.mimeType === "application/vnd.google-apps.folder" && hitNum && f.name.toLowerCase().includes(hitNum));
      if (hit) return hit.id;
      return ensureSubfolder(DEALS_PARENT, label.slice(0, 80));
    };
    const fallbackFolder = await ensureSubfolder(await driveRootId(), "Deal Files");
    const results: Array<Record<string, string>> = [];
    const deadline = Date.now() + 45_000;
    for (const doc of docs) {
      if (Date.now() > deadline) { results.push({ doc: doc.name ?? doc.id, status: "deferred (budget)" }); continue; }
      const already = await db.crmEvent.findFirst({ where: { kind: "file", meta: { path: ["pdId"], equals: doc.id } }, select: { id: true } }).catch(() => null);
      if (already) continue;
      // match the opportunity: our drafts carry metadata.oppId; others by address in the doc name
      const det = await getDocDetails(doc.id);
      const meta = ((det.body as { metadata?: Record<string, string> }).metadata ?? {});
      let opp = meta.oppId ? await db.crmOpportunity.findUnique({ where: { id: meta.oppId }, select: { id: true, contactId: true, title: true } }) : null;
      if (!opp && doc.name) {
        const m = doc.name.match(/(\d{2,6}\s+[A-Za-z][A-Za-z0-9 .']{2,30}?)(?:,|$| -)/);
        const needle = m?.[1]?.trim();
        if (needle) {
          opp = await db.crmOpportunity.findFirst({ where: { OR: [{ title: { contains: needle, mode: "insensitive" } }, { contact: { address: { contains: needle, mode: "insensitive" } } }] }, select: { id: true, contactId: true, title: true }, orderBy: { updatedAt: "desc" } });
        }
      }
      const pdf = await downloadDocPdf(doc.id);
      if (!pdf) { results.push({ doc: doc.name ?? doc.id, status: "download failed" }); continue; }
      const targetFolder = await folderFor(doc.name ?? opp?.title ?? "Unsorted").catch(() => fallbackFolder);
      const up = await uploadToFolder(targetFolder, `${(doc.name ?? doc.id).replace(/[\\/]/g, "-").slice(0, 120)}.pdf`, pdf, "application/pdf").catch(() => null);
      if (!up) { results.push({ doc: doc.name ?? doc.id, status: "drive upload failed" }); continue; }
      if (opp) {
        await logCrmEvent({ contactId: opp.contactId, oppId: opp.id, kind: "file", body: `📎 Signed doc saved to Drive: ${doc.name ?? doc.id} — ${up.link}`, meta: { pdId: doc.id, driveId: up.id, link: up.link }, actor: "pandadoc" });
        // 🖊 ring the Contracts Signed room (Jon 2026-10-08)
        try { const { postToSpace } = await import("@/lib/chat-spaces"); await postToSpace("contracts", `🖊 Document SIGNED via PandaDoc: ${doc.name ?? doc.id} → filed on ${opp.title.slice(0, 60)} · ${up.link}`); } catch { /* bell only */ }
        results.push({ doc: doc.name ?? doc.id, status: `attached → ${opp.title.slice(0, 40)}` });
      } else {
        const jon = await db.user.findFirst({ where: { active: true, name: { startsWith: "Jon", mode: "insensitive" } }, select: { name: true } });
        await db.crmTask.create({ data: { oppId: "", contactId: "", title: `📎 Signed doc saved but UNMATCHED — file it: ${(doc.name ?? doc.id).slice(0, 110)} → ${up.link}`, due: new Date().toISOString().slice(0, 10), assignedTo: jon?.name ?? "Jon Cruz", createdBy: "pandadoc" } }).catch(() => {});
        // remember we processed it so it doesn't loop daily
        await db.crmEvent.create({ data: { contactId: (await db.crmContact.findFirst({ select: { id: true } }))!.id, oppId: "", kind: "file", body: `📎 (unmatched) ${doc.name ?? doc.id} — ${up.link}`, meta: { pdId: doc.id, driveId: up.id, link: up.link, unmatched: true } as never, actor: "pandadoc" } }).catch(() => {});
        results.push({ doc: doc.name ?? doc.id, status: "saved, unmatched → task" });
      }
    }
    return NextResponse.json({ ok: true, scanned: docs.length, results });
  }

  // 📣 Team update poster (?teamupdate=1, POST body {text}): sends to the
  // War Room Updates Google Chat space (WARROOM_CHAT_WEBHOOK).
  if (url.searchParams.get("teamupdate") === "1") {
    const hook = process.env.WARROOM_CHAT_WEBHOOK;
    if (!hook) return NextResponse.json({ ok: false, error: "no WARROOM_CHAT_WEBHOOK" });
    let text = url.searchParams.get("t") ?? "";
    try { const b = await request.json(); if (b?.text) text = String(b.text); } catch { /* query fallback */ }
    if (!text) return NextResponse.json({ ok: false, error: "no text" });
    const r = await fetch(hook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: text.slice(0, 3800) }) }).catch(() => null);
    return NextResponse.json({ ok: !!r?.ok, status: r?.status ?? 0 });
  }

  // 🧾 Monthly P&L request (?pnlrequest=1, cron on the 1st): emails Viktoriia
  // + Enrico asking for last month's P&L.
  if (url.searchParams.get("pnlrequest") === "1") {
    const users = await db.user.findMany({ where: { active: true }, select: { name: true, email: true } });
    const emails = users.filter((u) => ["viktoriia", "enrico"].includes(u.name.trim().split(/\s+/)[0].toLowerCase())).map((u) => u.email).filter(Boolean);
    if (!emails.length) return NextResponse.json({ ok: false, error: "no recipient emails" });
    const prev = new Date(); prev.setUTCDate(0); // last day of previous month
    const label = prev.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    const { getChannelConfig, sendEmailTo } = await import("@/lib/notify");
    const cfg = await getChannelConfig();
    const ok = await sendEmailTo(emails, `📊 ${label} P&L time`, `<p>Hi team,</p><p>It's the 1st — please send Jon the <b>${label}</b> P&L and enter it on the War Room's <a href="${APP_URL}/expenses">Profit &amp; Loss page</a> when ready.</p><p>— the War Room (automated monthly reminder)</p>`, cfg);
    return NextResponse.json({ ok, sent: emails.length });
  }

  // 🤝 JV partner + iBuyer seed (?jvseed=1): national dispo channels Jon vetted
  // (2026-10-08) land in Vetted Buyers as jv_partner / ibuyer rows with the
  // full submission playbook in notes. Idempotent by name.
  if (url.searchParams.get("jvseed") === "1") {
    const SEED = [
      { name: "MaxDispo (Maximilian Dier)", type: "jv_partner", website: "https://maxdispo.com/#dispo", phone: "1-855-873-4776", buyBox: "ALL 50 STATES — cash, novation, sub-to, seller finance, LAND, multifamily", notes: "JV split 50/50 standard (VIP reduced) OR fee-on-top (we keep 100% of assignment, they add their fee). Interest within 48h, 'closing table in 3 days'. Submit: online form at maxdispo.com (financing type, deal type, structure, location). Phone 1 855 US DISPO. Run by 'The Wholesale Pirate' — hundreds of JV closes, $1M+ in fees. TOP priority for land JVs." },
      { name: "Novation JV Submission (40% net)", type: "jv_partner", website: "https://novationjvsubmission.com/", buyBox: "ANY location, ANY condition — motivated seller required; novation specialists", notes: "We get 40% of NET profit at close; extra expenses split 50/50 OR one side fronts and gets reimbursed at closing +100% return. Submit via Podio form: podio.com/webforms/28613423/2296179 — needs seller timeline, condition, asking price, situation/motivation. ⚠️ RULE: never mention 'novation' or a partner to the seller." },
      { name: "Ready To Assign", type: "jv_partner", website: "https://www.readytoassign.com/deals", phone: "424-213-6641", email: "readytoassignnow@gmail.com", buyBox: "SFH, multifamily, commercial — must be ≤95% of Zillow price, NO daisy chains (direct contract only)", notes: "Pasadena CA (251 S. Lake Ave #800). 2–7 days to market + find buyer. Submit on /deals form: our name/email/phone, address, bed/bath, sqft, title/escrow + access info, roof/water-heater/HVAC age, contract price, EMD, projected close date, photo links (Drive/Dropbox), signed PA copy." },
      { name: "Tony Mont JV", type: "jv_partner", website: "https://go.thetonymont.com/jv", buyBox: "Wholesale JV — property types/terms not published (ask on submit)", notes: "Submit form needs: contact + org, property address/beds/baths/sqft/year, acquisition price + asking + ARV, TWO comps, photos, inspection/closing dates, occupancy, HOA, original purchase agreement. Terms/split disclosed after submission — pin them down before sending a deal." },
      { name: "Opendoor (iBuyer)", type: "ibuyer", website: "https://www.opendoor.com/", buyBox: "HOUSES ONLY (no land) — instant cash offers in ~50 metros incl TX/TN/FL", notes: "Dispo play: request an instant offer with the property address on any HOUSE deal — free price floor + potential instant exit. Offer in minutes-days, flexible close. Not for vacant land." },
      { name: "Offerpad (iBuyer)", type: "ibuyer", website: "https://www.offerpad.com/", buyBox: "HOUSES ONLY — instant offers, ~25 metros, flexible close dates", notes: "Same play as Opendoor — always pull BOTH offers on house deals and keep the higher as the floor. 3-day close possible. Not for land." },
      { name: "Orchard (Move First)", type: "ibuyer", website: "https://orchard.com/services/move-first", buyBox: "HOUSES — buy-before-you-sell program, select metros (TX/CO/GA…)", notes: "Less a direct buyer, more a guaranteed-backup-offer + listing model. Useful on novations: their guaranteed offer can backstop a retail listing. Not for land." },
      { name: "Knock (Bridge Loan)", type: "ibuyer", website: "https://www.knock.com/markets", buyBox: "HOUSES — bridge 'Home Swap' lender, ~75 markets", notes: "NOT a direct buyer — lender enabling buy-before-sell. Keep on file for creative exits where OUR buyer needs bridge financing. Not for land." },
      { name: "Flyhomes (iBuyer/Brokerage)", type: "ibuyer", website: "https://flyhomes.com/", buyBox: "HOUSES — cash-offer brokerage + buy-before-sell, West-coast heavy", notes: "Cash-offer program via brokerage. Edge case channel for retail-grade house deals. Not for land." },
    ];
    let created = 0, existed = 0;
    for (const b of SEED) {
      const dup = await db.marketContact.findFirst({ where: { name: b.name } });
      if (dup) { existed++; continue; }
      await db.marketContact.create({ data: {
        name: b.name, type: b.type, category: "distressed", vetStage: "active", status: b.type === "jv_partner" ? "JV Partner" : "iBuyer",
        website: b.website, phone: (b as { phone?: string }).phone ?? "", email: (b as { email?: string }).email ?? "",
        buyBox: b.buyBox, notes: b.notes, market: "Nationwide",
      } });
      created++;
    }
    return NextResponse.json({ ok: true, created, existed });
  }

  // 💳 Full subscription audit (?subsaudit=1): every software/dues P&L line
  // from the last few months, grouped by label with the latest actuals.
  if (url.searchParams.get("subsaudit") === "1") {
    const months = [...new Set((await db.expenseLine.findMany({ select: { month: true }, orderBy: { month: "desc" }, take: 500 })).map((r) => r.month))].slice(0, 4);
    const rows = await db.expenseLine.findMany({ where: { month: { in: months }, category: { in: ["software", "dues", "controllable"] } }, orderBy: [{ month: "desc" }] });
    const byLabel: Record<string, { months: Record<string, number>; latest: number }> = {};
    for (const r of rows) {
      const k = r.label.trim();
      byLabel[k] = byLabel[k] ?? { months: {}, latest: 0 };
      byLabel[k].months[r.month] = r.actual;
      if (!byLabel[k].latest) byLabel[k].latest = r.actual;
    }
    return NextResponse.json({ ok: true, monthsCovered: months, subs: byLabel });
  }

  // 📝 PandaDoc event log (?pdlog=1): the last pandadoc timeline rows —
  // shows exactly why a draft button "did nothing".
  if (url.searchParams.get("pdlog") === "1") {
    const events = await db.crmEvent.findMany({ where: { actor: "pandadoc" }, orderBy: { at: "desc" }, take: 10, select: { body: true, at: true } });
    return NextResponse.json({ ok: true, count: events.length, events: events.map((e) => ({ at: e.at.toISOString(), body: e.body.slice(0, 220) })) });
  }

  // 💵 Subscription report (?subsreport=1): what the P&L says we pay the
  // providers we're cutting Nov 7 (Twilio + GHL/REI Reply).
  if (url.searchParams.get("subsreport") === "1") {
    const rows = await db.expenseLine.findMany({ orderBy: [{ month: "desc" }], take: 600 });
    const match = rows.filter((r) => /twilio|rei\s*reply|gohighlevel|go\s*high|ghl/i.test(`${r.label} ${r.note}`));
    return NextResponse.json({ ok: true, found: match.length, rows: match.map((r) => ({ month: r.month, label: r.label, actual: r.actual, projected: r.projected })) });
  }

  // 📍 Address backfill (?ghladdrfix=1): GHL-imported contacts came over with
  // no property address — pull address1/city/state/zip from GHL per contact
  // (time-budgeted; run repeatedly until remaining=0).
  // 🔧 Drive upload diagnostic (?drivetest=1): confirms CRM/ticket file uploads
  // can actually reach Google Drive (the only blob store). Reports config + a
  // real round-trip upload error if any.
  if (url.searchParams.get("drivetest") === "1") {
    const { gdriveConfigured, ensureSubfolder, uploadToFolder, dealsParent } = await import("@/lib/gdrive");
    if (!gdriveConfigured()) return NextResponse.json({ ok: false, configured: false, hint: "GOOGLE_SERVICE_ACCOUNT_JSON or GDRIVE_FOLDER_ID missing in Vercel env" });
    try {
      const parent = await dealsParent();
      const folderId = await ensureSubfolder(parent, "__drivetest");
      const up = await uploadToFolder(folderId, `test-${Date.now()}.txt`, new TextEncoder().encode("hello from drivetest"), "text/plain");
      return NextResponse.json({ ok: true, configured: true, dealsParent: parent, folderId, uploaded: up });
    } catch (e) { return NextResponse.json({ ok: false, configured: true, error: String(e).slice(0, 400) }); }
  }

  // 💬 Set the Google Chat webhook that new buyer lists post to (?setbuyerhook=1,
  // POST JSON {url}). Stored in a Resource (secret) — no redeploy needed.
  if (url.searchParams.get("setbuyerhook") === "1") {
    const { setBuyersChatWebhook, readBuyersChatWebhook } = await import("@/lib/buyers-chat");
    let b: { url?: string } = {};
    try { b = await request.json(); } catch { /* none */ }
    if (!b.url || !/^https:\/\/chat\.googleapis\.com\//.test(b.url)) return NextResponse.json({ ok: false, error: "pass a chat.googleapis.com webhook url in the POST body {url}" });
    await setBuyersChatWebhook(b.url);
    const saved = await readBuyersChatWebhook();
    return NextResponse.json({ ok: true, saved: saved ? saved.slice(0, 48) + "…" : "" });
  }

  // 👀 Set the Chat webhook that PandaDoc "agreement viewed" alerts post to
  // (?setpdhook=1, POST JSON {url}). Stored in a Resource (secret) — no redeploy.
  if (url.searchParams.get("setpdhook") === "1") {
    const { setPandaDocWebhook, readPandaDocWebhook } = await import("@/lib/pandadoc-chat");
    let b: { url?: string } = {};
    try { b = await request.json(); } catch { /* none */ }
    if (!b.url || !/^https:\/\/chat\.googleapis\.com\//.test(b.url)) return NextResponse.json({ ok: false, error: "pass a chat.googleapis.com webhook url in the POST body {url}" });
    await setPandaDocWebhook(b.url);
    const saved = await readPandaDocWebhook();
    return NextResponse.json({ ok: true, saved: saved ? saved.slice(0, 48) + "…" : "" });
  }

  // 🧪 Fire a sample "agreement viewed" card so Jon can confirm it lands in the
  // acquisitions space (?pdviewtest=1). Bypasses the first-view dedupe by using a
  // unique docId each run.
  if (url.searchParams.get("pdviewtest") === "1") {
    const { postPandaDocView } = await import("@/lib/pandadoc-chat");
    const ok = await postPandaDocView({ docId: `test-${Date.now()}`, docName: "Cash Agreement (CRPA) — TEST", viewer: "Mauro Castro", kindLabel: "cash" });
    return NextResponse.json({ ok, posted: ok, note: ok ? "test card sent to acquisitions chat" : "no webhook set — run ?setpdhook=1 first" });
  }

  // 📝 Export the overnight-sourced TO-VET buyers as a clean list for the girls
  // to call + capture a buy box (Jon 2026-10-17). These are vetStage "to_vet"
  // (NOT vetted — vetted = girls called + got the buy box), identified by their
  // BuyerHistory "create" actor. Builds a CSV → Drive + email + a feed for a page.
  if (url.searchParams.get("vetlist") === "1") {
    const ids = await db.buyerHistory.findMany({ where: { action: "create", actor: { in: ["buyer-miner", "buyer-research", "web-intake"] } }, select: { buyerId: true } }).catch(() => []);
    const idSet = [...new Set(ids.map((x) => x.buyerId))];
    const rows = idSet.length
      ? await db.marketContact.findMany({ where: { id: { in: idSet }, archivedAt: null }, orderBy: [{ region: "asc" }, { name: "asc" }] })
      : [];
    const esc = (s: string) => { const v = String(s ?? ""); return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; };
    const cols: Array<[string, (r: typeof rows[number]) => string]> = [
      ["Company / Name", (r) => r.company || r.name], ["Type", (r) => r.type], ["Markets", (r) => r.region || r.market],
      ["Phone", (r) => r.phone], ["Phone 2", (r) => r.phone2], ["Email", (r) => r.email], ["Website", (r) => r.website],
      ["Submit-a-deal / links", (r) => (r.links || "").replace(/\n/g, " | ")], ["Known buy box", (r) => r.buyBox],
      ["Source", (r) => r.status], ["Notes", (r) => (r.notes || "").replace(/\n/g, " ")], ["Vet status", (r) => r.vetStage],
    ];
    const csv = [cols.map((c) => c[0]).join(","), ...rows.map((r) => cols.map((c) => esc(c[1](r))).join(","))].join("\n") + "\n";
    const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
    const filename = `buyers-to-vet-${date}.csv`;
    let link = "";
    try {
      const { gdriveConfigured, ensureSubfolder, uploadToFolder, rootFolderId } = await import("@/lib/gdrive");
      if (gdriveConfigured() && rootFolderId()) {
        const folderId = await ensureSubfolder(rootFolderId(), "Buyers To Vet");
        link = (await uploadToFolder(folderId, filename, new TextEncoder().encode(csv), "text/csv", true)).link;
      }
    } catch { /* drive best-effort */ }
    const byState: Record<string, number> = {};
    for (const r of rows) { const st = (r.region || r.market || "?").split(/[,\s]+/)[0].toUpperCase() || "?"; byState[st] = (byState[st] ?? 0) + 1; }
    if (url.searchParams.get("commit") === "1" && rows.length) {
      try {
        const { sendEmailWithAttachment } = await import("@/lib/notify");
        const recipient = url.searchParams.get("to") || "info@freedom-offers.com";
        const html = `<div style="font-family:-apple-system,Arial,sans-serif;color:#1f2937"><h2 style="color:#0b1f3a">📞 ${rows.length} cash buyers to VET</h2><p>Overnight-sourced cash land buyers in TX/FL/CA/TN/OK. The team calls each, captures their buy box, then marks them <b>Vetted</b> on the Buyer Research page. CSV attached.${link ? ` Drive: <a href="${link}">open</a>.` : ""}</p><p style="font-size:12px;color:#94a3b8">Many deed-record LLCs have no phone yet — look up the registered agent on the state SOS. Scrub DNC before dialing.</p></div>`;
        await sendEmailWithAttachment([recipient], `📞 ${rows.length} cash buyers to vet — ${date}`, html, { filename, content: Buffer.from(csv).toString("base64") });
      } catch { /* email best-effort */ }
      // Native Google Sheet (opens in Excel/Sheets) + post the list to Chat.
      let sheetLink = "";
      try {
        const { gdriveConfigured, ensureSubfolder, uploadCsvAsSheet, rootFolderId } = await import("@/lib/gdrive");
        if (gdriveConfigured() && rootFolderId()) {
          const folderId = await ensureSubfolder(rootFolderId(), "Buyers To Vet");
          sheetLink = (await uploadCsvAsSheet(folderId, `Buyers to vet — ${date}`, csv)).link;
        }
      } catch { /* sheet best-effort */ }
      try {
        const { postBuyerListToChat } = await import("@/lib/buyers-chat");
        await postBuyerListToChat({ title: `Buyers to vet — ${date}`, count: rows.length, sheetLink: sheetLink || link, csvLink: link, byState, note: "Call each, capture their buy box, then mark Vetted in Buyer Research. Scrub DNC first." });
      } catch { /* chat best-effort */ }
      const existingFeed = await db.resource.findFirst({ where: { category: "__buyers_to_vet__" } }).catch(() => null);
      const feedDesc = JSON.stringify({ date, count: rows.length, link, sheetLink });
      if (existingFeed) await db.resource.update({ where: { id: existingFeed.id }, data: { description: feedDesc } }).catch(() => {});
      else await db.resource.create({ data: { title: "buyers-to-vet", category: "__buyers_to_vet__", url: "", description: feedDesc } }).catch(() => {});
    }
    return NextResponse.json({ ok: true, mode: url.searchParams.get("commit") === "1" ? "COMMITTED (emailed + Drive + Chat)" : "DRY RUN", toVetCount: rows.length, byFirstMarket: byState, driveLink: link });
  }

  // 🏗→📣 Nightly: researched developers (Unvetted Developers kanban) → DirectREI "unvetted buyers"
  // campaign for mass email/call/SMS (Jon 2026-10-29: "DirectREI = mass marketing, War Room = real
  // leads"). DRY RUN by default; ?commit=1 emails the DirectREI-formatted CSV + Drive backup + adds
  // to the campaign via API only when DIRECTREI_WRITE=1 (so it can't auto-fire outreach unarmed).
  if (url.searchParams.get("devdrop") === "1") {
    const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get("limit") ?? "2000") || 2000));
    const commit = url.searchParams.get("commit") === "1";
    if (!commit) {
      // DRY RUN — just report how many would go, no push / archive.
      const { collectUnvettedDevelopers } = await import("@/lib/directrei-dev-push");
      const { total, fresh, skippedDup, skippedNoContact } = await collectUnvettedDevelopers(limit);
      return NextResponse.json({ ok: true, mode: "DRY RUN", pushCount: fresh.length, scanned: total, skippedDup, skippedNoContact });
    }
    const { runDevPushAndClear } = await import("@/lib/directrei-dev-push");
    const devSettings = await getSettings().catch(() => null);
    const r = await runDevPushAndClear({ limit, recipient: devSettings?.alertEmailRecipients });
    return NextResponse.json({ ok: true, mode: "COMMITTED", ...r });
  }

  // 🏗📥 Nightly research AUTO-INGEST (Jon 2026-11-06: "nightly list + auto-ingest"). The weekday
  // "Daily Land Targets" research POSTs its researched developers here so they ACCUMULATE in the
  // Unvetted Developers kanban (deduped) instead of only living in a Chat post + a Drive xlsx. Every
  // market/area it names is marked 🎯 target on the market map. The nightly Chat call-list is
  // unchanged — this only lands the records. Research/draft only; never contacts anyone. Secret-gated,
  // capped (200 devs / 25 markets per call).
  //   POST ?devingest=1  body { developers:[{name,company,phone,email,phone2,email2,phone3,email3,city,state,market,buyBox,notes}], markets?:["Lee County FL","33948"], source?:"..." }
  if (url.searchParams.get("devingest") === "1") {
    let body: { developers?: unknown; markets?: unknown; source?: string } = {};
    try { body = await request.json(); } catch { /* no body */ }
    const devs = Array.isArray(body.developers) ? (body.developers as Record<string, unknown>[]).slice(0, 200) : [];
    const marketNames = Array.isArray(body.markets) ? (body.markets as unknown[]).map((m) => String(m ?? "").trim()).filter(Boolean).slice(0, 25) : [];
    const defSource = (typeof body.source === "string" && body.source.trim()) ? body.source.trim().slice(0, 80) : "Daily Land Targets research";
    if (!devs.length && !marketNames.length) return NextResponse.json({ ok: false, error: "no developers or markets in body" });

    // 1) Developers → Unvetted Developers kanban (DS: Developers), deduped by phone/email.
    const { upsertNetworkLead } = await import("@/lib/dispo-network-write");
    const s = (v: unknown) => (v == null ? "" : String(v)).trim();
    let created = 0, dupes = 0, skipped = 0;
    for (const d of devs) {
      const name = s(d.name) || s(d.company);
      if (!name) { skipped++; continue; }
      const res = await upsertNetworkLead({
        name, kind: "developer", actor: "nightly-research", source: defSource,
        company: s(d.company), phone: s(d.phone), phone2: s(d.phone2), phone3: s(d.phone3),
        email: s(d.email), email2: s(d.email2), email3: s(d.email3),
        city: s(d.city), market: s(d.market) || s(d.state), buyBox: s(d.buyBox), notes: s(d.notes),
      }).catch(() => null);
      if (!res) { skipped++; continue; }
      if (res.created) created++; else dupes++;
    }

    // 2) Markets it sourced in → 🎯 target areas on the map (deduped by name; free Nominatim geocode).
    //    OFF by default (Jon 2026-11-06: "for the research map we don't need to add these yet") —
    //    opt in with &mark=1 when he wants nightly research to paint the research map.
    let marked = 0; const markErrors: string[] = [];
    if (marketNames.length && url.searchParams.get("mark") === "1") {
      const { searchAreaBoundary } = await import("@/lib/geocode");
      const { saveTerritory, readTerritories } = await import("@/lib/map-territories");
      const existing = await readTerritories().catch(() => [] as Awaited<ReturnType<typeof readTerritories>>);
      for (const q of marketNames) {
        try {
          const area = await searchAreaBoundary(q);
          if (!area) { markErrors.push(`no boundary: ${q}`); continue; }
          const prior = existing.find((t) => t.name.toLowerCase() === area.name.toLowerCase());
          const tid = await saveTerritory({ id: prior?.id, name: area.name, status: "target", points: area.ring, by: "nightly-research" });
          if (tid) marked++;
        } catch { markErrors.push(`failed: ${q}`); }
      }
    }

    return NextResponse.json({ ok: true, received: devs.length, created, dupes, skipped, marketsMarked: marked, markErrors: markErrors.slice(0, 10), note: "Developers landed in Unvetted Developers kanban; markets marked 🎯 on the map. Chat call-list unchanged." });
  }

  // 🧹 Weekly DirectREI cleanup (Jon 2026-10-29) — stay under the 5,000 cap. Removes opted-out /
  // bad-contact / not-interested / bounced / guessed-email contacts. Qualified/interested/replied
  // are PROTECTED (never deleted) and sent to a manual-review list. DRY RUN by default; ?commit=1
  // backs up + deletes (deletes only when DIRECTREI_WRITE=1). ?max caps deletes/run (rate + 60s cap).
  if (url.searchParams.get("dreiclean") === "1") {
    const { directReiConfigured } = await import("@/lib/directrei");
    if (!directReiConfigured()) return NextResponse.json({ ok: false, error: "DIRECTREI_API_KEY not set" });
    const { scanDirectReiForCleanup } = await import("@/lib/directrei-cleanup");
    const scan = await scanDirectReiForCleanup();
    if ("error" in scan) return NextResponse.json({ ok: false, error: scan.error });
    const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
    const commit = url.searchParams.get("commit") === "1";
    const maxDel = Math.max(0, Math.min(120, Number(url.searchParams.get("max") ?? "80") || 80));
    let deleted = 0; const deleteErrors: string[] = [];
    if (commit && scan.toDelete.length) {
      const { directReiDeleteContact } = await import("@/lib/directrei");
      for (const c of scan.toDelete.slice(0, maxDel)) {
        const r = await directReiDeleteContact(c.id);
        if (r.ok) deleted++; else if (deleteErrors.length < 5) deleteErrors.push(r.error || `status ${r.status}`);
      }
      // audit row (no CSV — Jon 2026-10-29)
      await db.resource.create({ data: { title: "drei-cleanup-run", category: "__drei_cleanup_log__", url: "", description: JSON.stringify({ at: new Date().toISOString(), deleted, candidates: scan.toDelete.length, byReason: scan.byReason, review: scan.review.length }) } }).catch(() => {});
      try {
        const { postToSpace } = await import("@/lib/chat-spaces");
        await postToSpace("directrei", `🧹 *DirectREI cleanup — ${date}*\nRemoved ${deleted.toLocaleString()} dead contacts (opted-out / bad / not-interested / bounced / guessed email).${scan.review.length ? ` ${scan.review.length} qualified/replied held for manual review.` : ""}`);
      } catch { /* notify best-effort */ }
    }
    return NextResponse.json({
      ok: true, mode: commit ? "COMMITTED" : "DRY RUN (nothing deleted)",
      scanned: scan.scanned, toDeleteCount: scan.toDelete.length, byReason: scan.byReason,
      reviewCount: scan.review.length, review: scan.review.slice(0, 20),
      statusHistogram: scan.statusHistogram, deleted, remaining: Math.max(0, scan.toDelete.length - deleted), deleteErrors,
      note: commit ? undefined : "Dry run — add &commit=1 to delete (needs DIRECTREI_WRITE=1). Review the statusHistogram to confirm the rules match your real statuses.",
    });
  }

  // 🌙 Nightly FREE buyer growth — NO agent, NO tool approvals (Jon 2026-10-18:
  // "the dispo optimizer task isn't working"). The scheduled Claude task hangs on
  // a one-time permission prompt; this app cron does the reliable part by itself:
  // mine our own data for new buyers, then post ONLY tonight's new buyers to the
  // Chat space as a Sheet. Runs daily via vercel.json. (Web-research expansion
  // still lives in the optional dispo-optimizer task.)
  if (url.searchParams.get("buyernightly") === "1") {
    const todayPT = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
    // gather candidates from our own free data (same sources as ?minebuyers=1)
    type Cand = { name: string; company?: string; phone?: string; email?: string; notes?: string; source: string };
    const cands: Cand[] = [];
    const deals = await db.deal.findMany({ where: { buyerName: { not: "" } }, select: { buyerName: true, address: true } }).catch(() => []);
    for (const d of deals) cands.push({ name: d.buyerName, company: d.buyerName, notes: `Bought a deal from us${d.address ? ` (${d.address})` : ""}.`, source: "closed deal" });
    const parties = await db.crmParty.findMany({ where: { role: { contains: "buy", mode: "insensitive" } }, select: { name: true, phone: true, email: true, note: true } }).catch(() => []);
    for (const p of parties) if (p.name) cands.push({ name: p.name, phone: p.phone ?? "", email: p.email ?? "", notes: p.note ?? "", source: "deal party (buyer)" });
    try {
      const { directReiConfigured, directReiContacts } = await import("@/lib/directrei");
      if (directReiConfigured()) {
        const BUYER_T = /buyer|builder|developer|investor|flipper/i;
        for (let page = 0; page < 8; page++) {
          const r = await directReiContacts({ page: String(page), limit: "200" });
          const rrows = ((r.body as { rows?: Array<Record<string, unknown>> })?.rows) ?? [];
          for (const c of rrows) { if (BUYER_T.test(`${c.contact_type ?? ""} ${c.role ?? ""}`)) cands.push({ name: String(c.name ?? ""), company: String(c.name ?? ""), phone: String(c.phone ?? ""), email: String(c.email ?? ""), notes: "Direct REI buyer-side contact.", source: "Direct REI" }); }
          if (!(r.body as { has_more?: boolean })?.has_more || rrows.length === 0) break;
        }
      }
    } catch { /* drei best-effort */ }
    // 🏗 Land them in the UNVETTED DEVELOPERS kanban (DS: Developers, "🆕 New / to research"),
    // not Buyer Research (Jon 2026-10-27). upsertNetworkLead dedupes + never twins an open card,
    // so re-runs only ever create genuinely new cards — those are what we post to Chat.
    const { upsertNetworkLead } = await import("@/lib/dispo-network-write");
    const createdLeads: Array<{ name: string; phone: string; email: string }> = [];
    for (const c of cands) {
      if (!c.name.trim()) continue;
      const res = await upsertNetworkLead({ name: c.name, phone: c.phone, email: c.email, kind: "developer", market: c.company, notes: c.notes, source: c.source }).catch(() => null);
      if (res?.created) createdLeads.push({ name: res.name, phone: res.phone, email: res.email });
    }
    let posted = false;
    if (createdLeads.length > 0) {
      // 📣 Dispositions room ONLY — developer sourcing is a dispo task, not a KPI alert (Jon 2026-10-31).
      const { postToSpace } = await import("@/lib/chat-spaces");
      const lines = createdLeads.slice(0, 40).map((l) => `• ${l.name}${l.phone ? ` · ${l.phone}` : ""}${l.email ? ` · ${l.email}` : ""}`).join("\n");
      const more = createdLeads.length > 40 ? `\n…and ${createdLeads.length - 40} more` : "";
      posted = await postToSpace("dispositions", `🏗 *${createdLeads.length} new developers to research — ${todayPT}*\nAdded to the Unvetted Developers kanban (/dispo → Developers). Call each, capture their buy box, then move them to ✅ Vetted. Scrub DNC first.\n${lines}${more}`);
    }
    return NextResponse.json({ ok: true, candidates: cands.length, createdTonight: createdLeads.length, chatPosted: posted });
  }

  // ⛏️ Mine OUR OWN data for cash buyers → Vetted Buyers (Jon 2026-10-16 overnight:
  // grow the buyer list with ZERO DealMachine credits). Sources, all free: past
  // closed-deal buyers (Deal.buyerName), buyer parties on deals (CrmParty role
  // buyer), and Direct REI buyer-side contacts (their API, not DealMachine).
  // ?minebuyers=1 dry / &commit=1.
  if (url.searchParams.get("minebuyers") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { createBuyer } = await import("@/lib/buyers/write");
    type Cand = { name: string; company?: string; phone?: string; email?: string; notes?: string; source: string };
    const cands: Cand[] = [];
    // 1) past closed-deal buyers
    const deals = await db.deal.findMany({ where: { buyerName: { not: "" } }, select: { buyerName: true, address: true } }).catch(() => []);
    for (const d of deals) cands.push({ name: d.buyerName, company: d.buyerName, notes: `Bought a deal from us${d.address ? ` (${d.address})` : ""}.`, source: "closed deal" });
    // 2) buyer parties on deals
    const parties = await db.crmParty.findMany({ where: { role: { contains: "buy", mode: "insensitive" } }, select: { name: true, phone: true, email: true, note: true } }).catch(() => []);
    for (const p of parties) if (p.name) cands.push({ name: p.name, phone: p.phone ?? "", email: p.email ?? "", notes: p.note ?? "", source: "deal party (buyer)" });
    // 3) Direct REI buyer-side contacts (free — their API, NOT DealMachine)
    let dreiPulled = 0;
    try {
      const { directReiConfigured, directReiContacts } = await import("@/lib/directrei");
      if (directReiConfigured()) {
        const BUYER_T = /buyer|builder|developer|investor|flipper/i;
        for (let page = 0; page < 8; page++) {
          const r = await directReiContacts({ page: String(page), limit: "200" });
          const rows = ((r.body as { rows?: Array<Record<string, unknown>> })?.rows) ?? [];
          for (const c of rows) {
            const t = `${c.contact_type ?? ""} ${c.role ?? ""}`;
            if (!BUYER_T.test(t)) continue;
            dreiPulled++;
            cands.push({ name: String(c.name ?? ""), company: String(c.name ?? ""), phone: String(c.phone ?? ""), email: String(c.email ?? ""), notes: "Direct REI buyer-side contact.", source: "Direct REI" });
          }
          if (!(r.body as { has_more?: boolean })?.has_more || rows.length === 0) break;
        }
      }
    } catch { /* drei mine best-effort */ }
    let created = 0, dup = 0, skipped = 0;
    if (commit) {
      for (const c of cands) {
        if (!c.name.trim()) { skipped++; continue; }
        const res = await createBuyer({ name: c.name, company: c.company, phone: c.phone, email: c.email, notes: c.notes, status: "Mined — our data", source: c.source, vetStage: "to_vet" }, "buyer-miner", { isLand: true });
        if (res.created) created++; else if (res.dup) dup++; else skipped++;
      }
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", candidates: cands.length, fromClosedDeals: deals.length, fromDealParties: parties.length, fromDirectRei: dreiPulled, created, dup, skipped });
  }

  // 🏗 Ingest RESEARCHED mom&pop DEVELOPERS → the Unvetted Developers kanban (DS: Developers),
  // the single source for the DirectREI export + push (Jon 2026-10-30). POST JSON {developers:[...]}
  // with company + up to 3 phones/emails so the DirectREI export has them. Deduped by phone/email.
  if (url.searchParams.get("adddevs") === "1") {
    const { upsertNetworkLead } = await import("@/lib/dispo-network-write");
    let body: { developers?: unknown; buyers?: unknown } = {};
    try { body = await request.json(); } catch { /* none */ }
    const list = Array.isArray(body.developers) ? body.developers : Array.isArray(body.buyers) ? body.buyers : [];
    const rows = list as Array<Record<string, unknown>>;
    if (!rows.length) return NextResponse.json({ ok: false, error: "no developers in body" });
    const S = (v: unknown) => String(v ?? "").trim();
    let created = 0, dup = 0, skipped = 0; const byState: Record<string, number> = {};
    for (const d of rows) {
      const name = S(d.company) || S(d.name);
      const phoneIn = S(d.phone) || S(d.phone1);
      const emailIn = S(d.email) || S(d.email1);
      // ✅ Only accept FULLY-USABLE developers — must have a name AND a phone AND an email (Jon 2026-10-30).
      if (!name || !phoneIn || !emailIn) { skipped++; continue; }
      const states = Array.isArray(d.states) ? (d.states as string[]) : [];
      const market = S(d.market) || states.join(", ");
      const res = await upsertNetworkLead({
        name, kind: "developer",
        company: S(d.company), market, city: S(d.city),
        phone: S(d.phone) || S(d.phone1), phone2: S(d.phone2), phone3: S(d.phone3),
        email: S(d.email) || S(d.email1), email2: S(d.email2), email3: S(d.email3),
        buyBox: S(d.buys) || S(d.buyBox), notes: S(d.note) || S(d.notes),
        source: S(d.source) || "Free research — mom&pop developer",
      }).catch(() => null);
      if (res?.created) { created++; const st = (market.match(/\b[A-Z]{2}\b/) || [])[0] || "?"; byState[st] = (byState[st] ?? 0) + 1; }
      else if (res && !res.created) dup++; else skipped++;
    }
    return NextResponse.json({ ok: true, received: rows.length, created, dup, skipped, byState });
  }

  // 🏛️ Ingest RESEARCHED buyers (institutional / national / funds) → Vetted Buyers
  // (?addbuyers=1, POST JSON {buyers:[...]}). Free web research, no credits. Deduped.
  if (url.searchParams.get("addbuyers") === "1") {
    const { createBuyer } = await import("@/lib/buyers/write");
    let body: { buyers?: unknown } = {};
    try { body = await request.json(); } catch { /* none */ }
    const list = Array.isArray(body.buyers) ? (body.buyers as Array<Record<string, unknown>>) : [];
    if (!list.length) return NextResponse.json({ ok: false, error: "no buyers in body" });
    let created = 0, dup = 0, skipped = 0;
    for (const b of list) {
      const name = String(b.name ?? b.company ?? "").trim();
      if (!name) { skipped++; continue; }
      const states = Array.isArray(b.states) ? (b.states as string[]) : [];
      const links = [b.website, b.acqUrl, b.linkedin].map((x) => String(x ?? "").trim()).filter(Boolean).join("\n");
      const res = await createBuyer({
        name, company: String(b.company ?? b.name ?? ""), phone: String(b.phone ?? ""), email: String(b.email ?? ""),
        website: String(b.website ?? ""), links,
        companySize: String(b.companySize ?? ""), region: states.join(", "), market: states.join(", "),
        buyBox: String(b.buys ?? ""), type: String(b.type ?? "developer"),
        status: "Institutional (research)", vetStage: "to_vet",
        decisionMaker: String(b.acqUrl ?? "") ? "Submit-a-deal page" : "",
        notes: `${String(b.note ?? "")}${b.acqUrl ? `\nSubmit a deal: ${b.acqUrl}` : ""}${b.source ? `\nSource: ${b.source}` : ""}`.trim(),
        source: String(b.source ?? "research"),
      }, "buyer-research", { isLand: true, targetStates: states });
      if (res.created) created++; else if (res.dup) dup++; else skipped++;
    }
    return NextResponse.json({ ok: true, received: list.length, created, dup, skipped });
  }

  // 💰 Cash-buyer sheet drop (?buyerdrop=1, POST JSON {rows:[...],label?}) — the
  // daily DealMachine scheduled task POSTs sourced cash land buyers here; we
  // dedupe (all-time + market), build a Direct-REI-ready CSV, save it to Drive,
  // email it to the team, and store it for the /cash-buyers page. (The app can't
  // call the DealMachine MCP, so sourcing happens in the scheduled task.)
  if (url.searchParams.get("buyerdrop") === "1") {
    const { dedupeNewBuyers, buildBuyerCsv, storeBuyerFeed } = await import("@/lib/buyer-sheet");
    let body: { rows?: unknown; label?: string } = {};
    try { body = await request.json(); } catch { /* no body */ }
    const rows = Array.isArray(body.rows) ? (body.rows as import("@/lib/buyer-sheet").BuyerRow[]) : [];
    if (!rows.length) return NextResponse.json({ ok: false, error: "no rows in body" });
    const { fresh, skippedDup, skippedMarket } = await dedupeNewBuyers(rows);
    const date = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
    const byState: Record<string, number> = {};
    for (const r of fresh) { const s = (r.state || r.mailingState || "?").toUpperCase(); byState[s] = (byState[s] ?? 0) + 1; }
    if (!fresh.length) {
      return NextResponse.json({ ok: true, received: rows.length, fresh: 0, skippedDup, skippedMarket, note: "no NEW buyers today" });
    }
    // 🎯 ONE location (Jon 2026-10-20): sourced buyers land in Buyer Research as
    // to-vet records so the team vets them in-app — not in a separate Cash Buyers
    // page or a Google Sheet. Tagged by source + market.
    const { createBuyer } = await import("@/lib/buyers/write");
    let addedToPool = 0;
    for (const r of fresh) {
      const st = (r.state || r.mailingState || "").toUpperCase();
      const res = await createBuyer({
        name: `${r.firstName || ""} ${r.lastName || ""}`.trim() || (r.company || ""),
        company: r.company || "", phone: r.phone || "", phone2: r.phone2 || "", email: r.email || "",
        category: "land", type: "developer", region: st, market: st,
        notes: [r.propertyAddress ? `Owns/bought: ${r.propertyAddress}` : "", r.lastSaleDate ? `Last sale ${r.lastSaleDate}` : "", r.notes || ""].filter(Boolean).join(" · "),
        vetStage: "to_vet", source: "Cash buyer sourcing (DealMachine)",
      }, "buyer-miner", { isLand: true, targetStates: st ? [st] : undefined }).catch(() => ({ created: false } as { created: boolean }));
      if (res.created) addedToPool++;
    }
    const csv = buildBuyerCsv(fresh);
    const filename = `cash-buyers-${date}.csv`;
    // save to Drive (Cash Buyers folder, link-readable)
    let link = "";
    try {
      const { gdriveConfigured, ensureSubfolder, uploadToFolder, rootFolderId } = await import("@/lib/gdrive");
      if (gdriveConfigured() && rootFolderId()) {
        const folderId = await ensureSubfolder(rootFolderId(), "Cash Buyers");
        const up = await uploadToFolder(folderId, filename, new TextEncoder().encode(csv), "text/csv", true);
        link = up.link;
      }
    } catch { /* drive best-effort */ }
    // email the sheet (CSV attached) to the team inbox
    const summary = Object.entries(byState).map(([s, n]) => `${s}: ${n}`).join(" · ");
    const html = `<div style="font-family:-apple-system,Arial,sans-serif;color:#1f2937">
      <h2 style="color:#0b1f3a;margin:0 0 6px">💰 ${fresh.length} new cash land buyers — ${date}</h2>
      <p style="margin:0 0 10px;font-size:14px">Fresh buyers to load into the Direct REI dialer / SMS / email. ${summary ? `By market: <b>${summary}</b>.` : ""}</p>
      <p style="font-size:13px;color:#475569">The CSV is attached and ready to import.${link ? ` Also on Drive: <a href="${link}">open</a>.` : ""} Dedupe skipped ${skippedDup} already-sourced${skippedMarket ? ` and ${skippedMarket} outside our markets` : ""}.</p>
      <p style="font-size:12px;color:#94a3b8">Vacant-land owners who recently bought cash/arms-length in TX/FL/CA/TN/OK (DealMachine). Scrub against DNC before dialing.</p>
    </div>`;
    try {
      const { sendEmailWithAttachment } = await import("@/lib/notify");
      const recipient = url.searchParams.get("to") || "info@freedom-offers.com";
      await sendEmailWithAttachment([recipient], `💰 ${fresh.length} new cash land buyers — ${date}`, html, { filename, content: Buffer.from(csv).toString("base64") });
    } catch { /* email best-effort */ }
    // Point the team to the ONE hub — Buyer Research — not a Google Sheet
    // (Jon 2026-10-20: retire the sheet; vet in-app). The CSV stays on Drive +
    // email only as a dialer-load convenience.
    try {
      const { postBuyerListToChat } = await import("@/lib/buyers-chat");
      await postBuyerListToChat({ title: `New buyers to vet — ${date}`, count: addedToPool || fresh.length, sheetLink: `${APP_URL}/vetting`, csvLink: link, byState, note: "Added to Buyer Research — call each, capture their buy box, then mark Vetted. Scrub DNC first." });
    } catch { /* chat best-effort */ }
    await storeBuyerFeed({ date, count: fresh.length, link, byState, rows: fresh });
    return NextResponse.json({ ok: true, received: rows.length, fresh: fresh.length, addedToBuyerResearch: addedToPool, skippedDup, skippedMarket, byState, driveLink: link });
  }

  // 🔎 Direct REI contact field probe (?dreicontactprobe=1): dumps a sample
  // contact's keys so we know the real address field names.
  if (url.searchParams.get("dreicontactprobe") === "1") {
    const { directReiContacts, directReiConfigured } = await import("@/lib/directrei");
    const { dreiAddress } = await import("@/lib/directrei-sync");
    if (!directReiConfigured()) return NextResponse.json({ ok: false, configured: false });
    const r = await directReiContacts({ limit: "8" });
    const rows = ((r.body as { rows?: Array<Record<string, unknown>> })?.rows) ?? [];
    return NextResponse.json({ ok: true, status: r.status, count: rows.length, keys: rows[0] ? Object.keys(rows[0]) : [], samples: rows.slice(0, 4).map((c) => ({ name: c.name, resolved: dreiAddress(c as never), raw: { mailing_street: c.mailing_street, mailing_city: c.mailing_city, mailing_state: c.mailing_state, mailing_zip: c.mailing_zip } })) });
  }

  // 🏠→🎯 Route existing blank/War-Room leads to their rep's pipeline (Jon
  // 2026-10-16). Each lead → the pipeline named for its assignee, else Michelle's.
  // ?warroomroute=1 dry / &commit=1.
  if (url.searchParams.get("warroomroute") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { readPipelines } = await import("@/lib/crm");
    const pls = await readPipelines();
    const michellePipe = pls.find((p) => /michelle/i.test(p.name));
    const blanks = await db.crmOpportunity.findMany({ where: { archivedAt: null, pipeline: { in: ["", "War Room"] } }, select: { id: true, assignedTo: true, pipeline: true, title: true, stage: true } });
    const plan: Array<{ id: string; who: string; to: string; stage: string }> = [];
    for (const o of blanks) {
      const first = (o.assignedTo || "").trim().split(/\s+/)[0]?.toLowerCase();
      const repPipe = first ? pls.find((p) => p.name.toLowerCase().includes(first)) : undefined;
      const target = repPipe ?? michellePipe;
      if (!target) continue;
      const stage = target.stages.some((s) => s.key === o.stage) ? o.stage : (target.stages[0]?.key ?? "new");
      plan.push({ id: o.id, who: o.assignedTo || "(unassigned)", to: target.name, stage });
    }
    if (commit) for (const p of plan) await db.crmOpportunity.update({ where: { id: p.id }, data: { pipeline: p.to, stage: p.stage } });
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", candidates: blanks.length, willMove: plan.length, sample: plan.slice(0, 25) });
  }

  if (url.searchParams.get("ghladdrfix") === "1") {
    const { ghlGet } = await import("@/lib/reireply");
    const deadline = Date.now() + 45_000;
    const todo = await db.crmContact.findMany({ where: { address: "", ghlId: { not: "" } }, select: { id: true, ghlId: true }, take: 400 });
    let updated = 0, empty = 0, failed = 0;
    for (let i = 0; i < todo.length && Date.now() < deadline; i += 8) {
      const batch = todo.slice(i, i + 8);
      const results = await Promise.all(batch.map(async (c) => {
        const r = await ghlGet(`/contacts/${c.ghlId}`).catch(() => null);
        const ct = (r?.body as { contact?: { address1?: string; city?: string; state?: string; postalCode?: string } } | null)?.contact;
        if (!ct) return { id: c.id, addr: null };
        const addr = [ct.address1, ct.city, ct.state, ct.postalCode].filter(Boolean).join(", ").slice(0, 250);
        return { id: c.id, addr };
      }));
      const markFailed = url.searchParams.get("markfailed") === "1";
      for (const r of results) {
        if (r.addr === null) { failed++; if (markFailed) await db.crmContact.update({ where: { id: r.id }, data: { address: "—" } }).catch(() => {}); continue; }
        if (!r.addr) { empty++; await db.crmContact.update({ where: { id: r.id }, data: { address: "—" } }).catch(() => {}); continue; }
        await db.crmContact.update({ where: { id: r.id }, data: { address: r.addr } }).catch(() => {});
        // mirror onto the lead's title when the title is just the person's name
        const opp = await db.crmOpportunity.findFirst({ where: { contactId: r.id, archivedAt: null }, include: { contact: { select: { name: true } } } });
        if (opp && opp.title.trim().toLowerCase() === opp.contact.name.trim().toLowerCase()) {
          await db.crmOpportunity.update({ where: { id: opp.id }, data: { title: r.addr } }).catch(() => {});
        }
        updated++;
      }
    }
    const remaining = await db.crmContact.count({ where: { address: "", ghlId: { not: "" } } });
    return NextResponse.json({ ok: true, updated, noAddressInGhl: empty, failed, remaining, hint: remaining > 0 ? "run again" : "done — '—' marks contacts with no address in GHL" });
  }

  // 📊 Owner distribution report (?ownerreport=1): who owns what, per pipeline
  // (for diagnosing 'everything shows Nick').
  if (url.searchParams.get("ownerreport") === "1") {
    const rows = await db.crmOpportunity.groupBy({ by: ["pipeline", "assignedTo"], where: { archivedAt: null }, _count: { _all: true } });
    const out: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      const pl = r.pipeline || "War Room";
      out[pl] = out[pl] ?? {};
      out[pl][r.assignedTo || "(unassigned)"] = r._count._all;
    }
    return NextResponse.json({ ok: true, byPipeline: out });
  }

  // 🚫 DNC sweep (?dncsweep=1 — one-time + safety net): scans existing inbound
  // texts for STOP/hostile language and DNCs those contacts retroactively.
  if (url.searchParams.get("dncsweep") === "1") {
    const { DNC_REGEX, dncContact, resolveDncPipeline } = await import("@/lib/crm-dnc");
    const dncName = await resolveDncPipeline(); // route to the EXISTING DNC pipeline, don't recreate
    const inbound = await db.crmEvent.findMany({ where: { kind: "sms", body: { startsWith: "⬅" } }, orderBy: { at: "desc" }, take: 2000, select: { contactId: true, body: true } });
    const hit = new Map<string, string>();
    for (const e of inbound) if (!hit.has(e.contactId) && DNC_REGEX.test(e.body)) hit.set(e.contactId, e.body.slice(0, 80));
    // Also scan rep-written NOTES for an explicit DNC/STOP instruction (Jon 2026-11-05: "check
    // Nick & Kyle's notes — if it says DNC or stop, move it"). Tighter pattern than the inbound
    // reply regex so "don't stop following up" style notes don't false-trigger.
    const NOTE_DNC = /\bdnc\b|\bdo not (call|text|contact|reach)\b|\bstop (calling|texting|contacting|all)\b|\bopt(ed)? ?out\b|\bremove (from|me)\b/i;
    const notes = await db.crmEvent.findMany({ where: { kind: "note" }, orderBy: { at: "desc" }, take: 3000, select: { contactId: true, body: true } });
    for (const e of notes) if (!hit.has(e.contactId) && NOTE_DNC.test(e.body)) hit.set(e.contactId, `note: ${e.body.slice(0, 60)}`);
    let moved = 0, reparked = 0;
    for (const [cid, why] of hit) {
      const c = await db.crmContact.findUnique({ where: { id: cid }, select: { tags: true } });
      const tagged = c && /\bdnc\b/i.test(c.tags);
      // not tagged → full DNC. Tagged but opps drifted back to a live pipeline
      // (e.g. a re-sync) → re-park them in the DNC pipeline.
      if (!tagged) { await dncContact(cid, `historical sweep — "${why}"`); moved++; continue; }
      const drifted = await db.crmOpportunity.findMany({ where: { contactId: cid, archivedAt: null, pipeline: { not: dncName } }, select: { id: true } });
      if (drifted.length) { for (const o of drifted) await db.crmOpportunity.update({ where: { id: o.id }, data: { pipeline: dncName, stage: "dnc" } }); reparked++; }
    }
    return NextResponse.json({ ok: true, matched: hit.size, newlyDnced: moved, reparked });
  }

  // 🏷 Direct REI name cleanup (?dreirename=1 — Jon 2026-10-13): strip the ugly
  // "— Direct REI seller REPLIED" suffix from opp titles the old automation set.
  // Source already lives in the contact.source field; "seller replied" becomes a
  // note. Leaves a clean name the rep can replace with the property address.
  if (url.searchParams.get("dreirename") === "1") {
    const { logCrmEvent } = await import("@/lib/crm");
    const bad = await db.crmOpportunity.findMany({ where: { title: { contains: "Direct REI seller REPLIED" } }, select: { id: true, title: true, contactId: true } });
    let renamed = 0;
    for (const o of bad) {
      const cleanName = o.title.replace(/\s*—\s*Direct REI seller REPLIED\s*$/i, "").trim() || "New Direct REI seller";
      await db.crmOpportunity.update({ where: { id: o.id }, data: { title: cleanName } });
      await db.crmContact.update({ where: { id: o.contactId }, data: { source: "Direct REI" } }).catch(() => {});
      await logCrmEvent({ contactId: o.contactId, oppId: o.id, kind: "note", body: "Seller replied — source: Direct REI.", actor: "automation" }).catch(() => {});
      renamed++;
    }
    return NextResponse.json({ ok: true, renamed });
  }

  // 🎙 Recording diagnostic (?recdiag=1, 2026-10-13): did recent calls record?
  if (url.searchParams.get("recdiag") === "1") {
    const recs = await db.crmEvent.findMany({ where: { body: { startsWith: "🎙" } }, orderBy: { at: "desc" }, take: 10, select: { at: true, body: true, actor: true, contactId: true, meta: true } });
    const { gdriveConfigured } = await import("@/lib/gdrive");
    const evRow = await db.resource.findFirst({ where: { category: "__telnyx_events__" } });
    let telnyx: unknown[] = [];
    try { telnyx = evRow?.description ? (JSON.parse(evRow.description) as unknown[]).slice(0, 12) : []; } catch { /* none */ }
    return NextResponse.json({ ok: true, gdrive: gdriveConfigured(), gemini: !!process.env.GEMINI_API_KEY,
      recentRecordings: recs.map((r) => ({ at: r.at, actor: r.actor, body: r.body.slice(0, 70), hasLink: !!(r.meta as { link?: string } | null)?.link, hasTranscript: !!(r.meta as { transcript?: string } | null)?.transcript })),
      telnyxEvents: telnyx });
  }

  // 🔥 Direct REI → Michelle hot-lead pull (?dreipull=1, Jon 2026-11-05): poll Direct REI for
  // sellers who REPLIED / are QUALIFIED (stated a price) and auto-create them as HOT leads in
  // Michelle's War Room pipeline with the notes — so she never has to move them by hand.
  // Gated by DIRECTREI_LEADS=on (same flag as the webhook). Defensive field parsing because
  // the /contacts response shape varies.
  if (url.searchParams.get("dreipull") === "1") {
    const { pullDreiQualifiedLeads, dreiLeadsOn } = await import("@/lib/directrei-leads");
    if (!(await dreiLeadsOn())) return NextResponse.json({ ok: true, disabled: "enable DirectREI auto-leads in Settings (or set DIRECTREI_LEADS=on)" });
    return NextResponse.json({ ok: true, ...(await pullDreiQualifiedLeads()) });
  }

  // 👻 Ghost sweep (?ghostsweep=1, Jon 2026-11-05): a lead we've called 6+ times over 7+ days
  // with ZERO reply has almost certainly ghosted us — auto-move it to a Ghosted/Dead stage so
  // nobody has to remember to. Forward-only; skips anyone who ever replied or is already parked.
  if (url.searchParams.get("ghostsweep") === "1") {
    const ATTEMPTS = 6, DAYS = 7, CAP = 200;
    const since = new Date(Date.now() - 25 * 86_400_000);
    const calls = await db.crmEvent.findMany({ where: { kind: "call", at: { gte: since } }, select: { contactId: true, body: true, at: true }, orderBy: { at: "asc" }, take: 9000 });
    const attempts = new Map<string, { n: number; first: Date }>();
    for (const e of calls) {
      if (!/^Browser call|^Click-to-call|^Dialer|no answer|voicemail/i.test(e.body)) continue; // real outbound attempts only
      const a = attempts.get(e.contactId) ?? { n: 0, first: e.at };
      a.n++; if (e.at < a.first) a.first = e.at; attempts.set(e.contactId, a);
    }
    const { readPipelines, logCrmEvent } = await import("@/lib/crm");
    const pls = await readPipelines();
    const PARKED = ["nurture", "dead", "signed", "dnc", "ghosted", "hostile", "closed", "won"];
    let ghosted = 0;
    for (const [cid, a] of attempts) {
      if (ghosted >= CAP) break;
      if (a.n < ATTEMPTS || Date.now() - a.first.getTime() < DAYS * 86_400_000) continue;
      const replied = await db.crmEvent.findFirst({ where: { contactId: cid, OR: [{ actor: "inbound-sms" }, { body: { startsWith: "⬅" } }] }, select: { id: true } }).catch(() => null);
      if (replied) continue; // they engaged at some point — not a ghost
      const opps = await db.crmOpportunity.findMany({ where: { contactId: cid, archivedAt: null, stage: { notIn: PARKED } }, select: { id: true, pipeline: true, stage: true } }).catch(() => []);
      let did = false;
      for (const o of opps) {
        const pl = pls.find((x) => x.name === (o.pipeline || "War Room")) ?? pls[0];
        const t = pl?.stages.find((s) => /ghost/i.test(`${s.key} ${s.label}`))
          ?? pl?.stages.find((s) => /\bdead\b|lost|abandon|not.?motiv/i.test(`${s.key} ${s.label}`))
          ?? pl?.stages.find((s) => /nurtur/i.test(`${s.key} ${s.label}`));
        if (t && t.key !== o.stage) {
          await db.crmOpportunity.update({ where: { id: o.id }, data: { stage: t.key } }).catch(() => {});
          await logCrmEvent({ contactId: cid, oppId: o.id, kind: "system", body: `👻 Auto-ghosted — ${a.n} call attempts over ${Math.round((Date.now() - a.first.getTime()) / 86_400_000)} days, no reply. Moved to ${t.label}.`, actor: "ghost-sweep" }).catch(() => {});
          did = true;
        }
      }
      if (did) ghosted++;
    }
    return NextResponse.json({ ok: true, candidates: attempts.size, ghosted });
  }

  // ☎️ Twilio→Telnyx porting check (?portcheck=1 — Jon 2026-10-14): read-only
  // portability check on the local Twilio numbers (toll-free 877 ports via a
  // separate RespOrg flow). Tells us which can move + any carrier issues.
  if (url.searchParams.get("portcheck") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, reason: "no TELNYX_API_KEY" });
    const nums = ["+19188183060", "+16292901781", "+19283251723", "+19048677659", "+12107918406", "+16193295883", "+15617097654"];
    try {
      const r = await fetch("https://api.telnyx.com/v2/portability_checks", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ phone_numbers: nums }) });
      const j = (await r.json()) as { data?: Array<Record<string, unknown>>; errors?: unknown };
      const summary = (j.data ?? []).map((x) => ({ number: x.phone_number, portable: x.portable, fast: x.fast_portable, carrier: x.old_service_provider_ocn, sms: x.messaging_capable }));
      return NextResponse.json({ ok: r.ok, status: r.status, summary, errors: j.errors });
    } catch (e) { return NextResponse.json({ ok: false, error: String(e).slice(0, 150) }); }
  }

  // 🔎 Probe GHL call-message shape to find where the recording URL lives
  if (url.searchParams.get("ghlcallprobe") === "1") {
    const { probeCallShape } = await import("@/lib/reireply");
    return NextResponse.json({ ok: true, probe: await probeCallShape() });
  }

  // 🔎 Dump a specific lead's GHL call messages RAW (?ghlrecprobe=1&phone=…) to
  // find where a real recording's URL lives (attachments / recordingUrl / etc.)
  if (url.searchParams.get("ghlrecprobe") === "1") {
    const { searchConversations, getMessages } = await import("@/lib/reireply");
    const loc = process.env.REIREPLY_LOCATION_ID ?? "";
    const key = process.env.REIREPLY_API_KEY ?? "";
    const phone = (url.searchParams.get("phone") || "4153509115").replace(/\D/g, "").slice(-10);
    const wr = await db.crmContact.findFirst({ where: { phone: { contains: phone } }, select: { ghlId: true, name: true } });
    if (!wr?.ghlId) return NextResponse.json({ ok: false, reason: "no War Room contact / ghlId for that phone", name: wr?.name });
    const conv = await searchConversations({ contactId: wr.ghlId, limit: "5" });
    const convs = ((conv.body as { conversations?: Array<{ id: string }> }).conversations) ?? [];
    const callMsgs: unknown[] = [];
    let convId = "";
    for (const c of convs) {
      const m = await getMessages(c.id);
      const mb = m.body as { messages?: { messages?: unknown[] } | unknown[] };
      const list: unknown[] = Array.isArray(mb?.messages) ? (mb.messages as unknown[]) : ((mb?.messages as { messages?: unknown[] })?.messages ?? []);
      for (const msg of list) { const x = msg as Record<string, unknown>; if (/call/i.test(String(x.messageType ?? ""))) { callMsgs.push(x); if (!convId) convId = c.id; } }
    }
    // target the LONGEST recorded call (most likely to actually have a recording)
    const recorded = callMsgs.slice().sort((a, b) => Number(((b as Record<string, unknown>).meta as { call?: { duration?: number } })?.call?.duration ?? 0) - Number(((a as Record<string, unknown>).meta as { call?: { duration?: number } })?.call?.duration ?? 0))[0];
    const B = "https://services.leadconnectorhq.com";
    const recTries: unknown[] = [];
    if (recorded) {
      const mid = String((recorded as Record<string, unknown>).id ?? "");
      const paths = [
        { tag: "msg/rec v2021-04-15", u: `${B}/conversations/messages/${mid}/recording`, ver: "2021-04-15" },
        { tag: "loc/msg/rec", u: `${B}/conversations/locations/${loc}/messages/${mid}/recording`, ver: "2021-07-28" },
        { tag: "loc/msg/transcription", u: `${B}/conversations/locations/${loc}/messages/${mid}/transcription`, ver: "2021-07-28" },
        { tag: "msg-detail-0415", u: `${B}/conversations/messages/${mid}`, ver: "2021-04-15" },
      ];
      for (const pth of paths) {
        try {
          const r = await fetch(pth.u, { headers: { Authorization: `Bearer ${key}`, Version: pth.ver, Accept: "audio/x-wav, application/json, */*" }, redirect: "manual", cache: "no-store" });
          const ct = r.headers.get("content-type") ?? "";
          recTries.push({ tag: pth.tag, status: r.status, contentType: ct, length: r.headers.get("content-length"), location: r.headers.get("location"), preview: /audio|octet/i.test(ct) ? "(binary audio ✓)" : (await r.text()).slice(0, 250) });
        } catch (e) { recTries.push({ tag: pth.tag, error: String(e).slice(0, 100) }); }
      }
    }
    return NextResponse.json({ ok: true, contact: wr.name, ghlId: wr.ghlId.slice(0, 6) + "…", convCount: convs.length, callMsgCount: callMsgs.length, longestCallSecs: Number((recorded as Record<string, unknown> | undefined ? ((recorded as Record<string, unknown>).meta as { call?: { duration?: number } })?.call?.duration : 0) ?? 0), recordingEndpointTries: recTries });
  }

  // 📞 New-lead follow-up nudge (?newleadnudge=1 — Jon 2026-10-13: "call new
  // leads every few hours until we reach them, not overkill"). Run ~3x/weekday
  // in business hours. For each still-NEW acq lead from the last 3 days that has
  // NO open call task, drop ONE "follow up" task for its owner. Because only one
  // open task exists at a time, completing it (making the call) lets the next
  // run create the next nudge — a natural every-few-hours cadence that stops
  // once reached (stage moves off NEW) or after 3 days (goes to nurture).
  if (url.searchParams.get("newleadnudge") === "1") {
    const { readPipelines } = await import("@/lib/crm");
    const acqPipes = (await readPipelines()).filter((p) => /aq:|aqm|jraq/i.test(p.name)).map((p) => p.name);
    const since = new Date(Date.now() - 3 * 86400000);
    const fresh = await db.crmOpportunity.findMany({ where: { pipeline: { in: acqPipes }, stage: "new", createdAt: { gte: since }, archivedAt: null }, select: { id: true, contactId: true, assignedTo: true, createdAt: true, contact: { select: { name: true, tags: true } } } });
    let nudged = 0;
    for (const o of fresh) {
      if (/\bdnc\b/i.test(o.contact?.tags ?? "")) continue; // never nudge a DNC'd lead
      const openCall = await db.crmTask.findFirst({ where: { oppId: o.id, doneAt: null, title: { startsWith: "📞" } }, select: { id: true } });
      if (openCall) continue; // one open call task at a time — don't pile up
      const dayN = Math.floor((Date.now() - o.createdAt.getTime()) / 86400000) + 1;
      const todayPT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(new Date());
      await db.crmTask.create({ data: { oppId: o.id, contactId: o.contactId, title: `📞 Follow up — still reaching ${(o.contact?.name ?? "lead").split(" ")[0]} (day ${dayN})`, due: todayPT, assignedTo: o.assignedTo, createdBy: "newlead-nudge" } });
      nudged++;
    }
    return NextResponse.json({ ok: true, freshLeads: fresh.length, nudged });
  }

  // 🎙 Sync HISTORICAL GHL (REI Reply) call recordings into the War Room
  // (?ghlrecsync=1, 2026-10-13). Bounded + idempotent (dedupe by GHL message id
  // in __ghl_rec_synced__). Each recording → Drive + a 🎙 event + AI summary on
  // the matching War Room lead. &cap=N (default 3), &notx=1 skips transcription
  // (faster, allows a bigger cap). Run repeatedly to work through the backlog.
  if (url.searchParams.get("ghlrecsync") === "1") {
    const { reiReplyConfigured, searchConversations, getMessages, getMessageRecording } = await import("@/lib/reireply");
    const { gdriveConfigured, listFolder, ensureSubfolder, uploadToFolder } = await import("@/lib/gdrive");
    const { logCrmEvent } = await import("@/lib/crm");
    if (!reiReplyConfigured()) return NextResponse.json({ ok: false, reason: "REI Reply not configured" });
    const notx = url.searchParams.get("notx") === "1";
    const cap = Math.max(1, Math.min(notx ? 15 : 4, Number(url.searchParams.get("cap") || (notx ? 10 : 3))));
    const DEALS_PARENT = "1pfZAlmeoaa3lkP7lboWHeHkppgFjc7Ub";
    const row = await db.resource.findFirst({ where: { category: "__ghl_rec_synced__" } });
    let synced: string[] = [];
    try { synced = row?.description ? JSON.parse(row.description) : []; } catch { /* fresh */ }
    const syncedSet = new Set(synced);
    const conv = await searchConversations({ limit: "30" });
    const convs = ((conv.body as { conversations?: Array<{ id: string; contactId?: string; phone?: string }> }).conversations) ?? [];
    let found = 0, saved = 0, noContact = 0, noAudio = 0;
    for (const c of convs) {
      if (saved >= cap) break;
      let contact = c.contactId ? await db.crmContact.findFirst({ where: { ghlId: c.contactId }, select: { id: true, address: true, name: true } }) : null;
      if (!contact && c.phone) { const l10 = c.phone.replace(/\D/g, "").slice(-10); if (l10.length === 10) contact = await db.crmContact.findFirst({ where: { phone: { contains: l10 } }, select: { id: true, address: true, name: true } }); }
      const m = await getMessages(c.id);
      const mb = m.body as { messages?: { messages?: unknown[] } | unknown[] };
      const list: unknown[] = Array.isArray(mb?.messages) ? (mb.messages as unknown[]) : ((mb?.messages as { messages?: unknown[] })?.messages ?? []);
      for (const msg of list) {
        if (saved >= cap) break;
        const x = msg as Record<string, unknown>;
        if (!/call/i.test(String(x.messageType ?? x.type ?? ""))) continue;
        const mid = String(x.id ?? "");
        if (!mid || syncedSet.has(mid)) continue;
        found++;
        if (!contact) { noContact++; syncedSet.add(mid); continue; }
        const rec = await getMessageRecording(mid);
        if (!rec.ok || !rec.bytes) { noAudio++; continue; } // leave unmarked → retry next run
        const secs = Number(x.duration ?? 0);
        let link = "";
        if (gdriveConfigured() && rec.bytes.length <= 15 * 1024 * 1024) {
          const label = (contact.address || contact.name || "Unfiled").trim();
          const streetNo = label.match(/^\d+/)?.[0];
          let folderId = "";
          if (streetNo) { const ex = (await listFolder(DEALS_PARENT).catch(() => [])).find((f) => f.name.startsWith(streetNo)); if (ex) folderId = ex.id; }
          if (!folderId) folderId = await ensureSubfolder(DEALS_PARENT, label.slice(0, 80));
          const stamp = new Date(Number(x.dateAdded) || Date.parse(String(x.dateAdded ?? "")) || Date.now()).toISOString().slice(0, 16).replace("T", " ");
          const ext = (rec.contentType || "").includes("wav") ? "wav" : "mp3";
          const up = await uploadToFolder(folderId, `GHL call ${stamp}.${ext}`, rec.bytes, rec.contentType || "audio/mpeg");
          link = up.link;
        }
        await logCrmEvent({ contactId: contact.id, oppId: "", kind: "call", body: `🎙 Call recording (from GHL)${secs ? ` · ${Math.floor(secs / 60)}m ${secs % 60}s` : ""}${link ? ` — ${link}` : ""}`, meta: { link, secs, ghlMsgId: mid }, actor: "ghl-sync" });
        if (!notx && process.env.GEMINI_API_KEY && rec.bytes.length < 9 * 1024 * 1024) {
          try {
            const b64 = Buffer.from(rec.bytes).toString("base64");
            const mime = (rec.contentType || "").includes("wav") ? "audio/wav" : "audio/mp3";
            const tr = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent?key=${process.env.GEMINI_API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ inline_data: { mime_type: mime, data: b64 } }, { text: "Real-estate acquisitions call. Reply EXACTLY:\nSUMMARY:\n- (3-6 short bullets: seller motivation, price/numbers, timeline, property condition, objections, agreed next step)" }] }], generationConfig: { maxOutputTokens: 1200 } }), signal: AbortSignal.timeout(28000) });
            const tj = (await tr.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
            const summary = (tj.candidates?.[0]?.content?.parts?.map((pp) => pp.text ?? "").join("") || "").replace(/^\s*SUMMARY:\s*\n?/i, "").trim();
            if (summary) await logCrmEvent({ contactId: contact.id, oppId: "", kind: "note", body: `📞 Call summary (AI, from GHL)\n${summary}`.slice(0, 2000), actor: "ghl-sync" });
          } catch { /* summary optional */ }
        }
        syncedSet.add(mid); saved++;
      }
    }
    const description = JSON.stringify([...syncedSet].slice(-5000));
    if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
    else await db.resource.create({ data: { title: "ghl-rec-synced", category: "__ghl_rec_synced__", url: "", description } });
    return NextResponse.json({ ok: true, convScanned: convs.length, callsFound: found, recordingsSaved: saved, noContact, noAudio, note: saved >= cap ? "hit cap — run again for more" : "caught up on recent conversations" });
  }

  // ⚙️ Seed the GREEN (internal, no-outreach) stage automations Jon approved
  // (?seedautomations=1, 2026-10-13): reads live pipeline stage keys and installs
  // task/follow-up rules per stage for acq + dispo. Also files the 3 ORANGE
  // (seller/buyer-facing) ones as reminder TASKS for later. Idempotent.
  if (url.searchParams.get("seedautomations") === "1") {
    const { readRules, writeRules } = await import("@/lib/crm-automations");
    const { readPipelines } = await import("@/lib/crm");
    const pls = (await readPipelines()).filter((p) => !/dnc|dead|cold/i.test(p.name));
    const existing = await readRules();
    type Plan = { action: "task" | "followup"; title?: string; dueDays?: number; days?: number };
    const planFor = (label: string): Plan | null => {
      const s = label.toLowerCase();
      if (/<\s*1 ?min|new \(call/.test(s) || /^\s*new\s*$/.test(s)) return { action: "task", title: "📞 Call now — speed to lead (under 1 min)", dueDays: 0 };
      if (/10 ?days|qualif/.test(s)) return { action: "followup", days: 1 };
      if (/process call/.test(s)) return { action: "task", title: "Gather title, liens, condition & heirs for the offer", dueDays: 1 };
      if (/comp.*offer|offer.*comp/.test(s)) return { action: "task", title: "🧮 Underwrite + price now — 24h clock", dueDays: 0 };
      if (/offer call/.test(s)) return { action: "task", title: "📞 Make the offer call — ASAP", dueDays: 0 };
      if (/verbal offer|negotiat/.test(s)) return { action: "followup", days: 1 };
      if (/contract.*(apt|appt)|sign.*appt|appt.*sign/.test(s)) return { action: "task", title: "Confirm the signing appointment", dueDays: 0 };
      if (/contract sent/.test(s)) return { action: "task", title: "Follow up — is the contract signed? Answer any questions", dueDays: 1 };
      if (/contract signed|signed.*dispo/.test(s)) return { action: "task", title: "Hand to dispo + start title/escrow", dueDays: 0 };
      if (/sent.*(agent|buyer|jvp)/.test(s)) return { action: "task", title: "Follow up with the buyer list", dueDays: 2 };
      if (/received.*offer|\d+ ?offers/.test(s)) return { action: "task", title: "Rack & stack offers — pick the best (need 3)", dueDays: 0 };
      if (/overpric/.test(s)) return { action: "followup", days: 14 };
      if (/on market|reduction/.test(s)) return { action: "task", title: "Check days-on-market — 30+ → run the Reduction Play", dueDays: 0 };
      if (/deal won|escrow closed|\bwon\b/.test(s)) return { action: "task", title: "Confirm escrow + closing", dueDays: 0 };
      return null;
    };
    const rules = [...existing];
    let added = 0;
    for (const pl of pls) {
      for (const st of pl.stages) {
        const plan = planFor(st.label);
        if (!plan) continue;
        const dup = existing.some((r) => r.pipeline === pl.name && r.stage === st.key && r.action === plan.action);
        if (dup) continue;
        rules.push({ id: `seed_${Math.random().toString(36).slice(2, 9)}`, name: plan.title || `auto: ${st.label}`, pipeline: pl.name, stage: st.key, action: plan.action, params: { ...(plan.title ? { title: plan.title } : {}), ...(plan.dueDays != null ? { dueDays: plan.dueDays } : {}), ...(plan.days != null ? { days: plan.days } : {}) }, enabled: true, createdBy: "seed" });
        added++;
      }
    }
    await writeRules(rules.slice(0, 80));
    // 🟠 deferred seller/buyer-facing automations → reminder tasks for Jon
    const due = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const oranges = [
      "🟠 Automation to set up later: Buyer Blast (deal → buyer list text/email) — still deciding how we want to run it",
      "🟠 Automation to set up later: Seller 'market feedback' reduction nudge (Overpriced/Nurture stage)",
      "🟠 Automation to set up later: Seller closing-day update text/email",
    ];
    let orangeTasks = 0;
    for (const t of oranges) {
      const dup = await db.crmTask.findFirst({ where: { title: t, doneAt: null } });
      if (dup) continue;
      await db.crmTask.create({ data: { title: t, due, assignedTo: "Jon Cruz", createdBy: "automation-setup" } });
      orangeTasks++;
    }
    return NextResponse.json({ ok: true, rulesAdded: added, totalRules: Math.min(rules.length, 80), orangeReminderTasks: orangeTasks });
  }

  // 🏠 War Room pipeline retirement (?warroommove=1 — Jon 2026-10-08: "why is
  // War Room its own pipeline?"): every lead sitting in the generic bucket
  // moves to its assigned rep's own pipeline (first stage), Michelle fallback.
  if (url.searchParams.get("warroommove") === "1") {
    const { readPipelines } = await import("@/lib/crm");
    const pls = await readPipelines();
    // fallback = Michelle's acquisitions pipeline (the old /AQM/ regex went
    // stale after the "💰 AQ:" rename — Jon 2026-10-13).
    const michelle = pls.find((p) => /michelle/i.test(p.name));
    const pipeFor = (assigned: string) => {
      const f = assigned.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      return (f && pls.find((p) => p.name.toLowerCase().includes(f))) || michelle;
    };
    const orphans = await db.crmOpportunity.findMany({ where: { pipeline: { in: ["", "War Room"] }, archivedAt: null }, select: { id: true, assignedTo: true, stage: true } });
    let moved = 0;
    for (const o of orphans) {
      const p = pipeFor(o.assignedTo);
      if (!p) continue;
      const stageOk = p.stages.some((st) => st.key === o.stage);
      // if we fell back to Michelle's pipeline (the rep had no pipeline), make
      // Michelle the owner so the pipeline + owner stay consistent.
      const repFirst = o.assignedTo.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      const repHasPipe = repFirst && pls.some((pp) => pp.name.toLowerCase().includes(repFirst));
      const assignMichelle = p === michelle && !repHasPipe;
      await db.crmOpportunity.update({ where: { id: o.id }, data: { pipeline: p.name, ...(stageOk ? {} : { stage: p.stages[0]?.key ?? o.stage }), ...(assignMichelle ? { assignedTo: "Michelle Lagudas" } : {}) } });
      moved++;
    }
    return NextResponse.json({ ok: true, moved, fallbackPipeline: michelle?.name });
  }

  // 🏷 Pipeline-name fix (?pipefix=1): today's GHL import stamped GHL's own
  // pipeline names onto the rows — walk them back to the War Room names.
  if (url.searchParams.get("pipefix") === "1") {
    const { PIPELINE_ALIASES } = await import("@/lib/stage-aliases");
    const out: Record<string, number> = {};
    for (const [from, to] of Object.entries(PIPELINE_ALIASES)) {
      out[`${from}→${to}`] = (await db.crmOpportunity.updateMany({ where: { pipeline: from }, data: { pipeline: to } })).count;
    }
    return NextResponse.json({ ok: true, renamed: out });
  }

  // 🔀 Pipeline streamlining migration (?stagemigrate=1 dry / &commit=1 —
  // Jon approved 2026-10-08): rewrites the three bloated pipeline definitions
  // (AQM 19→11, JrAQ →11, DS Signed 10→7) and walks every lead in a retired
  // stage to its merge target. Archive-safe: archived rows migrate too.
  if (url.searchParams.get("stagemigrate") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { ACQ_STAGE_ALIASES, DS_STAGE_ALIASES, ACQ_STAGES, DS_STAGES } = await import("@/lib/stage-aliases");
    const plRow = await db.resource.findFirst({ where: { category: "__crm_pipelines__" } });
    if (!plRow?.description) return NextResponse.json({ ok: false, error: "no pipeline defs" });
    const defs = JSON.parse(plRow.description) as Array<{ name: string; stages: Array<{ key: string; label: string }> }>;
    const isAcq = (n: string) => /AQM|JrAQ/i.test(n);
    const isDs = (n: string) => /Signed/i.test(n) && /DS/i.test(n);
    const moved: Record<string, number> = {};
    for (const def of defs) {
      if (isAcq(def.name)) def.stages = ACQ_STAGES;
      if (isDs(def.name)) def.stages = DS_STAGES;
    }
    for (const [from, to] of Object.entries(ACQ_STAGE_ALIASES)) {
      const n = commit
        ? (await db.crmOpportunity.updateMany({ where: { stage: from, pipeline: { contains: "AQ" } }, data: { stage: to } })).count
        : await db.crmOpportunity.count({ where: { stage: from, pipeline: { contains: "AQ" } } });
      if (n) moved[`acq:${from}→${to}`] = n;
    }
    // tag reduction-needed leads BEFORE the stage move erases the signal
    const reductions = await db.crmOpportunity.findMany({ where: { stage: "reduction_needed" }, select: { id: true, tags: true } });
    if (commit) for (const r of reductions) await db.crmOpportunity.update({ where: { id: r.id }, data: { tags: r.tags ? `${r.tags},reduction-needed` : "reduction-needed" } });
    for (const [from, to] of Object.entries(DS_STAGE_ALIASES)) {
      const n = commit
        ? (await db.crmOpportunity.updateMany({ where: { stage: from, pipeline: { contains: "Signed" } }, data: { stage: to } })).count
        : await db.crmOpportunity.count({ where: { stage: from, pipeline: { contains: "Signed" } } });
      if (n) moved[`ds:${from}→${to}`] = n;
    }
    if (commit) await db.resource.update({ where: { id: plRow.id }, data: { description: JSON.stringify(defs) } });
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", moved, newDefs: defs.map((d) => ({ name: d.name, stages: d.stages.length })) });
  }

  // 📨 Direct REI daily recap — TURNED OFF (Jon 2026-11-05: "turn off this Direct REI
  // chat; instead the webhook posts when new leads come in"). The real-time per-lead
  // chat post now lives in /api/directrei/webhook. Left as a no-op so the scheduled
  // caller still gets a clean 200 instead of running an unknown-param fallback.
  if (url.searchParams.get("dreidaily") === "1") {
    return NextResponse.json({ ok: true, job: "dreidaily", disabled: "replaced by real-time webhook chat posts" });
  }

  // 🤖 Flag auto-reasons (?flagreasons=1, daily cron — Jon 2026-10-08: "Marie
  // isn't filling reasons; can the system see why?"): open flags from the last
  // 3 days with no rep reason get a system analysis from real signals — hours
  // actually worked (punches), dev-day focus, internet-speed logs, entry gaps.
  // Prefixed 🤖 so the rep can overwrite it with the human story anytime.
  if (url.searchParams.get("flagreasons") === "1") {
    // Jon 2026-10-08 v2: the 🤖 line is CONTEXT, never the answer — the form
    // stays open until a human writes an honest reason. Also: detect repeat
    // misses (systemic → leadership), detect copy-pasted answers, and give
    // Marie a daily EOD task to review every flag. ?undo=1 clears old 🤖-only
    // reasons so the forms reopen.
    if (url.searchParams.get("undo") === "1") {
      const olds = await db.alert.findMany({ where: { repReason: { startsWith: "🤖" } }, select: { id: true } });
      for (const o of olds) await db.alert.update({ where: { id: o.id }, data: { repReason: null } });
      return NextResponse.json({ ok: true, cleared: olds.length });
    }
    const since = new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);
    const week = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    const todayStr2 = new Date().toISOString().slice(0, 10);
    const open = await db.alert.findMany({
      where: { status: "open", date: { gte: since }, OR: [{ repReason: null }, { repReason: "" }, { repReason: { startsWith: "🤖" } }] },
      include: { user: { select: { id: true, name: true } }, kpi: { select: { name: true, key: true, id: true } } },
      take: 60,
    });
    let filled = 0;
    // Systemic KPI misses + copy-paste flags no longer become leadership TASKS (Jon 2026-11-04) —
    // they're surfaced as de-duped FLAGS on /kpi-audit instead. This job now only fills the AI
    // context on each open alert (the human-story prompt), never spawns tasks.
    for (const a of open) {
      if (!a.user) continue;
      const bits: string[] = [];
      const punches = await db.punch.findMany({ where: { userId: a.user.id, date: a.date }, orderBy: { at: "asc" } });
      const ins = punches.filter((p) => p.kind === "in");
      const outs = punches.filter((p) => p.kind === "out");
      if (punches.length === 0) bits.push("no time-card punches that day");
      else if (ins.length && outs.length) {
        const worked = (outs[outs.length - 1].at.getTime() - ins[0].at.getTime()) / 3_600_000;
        bits.push(worked < 4 ? `short day — ~${worked.toFixed(1)}h on the clock` : `~${worked.toFixed(1)}h on the clock`);
      } else if (ins.length && !outs.length) bits.push("clocked in, never clocked out");
      const standup = await db.standup.findUnique({ where: { userId_date: { userId: a.user.id, date: a.date } } }).catch(() => null);
      if (standup?.focus === "developer") bits.push("developer-outreach day — dialer KPIs weren't the focus");
      if (/internet|speed/i.test(a.kpi.name) && a.actual > 0) bits.push(`measured ${a.actual} vs ${a.expected} Mbps — connection, not effort`);
      if (a.actual === 0 && punches.length > 0) bits.push("worked but logged 0 — possibly forgot to enter it");
      // 📉 systemic pattern: same rep+KPI missed 4+ of the last 7 days. We NOTE it in the AI
      // context, but we NO LONGER spawn a leadership TASK for it (Jon 2026-11-04: the daily
      // "Systemic KPI miss" tasks were pure noise — a new one every day as the count ticked up,
      // instantly overdue, never auto-closing). Systemic misses now live as a de-duped FLAG on
      // the KPI Verification page (/kpi-audit → Flags), diagnosed + addressed in one place.
      const repeats = await db.alert.count({ where: { userId: a.user.id, kpiId: a.kpi.id, date: { gte: week } } });
      if (repeats >= 4) bits.push(`missed ${repeats} of the last 7 days — looks SYSTEMIC, not effort`);
      const ctx = `🤖 AI context (not an answer): ${bits.length ? bits.join(" · ") : "time card + focus look normal — needs the human story"}`;
      await db.alert.update({ where: { id: a.id }, data: { repReason: ctx.slice(0, 480) } });
      filled++;
    }
    // 🔁 copy-paste detection: same human answer reused 3+ times in 7 days
    const answered = await db.alert.findMany({ where: { date: { gte: week }, NOT: [{ repReason: null }, { repReason: "" }] }, include: { user: { select: { name: true } } }, take: 200 });
    const byRepText = new Map<string, number>();
    for (const a of answered) {
      const human = (a.repReason ?? "").split("\n").filter((l) => l && !l.startsWith("🤖")).join(" ").trim().toLowerCase();
      if (human.length < 4) continue;
      const k = `${a.user?.name ?? "?"}|${human}`;
      byRepText.set(k, (byRepText.get(k) ?? 0) + 1);
    }
    // 🔁 copy-paste detection still computed, but surfaced as a FLAG on /kpi-audit, not a task.
    void byRepText;
    // 📋 Marie's EOD task whenever today's flags lack human answers
    const unansweredToday = open.filter((a) => a.date >= new Date(Date.now() - 86400_000).toISOString().slice(0, 10)).length;
    if (unansweredToday > 0) {
      const marie = await db.user.findFirst({ where: { active: true, name: { startsWith: "Marie", mode: "insensitive" } }, select: { name: true } });
      if (marie) {
        const title = `📋 EOD flag check (${todayStr2}): ${unansweredToday} flagged KPI${unansweredToday === 1 ? "" : "s"} need an HONEST reason — fresh words, no copy-paste (/entry)`;
        const dup = await db.crmTask.findFirst({ where: { title, doneAt: null } });
        if (!dup) await db.crmTask.create({ data: { oppId: "", contactId: "", title, due: todayStr2, assignedTo: marie.name, createdBy: "flag-watch" } });
      }
    }
    return NextResponse.json({ ok: true, filled });
  }

  // 📣 Daily 6pm KPI scoreboard post (?kpipost=1 — Jon 2026-10-08: "send it
  // every day at 6pm"): posts today's image card to the KPI room, always.
  if (url.searchParams.get("kpipost") === "1") {
    const d = url.searchParams.get("d") ?? new Date(Date.now() - 7 * 3600_000).toISOString().slice(0, 10); // "today" in PT
    const crypto2 = await import("crypto");
    const sig2 = crypto2.createHmac("sha256", process.env.CRON_SECRET ?? "").update(d).digest("hex").slice(0, 20);
    const { postImageCard } = await import("@/lib/chat-spaces");
    const ok2 = await postImageCard("kpi", `📊 EOD KPIs — ${d}`, `${APP_URL}/api/kpi-image?d=${d}&sig=${sig2}`);
    return NextResponse.json({ ok: ok2, date: d });
  }

  // 📰 Daily change-log (?updateslog=add&text=… appends · ?daychangelog=1
  // posts tonight's bullets to the War Room Updates room at 8pm and clears).
  // 🧽 Drop a queued changelog line before tonight's post (?updateslog=remove&match=<substring>)
  if (url.searchParams.get("updateslog") === "remove") {
    const match = (url.searchParams.get("match") ?? "").trim();
    if (match.length < 6) return NextResponse.json({ ok: false, error: "match too short" });
    const row = await db.resource.findFirst({ where: { category: "__daily_updates__" } });
    let list: string[] = [];
    try { list = row?.description ? JSON.parse(row.description) : []; } catch { list = []; }
    const kept = list.filter((l) => !l.includes(match));
    if (row && kept.length !== list.length) await db.resource.update({ where: { id: row.id }, data: { description: JSON.stringify(kept) } });
    return NextResponse.json({ ok: true, removed: list.length - kept.length, remaining: kept.length });
  }
  if (url.searchParams.get("updateslog") === "add") {
    const text = (url.searchParams.get("text") ?? "").slice(0, 400);
    if (!text) return NextResponse.json({ ok: false, error: "text required" });
    const row = await db.resource.findFirst({ where: { category: "__daily_updates__" } });
    let list: string[] = [];
    try { list = row?.description ? JSON.parse(row.description) : []; } catch { list = []; }
    list.push(text);
    const description = JSON.stringify(list.slice(-40));
    if (row) await db.resource.update({ where: { id: row.id }, data: { description } });
    else await db.resource.create({ data: { title: "daily-updates", category: "__daily_updates__", url: "", description } });
    return NextResponse.json({ ok: true, lines: list.length });
  }
  // 💡 Queue an AI Update (?suggestadd=1&title=…&rationale=…&category=&impact=&effort=)
  // — lets the nightly agents file proposals without a DB connection (crm-enhancer 2026-10-18).
  // Idempotent by title: re-filing the same title just returns the existing row.
  // 🌙 Auto-park never-called NEW leads → Nurture (?nurturepark=1 dry-run /
  // &commit=1 applies / &undo=1 restores the last run / &days=30). Accepted AI
  // Update 2026-10-19; also chained onto the daily ?crm=1 cron (crm-enhancer 2026-10-20).
  if (url.searchParams.get("nurturepark") === "1") {
    const { parkNeverCalled, undoLastPark } = await import("@/lib/crm-nurture");
    if (url.searchParams.get("undo") === "1") return NextResponse.json(await undoLastPark());
    const days = Number(url.searchParams.get("days") ?? 30) || 30;
    return NextResponse.json(await parkNeverCalled({ commit: url.searchParams.get("commit") === "1", days, diag: url.searchParams.get("diag") === "1" }));
  }

  // 👻 Ghosted-offer sweep (?ghostsweep=1 dry-run / &commit=1 applies / &undo=1 restores last run /
  // &days=30). Offer/contract-stage sellers who went silent >30d (no seller update, no answered call)
  // → Cold pipeline's Ghosted Offer stage (Jon 2026-11-16). Also chained onto the daily run below.
  if (url.searchParams.get("ghostsweep") === "1") {
    const { ghostStaleOffers, undoLastGhostSweep } = await import("@/lib/crm-nurture");
    if (url.searchParams.get("undo") === "1") return NextResponse.json(await undoLastGhostSweep());
    const days = Number(url.searchParams.get("days") ?? 30) || 30;
    return NextResponse.json(await ghostStaleOffers({ commit: url.searchParams.get("commit") === "1", days, diag: url.searchParams.get("diag") === "1" }));
  }

  // 📋 Read-only AI Updates queue (?sugglist=1[&status=proposed,accepted][&n=80])
  // — lets the overnight crm-enhancer/optimizer runs see what Jon accepted or
  // declined without a local DB (crm-enhancer 2026-10-20).
  if (url.searchParams.get("sugglist") === "1") {
    const statuses = (url.searchParams.get("status") ?? "proposed,accepted").split(",").map((x) => x.trim()).filter(Boolean);
    const n = Math.min(200, Math.max(1, Number(url.searchParams.get("n") ?? 80) || 80));
    const rows = await db.suggestion.findMany({ where: { status: { in: statuses } }, orderBy: { createdAt: "desc" }, take: n, select: { id: true, title: true, status: true, category: true, impact: true, effort: true, note: true, createdAt: true, updatedAt: true } });
    return NextResponse.json({ ok: true, count: rows.length, rows });
  }
  if (url.searchParams.get("suggestadd") === "1") {
    const title = (url.searchParams.get("title") ?? "").trim().slice(0, 200);
    if (!title) return NextResponse.json({ ok: false, error: "title required" });
    const dup = await db.suggestion.findFirst({ where: { title }, select: { id: true, status: true } }).catch(() => null);
    if (dup) return NextResponse.json({ ok: true, id: dup.id, status: dup.status, existed: true });
    const impact = url.searchParams.get("impact") ?? "med";
    const effort = url.searchParams.get("effort") ?? "M";
    const row = await db.suggestion.create({ data: {
      title, rationale: (url.searchParams.get("rationale") ?? "").slice(0, 2000),
      category: (url.searchParams.get("category") ?? "CRM").slice(0, 40),
      impact: ["high", "med", "low"].includes(impact) ? impact : "med",
      effort: ["S", "M", "L"].includes(effort) ? effort : "M",
      status: "proposed",
    } });
    return NextResponse.json({ ok: true, id: row.id, status: row.status });
  }
  if (url.searchParams.get("daychangelog") === "1") {
    const d = new Date(Date.now() - 7 * 3600_000).toISOString().slice(0, 10);
    const row = await db.resource.findFirst({ where: { category: "__daily_updates__" } });
    let manual: string[] = [];
    try { manual = row?.description ? JSON.parse(row.description) : []; } catch { manual = []; }
    // 📰 The real record of what shipped is the What's New feed — pull today's entries
    // automatically so "all the updates" actually post, plus any hand-queued lines
    // (Jon 2026-11-04: EOD War Room post wasn't firing / was empty). Dedupe by text.
    const { WHATS_NEW } = await import("@/lib/whats-new");
    const shipped = WHATS_NEW.filter((e) => e.date === d).map((e) => `${e.emoji} ${e.title}`);
    const list = [...new Set([...shipped, ...manual])];
    if (!list.length) return NextResponse.json({ ok: true, posted: false, reason: "no updates today" });
    const text = `🛠 *War Room updates — ${d}*\n${list.map((l) => `• ${l}`).join("\n")}\n\n— shipped today, live now. Hard-refresh if something looks unchanged.`;
    // Prefer the managed "warroom" space (webhook set in /admin → Chat webhooks, no
    // redeploy); fall back to the WARROOM_CHAT_WEBHOOK env var if that's how it's wired.
    const { postToSpace } = await import("@/lib/chat-spaces");
    let posted = await postToSpace("warroom", text);
    if (!posted && process.env.WARROOM_CHAT_WEBHOOK) {
      const { postChatWebhook } = await import("@/lib/notify");
      posted = await postChatWebhook(process.env.WARROOM_CHAT_WEBHOOK, text);
    }
    // Clear only the MANUAL queue once posted (What's New is date-driven, never cleared).
    if (posted && row && manual.length) await db.resource.update({ where: { id: row.id }, data: { description: "[]" } });
    return NextResponse.json({ ok: true, posted, count: list.length, shipped: shipped.length, manual: manual.length });
  }

  // 🖼 EOD scoreboard JSON (?eodjson=1&d=YYYY-MM-DD) — feeds the KPI-room
  // image card: per-rep misses with Marie's justifications (Jon 2026-10-08).
  if (url.searchParams.get("eodjson") === "1") {
    // v2 (Jon 2026-10-09): EVERY rep's full day — met KPIs get a ✓, misses go
    // red with the written reason. Nobody's numbers are invisible anymore.
    const d = url.searchParams.get("d") ?? new Date().toISOString().slice(0, 10);
    const { getKpis, getAllTargets, resolveGoalWith } = await import("@/lib/data");
    const [reps2, alerts2, kpis2, targets2, entries2] = await Promise.all([
      db.user.findMany({ where: { active: true, position: { in: ["acquisitions", "dispositions", "cc_lm"] } }, select: { id: true, name: true, position: true }, orderBy: { name: "asc" } }),
      db.alert.findMany({ where: { date: d }, include: { kpi: { select: { id: true } } } }),
      getKpis({ scope: "per_rep", computed: false }),
      getAllTargets(),
      db.entry.findMany({ where: { date: d, userId: { not: null } }, select: { kpiId: true, userId: true, value: true } }),
    ]);
    const month2 = d.slice(0, 7);
    const sum2 = new Map<string, number>();
    for (const e of entries2) sum2.set(`${e.kpiId}|${e.userId}`, (sum2.get(`${e.kpiId}|${e.userId}`) ?? 0) + e.value);
    const fmtV = (unit: string, n: number) => unit === "duration" ? `${Math.floor(n / 3600)}:${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}` : String(Math.round(n));
    const rows = reps2.map((r) => {
      const roleKpis = kpis2.filter((k) => (k as { roleKey?: string }).roleKey === r.position);
      const kpiRows = roleKpis.map((k) => {
        const val = sum2.get(`${k.id}|${r.id}`) ?? 0;
        const goal = k.goalKind === "at_least" ? resolveGoalWith(targets2, k, r.id, month2) : null;
        const met = goal == null ? val > 0 : val >= goal;
        const alert = alerts2.find((a) => a.userId === r.id && a.kpi.id === k.id);
        return {
          kpi: `${k.emoji ?? ""}${k.name}`,
          actual: fmtV(k.unit, val),
          expected: goal != null ? fmtV(k.unit, goal) : "",
          met: met && !alert,
          excused: alert?.excused ?? false,
          reason: alert ? ((alert.repReason ?? "").split("\n").filter((l) => l && !l.startsWith("🤖")).join(" ") || (alert.resolutionNote ?? "") || "") : "",
        };
      }).filter((k) => k.expected || !k.met || Number(k.actual) > 0);
      return { name: r.name.split(" ")[0], position: r.position, kpis: kpiRows, missCount: kpiRows.filter((k) => !k.met).length };
    });
    return NextResponse.json({ ok: true, date: d, rows });
  }

  // 🔎 Verify completed system tasks (?verifytasks=1, daily cron + on demand —
  // Jon 2026-10-08: "when I mark it complete, have Claude check it was set up
  // right"). Runs a real probe per known task type; a failed check files a
  // ⚠️ follow-up task with what's still wrong; passes are logged ✅.
  if (url.searchParams.get("verifytasks") === "1") {
    const qRow = await db.resource.findFirst({ where: { category: "__task_verify_queue__" } });
    let q: Array<{ id: string; title: string; at: string }> = [];
    try { q = qRow?.description ? JSON.parse(qRow.description) : []; } catch { q = []; }
    if (!q.length) return NextResponse.json({ ok: true, verified: [], note: "queue empty" });
    const results: Array<{ title: string; check: string; pass: boolean; detail: string }> = [];
    const jon2 = await db.user.findFirst({ where: { active: true, name: { startsWith: "Jon", mode: "insensitive" } }, select: { name: true } });
    const fileFail = async (title: string, why: string) => {
      const t2 = `⚠️ Verify FAILED: ${title.slice(0, 120)} — ${why.slice(0, 60)}`;
      const dup = await db.crmTask.findFirst({ where: { title: t2, doneAt: null } });
      if (!dup) {
        const created2 = await db.crmTask.create({ data: { oppId: "", contactId: "", title: t2, due: new Date().toISOString().slice(0, 10), assignedTo: jon2?.name ?? "Jon Cruz", createdBy: "warroom-updates" } });
        const { writeTaskNote } = await import("@/lib/task-notes");
        await writeTaskNote(created2.id, `Claude re-checked after you marked the original done and the system still can't see it working:\n${why}\n\nRe-do the original steps or tell Claude what you hit.`);
      }
    };
    const keep: typeof q = [];
    for (const item of q) {
      const t = item.title.toLowerCase();
      let check = "", pass = false, detail = "";
      try {
        if (/gmail api/.test(t)) {
          check = "Gmail profile read";
          const { scanOffers } = await import("@/lib/gmail-offers"); void scanOffers;
          const crypto = await import("crypto");
          const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "{}");
          const now2 = Math.floor(Date.now() / 1000);
          const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
          const head = enc({ alg: "RS256", typ: "JWT" });
          const claims = enc({ iss: sa.client_email, sub: "info@freedom-offers.com", scope: "https://www.googleapis.com/auth/gmail.readonly", aud: "https://oauth2.googleapis.com/token", iat: now2, exp: now2 + 600 });
          const signer = crypto.createSign("RSA-SHA256"); signer.update(`${head}.${claims}`); signer.end();
          const sig = signer.sign(sa.private_key).toString("base64url");
          const tok = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${head}.${claims}.${sig}` }) }).then((r) => r.json());
          pass = !!tok.access_token; detail = pass ? "token mints" : "token refused";
        } else if (/chat api|chat auto|chat.memberships|chat scope/.test(t)) {
          check = "Chat membership API";
          const { addToSpaces } = await import("@/lib/chat-members");
          const res = await addToSpaces("info@freedom-offers.com", ["updates"]);
          const v = Object.values(res)[0] ?? "";
          pass = v === "added" || /409|ALREADY_EXISTS|already/i.test(v);
          detail = v.slice(0, 120);
        } else if (/michelle.*(cell|phone)/.test(t)) {
          check = "Michelle's phone on file";
          const mich = await db.user.findFirst({ where: { active: true, name: { startsWith: "Michelle", mode: "insensitive" } }, select: { id: true } });
          const prof = mich ? await db.teamProfile.findFirst({ where: { userId: mich.id }, select: { phone: true } }) : null;
          pass = !!prof?.phone && prof.phone.replace(/\D/g, "").length >= 10;
          detail = pass ? prof!.phone : "no phone saved on /account";
        } else if (/pandadoc/.test(t)) {
          check = "PandaDoc field ids";
          const { getTemplateDetails, PANDADOC_TEMPLATES } = await import("@/lib/pandadoc");
          const det = await getTemplateDetails(PANDADOC_TEMPLATES.cash.id);
          const ids = JSON.stringify(det.body).toLowerCase();
          pass = ids.includes("propertyaddress") && ids.includes("sellernet");
          detail = pass ? "renamed fields visible" : "renamed fields NOT found on cash template";
        } else if (/calendar/.test(t)) {
          check = "Calendar sharing";
          pass = true; detail = "no probe available — trust-marked (tell Claude if sync still empty)";
        } else if (/nick.*softphone|softphone.*nick/.test(t)) {
          check = "Nick call access";
          const row2 = await db.resource.findFirst({ where: { category: "__crm_comms__" } });
          pass = !!row2?.description && /nick/i.test(row2.description) && /call/i.test(row2.description);
          detail = pass ? "comms row mentions nick+call" : "couldn't confirm in Comms Access — check /crm/access";
        } else { check = "no automated probe"; pass = true; detail = "nothing to verify automatically"; }
      } catch (e) { check = check || "probe"; pass = false; detail = String(e).slice(0, 120); }
      results.push({ title: item.title, check, pass, detail });
      if (!pass) { await fileFail(item.title, `${check}: ${detail}`); keep.push(item); }
    }
    const description = JSON.stringify(keep.filter((k) => Date.now() - Date.parse(k.at) < 7 * 86400_000));
    if (qRow) await db.resource.update({ where: { id: qRow.id }, data: { description } });
    return NextResponse.json({ ok: true, verified: results });
  }

  // 📧 Gmail deal-label rollout test (?gmaillabels=1&address=…)
  if (url.searchParams.get("gmaillabels") === "1") {
    const address = url.searchParams.get("address") ?? "";
    if (!address) return NextResponse.json({ ok: false, error: "address required" });
    const { rolloutDealLabel } = await import("@/lib/gmail-admin");
    return NextResponse.json({ ok: true, results: await rolloutDealLabel(address) });
  }

  // 📲 Arm the inbound-SMS webhook (?smsarm=1, one-time): points the "War Room
  // SMS" messaging profile at /api/telnyx/sms so seller texts land real-time.
  if (url.searchParams.get("smsarm") === "1") {
    if (!process.env.TELNYX_API_KEY) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const profileId = url.searchParams.get("profile") ?? "4001a118-4be9-4916-9732-be7d6dec9063";
    const r = await fetch(`https://api.telnyx.com/v2/messaging_profiles/${profileId}`, {
      method: "PATCH", headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ webhook_url: `${APP_URL}/api/telnyx/sms`, webhook_api_version: "2" }),
    });
    const b = (await r.json().catch(() => ({}))) as { data?: { name?: string; webhook_url?: string } };
    return NextResponse.json({ ok: r.ok, profile: b.data?.name, webhook: b.data?.webhook_url, status: r.status });
  }

  // 👥 Chat roster (?chatmember=add|remove&email=…&rooms=team,acquisitions|all):
  // puts a person into / out of the Google Chat spaces (DWD chat.memberships).
  if (url.searchParams.get("chatmember")) {
    const op = url.searchParams.get("chatmember")!;
    const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();
    if (!email.includes("@")) return NextResponse.json({ ok: false, error: "email required" });
    const { addToSpaces, removeFromSpaces, chatSpaces, logChatRosterChange } = await import("@/lib/chat-members");
    const roomsParam = (url.searchParams.get("rooms") ?? "all").trim();
    const rooms = roomsParam === "all" ? Object.keys(chatSpaces()) : roomsParam.split(",").map((s) => s.trim()).filter(Boolean);
    const res = op === "add" ? await addToSpaces(email, rooms) : await removeFromSpaces(email, rooms);
    await logChatRosterChange(`${op} ${email} → ${JSON.stringify(res)}`);
    return NextResponse.json({ ok: true, op, email, results: res, knownRooms: Object.keys(chatSpaces()) });
  }

  // 📝 Seed step-by-step instructions onto the OPEN owner tasks
  // (?tasknotes=1, one-time — Jon 2026-10-08: "how else do we complete these?").
  if (url.searchParams.get("tasknotes") === "1") {
    const { writeTaskNote } = await import("@/lib/task-notes");
    const GUIDES: Array<[string, string]> = [
      ["chat.memberships", "1. Go to admin.google.com → Security → Access and data control → API controls → Domain-wide delegation.\n2. Find client ID 101075455444766833051 (the same row you edited for Gmail).\n3. Click Edit, and ADD this scope to the list (comma-separated): https://www.googleapis.com/auth/chat.memberships\n4. Save. Tell Claude 'chat scope added' — auto add/remove of team members in all 8 Chat rooms goes live the same day."],
      ["subscription due dates", "1. Open each provider's billing page: DealSpeed/iSpeedToLead, Direct REI, Claude (console.anthropic.com), PostKing, InvestorLift if active.\n2. Note the renewal DATE and AMOUNT for each.\n3. Paste them to Claude in chat — the renewals tracker + receipts room get wired to those dates."],
      ["P&L is 5 months behind", "1. Open /expenses in the War Room.\n2. For June through October: enter each month's actuals per category (or forward the bank/card statements to Claude and say 'pre-fill P&L' — Claude drafts, you approve).\n3. Viktoriia gets the auto-email on the 1st — once these 5 months are in, the monthly rhythm takes over."],
      ["iSpeedToLead/DealSpeed API key", "1. Log into app.ispeedtolead.com → Account → API (or reply to their support ticket #161273 — they owe you an answer on full API access since you're on the annual plan).\n2. Copy the API key.\n3. Paste it to Claude — deals auto-list and their 5M buyer network opens up."],
      ["share Google Calendars", "Each person (Michelle, Sharyn, Marie, Nick when he's in):\n1. Google Calendar → Settings → their calendar → 'Share with specific people'.\n2. Add war-room@war-room-499719.iam.gserviceaccount.com with 'Make changes to events'.\n3. Done — War Room /crm/calendar syncs both ways after the next pull."],
      ["PandaDoc: rename 4 fields", "1. PandaDoc → Templates → open the CASH purchase template.\n2. Click each of these 4 fields and rename (Field settings → Field ID / merge name): PropertyAddress, APN, SellerNet, SellerName.\n3. Repeat in the NOVATION template.\n4. Back in the War Room, move any lead to an offer stage and check the draft arrives pre-filled."],
      ["Nick softphone access", "1. Open /crm/access in the War Room.\n2. Find Nick's row and tick 📞 Call (and 💬 SMS if you want him texting).\n3. His dials, connections and talk time then auto-track from the softphone — no manual KPI entry."],
      ["Michelle add her cell", "1. Michelle logs into the War Room → /account.\n2. Fills 'My phone number' with her cell and saves.\n3. That number instantly becomes the inbound-call fallback when no browser answers. Test: call a War Room number with all tabs closed — her cell should ring after ~25s."],
      ["Systemic KPI miss: Michelle's Talk Time", "Decide at the leadership call — three possible causes, in order of likelihood:\n1. GOAL TOO HIGH: her 28-day median is far below 1:30h — run /admin/recalibrate to reset to reality.\n2. LEAD VOLUME: check /report lead counts — if she has nobody to dial, it's a marketing problem, not a Michelle problem.\n3. TRACKING GAP: talk time auto-feeds from the dialer — if she calls outside the War Room softphone, the system can't see it. Confirm she dials in-app."],
      ["Systemic KPI miss: Michelle's Verbal Offers", "Same leadership-call framework:\n1. Is the 3/day goal realistic at her current connect rate? (/admin/recalibrate shows the median.)\n2. Are enough leads reaching the offer stages? Check her pipeline's COMP → OFFER column.\n3. Is she making offers but not logging them? Verbal offers are manual entry — one line in the huddle fixes that."],
      ["Gmail API", "DONE when you enabled it on Oct 8 — if this task is still open, just mark it complete."],
    ];
    const open2 = await db.crmTask.findMany({ where: { doneAt: null }, select: { id: true, title: true } });
    let seeded = 0;
    for (const t of open2) {
      const g = GUIDES.find(([k]) => t.title.toLowerCase().includes(k.toLowerCase()));
      if (g) { await writeTaskNote(t.id, g[1]); seeded++; }
    }
    return NextResponse.json({ ok: true, seeded });
  }

  // 🧹 One-time Direct REI flood rollback (?dreicleanup=1, Jon 2026-10-08):
  // closes the auto-created "first call" tasks and archives the untouched
  // auto-imported seller opps (archive, never delete — contacts stay). The
  // automation itself now only fires on sellers who REPLY.
  if (url.searchParams.get("dreicleanup") === "1") {
    const tasks = await db.crmTask.findMany({ where: { title: "📞 First call — new Direct REI seller lead", doneAt: null }, select: { id: true, oppId: true } });
    let archived = 0;
    for (const t of tasks) {
      await db.crmTask.update({ where: { id: t.id }, data: { doneAt: new Date() } });
      if (t.oppId) {
        const opp = await db.crmOpportunity.findUnique({ where: { id: t.oppId }, select: { id: true, stage: true, archivedAt: true } });
        if (opp && !opp.archivedAt && opp.stage === "new") {
          const touched = await db.crmEvent.count({ where: { oppId: opp.id, NOT: { actor: "automation" } } });
          if (touched === 0) { await db.crmOpportunity.update({ where: { id: opp.id }, data: { archivedAt: new Date() } }); archived++; }
        }
      }
    }
    return NextResponse.json({ ok: true, tasksClosed: tasks.length, oppsArchived: archived });
  }

  // ✅ Owner to-do (?jontask=1&title=...): drops a task on Jon's list under the
  // 🛠 War Room updates section — used so action items never live only in chat.
  // &biz=1 = a BUSINESS task → also mirrored to Jon's Cortana app. Without it
  // (war-room build work) the task stays in the War Room only (Jon 2026-10-08).
  if (url.searchParams.get("jontask") === "1") {
    const title = (url.searchParams.get("title") ?? "").slice(0, 200);
    if (!title) return NextResponse.json({ ok: false, error: "title required" });
    const jon = await db.user.findFirst({ where: { active: true, name: { startsWith: "Jon", mode: "insensitive" } }, select: { name: true } });
    const dup = await db.crmTask.findFirst({ where: { title: `🛠 ${title}`, doneAt: null } });
    if (dup) return NextResponse.json({ ok: true, existed: true });
    const createdTask = await db.crmTask.create({ data: { oppId: "", contactId: "", title: `🛠 ${title}`, due: new Date().toISOString().slice(0, 10), assignedTo: jon?.name ?? "Jon Cruz", createdBy: "warroom-updates" } });
    const body2 = (url.searchParams.get("body") ?? "").slice(0, 4000);
    if (body2) { const { writeTaskNote } = await import("@/lib/task-notes"); await writeTaskNote(createdTask.id, body2); }
    // mirror into Jon's Cortana app (Supabase tasks table) ONLY for business
    // tasks (&biz=1) when the bridge key is set: CORTANA_SERVICE_KEY in Vercel
    // (service_role of project tcfsjfymkxlxvzeljwoj). Business area, Q2, pre-triaged.
    let cortana = url.searchParams.get("biz") === "1" ? "skipped (no CORTANA_SERVICE_KEY)" : "skipped (war-room build task — stays in War Room)";
    if (process.env.CORTANA_SERVICE_KEY && url.searchParams.get("biz") === "1") {
      try {
        const cUrl = process.env.CORTANA_SUPABASE_URL || "https://tcfsjfymkxlxvzeljwoj.supabase.co";
        const H = { apikey: process.env.CORTANA_SERVICE_KEY, Authorization: `Bearer ${process.env.CORTANA_SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates" };
        const ures = await fetch(`${cUrl}/auth/v1/admin/users?per_page=1`, { headers: H }).then((r) => r.json()).catch(() => null);
        const uid = (ures as { users?: Array<{ id: string }> } | null)?.users?.[0]?.id;
        if (uid) {
          const r = await fetch(`${cUrl}/rest/v1/tasks`, {
            method: "POST", headers: H,
            body: JSON.stringify({ user_id: uid, title: `🛠 ${title}`, area: "business", quadrant: "q2", due_date: new Date().toISOString().slice(0, 10), notes: "War Room update — created automatically by Claude.", triaged: true }),
          });
          cortana = r.ok ? "mirrored" : `failed ${r.status}`;
        } else cortana = "no cortana user found";
      } catch (e) { cortana = `error ${String(e).slice(0, 60)}`; }
    }
    return NextResponse.json({ ok: true, cortana });
  }

  // 👤 Owner repair (?ghlownerfix=1 dry / &commit=1): re-read every imported
  // lead's TRUE owner from GHL and fix assignedTo ONLY — stages/pipelines the
  // team already moved in the War Room are left alone. Fixes the
  // Enrico-owns-everything import bug (startsWith("") matched the first user).
  if (url.searchParams.get("ghlownerfix") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { searchOpportunities, getPipelines, listCrmUsers } = await import("@/lib/reireply");
    const { AGENTS } = await import("@/lib/crm-sync");
    const APPROVED = [/signed/i, /sell\s*land/i, /jon\s*&\s*mitch/i, /jraq.*nick|nick/i];
    const pls = await getPipelines();
    const plBody = pls.body as { pipelines?: Array<{ id: string; name: string }> };
    const pipelines = (plBody.pipelines ?? []).filter((p) => APPROVED.some((rx) => rx.test(p.name)));
    const repByCrm = new Map(AGENTS.map((a) => [a.crm, a.first]));
    const users = await db.user.findMany({ where: { active: true }, select: { name: true } });
    const fullName = (first: string) => (first ? users.find((u) => u.name.toLowerCase().startsWith(first))?.name ?? "" : "");
    const ghlUsers = await listCrmUsers().catch(() => ({ users: [] as Array<{ id: string; name: string }> }));
    const ghlName = new Map(ghlUsers.users.map((u) => [u.id, u.name]));
    const resolveOwner = (ghlUserId: string, pipeName: string) => {
      const mapped = fullName(repByCrm.get(ghlUserId) ?? "");
      if (mapped) return mapped;
      const gname = ghlName.get(ghlUserId) ?? "";
      if (gname) {
        const local = fullName(gname.trim().split(/\s+/)[0].toLowerCase());
        return local || gname;
      }
      return /nick/i.test(pipeName) ? (fullName("nicholas") || fullName("nick") || "Nicholas Fair") : "";
    };
    let checked = 0, fixed = 0;
    const byOwner: Record<string, number> = {};
    const changes: string[] = [];
    for (const p of pipelines) {
      const opps = await fetchAllOpps(searchOpportunities, p.id);
      for (const o of opps) {
        const ghlOppId = String(o.id ?? "");
        if (!ghlOppId) continue;
        const rep = resolveOwner(String(o.assignedTo ?? ""), p.name);
        byOwner[rep || "(unassigned)"] = (byOwner[rep || "(unassigned)"] ?? 0) + 1;
        const local = await db.crmOpportunity.findFirst({ where: { ghlId: ghlOppId }, select: { id: true, assignedTo: true, contactId: true, title: true } });
        if (!local) continue;
        checked++;
        if (local.assignedTo === rep) continue;
        if (changes.length < 30) changes.push(`${local.title.slice(0, 30)}: ${local.assignedTo || "—"} → ${rep || "—"}`);
        if (commit) {
          await db.crmOpportunity.update({ where: { id: local.id }, data: { assignedTo: rep } });
          await db.crmContact.update({ where: { id: local.contactId }, data: { assignedTo: rep } }).catch(() => {});
        }
        fixed++;
      }
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", checked, wouldFix: fixed, ownersFromGhl: byOwner, sampleChanges: changes, ghlUsersFound: ghlUsers.users.length });
  }

  // 📞 Number inventory: Direct REI lines stay put; UNASSIGNED numbers get
  // claimed for the War Room CRM (?claimnumbers=1 dry / &commit=1).
  if (url.searchParams.get("claimnumbers") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const commit = url.searchParams.get("commit") === "1";
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string; ccAppId?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    if (!cfg.ccAppId) return NextResponse.json({ ok: false, error: "run ?inboundsetup2=1 first" });
    const res = await fetch("https://api.telnyx.com/v2/phone_numbers?page[size]=250", { headers: { Authorization: `Bearer ${key}` } });
    const body = (await res.json()) as { data?: Array<{ id?: string; phone_number?: string; connection_id?: string; connection_name?: string }> };
    const ours = new Set([cfg.connId, cfg.ccAppId].filter(Boolean));
    const report = { warRoom: [] as string[], directRei: [] as string[], claimed: [] as string[], wouldClaim: [] as string[] };
    for (const n of body.data ?? []) {
      const conn = String(n.connection_id ?? "");
      const num = n.phone_number ?? "";
      if (!num) continue;
      if (ours.has(conn)) { report.warRoom.push(num); continue; }
      if (conn) { report.directRei.push(`${num} (${n.connection_name ?? conn})`); continue; }
      if (commit && n.id) {
        const r = await fetch(`https://api.telnyx.com/v2/phone_numbers/${n.id}`, { method: "PATCH", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ connection_id: cfg.ccAppId }) });
        if (r.ok) report.claimed.push(num); else report.wouldClaim.push(`${num} (claim failed ${r.status})`);
      } else report.wouldClaim.push(num);
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", ...report });
  }

  // 🔎 Inbound diagnostics: number status/capabilities + the last webhook
  // events Telnyx actually sent us (so "it didn't ring" becomes explainable).
  if (url.searchParams.get("inbounddiag") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string; callerId?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    const num = process.env.TELNYX_CALLER_ID || cfg.callerId || "";
    const nres = await fetch(`https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(num)}`, { headers: { Authorization: `Bearer ${key}` } });
    const nb = (await nres.json()) as { data?: Array<Record<string, unknown>> };
    const pn = nb.data?.[0] ?? null;
    const evRow = await db.resource.findFirst({ where: { category: "__telnyx_events__" } });
    let events: unknown[] = [];
    try { events = evRow?.description ? JSON.parse(evRow.description) : []; } catch { /* none */ }
    // What is the Call Control app actually configured to do?
    const cfg2 = cfg as { ccAppId?: string };
    let ccApp: unknown = null;
    if (cfg2.ccAppId) {
      const ares = await fetch(`https://api.telnyx.com/v2/call_control_applications/${cfg2.ccAppId}`, { headers: { Authorization: `Bearer ${key}` } });
      const ab = (await ares.json()) as { data?: Record<string, unknown> };
      const a = ab.data;
      ccApp = a ? { name: a.application_name, webhook: a.webhook_event_url, active: a.active, api_version: a.webhook_api_version } : `lookup failed ${ares.status}`;
    }
    // PSTN fallback = env override ONLY (Jon 2026-10-09: never ring personal
    // numbers — CRM browsers are the ring target). Presence shows who's awake.
    const fallback = process.env.TELNYX_FALLBACK_NUMBER ? "env:" + process.env.TELNYX_FALLBACK_NUMBER : "";
    const cfgA = cfg as { agents?: Record<string, { sipUser?: string; lastSeen?: string }> };
    const browserPresence = Object.entries(cfgA.agents ?? {}).map(([name, a]) => {
      const seen = a.lastSeen ? Date.now() - Date.parse(a.lastSeen) : null;
      return { agent: name, sipUser: a.sipUser, lastSeen: a.lastSeen ?? "never", awake: seen !== null && seen < 5 * 60_000 ? "🟢 will ring" : "⚪ asleep — won't be dialed" };
    });
    return NextResponse.json({
      ok: true, number: num,
      numberInfo: pn ? { status: pn.status, connection_id: pn.connection_id, connection_name: pn.connection_name, messaging_profile_id: pn.messaging_profile_id ?? null, emergency: undefined } : "NOT FOUND",
      webrtcConnection: cfg.connId ?? null,
      callControlApp: ccApp,
      fallbackWouldRing: fallback || "(none — by design: CRM browsers only; missed calls get the auto text-back)",
      browserPresence,
      recentWebhookEvents: events,
      hint: "Call the number with /crm open (hard refresh first), then run this again — the events list shows exactly what Telnyx did.",
    });
  }

  // 💬 SMS setup: create a "War Room SMS" messaging profile and attach every
  // War-Room-connection number to it (text-back + CRM texting need this —
  // numbers moved from Direct REI arrive with no messaging profile).
  // ?smssetup=1 dry-run / &commit=1 applies.
  if (url.searchParams.get("smssetup") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const commit = url.searchParams.get("commit") === "1";
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string; ccAppId?: string; msgProfileId?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    if (!cfg.ccAppId) return NextResponse.json({ ok: false, error: "run ?inboundsetup2=1 first" });
    const tx = async (path: string, init?: RequestInit) => {
      const res = await fetch(`https://api.telnyx.com/v2${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });
      const text = await res.text();
      let body: unknown; try { body = JSON.parse(text); } catch { body = text; }
      return { ok: res.ok, status: res.status, body, text };
    };
    const steps: string[] = [];
    // 1. ensure the profile exists
    if (!cfg.msgProfileId) {
      const list = await tx("/messaging_profiles?page[size]=50");
      const lb = list.body as { data?: Array<{ id?: string; name?: string }> };
      const existing = lb.data?.find((p) => p.name === "War Room SMS");
      if (existing?.id) { cfg.msgProfileId = existing.id; steps.push("profile exists"); }
      else if (commit) {
        const mk = await tx("/messaging_profiles", { method: "POST", body: JSON.stringify({ name: "War Room SMS", enabled: true, whitelisted_destinations: ["US"] }) });
        const mb = mk.body as { data?: { id?: string } };
        if (!mk.ok || !mb.data?.id) return NextResponse.json({ ok: false, error: `profile create refused (${mk.status}): ${mk.text.slice(0, 180)}`, steps });
        cfg.msgProfileId = mb.data.id; steps.push("profile created");
      } else steps.push("would create profile 'War Room SMS'");
    } else steps.push("profile known");
    // 2. attach every number on our connections that lacks it
    const nums = await tx("/phone_numbers?page[size]=250");
    const nb = nums.body as { data?: Array<{ id?: string; phone_number?: string; connection_id?: string; messaging_profile_id?: string | null }> };
    const ours = new Set([cfg.connId, cfg.ccAppId].filter(Boolean));
    const report = { attached: [] as string[], already: [] as string[], wouldAttach: [] as string[], campaignNote: "US A2P SMS needs the number on a 10DLC campaign — check Telnyx → Messaging → 10DLC after attaching; texts may be carrier-blocked until then." };
    for (const n of nb.data ?? []) {
      if (!ours.has(String(n.connection_id ?? ""))) continue;
      const num = n.phone_number ?? ""; if (!num || !n.id) continue;
      if (n.messaging_profile_id && n.messaging_profile_id === cfg.msgProfileId) { report.already.push(num); continue; }
      if (commit && cfg.msgProfileId) {
        const r = await tx(`/phone_numbers/${n.id}/messaging`, { method: "PATCH", body: JSON.stringify({ messaging_profile_id: cfg.msgProfileId }) });
        if (r.ok) report.attached.push(num); else report.wouldAttach.push(`${num} (failed ${r.status}: ${r.text.slice(0, 120)})`);
      } else report.wouldAttach.push(num);
    }
    await db.resource.update({ where: { id: row!.id }, data: { description: JSON.stringify(cfg) } });
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", profileId: cfg.msgProfileId ?? null, steps, ...report });
  }

  // ☎️ Inbound v2 (the "call cannot be completed" fix): a Call Control app
  // owns the number; our webhook answers and TRANSFERS to the WebRTC
  // credential's SIP address — deterministic routing, missed-call text-back
  // when the browser doesn't pick up. ?inboundsetup2=1
  if (url.searchParams.get("inboundsetup2") === "1") {
    const key = process.env.TELNYX_API_KEY;
    if (!key) return NextResponse.json({ ok: false, error: "no TELNYX_API_KEY" });
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string; credId?: string; callerId?: string; ccAppId?: string; sipUser?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    if (!cfg.connId) return NextResponse.json({ ok: false, error: "run ?telnyxprobe=1 first" });
    const tx = async (path: string, init?: RequestInit) => {
      const res = await fetch(`https://api.telnyx.com/v2${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });
      const text = await res.text();
      let body: unknown; try { body = JSON.parse(text); } catch { body = text; }
      return { ok: res.ok, status: res.status, body, text };
    };
    const steps: string[] = [];
    // the credential's SIP username (we didn't store it at creation)
    if (!cfg.sipUser) {
      const cc = await tx(`/credential_connections/${cfg.connId}`);
      const cb = cc.body as { data?: { user_name?: string } };
      cfg.sipUser = cb.data?.user_name ?? "";
      steps.push(cfg.sipUser ? `sip user: ${cfg.sipUser}` : `sip user lookup failed ${cc.status}`);
    }
    if (!cfg.ccAppId) {
      const app = await tx("/call_control_applications", { method: "POST", body: JSON.stringify({ application_name: "War Room Inbound", webhook_event_url: `${APP_URL}/api/telnyx/call` }) });
      const ab = app.body as { data?: { id?: string } };
      if (!app.ok || !ab.data?.id) return NextResponse.json({ ok: false, error: `call control app refused (${app.status}): ${app.text.slice(0, 180)}`, steps });
      cfg.ccAppId = ab.data.id;
      steps.push("call control app created");
    } else steps.push("call control app exists");
    const num = process.env.TELNYX_CALLER_ID || cfg.callerId || "";
    const look = await tx(`/phone_numbers?filter[phone_number]=${encodeURIComponent(num)}`);
    const lb = look.body as { data?: Array<{ id?: string }> };
    const pn = lb.data?.[0];
    if (!pn?.id) return NextResponse.json({ ok: false, error: `number ${num} not found`, steps });
    const assign = await tx(`/phone_numbers/${pn.id}`, { method: "PATCH", body: JSON.stringify({ connection_id: cfg.ccAppId }) });
    steps.push(assign.ok ? `number ${num} → call control app` : `assign failed ${assign.status}: ${assign.text.slice(0, 160)}`);
    const description = JSON.stringify(cfg);
    await db.resource.update({ where: { id: row!.id }, data: { description } });
    return NextResponse.json({ ok: assign.ok && !!cfg.sipUser, steps, inboundNumber: num, sipUser: cfg.sipUser });
  }

  // ☎️ Inbound setup: point TELNYX_CALLER_ID at the WebRTC credential
  // connection (so browsers ring) + aim its webhooks at /api/telnyx/call
  // (so missed calls trigger the text-back). Idempotent.
  if (url.searchParams.get("inboundsetup") === "1") {
    const key = process.env.TELNYX_API_KEY;
    const row = await db.resource.findFirst({ where: { category: "__telnyx_webrtc__" } });
    let cfg: { connId?: string; callerId?: string } = {};
    try { cfg = row?.description ? JSON.parse(row.description) : {}; } catch { /* none */ }
    const num = process.env.TELNYX_CALLER_ID || cfg.callerId;
    if (!key || !num) return NextResponse.json({ ok: false, error: "TELNYX_API_KEY missing or no caller number known" });
    if (!cfg.connId) return NextResponse.json({ ok: false, error: "WebRTC not provisioned yet — run ?telnyxprobe=1 first" });
    const tx = async (path: string, init?: RequestInit) => {
      const res = await fetch(`https://api.telnyx.com/v2${path}`, { ...init, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" } });
      return { ok: res.ok, status: res.status, text: (await res.text()).slice(0, 300) };
    };
    // find the number's id
    const look = await fetch(`https://api.telnyx.com/v2/phone_numbers?filter[phone_number]=${encodeURIComponent(num)}`, { headers: { Authorization: `Bearer ${key}` } });
    const lb = (await look.json()) as { data?: Array<{ id?: string; connection_id?: string }> };
    const pn = lb.data?.[0];
    if (!pn?.id) return NextResponse.json({ ok: false, error: `number ${num} not found on this Telnyx account` });
    const steps: string[] = [`number found (was connection ${pn.connection_id ?? "none"})`];
    const assign = await tx(`/phone_numbers/${pn.id}`, { method: "PATCH", body: JSON.stringify({ connection_id: cfg.connId }) });
    steps.push(assign.ok ? "number → WebRTC connection (browsers will ring)" : `assign failed ${assign.status}: ${assign.text}`);
    const hook = await tx(`/credential_connections/${cfg.connId}`, { method: "PATCH", body: JSON.stringify({ webhook_event_url: `${APP_URL}/api/telnyx/call` }) });
    steps.push(hook.ok ? "webhooks → /api/telnyx/call (missed-call text-back armed)" : `webhook failed ${hook.status}: ${hook.text}`);
    return NextResponse.json({ ok: assign.ok && hook.ok, steps, inboundNumber: num });
  }

  // 🧪 Telnyx browser-dialer probe: provisioning + token mint, headless.
  if (url.searchParams.get("telnyxprobe") === "1") {
    const { provisionAndToken } = await import("@/lib/telnyx-webrtc");
    const r = await provisionAndToken();
    return NextResponse.json({ ok: !r.error, steps: r.steps, callerId: r.callerId ?? null, tokenMinted: !!r.token, error: r.error ?? null });
  }

  // 🧪 CRM self-test: run every query the CRM pages run, report pass/fail.
  if (url.searchParams.get("crmselftest") === "1") {
    const out: Record<string, string> = {};
    const t = async (name: string, fn: () => Promise<unknown>) => {
      try { const v = await fn(); out[name] = `✅ ${typeof v === "number" ? v : Array.isArray(v) ? v.length : "ok"}`; }
      catch (e) { out[name] = `❌ ${String(e).slice(0, 160)}`; }
    };
    const { readPipelines } = await import("@/lib/crm");
    const { readSnippets, readSequences, readSeqState } = await import("@/lib/crm-templates");
    await t("pipelines", async () => (await readPipelines()).length);
    await t("groupBy", async () => (await db.crmOpportunity.groupBy({ by: ["stage"], where: { archivedAt: null, pipeline: "🔥 AQM: Jon & Mitch" }, _count: { _all: true }, _sum: { value: true } })).length);
    await t("boardCols", async () => (await db.crmOpportunity.findMany({ where: { archivedAt: null, pipeline: { in: ["", "War Room"] }, stage: "new" }, include: { contact: { select: { name: true, phone: true } } }, take: 5 })).length);
    await t("oppCard", async () => {
      const o = await db.crmOpportunity.findFirst({ where: { archivedAt: null }, include: { contact: true } });
      if (!o) return 0;
      await db.crmEvent.findMany({ where: { contactId: o.contactId }, orderBy: { at: "desc" }, take: 5 });
      await db.crmParty.findMany({ where: { oppId: o.id } });
      return 1;
    });
    await t("dialerQueue", async () => (await db.crmOpportunity.findMany({ where: { archivedAt: null, nextFollowUp: { not: "", lte: new Date().toISOString().slice(0, 10) } }, include: { contact: true }, take: 5 })).length);
    await t("tasks", async () => db.crmTask.count());
    await t("appts", async () => db.crmAppointment.count());
    await t("snippets", async () => (await readSnippets()).length);
    await t("sequences", async () => (await readSequences()).length);
    await t("seqState", async () => Object.keys(await readSeqState()).length);
    await t("counts", async () => db.crmOpportunity.count({ where: { archivedAt: null } }));
    return NextResponse.json({ ok: !Object.values(out).some((v) => v.startsWith("❌")), checks: out });
  }

  // 🔀 Sync the 4 approved GHL pipelines (names + exact stage order) into the
  // CRM's pipeline definitions — the board renders THESE columns per pipeline.
  if (url.searchParams.get("ghlpipesync") === "1") {
    const { getPipelines } = await import("@/lib/reireply");
    const { writeGhlPipelines, stageSlug } = await import("@/lib/crm");
    const APPROVED = [/signed/i, /sell\s*land/i, /jon\s*&\s*mitch/i, /jraq.*nick|nick/i];
    const pls = await getPipelines();
    const plBody = pls.body as { pipelines?: Array<{ id: string; name: string; stages?: Array<{ id: string; name: string }> }> };
    const list = (plBody.pipelines ?? []).filter((p) => APPROVED.some((rx) => rx.test(p.name)))
      .map((p) => ({ name: p.name, stages: (p.stages ?? []).map((st) => ({ key: stageSlug(st.name), label: st.name })) }));
    await writeGhlPipelines(list);
    return NextResponse.json({ ok: true, pipelines: list.map((p) => ({ name: p.name, stages: p.stages.length })) });
  }

  // Paginated GHL opportunity fetch — the 100-row cap was silently dropping
  // leads (DS: Signed looked wrong, AQM/JrAQ pinned at exactly 100).
  async function fetchAllOpps(searchOpportunities: (pid: string, extra?: Record<string, string>) => Promise<{ ok: boolean; body: unknown }>, pid: string): Promise<Array<Record<string, unknown>>> {
    const all: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= 10; page++) {
      const res = await searchOpportunities(pid, { page: String(page) });
      if (!res.ok) break;
      const body = res.body as { opportunities?: Array<Record<string, unknown>>; meta?: { nextPage?: number | null } };
      const batch = body.opportunities ?? [];
      all.push(...batch);
      if (batch.length < 100 || body.meta?.nextPage == null && batch.length < 100) break;
      if (batch.length < 100) break;
    }
    return all;
  }

  // GHL → Seller CRM import v2 (Jon 2026-10-07: ONLY DS: Signed, DS: Sell
  // Land, AQM Jon & Mitch, JrAQ: Nick — per respective user, GHL-like stages).
  // ?ghlimport=1 dry / &commit=1. Idempotent: existing opps UPDATE stage/rep;
  // previously-imported opps from non-approved pipelines get archived.
  if (url.searchParams.get("ghlimport") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { searchOpportunities, ghlGet, getPipelines } = await import("@/lib/reireply");
    const { AGENTS } = await import("@/lib/crm-sync");
    const { logCrmEvent } = await import("@/lib/crm");
    const APPROVED = [/signed/i, /sell\s*land/i, /jon\s*&\s*mitch/i, /jraq.*nick|nick/i];
    const pls = await getPipelines();
    const plBody = pls.body as { pipelines?: Array<{ id: string; name: string; stages?: Array<{ id: string; name: string }> }> };
    let pipelines = (plBody.pipelines ?? []).filter((p) => APPROVED.some((rx) => rx.test(p.name)));
    const pipeIdx = url.searchParams.get("pipe");
    if (pipeIdx != null) pipelines = pipelines.filter((_, i) => i === Number(pipeIdx));
    const stageName = new Map<string, string>();
    for (const p of plBody.pipelines ?? []) for (const st of p.stages ?? []) stageName.set(st.id, st.name);
    // GHL parity: keep the EXACT pipeline + stage (slug of GHL's stage name),
    // then run the streamlining aliases so a re-import can't resurrect retired
    // stages (Jon's 2026-10-08 pipeline merge).
    const { stageSlug } = await import("@/lib/crm");
    const { ACQ_STAGE_ALIASES: acqAlias, DS_STAGE_ALIASES: dsAlias, PIPELINE_ALIASES: plAlias } = await import("@/lib/stage-aliases");
    const mapStage = (n: string, pipeName: string) => {
      const slug = n ? stageSlug(n) : "contacted";
      if (/AQ/i.test(pipeName) && acqAlias[slug]) return acqAlias[slug];
      if (/Signed|Sell Land|DS:/i.test(pipeName) && dsAlias[slug]) return dsAlias[slug];
      return slug;
    };
    const repByCrm = new Map(AGENTS.map((a) => [a.crm, a.first]));
    const users = await db.user.findMany({ where: { active: true }, select: { name: true } });
    // BUG FIX (Enrico-owns-everything): startsWith("") matches EVERYONE, so an
    // unmapped GHL owner used to resolve to whatever user came first in the
    // table. Guard the empty lookup and fall back to GHL's own user directory.
    const fullName = (first: string) => (first ? users.find((u) => u.name.toLowerCase().startsWith(first))?.name ?? "" : "");
    const { listCrmUsers } = await import("@/lib/reireply");
    const ghlUsers = await listCrmUsers().catch(() => ({ users: [] as Array<{ id: string; name: string }> }));
    const ghlName = new Map(ghlUsers.users.map((u) => [u.id, u.name]));
    const resolveOwner = (ghlUserId: string, pipeName: string) => {
      const mapped = fullName(repByCrm.get(ghlUserId) ?? "");
      if (mapped) return mapped;
      const gname = ghlName.get(ghlUserId) ?? "";
      if (gname) {
        const local = fullName(gname.trim().split(/\s+/)[0].toLowerCase());
        return local || gname; // show the real GHL owner even without a War Room account
      }
      return /nick/i.test(pipeName) ? (fullName("nicholas") || fullName("nick") || "Nicholas Fair") : "";
    };
    type Row = { ghlOppId: string; ghlContactId: string; name: string; phone: string; email: string; title: string; value: number | null; rep: string; stage: string; pipeline: string; closedAt: string };
    const rows: Row[] = [];
    const pipeStatus: Record<string, Record<string, number>> = {};
    // GHL hands back spreadsheet-float phones ("6154573917.0") for list uploads —
    // 57 live contacts were unreachable that way (crm-enhancer 2026-10-19).
    const { toE164US } = await import("@/lib/crm-shared");
    for (const p of pipelines) {
      const opps = await fetchAllOpps(searchOpportunities, p.id);
      pipeStatus[p.name] = {};
      for (const o of opps) {
        const status = String(o.status ?? "");
        pipeStatus[p.name][status] = (pipeStatus[p.name][status] ?? 0) + 1;
        // Signed pipeline also pulls won/lost (Jon 2026-10-08): DEAL WON +
        // DEAL DIED are the company's money history. Other pipelines: open only.
        if (status !== "open" && !(/signed/i.test(p.name) && ["won", "lost", "abandoned"].includes(status))) continue;
        const contact = (o.contact ?? {}) as { id?: string; name?: string; phone?: string; email?: string };
        const ghlStage = stageName.get(String(o.pipelineStageId ?? "")) ?? "";
        // "respective user": GHL owner wins; JrAQ: Nick pipeline defaults to Nicholas
        const rep = resolveOwner(String(o.assignedTo ?? ""), p.name);
        rows.push({
          ghlOppId: String(o.id ?? ""), ghlContactId: String(contact.id ?? o.contactId ?? ""),
          name: String(contact.name ?? o.name ?? "—"), phone: toE164US(contact.phone) || String(contact.phone ?? ""), email: String(contact.email ?? ""),
          title: String(o.name ?? contact.name ?? "Imported opportunity"),
          value: o.monetaryValue != null ? Number(o.monetaryValue) : null,
          rep, stage: mapStage(ghlStage, p.name), pipeline: plAlias[p.name] ?? p.name,
          closedAt: ["won", "lost", "abandoned"].includes(status) ? String((o as { updatedAt?: string }).updatedAt ?? "") : "",
        });
      }
    }
    let contacts = 0, opps = 0, notes = 0, updated = 0, archived = 0;
    if (commit) {
      const byGhlContact = new Map<string, string>();
      for (const r of rows) {
        if (!r.ghlOppId) continue;
        let contactId = r.ghlContactId ? byGhlContact.get(r.ghlContactId) : undefined;
        if (!contactId) {
          const existing = r.ghlContactId ? await db.crmContact.findFirst({ where: { ghlId: r.ghlContactId } }) : null;
          if (existing) contactId = existing.id;
          else {
            const created = await db.crmContact.create({ data: { name: r.name, phone: r.phone, email: r.email, source: "GHL import", assignedTo: r.rep, ghlId: r.ghlContactId } });
            contactId = created.id; contacts++;
          }
          if (r.ghlContactId) byGhlContact.set(r.ghlContactId, contactId);
        }
        const dupOpp = await db.crmOpportunity.findFirst({ where: { ghlId: r.ghlOppId } });
        if (dupOpp) {
          const fdPrev = (dupOpp.formData ?? {}) as Record<string, unknown>;
          // 🚫 never resurrect a DNC'd lead (Jon 2026-10-13): if the contact is
          // tagged dnc, keep it parked in the DNC pipeline and preserve the tag.
          const dncRow = await db.crmContact.findUnique({ where: { id: contactId }, select: { tags: true } });
          const isDnc = /\bdnc\b/i.test(dncRow?.tags ?? "");
          await db.crmOpportunity.update({ where: { id: dupOpp.id }, data: isDnc
            ? { pipeline: "🚫 DNC List", stage: "dnc", tags: "ghl-import,dnc", archivedAt: null }
            : { pipeline: r.pipeline, stage: r.stage, assignedTo: r.rep || dupOpp.assignedTo, tags: "ghl-import", archivedAt: null, ...(r.value != null && dupOpp.value == null ? { value: r.value } : {}), ...(r.closedAt ? { formData: { ...fdPrev, __closedAt: r.closedAt } } : {}) } });
          updated++;
          continue;
        }
        const opp = await db.crmOpportunity.create({ data: { contactId, title: r.title.slice(0, 160), pipeline: r.pipeline, stage: r.stage, value: r.value, assignedTo: r.rep, ghlId: r.ghlOppId, tags: "ghl-import", ...(r.closedAt ? { formData: { __closedAt: r.closedAt } } : {}) } });
        await logCrmEvent({ contactId, oppId: opp.id, kind: "system", body: `Imported from GHL — ${r.pipeline}`, actor: "ghl-import" });
        opps++;
      }
      // archive earlier imports that came from pipelines Jon excluded
      // (skipped on partial &pipe=N runs — only a full sweep can judge strays)
      if (pipeIdx == null) {
        const keep = new Set(rows.map((r) => r.ghlOppId));
        const stray = await db.crmOpportunity.findMany({ where: { ghlId: { not: "" }, archivedAt: null, tags: { contains: "ghl-import" } }, select: { id: true, ghlId: true } });
        for (const s2 of stray) {
          if (keep.has(s2.ghlId)) continue;
          await db.crmOpportunity.update({ where: { id: s2.id }, data: { archivedAt: new Date(), stage: "nurture" } });
          archived++;
        }
      }
    }
    const perRep: Record<string, number> = {};
    for (const r of rows) perRep[r.rep || "unassigned"] = (perRep[r.rep || "unassigned"] ?? 0) + 1;
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", pipelinesMatched: pipelines.map((p) => p.name), openOpps: rows.length, pipeStatusInGhl: pipeStatus, perRep, contactsCreated: contacts, oppsCreated: opps, oppsUpdated: updated, strayArchived: archived, notesImported: notes, sample: rows.slice(0, 10) });
  }

  // 🪦→🆕 Revive Dead → Kyle's pipeline (Jon 2026-10-16): import GHL "JrAQ:
  // Revive Dead" leads from ONLY the 5 DQ/ABANDON stages in his screenshot, land
  // them in Kyle's War Room pipeline at the FIRST (NEW) stage. ?kyledead=1 dry /
  // &commit=1. Tagged "revive-dead" (NOT "ghl-import") so the ghlimport stray
  // sweep never archives them. Idempotent by ghlId.
  if (url.searchParams.get("kyledead") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { searchOpportunities, getPipelines } = await import("@/lib/reireply");
    const { logCrmEvent, readPipelines } = await import("@/lib/crm");
    const pls = await getPipelines();
    const plBody = pls.body as { pipelines?: Array<{ id: string; name: string; stages?: Array<{ id: string; name: string }> }> };
    const src = (plBody.pipelines ?? []).find((p) => /revive\s*dead/i.test(p.name));
    if (!src) return NextResponse.json({ ok: false, error: "GHL 'Revive Dead' pipeline not found", ghlPipelines: (plBody.pipelines ?? []).map((p) => p.name) });
    const stageName = new Map<string, string>();
    for (const st of src.stages ?? []) stageName.set(st.id, st.name);
    // ONLY the 5 stages Jon screenshotted:
    const TARGETS = [/overpriced|rejected\s*listing/i, /changed\s*mind|no\s*urgency/i, /no\s*comps|bad\s*area|bad\s*lot/i, /heavy\s*resistance/i, /no\s*interest/i];
    const matchTarget = (n: string) => TARGETS.some((rx) => rx.test(n));
    // Kyle's War Room pipeline + its first (NEW) stage key.
    const wrPipes = await readPipelines();
    const kyle = wrPipes.find((p) => /kyle/i.test(p.name));
    if (!kyle) return NextResponse.json({ ok: false, error: "Kyle's War Room pipeline not found", warRoomPipelines: wrPipes.map((p) => p.name) });
    const newStage = kyle.stages[0]?.key ?? "new";
    const allOpps = await fetchAllOpps(searchOpportunities, src.id);
    const perStage: Record<string, number> = {};
    const matchedStages: Record<string, number> = {};
    type RRow = { ghlOppId: string; ghlContactId: string; name: string; phone: string; email: string; title: string; origStage: string };
    const rows: RRow[] = [];
    const { toE164US } = await import("@/lib/crm-shared");
    for (const o of allOpps) {
      const sname = stageName.get(String(o.pipelineStageId ?? "")) ?? "(unknown)";
      perStage[sname] = (perStage[sname] ?? 0) + 1;
      if (!matchTarget(sname)) continue;
      matchedStages[sname] = (matchedStages[sname] ?? 0) + 1;
      const contact = (o.contact ?? {}) as { id?: string; name?: string; phone?: string; email?: string };
      rows.push({
        ghlOppId: String(o.id ?? ""), ghlContactId: String(contact.id ?? o.contactId ?? ""),
        name: String(contact.name ?? o.name ?? "—"), phone: String(contact.phone ?? ""), email: String(contact.email ?? ""),
        title: String(o.name ?? contact.name ?? "Imported lead"), origStage: sname,
      });
    }
    let contacts = 0, created = 0, updated = 0, skippedDnc = 0;
    if (commit) {
      const byGhlContact = new Map<string, string>();
      for (const r of rows) {
        if (!r.ghlOppId) continue;
        let contactId = r.ghlContactId ? byGhlContact.get(r.ghlContactId) : undefined;
        if (!contactId) {
          const ex = r.ghlContactId ? await db.crmContact.findFirst({ where: { ghlId: r.ghlContactId } }) : null;
          // 🚫 compliance: never hand Kyle a contact we've DNC'd (they told us to stop).
          if (ex && /\bdnc\b/i.test(ex.tags ?? "")) { skippedDnc++; continue; }
          if (ex) contactId = ex.id;
          else { const c = await db.crmContact.create({ data: { name: r.name, phone: r.phone, email: r.email, source: "GHL Revive Dead", assignedTo: "Kyle Brown", ghlId: r.ghlContactId } }); contactId = c.id; contacts++; }
          if (r.ghlContactId) byGhlContact.set(r.ghlContactId, contactId);
        }
        const dup = await db.crmOpportunity.findFirst({ where: { ghlId: r.ghlOppId } });
        if (dup) {
          await db.crmOpportunity.update({ where: { id: dup.id }, data: { pipeline: kyle.name, stage: newStage, assignedTo: "Kyle Brown", tags: "revive-dead", archivedAt: null } });
          updated++;
        } else {
          const opp = await db.crmOpportunity.create({ data: { contactId, title: r.title.slice(0, 160), pipeline: kyle.name, stage: newStage, assignedTo: "Kyle Brown", ghlId: r.ghlOppId, tags: "revive-dead" } });
          await logCrmEvent({ contactId, oppId: opp.id, kind: "system", body: `Imported from GHL Revive Dead — was "${r.origStage}"`, actor: "revive-import" });
          created++;
        }
      }
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", sourcePipeline: src.name, kylePipeline: kyle.name, newStageKey: newStage, totalInGhlPipeline: allOpps.length, ghlStageBreakdown: perStage, matchedStages, matchedForImport: rows.length, contactsCreated: contacts, oppsCreated: created, oppsUpdated: updated, skippedDnc, sample: rows.slice(0, 8).map((r) => ({ name: r.name, wasStage: r.origStage })) });
  }

  // 🏠 Backfill ADDRESSES on Kyle's revive-dead leads (Jon 2026-10-19: "a lot of
  // addresses still not on his leads — they should've synced from GHL"). The
  // kyledead import only pulled name/phone/email, never the property address. This
  // pulls each GHL contact's full record and writes the address onto our contact +
  // the opp card title. ?kyleaddr=1 = DRY (coverage + sample GHL fields);
  // &commit=1 = backfill. &limit=N (default 60) keeps each run under Vercel's 60s;
  // re-run until remaining=0. &pl=<pipeline name> to target a different pipeline.
  if (url.searchParams.get("kyleaddr") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const limit = Math.max(1, Math.min(120, Number(url.searchParams.get("limit")) || 60));
    const { readPipelines } = await import("@/lib/crm");
    const { ghlGet } = await import("@/lib/reireply");
    const wrPipes = await readPipelines();
    const plName = url.searchParams.get("pl") || wrPipes.find((p) => /kyle/i.test(p.name))?.name;
    if (!plName) return NextResponse.json({ ok: false, error: "Kyle's pipeline not found", pipelines: wrPipes.map((p) => p.name) });
    // All opps in the pipeline + their contact's current address/ghlId.
    const opps = await db.crmOpportunity.findMany({
      where: { pipeline: plName, archivedAt: null },
      select: { id: true, title: true, contactId: true, contact: { select: { id: true, name: true, address: true, ghlId: true } } },
    });
    const total = opps.length;
    // A REAL address has a street number + a letter (e.g. "123 Main St, …"); a bare
    // "—", "N/A", a ZIP alone, or a person's name does NOT count (Jon 2026-10-19:
    // the cards show a placeholder, not a real address).
    const isRealAddr = (s: string) => { const t = (s || "").trim(); return t.length >= 6 && /\d/.test(t) && /[a-z]/i.test(t) && !/^n\/?a$/i.test(t); };
    const withAddr = opps.filter((o) => isRealAddr(o.contact?.address ?? "")).length;
    const placeholderAddr = opps.filter((o) => { const a = (o.contact?.address ?? "").trim(); return a && !isRealAddr(a); }).length;
    const sampleAddrs = opps.slice(0, 12).map((o) => ({ name: o.contact?.name, address: o.contact?.address || "(blank)", real: isRealAddr(o.contact?.address ?? "") }));
    const missing = opps.filter((o) => !isRealAddr(o.contact?.address ?? ""));
    const missingWithGhl = missing.filter((o) => (o.contact?.ghlId ?? "").trim());
    const missingNoGhl = missing.length - missingWithGhl.length;

    // Build "street, City, ST ZIP" from a GHL contact record. GHL sometimes returns
    // the literal strings "undefined"/"null" for empty fields — treat those as blank
    // (otherwise they get written as a bogus address, e.g. address1 "undefined").
    const g = (c: Record<string, unknown>, k: string) => { const v = String((c?.[k] ?? "") || "").trim(); return /^(undefined|null)$/i.test(v) ? "" : v; };
    const buildAddr = (c: Record<string, unknown>): string => {
      const line1 = g(c, "address1");
      const csz = [g(c, "city"), [g(c, "state"), g(c, "postalCode")].filter(Boolean).join(" ")].filter(Boolean).join(", ");
      return [line1, csz].filter(Boolean).join(", ").trim();
    };

    if (!commit) {
      // DRY: show coverage + fetch a few GHL contacts so we can see where the
      // address actually lives (standard fields vs custom fields).
      const sample: Array<Record<string, unknown>> = [];
      for (const o of missingWithGhl.slice(0, 5)) {
        const r = await ghlGet(`/contacts/${o.contact!.ghlId}`);
        const c = ((r.body as { contact?: Record<string, unknown> })?.contact ?? {}) as Record<string, unknown>;
        sample.push({
          name: o.contact!.name, ghlStatus: r.status,
          address1: c.address1 ?? null, city: c.city ?? null, state: c.state ?? null, postalCode: c.postalCode ?? null,
          built: buildAddr(c),
          customFieldCount: Array.isArray(c.customFields) ? (c.customFields as unknown[]).length : 0,
        });
      }
      return NextResponse.json({ ok: true, mode: "DRY RUN", pipeline: plName, total, realAddress: withAddr, placeholderAddress: placeholderAddr, missingOrPlaceholder: missing.length, missingButHaveGhlId: missingWithGhl.length, missingNoGhlId: missingNoGhl, sampleCurrentAddresses: sampleAddrs, sampleFromGhl: sample });
    }

    // COMMIT: backfill up to `limit` contacts this run (dedupe by contactId).
    const seen = new Set<string>();
    let fetched = 0, updatedContacts = 0, updatedTitles = 0, stillBlankInGhl = 0, ghlErrors = 0, cleanedJunk = 0;
    for (const o of missingWithGhl) {
      if (updatedContacts + stillBlankInGhl + ghlErrors >= limit) break;
      const cid = o.contact!.id;
      if (seen.has(cid)) continue;
      seen.add(cid);
      const r = await ghlGet(`/contacts/${o.contact!.ghlId}`);
      fetched++;
      if (!r.ok) { ghlErrors++; continue; }
      const c = ((r.body as { contact?: Record<string, unknown> })?.contact ?? {}) as Record<string, unknown>;
      const addr = buildAddr(c);
      if (isRealAddr(addr)) {
        await db.crmContact.update({ where: { id: cid }, data: { address: addr } });
        updatedContacts++;
        const titleIsPlaceholder = !o.title || o.title === o.contact!.name || /imported lead/i.test(o.title);
        if (titleIsPlaceholder) { await db.crmOpportunity.update({ where: { id: o.id }, data: { title: addr.slice(0, 160) } }); updatedTitles++; }
      } else {
        // GHL has no real address for this lead. Scrub any junk placeholder we have
        // (e.g. a literal "undefined") so the card shows a clean blank, not garbage.
        stillBlankInGhl++;
        const cur = (o.contact!.address ?? "").trim();
        if (cur && !isRealAddr(cur)) { await db.crmContact.update({ where: { id: cid }, data: { address: "" } }); cleanedJunk++; }
      }
    }
    const remaining = Math.max(0, missingWithGhl.length - seen.size);
    return NextResponse.json({ ok: true, mode: "COMMITTED", pipeline: plName, total, hadRealAddressBefore: withAddr, processedThisRun: fetched, addressesRecovered: updatedContacts, titlesUpdated: updatedTitles, noAddressInGhl: stillBlankInGhl, junkCleaned: cleanedJunk, ghlErrors, contactsRemaining: remaining, note: remaining > 0 ? `Re-run ?kyleaddr=1&commit=1 — ${remaining} contacts still to process.` : "All contacts processed." });
  }

  // 💰 GHL DEAL WON → the Deals board (Jon 2026-10-07: closed deals with
  // value per lead belong in the deals CRM). ?ghlwonimport=1 dry / &commit=1.
  if (url.searchParams.get("ghlwonimport") === "1") {
    const commit = url.searchParams.get("commit") === "1";
    const { searchOpportunities, getPipelines } = await import("@/lib/reireply");
    const pls = await getPipelines();
    const plBody = pls.body as { pipelines?: Array<{ id: string; name: string }> };
    const rows: Array<{ ghlId: string; name: string; value: number; wonAt: string; pipeline: string }> = [];
    for (const p of plBody.pipelines ?? []) {
      const opps = await fetchAllOpps(searchOpportunities, p.id);
      for (const o of opps) {
        if (String(o.status ?? "") !== "won") continue;
        const raw = (o.lastStatusChangeAt ?? o.updatedAt) as string | number | undefined;
        const ms = typeof raw === "number" ? raw : Date.parse(String(raw ?? 0));
        rows.push({ ghlId: String(o.id ?? ""), name: String(o.name ?? "—"), value: Number(o.monetaryValue ?? 0), wonAt: Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : "", pipeline: p.name });
      }
    }
    let created = 0;
    if (commit) {
      for (const r of rows) {
        const marker = `ghl:${r.ghlId}`;
        const dup = await db.deal.findFirst({ where: { source: marker }, select: { id: true } });
        if (dup) continue;
        await db.deal.create({ data: {
          address: `${r.name} (GHL won)`.slice(0, 160), status: "closed", active: true,
          soldPrice: r.value || null, assignmentFee: r.value || null, soldDate: r.wonAt,
          source: marker, notes: `Imported from GoHighLevel — DEAL WON in "${r.pipeline}"${r.value ? ` · $${r.value.toLocaleString()}` : ""}`,
        } });
        created++;
      }
    }
    return NextResponse.json({ ok: true, mode: commit ? "COMMITTED" : "DRY RUN", won: rows.length, totalValue: rows.reduce((a, b) => a + b.value, 0), created, rows: rows.slice(0, 20) });
  }

  // Read-only: GHL WON opportunities with the credited rep + value (Jon
  // 2026-10-07: see how much profit each rep has generated). ?ghlwon=1
  if (url.searchParams.get("ghlwon") === "1") {
    const { searchOpportunities } = await import("@/lib/reireply");
    const { AGENTS } = await import("@/lib/crm-sync");
    const PIPELINES = ["KkdpJx35dU4cLtYY9vXP", "8R4HDQD1nUGOUxGCxuCe", "Jm90sKZNvl8e5fKparhv"];
    const repByCrm = new Map(AGENTS.map((a) => [a.crm, a.first]));
    const rows: Array<{ name: string; value: number; rep: string; wonAt: string; pipeline: string }> = [];
    for (const pid of PIPELINES) {
      const res = await searchOpportunities(pid);
      if (!res.ok) continue;
      const body = res.body as { opportunities?: Array<Record<string, unknown>> };
      for (const o of body.opportunities ?? []) {
        if (String(o.status ?? "") !== "won") continue;
        const raw = (o.lastStatusChangeAt ?? o.lastStageChangeAt ?? o.updatedAt) as string | number | undefined;
        const ms = typeof raw === "number" ? raw : Date.parse(String(raw ?? 0));
        rows.push({
          name: String(o.name ?? "—"),
          value: Number(o.monetaryValue ?? 0),
          rep: repByCrm.get(String(o.assignedTo ?? "")) ?? String(o.assignedTo ?? "unassigned"),
          wonAt: Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString().slice(0, 10) : "",
          pipeline: pid.slice(0, 6),
        });
      }
    }
    rows.sort((a, b) => b.value - a.value);
    const perRep: Record<string, { deals: number; value: number }> = {};
    for (const r of rows) { const p = (perRep[r.rep] ??= { deals: 0, value: 0 }); p.deals++; p.value += r.value; }
    return NextResponse.json({ ok: true, won: rows.length, totalValue: rows.reduce((a, r) => a + r.value, 0), perRep, rows });
  }

  // Scorecard order + merge (Jon 2026-10-07): Signed Contract lands after
  // Offers Rejected; Quality Conversations retires into Completed Process
  // Calls (one human milestone — simpler for the team).
  if (url.searchParams.get("kpiorder") === "1") {
    const ORDER: Record<string, number> = {
      leads_generated: 10, outbound_calls: 20, connected_calls: 30, completed_process_calls: 40,
      leads_worked: 50, acq_talk_time: 60, offers_made: 70, acq_contracts_sent: 80,
      offers_rejected: 90, acq_signed: 100,
    };
    const out: string[] = [];
    for (const [key, sortOrder] of Object.entries(ORDER)) {
      const k = await db.kpi.findFirst({ where: { key } });
      if (k) { await db.kpi.update({ where: { id: k.id }, data: { sortOrder } }); out.push(`${k.name} → ${sortOrder}`); }
    }
    const qc = await db.kpi.findFirst({ where: { key: "quality_convos" } });
    if (qc && qc.active) { await db.kpi.update({ where: { id: qc.id }, data: { active: false } }); out.push("Quality Conversations retired (merged into Process Calls)"); }
    const pc = await db.kpi.findFirst({ where: { key: "completed_process_calls" } });
    if (pc) await db.kpi.update({ where: { id: pc.id }, data: { definition: "Goal 4/day (Nick 3): the FULL discovery call — condition, price they want, timeline — ending ready to underwrite. This IS the quality conversation; next stop is an offer. MANUAL." } });
    return NextResponse.json({ ok: true, done: out });
  }

  // One Signed Contract KPI (Jon 2026-10-07): retire the assignment/novation/
  // creative/listing split — count goes in ONE field, the TYPE goes in a note.
  if (url.searchParams.get("signedmerge") === "1") {
    const out: string[] = [];
    let k = await db.kpi.findFirst({ where: { key: "acq_signed" } });
    if (!k) {
      k = await db.kpi.create({ data: {
        key: "acq_signed", name: "Signed Contract", emoji: "✍️", category: "green", unit: "count",
        scope: "per_rep", roleKey: "acquisitions", cadence: "daily", goalKind: "tracked",
        definition: "How many contracts got SIGNED today — one number. Put the TYPE in the note (assignment / novation / creative / listing) and it shows on the report.",
      } });
      out.push("created Signed Contract (acq_signed)");
    }
    for (const key of ["acq_signed_assignment", "acq_signed_novation", "acq_signed_creative", "acq_signed_listing"]) {
      const old = await db.kpi.findFirst({ where: { key } });
      if (old && old.active) { await db.kpi.update({ where: { id: old.id }, data: { active: false } }); out.push(`${old.name} retired (history kept)`); }
    }
    return NextResponse.json({ ok: true, done: out });
  }

  // Move the phone KPIs (dials/connections/quality convos) onto the
  // ACQUISITIONS scorecard — Michelle & Nick are acquisitions, not cc_lm,
  // so the auto-fed numbers never showed on their pages (Jon 2026-10-07).
  if (url.searchParams.get("kpirolefix") === "1") {
    const out: string[] = [];
    for (const key of ["outbound_calls", "connected_calls", "quality_convos"]) {
      const k = await db.kpi.findFirst({ where: { key } });
      if (k) { await db.kpi.update({ where: { id: k.id }, data: { roleKey: "acquisitions" } }); out.push(`${k.name} → acquisitions`); }
    }
    return NextResponse.json({ ok: true, moved: out });
  }

  // Goal raise round 2 (Jon 2026-10-07): apply offers/contracts floors, stamp
  // the WHY into each KPI's definition, pro-rate Marie & Nick to 5h shifts
  // via standing per-rep Target overrides. Idempotent.
  if (url.searchParams.get("goalraise2") === "1") {
    const out: string[] = [];
    const RAISES: Record<string, number> = { offers_made: 3, acq_contracts_sent: 1 };
    for (const [key, goalValue] of Object.entries(RAISES)) {
      const k = await db.kpi.findFirst({ where: { key } });
      if (k) { await db.kpi.update({ where: { id: k.id }, data: { goalValue, goalKind: "at_least" } }); out.push(`${k.name} → ${goalValue}`); }
    }
    const WHY: Record<string, string> = {
      dev_conversations: "Goal 8/day (Marie 5): real buyer conversations move deals — MANUAL entry; you know a real convo when you have one.",
      buyers_contacted: "Goal 40 dials/day (Marie 25): ~20% connect rate is what produces 8 conversations. AUTO from the phone system.",
      answered_calls: "Goal 12/day (Marie 8): the honest middle metric between dials and conversations. AUTO from the phone system.",
      ds_talk_time: "Goal 90 min/day (Marie 60): 8 real conversations don't fit in less. AUTO from the phone system.",
      deals_sold: "Goal 5 sends/day (Marie 3): the cascade + packet made sending nearly free. MANUAL.",
      buyers_vetted: "Goal 2/day (Marie 1): 20 new agents + the lists mean no shortage. MANUAL.",
      buy_boxes_captured: "Goal 3/day (Marie 2): every vetted buyer should leave a buy box behind. MANUAL.",
      quality_convos: "Goal 12/day: more leads = more at-bats. AUTO — completed calls ≥2 min.",
      outbound_calls: "Goal 140 dials/day: lead volume supports it. AUTO from the phone system.",
      connected_calls: "Goal 100/day: scales with dials. AUTO from the phone system.",
      cc_talk_time: "Goal 75 min/day: matches the conversation raise. AUTO from the phone system.",
      completed_process_calls: "Goal 4/day (Nick 3): the land SOP's core motion — it deserves a floor. MANUAL.",
      offers_made: "Goal 3/day (Nick 2): more process calls → more offers. Land offers can wait 24–48h on developer pricing — log when made. MANUAL.",
      acq_contracts_sent: "Goal 1/day: one contract out the door every day. MANUAL (auto-counted when sent via CRM stage move).",
      acq_talk_time: "Goal 90 min/day (Nick ~57): time on the phone with sellers. AUTO (GHL for Michelle, browser dialer for Nick).",
    };
    for (const [key, definition] of Object.entries(WHY)) {
      const k = await db.kpi.findFirst({ where: { key } });
      if (k) await db.kpi.update({ where: { id: k.id }, data: { definition } });
    }
    out.push("definitions stamped");
    // 5-hour pro-rates (standing Target overrides; most-specific wins)
    const OVERRIDES: Array<{ first: string; goals: Record<string, number> }> = [
      { first: "marie", goals: { dev_conversations: 5, buyers_contacted: 25, answered_calls: 8, ds_talk_time: 3600, deals_sold: 3, buyers_vetted: 1, buy_boxes_captured: 2 } },
      { first: "nicholas", goals: { acq_talk_time: 3400, completed_process_calls: 3, offers_made: 2 } },
      { first: "nick", goals: { acq_talk_time: 3400, completed_process_calls: 3, offers_made: 2 } },
    ];
    for (const o of OVERRIDES) {
      const u = await db.user.findFirst({ where: { active: true, name: { startsWith: o.first, mode: "insensitive" } }, select: { id: true, name: true } });
      if (!u) { if (o.first === "marie") out.push("marie: USER NOT FOUND"); continue; }
      for (const [key, goalValue] of Object.entries(o.goals)) {
        const k = await db.kpi.findFirst({ where: { key }, select: { id: true } });
        if (!k) continue;
        const existing = await db.target.findFirst({ where: { kpiId: k.id, userId: u.id, period: null } });
        if (existing) await db.target.update({ where: { id: existing.id }, data: { goalValue } });
        else await db.target.create({ data: { kpiId: k.id, userId: u.id, period: null, goalValue } });
      }
      out.push(`${u.name}: ${Object.keys(o.goals).length} 5h-shift overrides`);
    }
    return NextResponse.json({ ok: true, done: out });
  }

  // Read-only: every KPI's goal + scope — feeds goal-raise planning.
  if (url.searchParams.get("kpigoals") === "1") {
    const kpis = await db.kpi.findMany({
      select: { key: true, name: true, scope: true, roleKey: true, cadence: true, unit: true, goalValue: true, goalKind: true, active: true },
      orderBy: [{ roleKey: "asc" }, { name: "asc" }],
    });
    return NextResponse.json({ ok: true, kpis });
  }

  // One-time: no mailers in this business (Jon 2026-10-07) — repoint the two
  // mail KPIs at Direct REI email replies, per side. Keys normalized so the
  // feed binds; names are what the tiles show.
  if (url.searchParams.get("mailkpifix") === "1") {
    const out: string[] = [];
    const taken = async (key: string) => !!(await db.kpi.findFirst({ where: { key }, select: { id: true } }));
    const seller = await db.kpi.findFirst({ where: { name: { in: ["Mailers Sent", "Direct Mail Sent"] } } });
    if (seller && !(await taken("seller_email_replies"))) { await db.kpi.update({ where: { id: seller.id }, data: { key: "seller_email_replies", name: "Seller Email Replies", emoji: "✉️", definition: "Sellers who replied by email — auto-fed from Direct REI email campaigns." } }); out.push(`${seller.key} → seller_email_replies`); }
    const buyer = await db.kpi.findFirst({ where: { name: { in: ["Mail Responses", "Direct Mail Responses"] }, key: { notIn: ["seller_email_replies", "buyer_email_replies"] } } });
    if (buyer) {
      if (await taken("buyer_email_replies")) { await db.kpi.update({ where: { id: buyer.id }, data: { active: false } }); out.push(`${buyer.key} retired (duplicate mail tile)`); }
      else { await db.kpi.update({ where: { id: buyer.id }, data: { key: "buyer_email_replies", name: "Buyer Email Replies", emoji: "📨", definition: "Buyers who replied by email — auto-fed from Direct REI email campaigns." } }); out.push(`${buyer.key} → buyer_email_replies`); }
    }
    // the old land mail tile duplicates the repointed one — retire it
    const leftover = await db.kpi.findFirst({ where: { key: "land_mail_responses" } });
    if (leftover) { await db.kpi.update({ where: { id: leftover.id }, data: { active: false } }); out.push("land_mail_responses retired"); }
    const team = await db.kpi.findMany({ where: { scope: "team" }, select: { key: true, name: true }, orderBy: { name: "asc" } });
    return NextResponse.json({ ok: true, renamed: out, teamKpis: team });
  }

  // Goal raises (Jon 2026-10-07: lists are pulled for dispo + Michelle has
  // leads — raise the daily minimums). Runs only when Jon says go.
  if (url.searchParams.get("goalraise") === "1") {
    const RAISES: Record<string, number> = {
      // dispositions (Sharyn + Marie)
      dev_conversations: 8, // Buyer Conversations — Jon: "8 to 10", goal 8, stretch beyond
      buyers_contacted: 40, // Dials / Attempts — what it takes to land 8 convos
      answered_calls: 12,
      ds_talk_time: 5400, // 90 min on the phone
      deals_sold: 5, // Deals Sent to Buyers — cascade makes sends cheap
      buyers_vetted: 2,
      buy_boxes_captured: 3,
      // Michelle (cc_lm + acquisitions)
      quality_convos: 12,
      outbound_calls: 140,
      connected_calls: 100,
      cc_talk_time: 4500, // 75 min
      completed_process_calls: 4,
      // offers_made / acq_contracts_sent intentionally NOT raised (Jon
      // 2026-10-07: land offers wait 24–48h on developer pricing — raising
      // the offer floor would punish her for the developers' clock).
    };
    const out: string[] = [];
    for (const [key, goalValue] of Object.entries(RAISES)) {
      const k = await db.kpi.findFirst({ where: { key } });
      if (!k) { out.push(`${key}: NOT FOUND`); continue; }
      await db.kpi.update({ where: { id: k.id }, data: { goalValue, goalKind: "at_least" } });
      out.push(`${k.name}: ${k.goalValue ?? "tracked"} → ${goalValue}`);
    }
    return NextResponse.json({ ok: true, raised: out });
  }

  // Google Sheet hybrid sync — pull the girls' typed cells in, push fresh
  // truth out. Also runs 3×/day via cron (Jon 2026-10-07).
  if (url.searchParams.get("sheetsync") === "1") {
    try {
      const { syncDispoSheet } = await import("@/lib/gsheets");
      return NextResponse.json(await syncDispoSheet());
    } catch (e) { return NextResponse.json({ ok: false, error: String(e).slice(0, 300) }); }
  }

  // 4pm dispo huddle auto-agenda (Jon's SOP: Viktoriia's daily overwatch).
  // Posts every live deal's 24h clock, follow-ups due, and pass rollups to the
  // huddle Chat space — the agenda writes itself.
  if (url.searchParams.get("dispohuddle") === "1") {
    const { sendHuddleChat } = await import("@/lib/notify");
    const deals = await db.deal.findMany({ where: { active: true, status: { in: ["under_contract", "marketing", "buyer_found"] } } });
    const sends = deals.length ? await db.dealSend.findMany({ where: { dealId: { in: deals.map((d) => d.id) } }, select: { dealId: true, sentAt: true, outcome: true, passReason: true, offerAmount: true } }) : [];
    const today = new Date().toISOString().slice(0, 10);
    const fuCount = await db.marketContact.count({ where: { archivedAt: null, vetStage: { in: ["vetted", "active"] }, nextFollowUp: { not: "", lte: today } } });
    // 🔻 Reduction radar + 3-offer rule (Jon 2026-10-09): 30+ days on market
    // → reduction play task; NEVER accept/reduce without 3 offers — tasks go
    // to the assigned dispo rep, dup-guarded.
    try {
      for (const d2 of deals) {
        const listedSince = d2.onMarketSince || "";
        if (!listedSince) continue;
        const dom = Math.floor((Date.now() - Date.parse(listedSince + "T12:00:00Z")) / 86400_000);
        const offerCount = sends.filter((s2) => s2.dealId === d2.id && s2.offerAmount != null).length;
        const rep2 = d2.assignedTo || "Sharyn Kayle";
        if (dom >= 30) {
          const title3 = `🔻 ${d2.address}: ${dom} days on market — run the Reduction Play (need ${Math.max(0, 3 - offerCount)} more offer${3 - offerCount === 1 ? "" : "s"} first: ${offerCount}/3 in)`;
          const dup3 = await db.crmTask.findFirst({ where: { title: title3, doneAt: null } });
          if (!dup3) {
            const ct = await db.crmTask.create({ data: { oppId: "", contactId: "", title: title3, due: today, assignedTo: rep2, createdBy: "deal-watch" } });
            const { writeTaskNote } = await import("@/lib/task-notes");
            await writeTaskNote(ct.id, `THE RULE: minimum 3 offers before we accept anything OR go for a reduction. This deal has ${offerCount}/3.\n1. If under 3 offers → push the buyer list harder TODAY (cascade + cold list).\n2. Once 3+ offers are in → open /reduction, fill in the numbers + buyer-walk feedback, and it writes your seller script.\n3. Signed ${d2.contractDate || "—"} · listed ${listedSince} · ${dom} days on market.`);
          }
        } else if (dom >= 21 && offerCount < 3) {
          const title4 = `⚠️ ${d2.address}: ${dom} DOM and only ${offerCount}/3 offers — push for 3 before day 30`;
          const dup4 = await db.crmTask.findFirst({ where: { title: title4, doneAt: null } });
          if (!dup4) await db.crmTask.create({ data: { oppId: "", contactId: "", title: title4, due: today, assignedTo: rep2, createdBy: "deal-watch" } });
        }
      }
    } catch { /* radar never breaks the huddle */ }
    const lines: string[] = [`📋 *Dispo huddle — ${deals.length} live deal${deals.length === 1 ? "" : "s"}, ${fuCount} follow-ups due*`];
    for (const d of deals) {
      const ds = sends.filter((s) => s.dealId === d.id);
      const first = ds.reduce<Date | null>((m, s) => (!m || s.sentAt < m ? s.sentAt : m), null);
      const ageH = Math.round((Date.now() - d.createdAt.getTime()) / 3_600_000);
      const clock = first ? `🚀 first send ${Math.round((first.getTime() - d.createdAt.getTime()) / 3_600_000)}h in` : ageH >= 24 ? `🔴 ${ageH}h — NO SEND YET` : `🕐 ${ageH}h, no send`;
      const passes = ds.filter((s) => s.outcome === "pass");
      const offers = ds.map((s) => s.offerAmount).filter((n): n is number => n != null);
      const bits = [clock, `${ds.length} sent`];
      if (offers.length) bits.push(`best offer $${Math.max(...offers).toLocaleString()}`);
      if (passes.length >= 2) {
        const top = [...passes.reduce((m, p) => m.set(p.passReason || "other", (m.get(p.passReason || "other") ?? 0) + 1), new Map<string, number>()).entries()].sort((a, b) => b[1] - a[1])[0];
        bits.push(`🚫 ${passes.length} passed (${top[1]}× ${top[0]})`);
      }
      lines.push(`• *${d.address}* (${d.assignedTo || "unassigned"}) — ${bits.join(" · ")}`);
    }
    lines.push(`Full board: ${APP_URL}/deals`);
    const sent = await sendHuddleChat(lines.join("\n"));
    return NextResponse.json({ ok: true, sent, deals: deals.length, followUps: fuCount });
  }

  // Scrub a name from the Hall of Fame (WeeklyAward stores plain names, so
  // erased people lingered there). ?hof=1&name=Austin
  if (url.searchParams.get("hof") === "1") {
    const nm = (url.searchParams.get("name") ?? "").trim();
    if (!nm) return NextResponse.json({ ok: false, error: "name required" });
    const r = await db.weeklyAward.deleteMany({ where: { repName: { startsWith: nm } } });
    return NextResponse.json({ ok: true, removed: r.count, name: nm });
  }

  // Auto buy-box coverage maps — rebuild a few stale ones per run (daily cron
  // + fire-and-forget after every interview save).
  if (url.searchParams.get("automaps") === "1") {
    const { refreshAutoMaps } = await import("@/lib/geo/automaps");
    const res = await refreshAutoMaps({ limit: Math.min(12, Number(url.searchParams.get("n")) || 6) });
    // 📈 Self-paced weekly refresh of the market price/momentum trends (free Zillow data) — only
    // does the heavy fetch when the stored trend is >6 days stale, so it effectively runs once a
    // week off this daily cron with no extra Vercel cron entry (Jon 2026-11-06: trends should
    // refresh themselves, not wait for a button).
    let trends: string | undefined;
    try {
      const { readMarketTrends, refreshMarketTrends } = await import("@/lib/market-trends");
      const cur = await readMarketTrends();
      const stale = !cur?.asOf || (Date.now() - new Date(cur.asOf).getTime() > 6 * 86400_000);
      if (stale) { const t = await refreshMarketTrends(); trends = t.ok && t.store ? `refreshed (${Object.keys(t.store.byMarket || {}).length} metros)` : `refresh failed: ${t.error || "?"}`; }
      else trends = "fresh — skipped";
    } catch { trends = "skipped (error)"; }
    return NextResponse.json({ ok: true, automaps: res, trends });
  }

  // 📈 Self-paced Market Finder refresh — rebuild Zillow + enrich the stalest land buckets AND
  // land/new-construction velocity trends (free DealMachine counts), time-boxed. Runs daily; the
  // per-county TTL spreads the work so trends fill in on their own, no button needed (Jon 2026-11-11).
  if (url.searchParams.get("scanrefresh") === "1") {
    const { refreshMarketScan } = await import("@/lib/market-scan");
    const scan = await refreshMarketScan({ budgetMs: 50_000 }).catch((e) => ({ ok: false, landDone: 0, trendsDone: 0, error: String(e).slice(0, 120) }));
    return NextResponse.json({ ok: true, scan });
  }

  // One-shot: create the "War Room Vault" Shared Drive as the service account,
  // save it as the Drive root, and prove it with a test upload. If Google
  // refuses (some Workspace policies block SA-created drives), the response
  // says so and Jon creates it by hand instead.
  if (url.searchParams.get("drivesetup") === "1") {
    const { createSharedDrive, setDriveRoot, uploadToFolder, driveRootId } = await import("@/lib/gdrive");
    const existing = url.searchParams.get("driveid"); // Jon can also hand us an id directly
    let id = existing || "";
    let created = false, error = "";
    if (!id) {
      const r = await createSharedDrive("War Room Vault");
      if (r.id) { id = r.id; created = true; } else error = r.error ?? "unknown";
    }
    if (!id) return NextResponse.json({ ok: false, created, error, hint: "Google refused SA drive creation — create a Shared Drive named 'War Room Vault' at drive.google.com, add war-room@war-room-499719.iam.gserviceaccount.com as Content manager, then call ?drivesetup=1&driveid=<ID>." });
    await setDriveRoot(id);
    let testUpload = "";
    try {
      const up = await uploadToFolder(id, `warroom-test-${Date.now()}.txt`, Buffer.from("War Room storage check — safe to delete."), "text/plain");
      testUpload = up.id ? "ok" : "failed";
    } catch (e) { testUpload = String(e).slice(0, 160); }
    return NextResponse.json({ ok: testUpload === "ok", created, driveId: id, root: await driveRootId(), testUpload });
  }

  // Storage audit (Jon 2026-10-02: cut Supabase/Vercel usage, prefer Drive).
  // Reports every Supabase bucket's object count+bytes and the biggest DB tables.
  if (url.searchParams.get("storagereport") === "1") {
    const { adminConfigured, createAdminClient } = await import("@/lib/supabase/admin");
    const buckets: Record<string, { files: number; mb: number; sample: string[] }> = {};
    if (adminConfigured()) {
      const admin = createAdminClient();
      const list = await admin.storage.listBuckets();
      for (const b of list.data ?? []) {
        let files = 0, bytes = 0;
        const sample: string[] = [];
        const walk = async (prefix: string, depth: number) => {
          if (depth > 3) return;
          const { data } = await admin.storage.from(b.name).list(prefix, { limit: 1000 });
          for (const f of data ?? []) {
            const path = prefix ? `${prefix}/${f.name}` : f.name;
            const meta = f.metadata as { size?: number } | null;
            if (meta?.size != null) { files++; bytes += meta.size; if (sample.length < 5) sample.push(`${path} (${Math.round(meta.size / 1024)}kb)`); }
            else await walk(path, depth + 1); // folder
          }
        };
        await walk("", 0).catch(() => {});
        buckets[b.name] = { files, mb: Math.round((bytes / 1048576) * 10) / 10, sample };
      }
    }
    const tables = await db.$queryRawUnsafe<Array<{ relname: string; mb: number; rows: number }>>(
      `SELECT relname, round(pg_total_relation_size(relid)/1048576.0, 1)::float AS mb, n_live_tup::int AS rows
       FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 15`,
    ).catch(() => []);
    return NextResponse.json({ ok: true, buckets, tables });
  }

  // Nightly off-site backup — full DB export emailed to the owner(s) as a JSON
  // attachment. (Supabase's own PITR/daily backups are the primary; this is a
  // belt-and-suspenders copy that lands in Jon's inbox.)
  if (url.searchParams.get("backup") === "1") {
    // Nightly buyer backup → Drive (vetted-buyers rebuild Phase 1). Runs first,
    // isolated, so a Drive hiccup never blocks the full email backup below.
    let buyerBackup: unknown = null;
    try {
      const { runBuyerBackup } = await import("@/lib/buyers/backup");
      buyerBackup = await runBuyerBackup();
    } catch (e) { buyerBackup = { ok: false, warning: String(e).slice(0, 200) }; }
    void buyerBackup;
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const backup = await buildBackup();
    // Owner-set recipient list wins (Admin → Data & security); empty falls back to
    // every active admin's email. Keeps backups off personal inboxes without ever
    // touching a login email.
    const override = await readBackupRecipients();
    const admins = await db.user.findMany({ where: { active: true, role: "admin" }, select: { email: true } });
    const to = override.length ? override : admins.map((a) => a.email).filter(Boolean);
    const content = Buffer.from(JSON.stringify(backup), "utf8").toString("base64");
    const emailed = to.length
      ? await sendEmailWithAttachment(
          to,
          `🗄️ War Room backup — ${today} (${backup.totalRows} rows)`,
          `<p>Nightly Freedom Offers War Room backup attached — <strong>${backup.totalRows} rows</strong> across ${Object.keys(backup.counts).length} tables. Keep this email; it's a full off-site copy.</p>`,
          { filename: `war-room-backup-${today}.json`, content },
        )
      : false;
    return NextResponse.json({ ok: true, backedUp: backup.totalRows, emailed, buyerBackup });
  }

  // Weekly vetted-buyer lead-sourcing report → Jon (Friday end-of-shift). Analyzes only the
  // vetted buyers' buy boxes and tells him where to pull leads + which NEW markets to consider.
  if (url.searchParams.get("buyerreport") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const res = await sendBuyerBoxReport(today);
    return NextResponse.json({ ok: true, job: "buyerreport", ...res });
  }

  // Advance any armed buyer cascades whose wait window has elapsed (next 3 buyers).
  if (url.searchParams.get("cascade") === "1") {
    const { advanceCascades } = await import("@/lib/cascade");
    const res = await advanceCascades();
    return NextResponse.json({ ok: true, job: "cascade", ...res });
  }

  // Phone-health digest → posts unhealthy numbers to the phone-health Chat space.
  // NO LONGER SCHEDULED (Jon 2026-09-24: the daily post was all zeros because the
  // manual tracker rows were never filled in — pure noise). Kept for manual runs:
  // /api/cron?phonehealth=1&secret=… — the live API monitoring stays on ?compliance=1.
  if (url.searchParams.get("phonehealth") === "1") {
    const [cfg, rows] = await Promise.all([
      db.resource.findFirst({ where: { category: "__phone_config__" } }),
      db.resource.findMany({ where: { category: "__phone_line__" }, orderBy: { sortOrder: "asc" } }),
    ]);
    const webhook = cfg?.url ?? "";
    if (!webhook || rows.length === 0) return NextResponse.json({ ok: true, job: "phonehealth", sent: false, reason: !webhook ? "no webhook" : "no numbers" });
    const bad: string[] = [];
    for (const r of rows) {
      let m: { provider?: string; label?: string; registered?: boolean; att?: string; verizon?: string; tmobile?: string; answerRate?: number | null } = {};
      try { m = JSON.parse(r.description || "{}"); } catch {}
      const flagged = [m.att, m.verizon, m.tmobile].includes("flagged");
      const lowRate = m.answerRate != null && m.answerRate < 5;
      const notReg = !m.registered;
      if (flagged || lowRate || notReg) {
        const why = [flagged && "🚩 flagged", lowRate && `📉 ${m.answerRate}%`, notReg && "unregistered"].filter(Boolean).join(" · ");
        bad.push(`• ${r.title}${m.label ? ` (${m.label})` : ""} — ${why}`);
      }
    }
    if (bad.length === 0) return NextResponse.json({ ok: true, job: "phonehealth", sent: false, reason: "all healthy" });
    // Jon 2026-10-08: this room = rotation + deliverability ONLY, short and
    // actionable like Direct REI's health pings. Posts to the dedicated space.
    const { postToSpace } = await import("@/lib/chat-spaces");
    let deliverability = "";
    try {
      const snap = await db.resource.findFirst({ where: { category: "__telnyx_spend__" } });
      const s = snap?.description ? JSON.parse(snap.description) : null;
      if (s?.shortCallPct != null) deliverability = `\n📉 Short-call rate: ${s.shortCallPct}% (keep under 20% or Telnyx surcharges)`;
    } catch { /* optional */ }
    const text = `📞 *Phone Health*\n🔄 Rotate/fix ${bad.length} of ${rows.length} numbers:\n${bad.join("\n")}${deliverability}\n✅ Everything else is healthy.`;
    const ok = (await postToSpace("phonehealth", text)) || (webhook ? await postChatWebhook(webhook, text) : false);
    return NextResponse.json({ ok: true, job: "phonehealth", sent: ok, flagged: bad.length });
  }

  // One-shot maintenance pack (secret-gated, idempotent — Jon's 2026-09-28 "do it
  // now" batch): create Michelle's Leads Generated KPI, ensure Michelle + Sharyn
  // are Position=dispositions (the KPI's role + the research-credit gate),
  // backfill Sharyn's research credits 7 days, take Nick off the time clock.
  if (url.searchParams.get("fixpack") === "1") {
    const report: Record<string, string> = {};
    // Leads Generated lives on Michelle's ACQUISITIONS card (Jon 2026-09-28).
    const kpiSpec = {
      name: "Leads Generated", emoji: "🧲", category: "blue", unit: "count",
      scope: "per_rep", roleKey: "acquisitions", cadence: "daily",
      goalKind: "tracked", goalValue: null, computed: false,
      definition: "Leads Michelle generated today (Jon 2026-09-28). Michelle-only — hidden for every other rep. Convert to a goal in Admin when ready.",
    };
    const existsKpi = await db.kpi.findUnique({ where: { key: "leads_generated" } });
    if (!existsKpi) {
      const agg = await db.kpi.aggregate({ _max: { sortOrder: true } });
      await db.kpi.create({ data: { key: "leads_generated", ...kpiSpec, sortOrder: (agg._max.sortOrder ?? 0) + 1 } });
      report.leadsGenerated = "created (acquisitions)";
    } else if (existsKpi.roleKey !== "acquisitions" || existsKpi.name !== kpiSpec.name || existsKpi.category !== kpiSpec.category) {
      // category "blue" = Activity section on the entry card (green = Money) — Jon 2026-09-28.
      await db.kpi.update({ where: { id: existsKpi.id }, data: { roleKey: "acquisitions", name: kpiSpec.name, category: kpiSpec.category, emoji: existsKpi.emoji || kpiSpec.emoji, definition: kpiSpec.definition } });
      report.leadsGenerated = `normalized: "${existsKpi.name}" (${existsKpi.roleKey}/${existsKpi.category}) → "${kpiSpec.name}" (acquisitions/${kpiSpec.category} = Activity)`;
    } else report.leadsGenerated = "already correct";
    // Deactivate any stray duplicate (e.g. a hand-made "Leads Generated (Caller)").
    const dupes = await db.kpi.findMany({ where: { active: true, key: { not: "leads_generated" }, name: { contains: "Leads Generated" } } });
    for (const d of dupes) await db.kpi.update({ where: { id: d.id }, data: { active: false } });
    if (dupes.length) report.duplicates = `deactivated: ${dupes.map((d) => `"${d.name}" (${d.key})`).join(", ")}`;

    const users = await db.user.findMany({ where: { active: true } });
    const first = (n: string) => n.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    // Michelle = Acquisitions primary (dispo is her cross-trained secondary);
    // Sharyn = Dispositions primary.
    for (const [who, pos] of [["michelle", "acquisitions"], ["sharyn", "dispositions"]] as const) {
      const u = users.find((x) => first(x.name) === who);
      if (!u) { report[who] = "not found"; continue; }
      if (u.position === pos) report[who] = `position already ${pos}`;
      else {
        await db.user.update({ where: { id: u.id }, data: { position: pos } });
        report[who] = `position fixed: "${u.position || "(blank)"}" → ${pos}`;
      }
    }
    {
      const settings = await getSettings();
      const t = todayStr(settings.orgTimezone);
      for (const who of ["michelle", "sharyn"]) {
        const u = users.find((x) => first(x.name) === who);
        if (!u) continue;
        for (let i = 0; i < 7; i++) {
          const d = new Date(Date.parse(`${t}T12:00:00Z`) - i * 86400000).toISOString().slice(0, 10);
          await rollupResearchKpis(u.id, d);
        }
      }
      report.backfill = "Michelle + Sharyn research credits recomputed for the last 7 days";
    }
    const nick = users.find((x) => ["nick", "nicholas"].includes(first(x.name)));
    if (!nick) report.nick = "not found";
    else if (nick.irregularSchedule) report.nick = "already off the time clock";
    else { await db.user.update({ where: { id: nick.id }, data: { irregularSchedule: true } }); report.nick = "off the time clock"; }
    return NextResponse.json({ ok: true, fixpack: report });
  }

  // One-shot payroll audit (Jon 2026-09-26): from ?start (default 9/16, the
  // period after the Sept-15 payday) to today, how many minutes past shift-end
  // +15 did the OLD +30 grace cap count toward pay? Read-only.
  if (url.searchParams.get("paydayaudit") === "1") {
    const { workedMinutes } = await import("@/lib/presence");
    const { shiftEndAt } = await import("@/lib/shift");
    const { isOwner } = await import("@/lib/auth");
    const settings = await getSettings();
    const today = todayStr(settings.orgTimezone);
    const start = url.searchParams.get("start") ?? "2026-09-16";
    const [users, punches] = await Promise.all([
      db.user.findMany({ where: { active: true, irregularSchedule: false }, select: { id: true, name: true } }),
      db.punch.findMany({ where: { date: { gte: start, lte: today } }, orderBy: { at: "asc" }, select: { userId: true, date: true, kind: true, at: true } }),
    ]);
    const now = new Date();
    const perRep: Record<string, { totalOverMin: number; days: { date: string; overMin: number }[] }> = {};
    for (const u of users.filter((x) => !isOwner(x))) {
      const dates = [...new Set(punches.filter((x) => x.userId === u.id).map((x) => x.date))];
      for (const d of dates) {
        const end = shiftEndAt(d, settings.orgTimezone, u.name);
        if (!end) continue;
        const ps = punches.filter((x) => x.userId === u.id && x.date === d);
        const oldCap = new Date(end.getTime() + 30 * 60000);
        const newCap = new Date(end.getTime() + 15 * 60000);
        const over = Math.max(0, workedMinutes(ps, now, oldCap) - workedMinutes(ps, now, newCap));
        if (over > 0) {
          (perRep[u.name] ??= { totalOverMin: 0, days: [] });
          perRep[u.name].totalOverMin += over;
          perRep[u.name].days.push({ date: d, overMin: over });
        }
      }
    }
    return NextResponse.json({ ok: true, audit: "old +30 cap vs new +15 cap", start, end: today, perRep });
  }

  // One-shot user erase (Jon's explicit removals — secret + exact-name confirm).
  // /api/cron?eraseuser=1&name=<first or full>&confirm=<same>&secret=…
  if (url.searchParams.get("eraseuser") === "1") {
    const name = String(url.searchParams.get("name") ?? "").trim().toLowerCase();
    const confirm = String(url.searchParams.get("confirm") ?? "").trim().toLowerCase();
    if (!name || name !== confirm) return NextResponse.json({ ok: false, error: "name and confirm must match" }, { status: 400 });
    const all = await db.user.findMany();
    const matches = all.filter((u) => u.name.trim().toLowerCase() === name || u.name.trim().split(/\s+/)[0].toLowerCase() === name);
    if (matches.length === 0) return NextResponse.json({ ok: false, error: "no user matched", name });
    if (matches.length > 1) return NextResponse.json({ ok: false, error: "ambiguous — use the full name", candidates: matches.map((m) => m.name) });
    const target = matches[0];
    if (target.active) await db.user.update({ where: { id: target.id }, data: { active: false } });
    const { purgeUser } = await import("@/lib/user-purge");
    const res = await purgeUser(target.id);
    return NextResponse.json({ ok: res.ok, erased: res.name, error: res.error });
  }

  // Daily compliance line check — hits Telnyx live via API and posts any
  // issues (numbers not active, account not active, unreachable API) to the
  // phone-health Chat space so we catch line problems before the team feels them.
  if (url.searchParams.get("compliance") === "1") {
    const { allLineHealth } = await import("@/lib/telco");
    const cfg = await db.resource.findFirst({ where: { category: "__phone_config__" } });
    const webhook = cfg?.url ?? "";
    const health = await allLineHealth();
    const lines: string[] = [];
    for (const h of health) {
      if (h.connected && h.issues.length) lines.push(`*${h.provider}*: ${h.issues.join("; ")}`);
    }
    // Jon 2026-10-08: post ONLY when the issue set CHANGES — the same chronic
    // issues repeating every weekday was pure noise.
    const sig = lines.join("|");
    const sigRow = await db.resource.findFirst({ where: { category: "__compliance_last_sig__" } });
    const changed = (sigRow?.description ?? "") !== sig;
    if (sigRow) await db.resource.update({ where: { id: sigRow.id }, data: { description: sig } });
    else await db.resource.create({ data: { title: "compliance-sig", category: "__compliance_last_sig__", url: "", description: sig } });
    let posted = false;
    if (lines.length && changed) {
      const { postToSpace } = await import("@/lib/chat-spaces");
      const text = `🛡️ *Line check — change detected:*\n${lines.join("\n")}\n\nReview in the War Room → Compliance.`;
      posted = (await postToSpace("phonehealth", text)) || (webhook ? await postChatWebhook(webhook, text) : false);
    }
    return NextResponse.json({ ok: true, job: "compliance", checked: health.map((h) => ({ p: h.provider, connected: h.connected, issues: h.issues.length })), posted, changed });
  }

  // 🛑 Payday emails DISABLED (Jon 2026-11-05: "we don't need this, stop this automation").
  // The whole Pay & Reviews settings tab was removed too. The job now no-ops; to re-enable,
  // restore the send below.
  if (url.searchParams.get("payroll") === "1") {
    return NextResponse.json({ ok: true, disabled: true });
  }

  // Month-end P&L reminder — on the 1st, nudge Viktoriia + Enrico to prepare the expenses
  // for the month that just finished.
  if (url.searchParams.get("monthend") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const d = new Date(today + "T12:00:00Z"); d.setUTCDate(0); // last day of the previous month
    const prevMonth = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const monthName = new Date(prevMonth + "-01T12:00:00Z").toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    const users = await db.user.findMany({ where: { active: true }, select: { name: true, email: true } });
    const emails = users.filter((u) => ["viktoriia", "enrico"].includes(u.name.trim().split(/\s+/)[0].toLowerCase())).map((u) => u.email).filter(Boolean);
    const msg = `📊 Month-end reminder: please prepare the *${monthName}* expenses in the Profit & Loss Report — the month just closed and the books are due.`;
    await sendTeamChat(msg).catch(() => {});
    if (emails.length) await sendEmailTo(emails, `Prepare ${monthName} expenses — P&L`, `<p>📊 ${monthName} just closed.</p><p>Please open the <b>Profit &amp; Loss Report</b> in the War Room and enter ${monthName}'s expenses.</p>`).catch(() => {});

    // Auto cost-cut analysis → drop the top ideas into the AI Updates feed.
    let cuts = 0;
    const key = process.env.ANTHROPIC_API_KEY;
    if (key) {
      try {
        const lineRows = await db.expenseLine.findMany({ where: { month: prevMonth }, select: { category: true, label: true, actual: true } });
        if (lineRows.length) {
          const pnl = JSON.stringify({ month: monthName, lines: lineRows.map((l) => ({ label: l.label, category: l.category, actual: Math.round(l.actual) })) });
          const r = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
            body: JSON.stringify({
              model: "claude-opus-4-8", max_tokens: 900,
              system: "You are a frugal fractional CFO for a small, currently-unprofitable real-estate wholesaling business. From the month's P&L line items, identify the 2-3 highest-impact cost cuts (cancel, downgrade, consolidate, or renegotiate). Reply with ONLY a JSON array, no prose: [{\"title\":\"short action\",\"rationale\":\"why + est. $/mo saved\"}].",
              messages: [{ role: "user", content: `P&L for ${monthName}:\n${pnl}` }],
            }),
          });
          const j = await r.json();
          const txt = String(j?.content?.[0]?.text ?? "");
          const arr = JSON.parse(txt.slice(txt.indexOf("["), txt.lastIndexOf("]") + 1)) as { title: string; rationale: string }[];
          for (let i = 0; i < Math.min(3, arr.length); i++) {
            const s = arr[i];
            if (!s?.title) continue;
            await db.suggestion.upsert({
              where: { id: `cut-${prevMonth}-${i}` },
              update: {},
              create: { id: `cut-${prevMonth}-${i}`, title: `💸 ${s.title}`, rationale: `${s.rationale} (from the ${monthName} P&L)`, category: "Cost-cut", impact: "high", effort: "S", status: "proposed" },
            });
            cuts++;
          }
        }
      } catch { /* AI advisory is best-effort */ }
    }
    return NextResponse.json({ ok: true, month: prevMonth, emailed: emails, cuts });
  }

  // Culture reminders — birthdays + work anniversaries. Posts to the team Google Chat
  // when there's a celebration TODAY, and (on Mondays) a preview of the week ahead.
  if (url.searchParams.get("culture") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    // Dates come from the Team Roster (TeamProfile): birthday + startDate.
    const [activeUsers, profiles] = await Promise.all([
      db.user.findMany({ where: { active: true }, select: { id: true } }),
      db.teamProfile.findMany({ select: { userId: true, name: true, birthday: true, startDate: true } }),
    ]);
    const activeIds = new Set(activeUsers.map((u) => u.id));
    const people = profiles
      .filter((p) => !p.userId || activeIds.has(p.userId))
      .map((p) => ({ name: p.name, birthday: /^\d{4}-\d{2}-\d{2}$/.test(p.birthday) ? p.birthday.slice(5) : null, hireDate: /^\d{4}-\d{2}-\d{2}$/.test(p.startDate) ? p.startDate : null }));
    const up = upcomingCulture(people, today, 7);
    const todays = up.filter((u) => u.daysUntil === 0);
    const isMonday = laNow().dow === 1;
    let text = "";
    if (todays.length) {
      const lines = todays.map((u) => u.kind === "birthday" ? `🎂 Happy Birthday, *${u.name}*!` : `🎉 *${u.name}* — ${ordinal(u.years ?? 0)} work anniversary today!`);
      text = `*🎉 Culture — today*\n${lines.join("\n")}`;
    } else if (isMonday && up.length) {
      const wk = up.map((u) => `• ${prettyMMDD(u.mmdd)} — ${u.name} ${u.kind === "birthday" ? "🎂 birthday" : `🎖️ ${ordinal(u.years ?? 0)} anniversary`} (${whenLabel(u.daysUntil)})`).join("\n");
      text = `*📅 Culture this week*\n${wk}`;
    }
    if (!text) return NextResponse.json({ ok: true, posted: false });
    const sent = await sendTeamChat(text);
    return NextResponse.json({ ok: true, posted: sent, todays: todays.length });
  }

  // Manual speed-test reminder trigger (no dedicated cron — piggybacks on the
  // runs below). Test: ?speedtest=1&slot=pm&ladow=3 to simulate a slot/day.
  if (url.searchParams.get("speedtest") === "1") {
    const settings = await getSettings();
    const slot = url.searchParams.get("slot") === "pm" ? "pm" : "am";
    const dow = url.searchParams.has("ladow") ? Number(url.searchParams.get("ladow")) : laNow().dow;
    const reminded = await sendShiftStartSpeedReminders(date ?? todayStr(settings.orgTimezone), slot, dow);
    return NextResponse.json({ ok: true, slot, laDow: dow, speedTestReminded: reminded });
  }

  // Weekly Leaks report — Friday end of day (Sat 01:00 UTC ≈ Fri 6pm PT) → C-suite email.
  if (url.searchParams.get("leaks") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const sent = await sendLeaksReport(today);
    return NextResponse.json({ ok: true, leaks: sent });
  }

  // Friday ~7–8am PT: the weekly BOTTLENECK audit — marketing + acquisitions + dispo
  // leaks in one read, delivered to the C-suite Ops chat space + email, and a WoW
  // snapshot saved. Lives on the /bottleneck page the rest of the week (Jon 2026-11-13).
  if (url.searchParams.get("bottleneck") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const r = await sendBottleneckReport(today);
    return NextResponse.json({ ok: true, bottleneck: r });
  }

  // End-of-day: post the "money calls vs recordings uploaded" check to the team so
  // anyone short on recordings uploads before logging off. Runs after the EOD CRM sync.
  if (url.searchParams.get("callcheck") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const res = await sendCallCoverageChat(today, settings.orgTimezone);
    return NextResponse.json({ ok: true, callcheck: res });
  }

  // Nightly: move call recordings off Supabase Storage into Google Drive (free).
  if (url.searchParams.get("recordings") === "1") {
    // Small time-guarded batches — a 60s function can't move 80MB of WAVs in one
    // go (learned 2026-10-02: ten straight FUNCTION_INVOCATION_TIMEOUTs, 0 moved).
    const t0 = Date.now();
    const res = await migrateRecordingsToDrive(2, t0 + 15000);
    const { sweepOrphanRecordings } = await import("@/lib/recording-migrate");
    const budget = Math.min(40, Math.max(5, Number(url.searchParams.get("mb")) || 18)) * 1048576;
    const orphans = await sweepOrphanRecordings(budget, t0 + 45000);
    return NextResponse.json({ ok: true, recordings: res, orphans, secs: Math.round((Date.now() - t0) / 1000) });
  }

  // Direct REI → GoHighLevel push. The rep's "button" = mark Qualified (or tag
  // send-to-ghl) in Direct REI; this pushes each such contact once. Armed only
  // when GHL_PUSH_WEBHOOK_URL is set. ?dry=1 lists who WOULD be pushed.
  if (url.searchParams.get("ghlpush") === "1") {
    const { pushQualifiedToGhl } = await import("@/lib/directrei-ghl-push");
    const res = await pushQualifiedToGhl(url.searchParams.get("dry") === "1");
    return NextResponse.json({ ok: true, ...res });
  }

  // Direct REI feed only — 7 days/week (Jon: outreach runs Sat/Sun too), 1700 PT.
  // Sellers = Michelle (acquisitions), Buyers = Sharyn + Marie (dispo, shared).
  // Direct REI → War Room deal hand-off (Jon 2026-10-06): mirrors Under
  // Contract-and-later Direct REI deals onto the dispo board. ?dreideals=1
  if (url.searchParams.get("dreideals") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const { syncDreiDeals } = await import("@/lib/directrei-deals-sync");
    const r = await syncDreiDeals(today);
    return NextResponse.json({ ok: true, date: today, dreiDeals: r });
  }

  if (url.searchParams.get("dreifeed") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const { refreshDreiFeed } = await import("@/lib/directrei-sync");
    try { const { syncDreiDeals } = await import("@/lib/directrei-deals-sync"); await syncDreiDeals(today); } catch { /* deal hand-off is additive */ }
    const feed = await refreshDreiFeed(today);
    return NextResponse.json({ ok: true, date: today, dreiFeed: feed ? { seller: feed.seller, buyer: feed.buyer, scanned: feed.scanned } : "skipped (DIRECTREI_API_KEY not set)" });
  }

  // Live CRM sync — pulls TODAY's calls + offer/contract stage moves every ~15 min
  // so the scorecard is current throughout the day, not just at night.
  if (url.searchParams.get("crmtoday") === "1") {
    // Time-budgeted: this op grew past the 60s function limit and started
    // timing out (= silent partial KPI feeds). Core scorecard writes run
    // first and ALWAYS; best-effort extras only while budget remains, and
    // the response reports per-step timings so the slow step is visible.
    const settings = await getSettings();
    const tz = settings.orgTimezone;
    const today = date ?? todayStr(tz);
    const deadline = Date.now() + 46_000;
    const timings: Record<string, number | string> = {};
    const step = async <T,>(name: string, core: boolean, fn: () => Promise<T>): Promise<T | null> => {
      if (!core && Date.now() > deadline) { timings[name] = "skipped (budget)"; return null; }
      const t0 = Date.now();
      try { const r = await fn(); timings[name] = Date.now() - t0; return r; }
      catch (e) { timings[name] = `error: ${String(e).slice(0, 80)}`; return null; }
    };
    const calls = await step("ghlCalls", true, () => writeDay(today, tz));
    const opps = await step("ghlOpps", true, () => writeOpps(today, tz));
    const activity = calls && opps ? await step("activity", true, () => writeActivity(today, calls.wrote, opps)) : null;
    const wrOpps = await step("warRoomOpps", true, async () => { const { feedWarRoomOpps } = await import("@/lib/crm-sync"); return feedWarRoomOpps(today, tz); });
    await step("browserCalls", false, async () => { const { feedCrmBrowserCalls } = await import("@/lib/crm-sync"); return feedCrmBrowserCalls(today, tz); });
    const drei = await step("dreiFeed", false, async () => { const { refreshDreiFeed } = await import("@/lib/directrei-sync"); return refreshDreiFeed(today); });
    await step("dreiDeals", false, async () => { const { syncDreiDeals } = await import("@/lib/directrei-deals-sync"); return syncDreiDeals(today); });
    return NextResponse.json({ ok: true, date: today, calls: calls?.wrote ?? null, offersContracts: opps?.counts ?? null, warRoomOpps: wrOpps, activity, dreiFeed: drei ? "refreshed" : "skipped", timings });
  }

  // Nightly REI Reply CRM sync — pulls YESTERDAY's calls + offer/contract stage
  // moves and writes them to the scorecard (talk time, conversations, dials,
  // offers made, contracts sent). 1am PT.
  if (url.searchParams.get("crm") === "1") {
    const settings = await getSettings();
    const tz = settings.orgTimezone;
    const today = date ?? todayStr(tz);
    const y = new Date(today + "T12:00:00Z"); y.setUTCDate(y.getUTCDate() - 1);
    const yesterday = url.searchParams.get("date") ?? y.toISOString().slice(0, 10);
    const calls = await writeDay(yesterday, tz);
    const opps = await writeOpps(yesterday, tz);
    const activity = await writeActivity(yesterday, calls.wrote, opps);
    // 🌙 never-called NEW leads untouched 30+ days — PAUSED (Jon 2026-11-23: leads were
    // disappearing off the acquisitions board over the weekend). Report-only (commit:false):
    // it still surfaces candidates but no longer MOVES anything. Re-arm with commit:true when ready.
    let nurturePark: unknown = null;
    try { const { parkNeverCalled } = await import("@/lib/crm-nurture"); nurturePark = await parkNeverCalled({ commit: false, days: 30 }); } catch (e) { nurturePark = { error: String(e).slice(0, 150) }; }
    // 👻 ghosted offer/contract sweep → Cold · Ghosted Offer — PAUSED (Jon 2026-11-23): this is
    // what moved stale offers OFF the acquisitions board. Report-only (commit:false) until Jon
    // re-enables (and ideally reworked to FLAG in place rather than move to a different pipeline).
    let ghostSweep: unknown = null;
    try { const { ghostStaleOffers } = await import("@/lib/crm-nurture"); ghostSweep = await ghostStaleOffers({ commit: false, days: 30 }); } catch (e) { ghostSweep = { error: String(e).slice(0, 150) }; }
    return NextResponse.json({ ok: true, date: yesterday, calls: calls.wrote, offersContracts: opps.counts, activity, nurturePark, ghostSweep });
  }

  // Daily huddle brief — 9:45am PT, Mon–Fri (after the 9am huddle, so the team has
  // updated their goals first) → Google Chat + leadership email.
  if (url.searchParams.get("huddle") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const sent = await sendHuddleBrief(today);
    return NextResponse.json({ ok: true, huddle: sent });
  }

  // Huddle nudge — 9:30am PT (am) + 4:30pm PT (pm), Mon–Fri. Pings whoever hasn't
  // set today's goals / has open items, so the manager doesn't have to chase.
  if (url.searchParams.get("huddlenudge")) {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const slot = url.searchParams.get("huddlenudge") === "pm" ? "pm" : "am";
    const res = await sendHuddleNudge(today, slot);
    return NextResponse.json({ ok: true, huddlenudge: res });
  }

  // Gentle break-time reminders (org-local, weekdays): 10:30 break, 12:00 lunch, 3:00 break.
  // Each is its own once-a-day cron in vercel.json. Posts to the Timecard Chat space.
  if (url.searchParams.get("breaknudge")) {
    const slot = url.searchParams.get("breaknudge");
    // 🕐 Real current EASTERN time, DST-aware (Jon 2026-11-19: the team works EST — lunch at
    // 12 ET, afternoon break at 3 ET; mid-morning break removed). Intl with America/New_York
    // handles EST/EDT automatically — the message shows the girls' actual local time.
    const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date());
    const msg =
      slot === "lunch"
        ? `🍔 *Lunch — ${etTime}.* Whole team's on lunch now. Step away, eat, recharge — then log it on your time card.`
        : slot === "pm"
          ? `☕ *Afternoon break — ${etTime}.* Everyone grab a quick 15 minutes to reset before the final push. (Log it on your time card.)`
          : `☕ *Break time — ${etTime}.* Michelle, Sharyn & Jon — take a quick 10–15 min to reset. You've earned it.`;
    const chat = await sendTimecardChat(msg);
    return NextResponse.json({ ok: true, breaknudge: slot, chat });
  }

  // Midday run (~1:30pm PT): the pm-shift crew's start-of-shift speed nudge
  // (Marie) + the post-lunch RE-check nudge for the morning crew (Mon–Thu —
  // Friday has no lunch). Also prunes speed-check logs older than 60 days.
  // (Legacy ?ethan=1 param.)
  if (url.searchParams.get("ethan") === "1") {
    const settings = await getSettings();
    const today = date ?? todayStr(settings.orgTimezone);
    const la = laNow();
    const speedTestReminded = await sendShiftStartSpeedReminders(today, "pm", la.dow);
    const postLunchReminded = await sendPostLunchSpeedReminders(today, la.dow);
    await db.resource.deleteMany({
      where: { category: SPEED_CHECKS_CATEGORY, createdAt: { lt: new Date(Date.now() - 60 * 86400000) } },
    });
    return NextResponse.json({ ok: true, speedTestReminded, postLunchReminded });
  }

  // Stoplight Check nudge — manual test: ?stoplight=1 (posts to Team Chat).
  if (url.searchParams.get("stoplight") === "1") {
    return NextResponse.json({ ok: true, stoplight: await sendStoplightReminder() });
  }

  // Full scheduled pass. On the MORNING run (before noon PT) also send the am
  // crew (Michelle/Sharyn, + Marie on Fri) their start-of-shift speed reminder.
  const la = laNow();
  let speedTestReminded = 0;
  if (la.hour < 12) {
    const settings = await getSettings();
    speedTestReminded = await sendShiftStartSpeedReminders(date ?? todayStr(settings.orgTimezone), "am", la.dow);
  }
  // Self-heal the research-derived dispo KPIs: recompute today + yesterday for
  // every dispositions rep, so credited work still lands even when it was done
  // before a Position fix or a rollup hiccup (idempotent; auto entries only).
  {
    const settings = await getSettings();
    const t = todayStr(settings.orgTimezone);
    const y = new Date(Date.parse(`${t}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
    // rollupResearchKpis itself gates on primary-or-secondary dispositions, so
    // include hybrids (e.g. Michelle: acq primary, dispo secondary).
    const activeReps = await db.user.findMany({ where: { active: true, position: { in: ["dispositions", "acquisitions"] } }, select: { id: true } });
    for (const r of activeReps) { await rollupResearchKpis(r.id, t); await rollupResearchKpis(r.id, y); }
  }

  // Friday-afternoon run (~3:30pm PT): nudge whoever hasn't filed their weekly
  // Stoplight Check (due Friday EOD, shown on the Monday deck). Team space only.
  let stoplightReminded: string[] = [];
  if (la.dow === 5 && la.hour >= 12) stoplightReminded = await sendStoplightReminder().catch(() => []);

  // 💸 Daily off-hours Telnyx balance point (forced) so the spend tracker has a baseline even
  // on days with no calling (Jon 2026-11-02). /admin/telnyx reads the burn rate off the curve.
  try { const { snapshotTelnyxBalance } = await import("@/lib/telnyx-billing"); await snapshotTelnyxBalance(true); } catch { /* non-blocking */ }

  // Close any time card left open past its scheduled shift (forgot to clock out).
  const autoClockedOut = await autoCloseAbandonedSessions();
  // 🛡️ Comms Guardian — verify calling/texting/email (in + out) and email Jon on any
  // change (Jon 2026-10-21: "this system can never go down"). Best-effort, non-blocking.
  let comms: { ok: boolean; down: string[] } | null = null;
  try { const { checkAndRecordComms } = await import("@/lib/comms-health"); const s = await checkAndRecordComms(true); comms = { ok: s.ok, down: s.lanes.filter((l) => !l.ok).map((l) => l.key) }; } catch { /* non-blocking */ }
  // 📨 Drip sequences — advance every due follow-up step (assisted tasks, or auto-send when
  // DRIP_SEND=1). Best-effort; never blocks the rest of the daily run (Jon 2026-10-29).
  let drips: unknown = null;
  try { const { runDueDrips } = await import("@/lib/drip"); drips = await runDueDrips(200); } catch { /* non-blocking */ }
  const result = await runScheduledChecks({ date, force, weekly, review });
  return NextResponse.json({ ok: true, speedTestReminded, stoplightReminded, autoClockedOut, comms, drips, ...result });
}

/** Post one Team Chat nudge naming everyone who hasn't filed this week's stoplight. */
async function sendStoplightReminder(): Promise<string[]> {
  const settings = await getSettings();
  const week = reportWeek(todayStr(settings.orgTimezone));
  const missing = await missingReporters(week.start);
  if (!missing.length) return [];
  await sendTeamChat(
    `🚦 *Stoplight Check — due today (end of day).* Still need: ${missing.join(", ")}.\n` +
    `🟢 on track · 🟡 something's not working, need help · 🔴 stop, a change is needed.\n` +
    `Takes 30 seconds → ${APP_URL}/stoplight — it goes on Monday's meeting deck.`,
  );
  return missing;
}
