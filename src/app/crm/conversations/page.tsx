import Link from "next/link";
import { db } from "@/lib/db";
import { getCurrentUser, isManager, canManageAllLeads } from "@/lib/auth";
import { Card, SectionTitle } from "@/components/ui";
import { stripHtml, KIND_EMOJI, rowIcon, titleCase } from "@/lib/crm-shared";
import { commsFor, readSignatures, firstOf, defaultSignature, hasSignatureImage } from "@/lib/crm-comms";
import { readSnippets } from "@/lib/crm-templates";
import CallButton from "@/components/CallButton";
import ConvComposerTabs from "@/components/ConvComposerTabs";
import ConvContactRail from "@/components/ConvContactRail";
import ScrollAnchor from "@/components/ScrollAnchor";
import ConvLive from "@/components/ConvLive";
import { startConversationAction, bulkConvAction, markThreadUnreadAction } from "@/app/crm/actions";
import { readConvMap, setConvRead } from "@/lib/conv-read";

export const dynamic = "force-dynamic";

// 💬 Conversations — the GHL team inbox, rebuilt: every SMS / email / call
// per seller in one thread, newest conversations on the left, composer at
// the bottom, contact details on the right.
const COMMS = ["sms", "email", "call", "voicemail"];

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?";
}
function timeAgo(d: Date) {
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  if (m < 60) return `${Math.max(1, m)}m`;
  if (m < 60 * 24) return `${Math.round(m / 60)}h`;
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export default async function ConversationsPage({ searchParams }: { searchParams: Promise<{ c?: string; who?: string; q?: string; dept?: string }> }) {
  const me = await getCurrentUser();
  const allowed = !!me && (isManager(me) || ["acquisitions", "cc_lm", "dispositions"].includes(me.position ?? ""));
  if (!allowed) return <Card className="p-10 text-center text-slate-400">Conversations live inside the Seller CRM (acquisitions + managers).</Card>;
  const manager = isManager(me!);
  // 👁 who sees the WHOLE team inbox (every call/text/email): managers + the
  // full-access reps (Sharyn/Michelle/Marie/Viktoriia). Jon 2026-10-13: Sharyn
  // & co. couldn't see all calls here — now they can.
  const canSeeAll = canManageAllLeads(me!);
  const sp = await searchParams;
  const comms = await commsFor(me!);
  const snippets = await readSnippets();
  const mySignature = (await readSignatures())[firstOf(me!.name)] || defaultSignature(me!.name);
  const mySigImageUrl = (await hasSignatureImage(firstOf(me!.name))) ? `/api/sig/${encodeURIComponent(firstOf(me!.name))}` : "";
  const fromLabel = `${me!.name} <${firstOf(me!.name)}@freedom-offers.com>`;

  // 🗂 Department scope (Jon 2026-10-20): dispo conversations (buyers/agents +
  // dispo deals) tracked separately from seller conversations so they don't mix.
  // dept=dispo → only contacts with a dispo-pipeline opp; default → sellers only.
  const dept = sp.dept === "dispo" ? "dispo" : "seller";
  const { isDispoPipeline } = await import("@/lib/dispo-buyers");
  const dispoNames = (await (await import("@/lib/crm")).readPipelines()).filter((p) => isDispoPipeline(p.name)).map((p) => p.name);
  const dispoRows = dispoNames.length ? await db.crmOpportunity.findMany({ where: { pipeline: { in: dispoNames } }, select: { contactId: true } }).catch(() => []) : [];
  const dispoIds = new Set(dispoRows.map((r) => r.contactId));
  const inDept = (id: string) => (dept === "dispo" ? dispoIds.has(id) : !dispoIds.has(id));

  // thread list: latest comms event per contact
  // Widened window + thread cap (Jon 2026-11-05, Sharyn tickets): the inbox was only
  // building from the last 600 comms events and then showing 50 threads, so active
  // older threads vanished unless searched. 1600-event window → up to 200 threads.
  const recent = await db.crmEvent.findMany({
    where: { kind: { in: COMMS } },
    orderBy: { at: "desc" }, take: 1600,
    select: { contactId: true, kind: true, body: true, at: true },
  });
  const latestByContact = new Map<string, { kind: string; body: string; at: Date }>();
  for (const e of recent) if (!latestByContact.has(e.contactId)) latestByContact.set(e.contactId, e);
  const contactIds = [...latestByContact.keys()].filter(inDept).slice(0, 200);
  const mineOnly = canSeeAll && sp.who === "me";
  // 🏃 "Mine" = everyone I've CALLED or TEXTED today — a running tally so I know who I can
  // text back — not just leads assigned to me (Jon 2026-11-05).
  let myTodayIds: string[] = [];
  if (mineOnly) {
    const ORG_TZ = "America/Los_Angeles";
    const p = new Intl.DateTimeFormat("en-US", { timeZone: ORG_TZ, hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date());
    const hh = (+(p.find((x) => x.type === "hour")?.value ?? "0")) % 24, mm = +(p.find((x) => x.type === "minute")?.value ?? "0"), ss = +(p.find((x) => x.type === "second")?.value ?? "0");
    const startOfToday = new Date(Date.now() - (hh * 3600 + mm * 60 + ss) * 1000);
    const mine = await db.crmEvent.findMany({
      where: { actor: { equals: me!.name, mode: "insensitive" }, kind: { in: COMMS }, at: { gte: startOfToday } },
      select: { contactId: true }, orderBy: { at: "desc" }, take: 500,
    }).catch(() => [] as Array<{ contactId: string }>);
    myTodayIds = [...new Set(mine.map((e) => e.contactId))].filter(inDept);
    // these contacts may be outside the recent window → pull their latest comms for the list
    const missing = myTodayIds.filter((id) => !latestByContact.has(id));
    if (missing.length) {
      const more = await db.crmEvent.findMany({ where: { contactId: { in: missing }, kind: { in: COMMS } }, orderBy: { at: "desc" }, take: 1000, select: { contactId: true, kind: true, body: true, at: true } });
      for (const e of more) if (!latestByContact.has(e.contactId)) latestByContact.set(e.contactId, e);
    }
  }
  // 🔴 Unread chip (queued since 2026-10-08): only threads where the seller wrote last
  const unreadOnly = sp.who === "unread";
  // 🔎 search the inbox by seller name or phone (Jon 2026-10-13) — searches ALL
  // contacts, not just the recent 50, so you can jump to any seller's thread.
  const q = (sp.q ?? "").trim();
  const qDigits = q.replace(/\D/g, "");
  const ownerWhere = canSeeAll ? (mineOnly ? { assignedTo: { equals: me!.name, mode: "insensitive" as const } } : {}) : { assignedTo: { in: ["", me!.name] } };
  const contacts = await db.crmContact.findMany({
    where: q
      ? { AND: [ownerWhere, { OR: [{ name: { contains: q, mode: "insensitive" } }, ...(qDigits.length >= 3 ? [{ phone: { contains: qDigits } }] : [])] }] }
      : mineOnly
        ? { id: { in: myTodayIds } } // "Mine" = everyone I called/texted today
        : { id: { in: contactIds }, ...ownerWhere },
    select: { id: true, name: true, phone: true, assignedTo: true, tags: true },
    take: q ? 80 : 200,
  }).then((rows) => rows.filter((c) => inDept(c.id)));
  // searched contacts may not be in the recent-600 window → fetch their latest comms
  if (q) {
    const missing = contacts.filter((c) => !latestByContact.has(c.id)).map((c) => c.id);
    if (missing.length) {
      const more = await db.crmEvent.findMany({ where: { contactId: { in: missing }, kind: { in: COMMS } }, orderBy: { at: "desc" }, take: 500, select: { contactId: true, kind: true, body: true, at: true } });
      for (const e of more) if (!latestByContact.has(e.contactId)) latestByContact.set(e.contactId, e);
    }
  }
  // 🙈 Never show DNC / dead / not-interested as UNREAD — for ANYONE, regardless of who owns the lead
  // (Jon 2026-11-12: "if these are not interested, show red for everyone so they don't even see it").
  // The unread flag is owner-scoped, so marking DNC alone didn't clear it — this hides them outright.
  const hideIds = new Set<string>();
  for (const c of contacts) if (/\bdnc\b|dnd_all|not-?interest/i.test(c.tags || "")) hideIds.add(c.id);
  try {
    const hopps = await db.crmOpportunity.findMany({ where: { contactId: { in: contacts.map((c) => c.id) } }, select: { contactId: true, stage: true, tags: true } });
    for (const o of hopps) if (/\bdead\b|\bdnc\b|not-?interest|\blost\b|disqualif|rejected/i.test(`${o.stage} ${o.tags}`)) hideIds.add(o.contactId);
  } catch { /* best-effort — if the lookup fails, fall back to not hiding */ }

  // 👁 red dot = seller wrote last AND the thread hasn't been opened since AND they're not DNC/dead
  const convRead = await readConvMap();
  const isUnread = (c: { id: string }, l?: { body: string; at: Date }) =>
    !!l && !hideIds.has(c.id) && stripHtml(l.body).startsWith("⬅") && (!convRead[c.id] || l.at.toISOString() > convRead[c.id]);
  const threads = contacts
    .map((c) => {
      const last = latestByContact.get(c.id) ?? { kind: "sms", body: "(no messages yet — open to start)", at: new Date(0) };
      return { ...c, last, needsReply: isUnread(c, last) };
    })
    .filter((t) => !unreadOnly || t.needsReply)
    .sort((a, b) => (Number(b.needsReply) - Number(a.needsReply)) || (b.last.at.getTime() - a.last.at.getTime()))
    .slice(0, 200);
  const unreadCount = contacts.filter((c) => isUnread(c, latestByContact.get(c.id))).length;
  // ⏳ Oldest seller still waiting on a reply — drives the "needs reply" banner so an unanswered
  // text can't sit unseen until EOD (Jon 2026-11-30: the team forgets to check texts at end of day).
  const waitingAts = contacts.map((c) => ({ c, l: latestByContact.get(c.id) })).filter((x) => isUnread(x.c, x.l)).map((x) => x.l!.at);
  const oldestWaiting = waitingAts.length ? waitingAts.reduce((a, b) => (a < b ? a : b)) : null;
  const waitWord = dept === "dispo" ? "contact" : "seller";
  const oldestWaitLabel = oldestWaiting ? (() => { const d = Math.floor((Date.now() - oldestWaiting.getTime()) / 86_400_000); return d >= 1 ? `${d} day${d > 1 ? "s" : ""}` : `${Math.max(1, Math.round((Date.now() - oldestWaiting.getTime()) / 3_600_000))}h`; })() : "";

  // selected thread
  const cId = sp.c || threads[0]?.id || "";
  const contact = cId ? await db.crmContact.findUnique({ where: { id: cId } }) : null;
  // Opening marks it read — but ONLY for the person responsible (the lead owner, or anyone
  // when it's unassigned). A non-owner peeking must not clear the owner's unread (Jon 2026-11-03).
  const iOwnOpen = !!contact && (!contact.assignedTo || contact.assignedTo.toLowerCase() === me!.name.toLowerCase());
  if (cId && iOwnOpen) setConvRead([cId], true).catch(() => {});
  const visible = contact && (canSeeAll || !contact.assignedTo || contact.assignedTo === me!.name);
  // 🧾 Jon 2026-10-13: the thread is now a FULL AUDIT — every event (texts,
  // emails, calls, notes, stage moves, pipeline moves, system) since the lead
  // entered the system, oldest at top so you can scroll back to the first touch.
  const [events, opps] = contact && visible ? await Promise.all([
    db.crmEvent.findMany({ where: { contactId: contact.id }, orderBy: { at: "desc" }, take: 400 }),
    db.crmOpportunity.findMany({ where: { contactId: contact.id, archivedAt: null }, orderBy: { createdAt: "asc" }, select: { id: true, title: true, stage: true, pipeline: true, formData: true, createdAt: true } }),
  ]) : [[], []];
  const opp = opps[0] ?? null; // first property drives the composer + header link
  const thread = [...events].reverse();
  // newest text in the open thread → ConvLive refreshes the page when a newer one lands
  const lastSmsAt = events.find((e) => e.kind === "sms")?.at.toISOString() ?? "";
  // owners for the editable rail's owner dropdown
  const owners = contact && visible
    ? (await db.user.findMany({ where: { active: true }, select: { name: true }, orderBy: { name: "asc" } })).map((u) => u.name)
    : [];
  // 🔀 Pipelines + stages for the inbox quick-move dropdown (Jon 2026-11-16). Slimmed to
  // name + stage {key,label} so a lead can be moved to any stage/pipeline from the rail.
  const railPipes = contact && visible
    ? (await (await import("@/lib/crm")).readPipelines()).map((p) => ({ name: p.name, stages: p.stages.map((s) => ({ key: s.key, label: s.label })) }))
    : [];
  // each parcel = one opportunity; APN lives in formData.property.apn
  const railProps = opps.map((o) => {
    const fd = (o.formData ?? {}) as { property?: { apn?: string } };
    return { id: o.id, title: o.title, stage: o.stage, pipeline: o.pipeline, apn: fd.property?.apn ?? "", createdAt: o.createdAt.toISOString() };
  });
  // notes (newest first) for the rail's "previous notes" list
  const railNotes = events.filter((e) => e.kind === "note").slice(0, 30).map((e) => ({ id: e.id, body: stripHtml(e.body), actor: e.actor, at: e.at.toISOString() }));
  const myFirstName = me!.name;

  return (
    <div className="space-y-4">
      <SectionTitle
        title={dept === "dispo" ? "💬 Dispo Conversations" : "💬 Seller Conversations"}
        subtitle={dept === "dispo" ? "Dispositions inbox — texts, emails & calls with your buyers, developers & agents, separate from sellers." : "The seller inbox — every text, email and call with every seller, in one thread."}
        accent="bg-brand-gold"
        right={
          <div className="flex items-center gap-2">
            {/* 🗂 Department toggle (Jon 2026-10-20): dispo conversations kept separate from sellers */}
            <div className="inline-flex overflow-hidden rounded-lg ring-1 ring-slate-200">
              <Link prefetch={false} href="/crm/conversations" className={`px-2.5 py-1.5 text-xs font-bold ${dept === "seller" ? "bg-brand-navy text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>🏠 Sellers</Link>
              <Link prefetch={false} href="/crm/conversations?dept=dispo" className={`px-2.5 py-1.5 text-xs font-bold ${dept === "dispo" ? "bg-emerald-600 text-white" : "bg-white text-slate-600 hover:bg-slate-50"}`}>🎯 Dispo</Link>
            </div>
            <Link href={dept === "dispo" ? "/dispo" : "/crm"} className="rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-200">🗂 Back</Link>
          </div>
        }
      />

      {/* ➕ New message to ANYONE — no contact required (Jon 2026-10-08).
          Enter a number and/or email; we find-or-create the contact and open
          their thread, so you can text yourself or any brand-new number. */}
      <details className="rounded-xl bg-white p-3 ring-1 ring-slate-200">
        <summary className="cursor-pointer text-xs font-bold text-slate-700">➕ New message — text or email any number, even if they&apos;re not a contact yet</summary>
        <form action={startConversationAction} className="mt-2 flex flex-wrap items-end gap-2">
          <label className="text-[10px] font-bold text-slate-500">Name (optional)<input name="name" placeholder="Jon test" className="mt-0.5 block rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs" /></label>
          <label className="text-[10px] font-bold text-slate-500">Phone<input name="phone" placeholder="909-395-6195" className="mt-0.5 block rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs" /></label>
          <label className="text-[10px] font-bold text-slate-500">Email<input name="email" type="email" placeholder="name@example.com" className="mt-0.5 block rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs" /></label>
          <button className="rounded-lg bg-brand-navy px-4 py-1.5 text-xs font-bold text-white hover:bg-brand-navy-700">Open thread →</button>
        </form>
      </details>

      <ConvLive cid={contact && visible ? contact.id : ""} lastAt={lastSmsAt} />

      {/* ⏳ Loud "needs reply" banner — the team was forgetting to check texts at EOD, so an unanswered
          seller text now shows up front and turns red + pulses once it's been waiting ~a day (Jon 2026-11-30). */}
      {unreadCount > 0 && !unreadOnly && !q && (() => {
        const hot = oldestWaiting ? (Date.now() - oldestWaiting.getTime()) / 3_600_000 >= 20 : false; // ≥ ~1 day → red
        return (
          <Link prefetch={false} href={`/crm/conversations?who=unread${dept === "dispo" ? "&dept=dispo" : ""}`}
            className={`flex items-center gap-3 rounded-xl px-4 py-3 text-sm font-bold shadow-sm ring-1 ${hot ? "animate-pulse bg-red-600 text-white ring-red-700" : "bg-amber-100 text-amber-900 ring-amber-300"}`}>
            <span className="text-lg">⏳</span>
            <span>{unreadCount} {waitWord}{unreadCount > 1 ? "s are" : " is"} waiting for a reply{oldestWaiting ? ` · oldest waiting ${oldestWaitLabel}` : ""} — don&apos;t let it sit until end of day.</span>
            <span className={`ml-auto shrink-0 rounded-lg px-3 py-1 text-xs ${hot ? "bg-white/20" : "bg-amber-600 text-white"}`}>Reply now →</span>
          </Link>
        );
      })()}

      <Card className="overflow-hidden p-0">
        <div className="flex h-[84vh]">
          {/* left: thread list */}
          <div className="w-72 shrink-0 overflow-y-auto border-r border-slate-100 bg-slate-50/50">
            <div className="sticky top-0 flex items-center gap-2 border-b border-slate-100 bg-white px-3 py-2 text-xs font-extrabold uppercase tracking-wide text-slate-500">
              <span>Team inbox · {threads.length}</span>
              <span className="ml-auto flex gap-1 normal-case tracking-normal">
                <Link prefetch={false} href="/crm/conversations" className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${!mineOnly && !unreadOnly ? "bg-brand-navy text-white" : "bg-slate-100 text-slate-500"}`}>All</Link>
                {canSeeAll && <Link prefetch={false} href="/crm/conversations?who=me" className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${mineOnly ? "bg-brand-navy text-white" : "bg-slate-100 text-slate-500"}`}>Mine</Link>}
                <Link prefetch={false} href={`/crm/conversations?who=unread${dept === "dispo" ? "&dept=dispo" : ""}`} title="Only threads where the seller wrote last and no one has replied" className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${unreadOnly ? "bg-red-600 text-white" : unreadCount ? "bg-red-100 text-red-700" : "bg-slate-100 text-slate-500"}`}>⏳ Needs reply{unreadCount ? ` ${unreadCount}` : ""}</Link>
              </span>
            </div>
            {/* 🔎 search any seller by name or phone (Jon 2026-10-13) */}
            <form method="GET" action="/crm/conversations" className="border-b border-slate-100 bg-slate-50 px-2.5 py-2">
              {(mineOnly || unreadOnly) && <input type="hidden" name="who" value={mineOnly ? "me" : "unread"} />}
              <div className="flex items-center gap-1">
                <input name="q" defaultValue={q} placeholder="🔎 Search name or phone…" className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs" />
                {q && <Link href={mineOnly ? "/crm/conversations?who=me" : "/crm/conversations"} className="shrink-0 rounded-lg bg-slate-200 px-2 py-1.5 text-[11px] font-bold text-slate-500 hover:bg-slate-300">✕</Link>}
              </div>
            </form>
            {threads.length === 0 && <div className="p-4 text-xs text-slate-400">{q ? `No seller matches “${q}”.` : unreadOnly ? "Inbox zero — nobody is waiting on a reply. 🎉" : "No conversations yet — texts, emails and calls will appear here."}</div>}
            {/* ☑️ mass selection (Jon 2026-10-08): tick threads → mark read /
                unread / DNC in one shot. The checkbox stops the row's link. */}
            <form action={bulkConvAction}>
              <div className="sticky top-9 z-10 flex items-center gap-1.5 border-b border-slate-100 bg-slate-50 px-3 py-1.5">
                <span className="text-[10px] font-bold text-slate-400">☑ selected →</span>
                <button name="op" value="read" className="rounded bg-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-slate-300">mark read</button>
                <button name="op" value="unread" className="rounded bg-slate-200 px-2 py-0.5 text-[10px] font-bold text-slate-600 hover:bg-slate-300">mark unread</button>
                {manager && <button name="op" value="dnc" className="rounded bg-red-100 px-2 py-0.5 text-[10px] font-bold text-red-700 hover:bg-red-200">🚫 DNC</button>}
              </div>
              {threads.map((t) => (
                <div key={t.id} className={`flex items-start gap-2 border-b border-slate-100 px-2 py-2.5 hover:bg-white ${t.needsReply ? "border-l-4 border-l-red-500 bg-red-50/50" : ""} ${t.id === cId ? "bg-white ring-2 ring-inset ring-brand-navy/20" : ""}`}>
                  <input type="checkbox" name="cids" value={t.id} className="mt-2 h-3.5 w-3.5 shrink-0 accent-indigo-600" />
                  <Link prefetch={false} href={`/crm/conversations?c=${t.id}`} className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span className="relative mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full bg-brand-navy/90 text-[11px] font-bold text-white">
                      {initials(t.name)}
                      {t.needsReply && <span title="They wrote last — unread" className="absolute -right-0.5 -top-0.5 h-3 w-3 rounded-full bg-red-500 ring-2 ring-white" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-sm font-bold text-slate-800">{titleCase(t.name)}</span>
                        {t.needsReply
                          ? <span className="shrink-0 rounded-full bg-red-500 px-1.5 py-0.5 text-[9px] font-extrabold text-white" title="Seller wrote last — still waiting on a reply">⏳ {timeAgo(t.last.at)}</span>
                          : <span className="shrink-0 text-[10px] text-slate-400">{timeAgo(t.last.at)}</span>}
                      </span>
                      <span className="block truncate text-xs text-slate-500">{(() => { const b = stripHtml(t.last.body).replace(/^[⬅➡️️\s]*(Seller|Us):\s*/u, ""); return <>{rowIcon(t.last.kind, b)} {b}</>; })()}</span>
                    </span>
                  </Link>
                </div>
              ))}
            </form>
          </div>

          {/* middle: the thread */}
          <div className="flex min-w-0 flex-1 flex-col bg-slate-50/30">
            {!contact || !visible ? (
              <div className="grid flex-1 place-items-center text-sm text-slate-400">Pick a conversation on the left.</div>
            ) : (
              <>
                <div className="flex items-center gap-3 border-b border-slate-100 bg-white px-4 py-2.5">
                  <span className="grid h-8 w-8 place-items-center rounded-full bg-brand-navy/90 text-[11px] font-bold text-white">{initials(contact.name)}</span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-extrabold text-slate-900">{titleCase(contact.name)}</div>
                    <div className="flex flex-wrap items-baseline gap-x-3">
                      {contact.phone && <span className="font-mono text-[13px] font-bold tracking-wide text-slate-700">{contact.phone.replace(/^\+1/, "").replace(/(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3")}</span>}
                      {contact.email && <span className="truncate text-[11px] text-slate-500">{contact.email}</span>}
                      {/* 👤 Whose responsibility this thread is — the lead owner (Jon 2026-11-03). */}
                      <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${!contact.assignedTo ? "bg-amber-100 text-amber-800" : iOwnOpen ? "bg-emerald-100 text-emerald-700" : "bg-slate-200 text-slate-600"}`}>
                        {!contact.assignedTo ? "⚠️ Unassigned" : iOwnOpen ? "👤 Yours" : `👤 ${firstOf(contact.assignedTo)}'s`}
                      </span>
                    </div>
                  </div>
                  {/* 🔵 Send it back to the owner's unread (for when it was opened by someone else). */}
                  <form action={markThreadUnreadAction}>
                    <input type="hidden" name="contactId" value={contact.id} />
                    <button className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-sky-100 hover:text-sky-700" title="Flag this thread back to unread for whoever owns the lead">🔵 Unread</button>
                  </form>
                  {comms.call && contact.phone && <CallButton phone={contact.phone} name={contact.name} oppId={opp?.id} contactId={contact.id} />}
                  {opp && <Link href={`/crm/${opp.id}`} className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-200">Open lead ↗</Link>}
                </div>
                <div className="flex-1 space-y-2 overflow-y-auto p-4">
                  {thread.length === 0 && <div className="text-center text-xs text-slate-400">No messages yet — start the conversation below.</div>}
                  {thread.map((e, i) => {
                    const body = stripHtml(e.body);
                    const inbound = body.startsWith("⬅");
                    const clean = body.replace(/^[⬅➡️️\s]*(Seller|Us):\s*/u, "");
                    const when = e.at.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
                    // 🧾 audit events (notes, stage/pipeline moves, system, tasks,
                    // files) render as subtle centered chips so the whole history
                    // of the lead is visible, not just the texts/emails.
                    if (!["sms", "email", "call", "voicemail"].includes(e.kind)) return (
                      <div key={i} className="flex justify-center">
                        <span className="max-w-[88%] rounded-full bg-slate-50 px-3 py-1 text-[10px] font-medium text-slate-400 ring-1 ring-slate-100">
                          {rowIcon(e.kind, clean)} {e.kind === "note" ? <><b className="text-slate-500">{e.actor?.split(" ")[0]}:</b> {clean}</> : clean} · {when}
                        </span>
                      </div>
                    );
                    if (e.kind === "call" || e.kind === "voicemail") {
                      // 🎙 a recording event (body starts 🎙, has a Drive link) gets
                      // an inline player right in the thread (Jon 2026-10-13: "no
                      // playable button with the most recent call").
                      const recLink = (e.meta as { link?: string; rep?: string } | null)?.link;
                      const isRec = recLink && clean.startsWith("🎙");
                      // 🎧 stream Drive recordings through the app so they actually play + seek
                      const playSrc = recLink && /drive\.google\.com/.test(recLink) ? `/api/recording?id=${encodeURIComponent(recLink)}` : recLink;
                      // 👤 who handled the call (rep) — skip system actors (Jon 2026-10-22)
                      const CALL_SYS = ["recorder", "inbound", "inbound-sms", "telnyx", "telnyx-dlr", "coach", "auto", "system"];
                      const metaRep = (e.meta as { rep?: string } | null)?.rep;
                      const who = (metaRep || (e.actor && !CALL_SYS.includes(e.actor) ? e.actor : "") || "").split(" ")[0];
                      return (
                        <div key={i} className="flex justify-center">
                          <div className={`max-w-[82%] rounded-2xl px-3 py-1.5 text-[11px] font-semibold text-slate-500 ${isRec ? "bg-white ring-1 ring-slate-200" : "rounded-full bg-slate-100"}`}>
                            <div>{rowIcon(e.kind, clean, "📞")} {clean.replace(/\s*—\s*https?:\/\/\S+$/, "")} · {when}{who ? ` · ${who}` : ""}</div>
                            {isRec && (
                              /* eslint-disable-next-line jsx-a11y/media-has-caption */
                              <audio controls preload="none" src={playSrc} className="mt-1 h-8 w-64 max-w-full" />
                            )}
                          </div>
                        </div>
                      );
                    }
                    // 📷 inbound MMS/photos arrive as bare image URLs (Jon
                    // 2026-10-08: "will we SEE the photos, not a string?") —
                    // render them as actual images, keep the rest as text.
                    const imgUrls = clean.match(/https?:\/\/\S+\.(?:png|jpe?g|gif|webp)(?:\?\S*)?/gi) ?? [];
                    const textOnly = imgUrls.reduce((s, u) => s.replace(u, ""), clean).replace(/[[\]]/g, "").trim();
                    return (
                      <div key={i} className={`flex ${inbound ? "justify-start" : "justify-end"}`}>
                        <div className={`max-w-[82%] rounded-2xl px-4 py-2.5 text-[15px] leading-relaxed shadow-sm ${inbound ? "rounded-bl-sm bg-white text-slate-800 ring-1 ring-slate-200" : "rounded-br-sm bg-brand-navy text-white"}`}>
                          {imgUrls.map((u) => (
                            <a key={u} href={u} target="_blank" rel="noreferrer">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={u} alt="photo" className="mb-1 max-h-56 rounded-lg" />
                            </a>
                          ))}
                          {textOnly && <div className="whitespace-pre-line break-words">{textOnly}</div>}
                          <div className={`mt-0.5 text-right text-[9px] ${inbound ? "text-slate-400" : "text-white/60"}`}>{KIND_EMOJI[e.kind] ?? ""} {when}{!inbound && e.actor ? ` · ${e.actor.split(" ")[0]}` : ""}</div>
                        </div>
                      </div>
                    );
                  })}
                  <ScrollAnchor dep={`${cId}:${lastSmsAt}`} />
                </div>
                <ConvComposerTabs contactId={contact.id} oppId={opp?.id ?? ""} phone={contact.phone} email={contact.email} leadName={contact.name} rep={me!.name} fromLabel={fromLabel} signature={mySignature} sigImageUrl={mySigImageUrl} canSms={comms.sms} canEmail={comms.email} snippets={snippets}
                  smsHistory={thread.filter((e) => e.kind === "sms").map((e) => { const b = stripHtml(e.body); return { body: b.replace(/^[⬅➡️️\s]*(Seller|Us):\s*/u, "").slice(0, 2000), inbound: b.startsWith("⬅"), at: e.at.toISOString() }; })}
                  emailHistory={thread.filter((e) => e.kind === "email").map((e) => { const b = stripHtml(e.body); return { body: b.replace(/^[⬅➡️️\s]*(Seller|Us):\s*/u, "").slice(0, 400), inbound: b.startsWith("⬅"), at: e.at.toISOString(), actor: e.actor }; })} />
              </>
            )}
          </div>

          {/* right: contact details rail — now a full editor (name/phone/APN/
              parcels/notes). Reps who can see the thread can edit it. */}
          {contact && visible && (
            <ConvContactRail
              contact={{ id: contact.id, name: contact.name, phone: contact.phone, altPhone: contact.altPhone, email: contact.email, address: contact.address, assignedTo: contact.assignedTo, pinnedNote: contact.pinnedNote, source: contact.source, createdAt: contact.createdAt.toISOString() }}
              opps={railProps}
              owners={owners}
              canEdit={true}
              notes={railNotes}
              meName={myFirstName}
              pipes={railPipes}
            />
          )}
        </div>
      </Card>
    </div>
  );
}
