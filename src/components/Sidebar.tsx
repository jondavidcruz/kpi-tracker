"use client";

import { useState, useEffect } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard, Building2, SquarePen, FileText, CalendarDays, BarChart3,
  Bell, ShieldAlert, Headphones, Ticket, Sparkles, Settings, LogOut, Menu, X, TrendingUp, Briefcase, Presentation, Crown, Lightbulb, Bot, ScrollText, Users, Lock, Mountain, Flag, Compass, KeyRound, Megaphone, Map, CalendarClock, Calculator, Workflow, Wallet, Target, Gift, GraduationCap, Receipt, Activity, Search, BookOpen, UserPlus, Phone, ShieldCheck, MessagesSquare, ListChecks, Contact,
  Play, Banknote, TrafficCone, Moon, Sun, Signature,
} from "lucide-react";
import { signOut, saveMeetLinksAction } from "@/app/actions";
import Logo from "./Logo";
import WorldClock from "./WorldClock";

type Item = { href: string; label: string; Icon: typeof Bell; managerOnly?: boolean; adminOnly?: boolean; marketingOnly?: boolean; marketingOrManager?: boolean; timecardOnly?: boolean; csuiteOnly?: boolean; trainingOnly?: boolean; badge?: number; external?: boolean };

// Extra search terms per page so a search matches what people actually call things
// (e.g. "payroll" finds Schedule & Time, "P&L" finds the Profit & Loss report).
const SEARCH_KEYWORDS: Record<string, string> = {
  "/underwriting": "calculator offer mao comps deal analyzer novation assignment developer land cash double close",
  "/marketing": "vetted buyers buy box developers cash buyers jv partners map cascade rank deal",
  "/lead-sourcing": "leads pull markets areas where to pull sourcing farm demand",
  "/markets": "target markets florida wealth high net worth waterfront oceanfront coverage pull cooldown 30 60 180 trend acreage infill luxury commercial land developers viktoriia research palm beach miami naples tampa",
  "/vetting": "buyer research vet developers unvetted",
  "/schedule": "time card timecard punch clock breaks lunch bathroom pto time off availability hours",
  "/closing-calc": "closing calculator settlement statement actual costs fees accuracy offer grade hud title escrow",
  "/timecard": "payroll pay hours wages",
  "/expenses": "profit loss p&l pnl accounting costs revenue expenses",
  "/closing": "escrow closing hud profit expenses",
  "/scripts": "objections rebuttals seller luxury talk tracks",
  "/playbooks": "sop process novation double close outreach",
  "/land-master": "land master plan infill recreational luxury john hunter lux tyson courses playbook goldmine mao",
  "/glossary": "definitions terms meaning",
  "/team-360": "peer review superpowers strengths growth feedback",
  "/report": "kpi history reports past dates calendar",
  "/entry": "enter kpis log numbers bulk lead import",
  "/deals": "pipeline dispositions",
  "/dispo": "dispositions crm kanban follow-ups follow up buyer agents developers board sell land then sign",
  "/whats-new": "whats new what's new feature updates how to use training rollout release notes",
  "/sop/dispo": "dispo sop standard operating procedure pre-contract run sheet gates checklist packet cascade marie sharyn",
  "/sop/list-recycle": "list recycle sop marketing pull dial recycle dealmachine direct rei exhausted lists when to pull new list market research sift import",
  "/sop/acquisitions": "acquisitions sop acq sales rep sop standard operating procedure process call script underwriting mao cash novation offer contract 5 minute speed to lead",
  "/reduction": "price reduction seller negotiate script calculator dom offers",
  "/call-scoring": "call recording transcript coaching score",
  "/admin/recording-health": "recording transcript call audio pipeline gemini health broken not working stopped drive",
  "/admin/data-health": "data health supabase growth store size query speed cost egress slowdown",
  "/email-health": "email health bounce rate deliverability opens clicks resend direct rei campaigns domain reputation",
  "/comms-health": "comms guardian uptime calling texting email inbound outbound telnyx resend line down monitor always working 24/7 phones sms voice health check",
  "/kpi-audit": "kpi verification audit trust but verify receipts proof vetted developers accurate accountability who when evidence check numbers",
  "/bottleneck": "bottleneck audit leaks funnel marketing acquisitions dispositions sold buyers vetted weekly friday diagnostic where deals die",
  "/phone-health": "phone health answer rate spam likely scam twilio telnyx carrier caller id registration flagged dialer numbers list pull skip trace sms sop directrei regrid skipmatrix scrub dnc litigator suppression texting campaign",
  "/compliance": "compliance a2p 10dlc sms tcpa cold call dnc do not call telemarketing direct mail can-spam email consent state laws twilio telnyx recording two party legal",
  "/ai-training": "ai training claude chatgpt gemini perplexity prompt prompting models haiku sonnet opus fable effort artificial intelligence learn",
  "/lead-roi": "lead roi cost per lead acquisition cpl cpa marketing spend funnel conversion ppl direct mail sms cold call return on investment break even",
  "/software": "logins passwords tools vendors",
  "/tickets": "requests help support",
  "/rocks": "eos quarterly goals",
  "/vto": "vision traction organizer eos",
};

export default function Sidebar({
  name, manager, admin, owner, marketing, timecard, csuite, training, allowedPaths, hiddenNav, newTickets, newSuggestions, dueTasks = 0, officeMeetLink, mondayMeetLink, leadershipMeetLink, navOrder,
}: {
  name: string;
  manager: boolean;
  admin: boolean;
  owner: boolean;
  marketing: boolean;
  timecard: boolean;
  csuite: boolean;
  training: boolean;
  dueTasks?: number;
  allowedPaths?: string[] | null;
  hiddenNav?: string[];
  newTickets: number;
  newSuggestions: number;
  officeMeetLink?: string;
  leadershipMeetLink?: string;
  mondayMeetLink?: string;
  navOrder?: { groups: string[]; items: Record<string, string[]>; moves?: Record<string, string>; labels?: Record<string, string>; groupLabels?: Record<string, string> } | null;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [editMeet, setEditMeet] = useState(false); // owner: inline edit of the three Meet links
  const [query, setQuery] = useState("");
  // 🖥 desktop sidebar collapse (Jon 2026-10-13: "minimize like on a MacBook") —
  // hides the rail to reclaim screen width, persisted per device.
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => { try { if (localStorage.getItem("fo_sidebar_collapsed") === "1") setCollapsed(true); } catch { /* ok */ } }, []);
  const toggleCollapsed = () => setCollapsed((v) => { const n = !v; try { localStorage.setItem("fo_sidebar_collapsed", n ? "1" : "0"); } catch { /* ok */ } return n; });
  // 🌙 Dark-mode toggle (Jon 2026-11-03: "put a more accessible button up top, moon/sun").
  // Mirrors the existing theme logic (localStorage 'theme' + .dark class applied pre-paint in layout).
  const [dark, setDark] = useState(false);
  useEffect(() => { setDark(document.documentElement.classList.contains("dark")); }, []);
  const toggleTheme = () => {
    const next = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", next);
    try { localStorage.setItem("theme", next ? "dark" : "light"); } catch { /* ok */ }
    setDark(next);
  };
  // 📂 Per-department collapse (Jon 2026-10-24: "give the option to minimize the
  // departments"). Persist which group labels are collapsed, per viewer.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  // Default (Jon 2026-11-08): only the first three departments open; everything else minimized.
  // Each viewer can still click any department header to open/close it — that choice persists.
  const DEFAULT_OPEN_GROUPS = ["Team Overview", "Acquisitions", "Dispositions"];
  const ALL_GROUP_LABELS = ["Team Overview", "Acquisitions", "Dispositions", "Marketing", "Business Heartbeat", "Performance", "Coaching", "EOS", "C-Suite", "Requests & Support", "Settings"];
  useEffect(() => {
    try {
      const r = localStorage.getItem("fo_nav_groups_v2");
      if (r) { setCollapsedGroups(new Set(JSON.parse(r))); return; }
    } catch { /* ok */ }
    setCollapsedGroups(new Set(ALL_GROUP_LABELS.filter((l) => !DEFAULT_OPEN_GROUPS.includes(l))));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const toggleGroup = (label: string) => setCollapsedGroups((s) => { const n = new Set(s); if (n.has(label)) n.delete(label); else n.add(label); try { localStorage.setItem("fo_nav_groups_v2", JSON.stringify([...n])); } catch { /* ok */ } return n; });
  // 🎨 Per-department color accent (Jon 2026-11-08: "every department its own color — marketing
  // gold, etc. — so we know which section is which, more visually stimulating"). Full literal
  // class strings so Tailwind keeps them; keyed on the ORIGINAL group label.
  const GROUP_ACCENTS: Record<string, { text: string; ring: string; bg: string }> = {
    "Team Overview":      { text: "text-sky-300",     ring: "ring-sky-400/30",     bg: "bg-sky-500/[0.05]" },
    "Acquisitions":       { text: "text-rose-300",    ring: "ring-rose-400/30",    bg: "bg-rose-500/[0.05]" },
    "Dispositions":       { text: "text-emerald-300", ring: "ring-emerald-400/30", bg: "bg-emerald-500/[0.05]" },
    "Marketing":          { text: "text-amber-300",   ring: "ring-amber-400/30",   bg: "bg-amber-500/[0.05]" },
    "Business Heartbeat": { text: "text-cyan-300",    ring: "ring-cyan-400/30",    bg: "bg-cyan-500/[0.05]" },
    "Performance":        { text: "text-violet-300",  ring: "ring-violet-400/30",  bg: "bg-violet-500/[0.05]" },
    "Coaching":           { text: "text-orange-300",  ring: "ring-orange-400/30",  bg: "bg-orange-500/[0.05]" },
    "EOS":                { text: "text-indigo-300",  ring: "ring-indigo-400/30",  bg: "bg-indigo-500/[0.05]" },
    "C-Suite":            { text: "text-fuchsia-300", ring: "ring-fuchsia-400/30", bg: "bg-fuchsia-500/[0.05]" },
    "Requests & Support": { text: "text-teal-300",    ring: "ring-teal-400/30",    bg: "bg-teal-500/[0.05]" },
    "Settings":           { text: "text-slate-300",   ring: "ring-slate-400/30",   bg: "bg-slate-500/[0.05]" },
  };
  const groupAccent = (label: string) => GROUP_ACCENTS[label] ?? null;

  const groups: { label: string; items: Item[] }[] = [
    // Department columns (Jon 2026-10-06) — defaults only; every tab drags
    // between groups in Admin → System → Sidebar order.
    { label: "Team Overview", items: [
      { href: "/dashboard", label: "Dashboard", Icon: LayoutDashboard },
      { href: "/process", label: "Process Map", Icon: Workflow },
      { href: "/schedule", label: "Schedule & Time", Icon: CalendarClock },
      { href: "/rewards", label: "Rewards", Icon: Gift },
      { href: "/certificates", label: "Certificates", Icon: GraduationCap, managerOnly: true },
    ] },
    { label: "Acquisitions", items: [
      { href: "/crm", label: "Seller CRM", Icon: Phone },
      { href: "/crm/conversations", label: "Conversations", Icon: MessagesSquare },
      { href: "/crm/tasks?dept=acquisitions", label: "Tasks", Icon: ListChecks, badge: dueTasks },
      { href: "/crm/contacts?dept=acq", label: "Contacts", Icon: Contact },
      { href: "/crm/calendar?dept=acq", label: "Calendar", Icon: CalendarDays },
      { href: "/underwriting", label: "Underwriting", Icon: Calculator },
      { href: "/reduction", label: "Reduction Play", Icon: TrendingUp },
      { href: "/sop/acquisitions", label: "Acquisitions SOP", Icon: BookOpen, external: true },
      { href: "/sequences", label: "Follow-up Automation", Icon: Workflow, managerOnly: true },
    ] },
    { label: "Dispositions", items: [
      { href: "/dispo", label: "Dispo CRM", Icon: Target, marketingOrManager: true },
      { href: "/crm/conversations?dept=dispo", label: "Dispo Conversations", Icon: MessagesSquare, marketingOrManager: true },
      { href: "/crm/tasks?dept=dispositions", label: "Dispo Tasks", Icon: ListChecks, marketingOrManager: true },
      { href: "/crm/contacts?dept=dispo", label: "Dispo Contacts", Icon: Contact, marketingOrManager: true },
      { href: "/crm/calendar?dept=dispo", label: "Dispo Calendar", Icon: CalendarDays, marketingOrManager: true },
      { href: "/sop/dispo", label: "Dispo SOP", Icon: BookOpen, marketingOrManager: true, external: true },
      { href: "/deals", label: "Deals", Icon: Building2 },
      { href: "/crm/dealboard", label: "Deal Board", Icon: Presentation },
      { href: "/marketing", label: "Vetted Buyers", Icon: Megaphone, marketingOnly: true },
      { href: "/closing-calc", label: "Closing Calculator", Icon: Receipt, managerOnly: true },
    ] },
    { label: "Marketing", items: [
      { href: "/markets", label: "Target Markets", Icon: Map, marketingOrManager: true },
      { href: "/campaigns", label: "Text Campaigns", Icon: MessagesSquare, managerOnly: true },
      { href: "/lead-sourcing", label: "Lead Sourcing", Icon: TrendingUp, marketingOnly: true },
      { href: "/list-tracker", label: "List Tracker", Icon: ListChecks, marketingOrManager: true },
      { href: "/sop/list-recycle", label: "List Recycle SOP", Icon: BookOpen, marketingOrManager: true, external: true },
      { href: "/marketing-steps", label: "Marketing Checklist", Icon: ListChecks, managerOnly: true },
    ] },
    { label: "Business Heartbeat", items: [
      { href: "/comms-health", label: "Comms Guardian", Icon: Activity, managerOnly: true },
      { href: "/compliance", label: "Compliance", Icon: ShieldCheck },
      { href: "/legal-watch", label: "Litigator Protocol", Icon: ShieldCheck },
      { href: "/phone-health", label: "Phone Health", Icon: Phone },
      { href: "/email-health", label: "Email Health", Icon: Megaphone, managerOnly: true },
    ] },
    { label: "Performance", items: [
      { href: "/entry", label: "Enter KPIs", Icon: SquarePen },
      { href: "/report", label: "KPI Reports", Icon: FileText },
      { href: "/kpi-audit", label: "KPI Verification", Icon: ShieldCheck, csuiteOnly: true },
      { href: "/kpi-flags", label: "KPI Flags", Icon: ShieldAlert, managerOnly: true },
      { href: "/analytics", label: "Analytics", Icon: BarChart3, managerOnly: true },
      { href: "/lead-roi", label: "Lead ROI", Icon: TrendingUp },
    ] },
    { label: "Coaching", items: [
      { href: "/whats-new", label: "What's New", Icon: Sparkles },
      { href: "/training", label: "Training Portal", Icon: GraduationCap, trainingOnly: true },
      { href: "/tutorials", label: "Loom Tutorials", Icon: Play },
      { href: "/ai-training", label: "AI Training", Icon: Bot },
      { href: "/onboarding", label: "Onboarding", Icon: UserPlus, managerOnly: true },
      { href: "/alerts", label: "Alerts", Icon: Bell, managerOnly: true },
      { href: "/pip", label: "PIPs", Icon: ShieldAlert, managerOnly: true },
      { href: "/call-scoring", label: "Call scoring", Icon: Headphones },
      { href: "/scripts", label: "Scripts", Icon: ScrollText },
      { href: "/glossary", label: "Glossary", Icon: BookOpen },
      { href: "/playbooks", label: "Playbooks", Icon: Lightbulb },
    ] },
    { label: "EOS", items: [
      { href: "/meeting", label: "Monday Meeting", Icon: Presentation, managerOnly: true },
      { href: "/stoplight", label: "Stoplight Check", Icon: TrafficCone },
      { href: "/leadership", label: "Leadership Meeting", Icon: Crown, managerOnly: true },
      { href: "/rocks", label: "Rocks", Icon: Mountain },
      { href: "/issues", label: "Issues", Icon: Flag, adminOnly: true },
      { href: "/vto", label: "Vision (V/TO)", Icon: Compass },
      { href: "/team-360", label: "Team 360", Icon: Sparkles },
    ] },
    { label: "C-Suite", items: [
      { href: "/bottleneck", label: "Bottleneck Audit", Icon: Activity, csuiteOnly: true },
      { href: "/expenses", label: "Profit & Loss Report", Icon: Receipt, csuiteOnly: true },
      { href: "/timecard", label: "Payroll", Icon: Wallet, csuiteOnly: true },
      { href: "/team-roster", label: "Team Roster", Icon: Users, csuiteOnly: true },
      { href: "/land-master", label: "Land Master Plan", Icon: Map, csuiteOnly: true },
    ] },
    { label: "Requests & Support", items: [
      { href: "/blueprint", label: "War Room Guide", Icon: Compass },
      { href: "/tickets", label: "Requests", Icon: Ticket, badge: newTickets },
      { href: "/software", label: "Software & Logins", Icon: KeyRound },
      { href: "/ai-champion", label: "AI Champion", Icon: Bot },
    ] },
    { label: "Settings", items: [
      { href: "/account", label: "My Account & Signature", Icon: Signature },
      { href: "/ai-updates", label: "AI updates", Icon: Sparkles, adminOnly: true, badge: newSuggestions },
      { href: "/admin", label: "Settings Hub", Icon: Settings, csuiteOnly: true },
    ] },
  ];

  // Owner-saved order (Admin → Sidebar order) — reorders groups + tabs for everyone.
  const orderedGroups = (() => {
    if (!navOrder) return groups;
    // (plain objects, not Map — the lucide "Map" icon import shadows the global here)
    // Cross-group moves first: a dragged tab renders in its new group.
    let base = groups;
    const moves = navOrder.moves ?? {};
    if (Object.keys(moves).length) {
      const labels = new Set(groups.map((g) => g.label));
      const relocated: Record<string, typeof groups[number]["items"]> = {};
      base = groups.map((g) => ({
        ...g,
        items: g.items.filter((it) => {
          const to = moves[it.href];
          if (!to || to === g.label || !labels.has(to)) return true;
          (relocated[to] ??= []).push(it);
          return false;
        }),
      }));
      base = base.map((g) => (relocated[g.label] ? { ...g, items: [...g.items, ...relocated[g.label]] } : g));
    }
    const pos: Record<string, number> = {};
    navOrder.groups.forEach((g, i) => { pos[g] = i; });
    const gs = [...base].sort((a, b) => (pos[a.label] ?? 999) - (pos[b.label] ?? 999));
    return gs.map((g) => {
      const ord = navOrder.items[g.label];
      if (!ord || !ord.length) return g;
      const ip: Record<string, number> = {};
      ord.forEach((h, i) => { ip[h] = i; });
      return { ...g, items: [...g.items].sort((a, b) => (ip[a.href] ?? 999) - (ip[b.href] ?? 999)) };
    });
  })();

  const hidden = hiddenNav ?? [];
  const visible = (it: Item) =>
    (!it.managerOnly || manager) && (!it.adminOnly || admin) && (!it.marketingOnly || marketing) && (!it.marketingOrManager || marketing || manager) && (!it.timecardOnly || timecard) && (!it.csuiteOnly || csuite) && (!it.trainingOnly || training) &&
    !hidden.some((h) => it.href === h || it.href.startsWith(h + "/")) &&
    (!allowedPaths || allowedPaths.some((p) => it.href === p || it.href.startsWith(p + "/")));
  const isActive = (href: string) => pathname === href || pathname.startsWith(href + "/");

  // Flat, searchable index of every page the user can actually see.
  // Owner-only /admin/* sub-tools aren't nav items, so add them here so search finds them
  // (Jon 2026-11-05: "I searched 'recording' and the settings page didn't show").
  const extraSearchable: (Item & { group: string })[] = ([
    { href: "/admin/recording-health", label: "Recording Health", Icon: Headphones, csuiteOnly: true, group: "Settings" },
    { href: "/admin/data-health", label: "Data Health", Icon: Activity, csuiteOnly: true, group: "Settings" },
  ] as (Item & { group: string })[]).filter(visible);
  const allItems: (Item & { group: string })[] = [
    ...orderedGroups.flatMap((g) => g.items.filter(visible).map((it) => ({ ...it, group: g.label }))),
    ...extraSearchable,
  ];
  const q = query.trim().toLowerCase();
  const results = q
    ? allItems.filter((it) => `${it.label} ${it.group} ${SEARCH_KEYWORDS[it.href] ?? ""}`.toLowerCase().includes(q))
    : [];
  const goResult = () => { if (results[0]) { router.push(results[0].href); setQuery(""); setOpen(false); } };

  const Nav = (
    <div className="flex h-full flex-col">
      <div className="px-4 pt-5 pb-3">
        <div className="flex items-start justify-between">
          <a href="https://freedom-offers.com" target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)} className="block" title="Visit freedom-offers.com">
            <Logo size="sm" tagline />
          </a>
          {/* collapse the rail (desktop only) — made obvious (Jon 2026-10-13) */}
          <button onClick={toggleCollapsed} title="Minimize the menu" aria-label="Minimize the menu" className="hidden shrink-0 items-center gap-1 rounded-lg bg-white/10 px-2 py-1.5 text-[11px] font-bold text-white ring-1 ring-white/20 hover:bg-brand-gold hover:text-brand-navy md:flex">« Hide</button>
        </div>
        {/* 🌙 Dark-mode toggle — accessible spot right under « Hide (Jon 2026-11-03) */}
        <button
          onClick={toggleTheme}
          title={dark ? "Switch to light mode" : "Switch to dark mode"}
          aria-label="Toggle dark mode"
          aria-pressed={dark}
          className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg bg-white/10 px-2 py-1.5 text-[11px] font-bold text-white ring-1 ring-white/20 transition hover:bg-brand-gold hover:text-brand-navy"
        >
          {dark ? <Sun size={14} /> : <Moon size={14} />}
          {dark ? "Light mode" : "Dark mode"}
        </button>
        {/* 🏷 always-visible company reference (Jon 2026-10-09): what to tell sellers */}
        <div className="mt-1.5 space-y-0.5 text-[11px] font-semibold text-white/90">
          <div>🌐 freedom-offers.com</div>
          <div className="font-mono tracking-wider">☎️ 1-877-652-8991</div>
        </div>
        <WorldClock />
        {(officeMeetLink || mondayMeetLink || leadershipMeetLink || owner) && (
          // 🎛 compact meeting tiles (Jon 2026-10-09): three small squares —
          // Office · Monday · Leadership — visible, not space-hogging. Owner can edit the links inline.
          <div className="mt-3">
            <div className="grid grid-cols-3 gap-1.5">
              {officeMeetLink ? (
                <a href={officeMeetLink} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)} title="Freedom Offers Office (Meet)"
                  className="flex flex-col items-center gap-0.5 rounded-lg bg-emerald-600/90 px-1 py-2 text-white hover:bg-emerald-600">
                  <span className="text-base leading-none">🎥</span><span className="text-[9px] font-bold leading-tight">Office</span>
                </a>
              ) : owner ? (
                <button onClick={() => setEditMeet(true)} title="Set the Office Meet link" className="flex flex-col items-center gap-0.5 rounded-lg bg-white/5 px-1 py-2 text-white/50 ring-1 ring-dashed ring-white/20 hover:bg-white/10">
                  <span className="text-base leading-none">🎥</span><span className="text-[9px] font-bold leading-tight">Office +</span>
                </button>
              ) : null}
              {mondayMeetLink ? (
                <a href={mondayMeetLink} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)} title="Monday Meeting (Meet)"
                  className="flex flex-col items-center gap-0.5 rounded-lg bg-white/10 px-1 py-2 text-white ring-1 ring-white/15 hover:bg-white/15">
                  <span className="text-base leading-none">📋</span><span className="text-[9px] font-bold leading-tight">Monday</span>
                </a>
              ) : owner ? (
                <button onClick={() => setEditMeet(true)} title="Set the Monday Meeting Meet link" className="flex flex-col items-center gap-0.5 rounded-lg bg-white/5 px-1 py-2 text-white/50 ring-1 ring-dashed ring-white/20 hover:bg-white/10">
                  <span className="text-base leading-none">📋</span><span className="text-[9px] font-bold leading-tight">Monday +</span>
                </button>
              ) : null}
              {leadershipMeetLink ? (
                <a href={leadershipMeetLink} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)} title="Friday Leadership Meeting (Meet)"
                  className="flex flex-col items-center gap-0.5 rounded-lg bg-violet-500/80 px-1 py-2 text-white hover:bg-violet-500">
                  <span className="text-base leading-none">👑</span><span className="text-[9px] font-bold leading-tight">Leaders</span>
                </a>
              ) : owner ? (
                <button onClick={() => setEditMeet(true)} title="Set the Leadership Meet link" className="flex flex-col items-center gap-0.5 rounded-lg bg-white/5 px-1 py-2 text-white/50 ring-1 ring-dashed ring-white/20 hover:bg-white/10">
                  <span className="text-base leading-none">👑</span><span className="text-[9px] font-bold leading-tight">Leaders +</span>
                </button>
              ) : null}
            </div>
            {owner && !editMeet && (
              <button onClick={() => setEditMeet(true)} className="mt-1 w-full rounded text-[9px] font-semibold text-white/40 hover:text-white/80">✏️ edit meeting links</button>
            )}
            {owner && editMeet && (
              <form action={saveMeetLinksAction} onSubmit={() => setTimeout(() => setEditMeet(false), 50)} className="mt-2 space-y-1.5 rounded-lg bg-black/30 p-2 ring-1 ring-white/15">
                <div className="text-[9px] font-bold uppercase tracking-wide text-white/50">Google Meet links</div>
                <label className="block">
                  <span className="text-[9px] text-emerald-300">🎥 Office</span>
                  <input name="huddleMeetLink" defaultValue={officeMeetLink} placeholder="meet.google.com/…" className="w-full rounded bg-white/10 px-1.5 py-1 text-[10px] text-white placeholder:text-white/30 ring-1 ring-white/15 focus:ring-emerald-400" />
                </label>
                <label className="block">
                  <span className="text-[9px] text-white/70">📋 Monday</span>
                  <input name="teamMeetLink" defaultValue={mondayMeetLink} placeholder="meet.google.com/…" className="w-full rounded bg-white/10 px-1.5 py-1 text-[10px] text-white placeholder:text-white/30 ring-1 ring-white/15 focus:ring-sky-400" />
                </label>
                <label className="block">
                  <span className="text-[9px] text-violet-300">👑 Leadership</span>
                  <input name="leadershipMeetLink" defaultValue={leadershipMeetLink} placeholder="meet.google.com/…" className="w-full rounded bg-white/10 px-1.5 py-1 text-[10px] text-white placeholder:text-white/30 ring-1 ring-white/15 focus:ring-violet-400" />
                </label>
                <div className="flex gap-1.5">
                  <button type="submit" className="flex-1 rounded bg-brand-gold px-2 py-1 text-[10px] font-bold text-black hover:brightness-110">Save</button>
                  <button type="button" onClick={() => setEditMeet(false)} className="rounded bg-white/10 px-2 py-1 text-[10px] font-semibold text-white/70 hover:bg-white/15">Cancel</button>
                </div>
              </form>
            )}
          </div>
        )}
      </div>

      {/* Search — jump to any page by name or by what people call it ("payroll", "leads", "P&L") */}
      <div className="px-3 pb-2">
        <form onSubmit={(e) => { e.preventDefault(); goResult(); }} className="relative">
          <Search size={15} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-brand-navy-300" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search the war room…"
            aria-label="Search the war room"
            className="w-full rounded-lg bg-white/5 py-2 pl-8 pr-7 text-sm text-white placeholder:text-brand-navy-300 ring-1 ring-white/10 focus:outline-none focus:ring-2 focus:ring-brand-gold/40"
          />
          {query && (
            <button type="button" onClick={() => setQuery("")} aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 text-brand-navy-300 hover:text-white">
              <X size={14} />
            </button>
          )}
        </form>
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-4">
        {q ? (
          results.length === 0 ? (
            <div className="px-3 py-6 text-center text-sm text-brand-navy-300">No pages match &ldquo;{query}&rdquo;.</div>
          ) : (
            <div className="space-y-0.5">
              {results.map((it) => (
                <Link
                  key={it.href}
                  href={it.href}
                  onClick={() => { setQuery(""); setOpen(false); }}
                  className="group flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-brand-navy-100 transition hover:bg-white/5 hover:text-white"
                >
                  <it.Icon size={18} strokeWidth={1.75} className="text-brand-navy-300 group-hover:text-white" />
                  <span className="flex-1">{it.label}</span>
                  <span className="text-[10px] uppercase tracking-wide text-brand-navy-300">{it.group}</span>
                </Link>
              ))}
            </div>
          )
        ) : (
        <>
        {orderedGroups.map((g) => {
          const items = g.items.filter(visible);
          if (items.length === 0) return null;
          const accent = groupAccent(g.label);
          const isCollapsed = collapsedGroups.has(g.label);
          const label = navOrder?.groupLabels?.[g.label] ?? g.label;
          return (
            <div key={g.label} className={accent ? `rounded-xl p-1 ring-1 ${accent.ring} ${accent.bg}` : ""}>
              <button type="button" onClick={() => toggleGroup(g.label)} title={isCollapsed ? "Expand" : "Minimize this department"}
                className={`flex w-full items-center gap-1.5 px-3 pb-1.5 pt-1 text-[11px] font-bold uppercase tracking-[0.08em] ${accent ? accent.text : "text-brand-navy-300"} hover:opacity-80`}>
                <span className={`transition-transform ${isCollapsed ? "-rotate-90" : ""}`}>▾</span>
                <span className="flex-1 text-left">{label}</span>
                {isCollapsed && <span className="rounded-full bg-white/10 px-1.5 text-[9px] font-bold">{items.length}</span>}
              </button>
              {!isCollapsed && (
              <div className="space-y-0.5">
                {items.map((it) => {
                  const active = isActive(it.href);
                  const cls = `group flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition ${
                    active
                      ? "bg-brand-navy-700 font-semibold text-white"
                      : "text-brand-navy-100 hover:bg-white/5 hover:text-white"
                  }`;
                  const inner = (
                    <>
                      <it.Icon size={18} strokeWidth={1.75} className={active ? "text-brand-gold" : "text-brand-navy-300 group-hover:text-white"} />
                      <span className="flex-1">{navOrder?.labels?.[it.href] ?? it.label}</span>
                      {/* One lock only (Jon 2026-10-07): marks what the team can
                          never see — C-suite (Jon/Viktoriia/Enrico) or owner-only. */}
                      {csuite && (it.adminOnly || it.csuiteOnly) ? (
                        <span title="Hidden from the team — only you, Viktoriia & Enrico"><Lock size={11} className="shrink-0 text-brand-gold-soft/90" /></span>
                      ) : null}
                      {it.badge ? (
                        <span className="rounded-full bg-brand-gold px-1.5 py-0.5 text-[10px] font-bold text-brand-navy">{it.badge}</span>
                      ) : null}
                    </>
                  );
                  // Static reference pages (e.g. the Dispo SOP in /public) aren't app
                  // routes — open them with a plain anchor in a new tab, like the other
                  // external links in this sidebar, so next/link doesn't try to route them.
                  return it.external ? (
                    <a key={it.href} href={it.href} target="_blank" rel="noopener noreferrer" onClick={() => setOpen(false)} className={cls}>{inner}</a>
                  ) : (
                    <Link key={it.href} href={it.href} onClick={() => setOpen(false)} className={cls}>{inner}</Link>
                  );
                })}
              </div>
              )}
            </div>
          );
        })}

        </>
        )}

      </nav>

      <div className="border-t border-white/10 px-3 py-3">
        <div className="flex items-center gap-2.5 px-2 py-1.5">
          <Link href="/account" onClick={() => setOpen(false)} title="My account & password" className="grid h-8 w-8 place-items-center rounded-full bg-brand-navy-2 text-xs font-semibold text-brand-gold-soft hover:ring-2 hover:ring-brand-gold/40">{initials(name)}</Link>
          <Link href="/account" onClick={() => setOpen(false)} className="flex-1 truncate text-sm text-brand-navy-100 hover:text-white">{name}</Link>
          <form action={signOut}>
            <button aria-label="Sign out" className="grid h-8 w-8 place-items-center rounded-lg text-brand-navy-300 hover:bg-white/5 hover:text-white">
              <LogOut size={16} strokeWidth={1.75} />
            </button>
          </form>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Mobile top bar */}
      <div className="flex items-center justify-between bg-brand-navy px-4 py-3 md:hidden">
        <a href="https://freedom-offers.com" target="_blank" rel="noopener noreferrer" title="Visit freedom-offers.com"><Logo size="sm" /></a>
        <button aria-label="Open menu" onClick={() => setOpen(true)} className="grid h-9 w-9 place-items-center rounded-lg text-white hover:bg-white/10">
          <Menu size={22} />
        </button>
      </div>

      {/* Desktop rail — collapsible (Jon 2026-10-13) */}
      <aside className={`sticky top-0 hidden h-screen shrink-0 overflow-hidden bg-brand-navy transition-all md:block ${collapsed ? "w-0" : "w-60"}`}>{collapsed ? null : Nav}</aside>
      {/* reopen tab when collapsed */}
      {collapsed && (
        <button onClick={toggleCollapsed} title="Open the menu" aria-label="Open the menu" className="fixed left-0 top-3 z-40 hidden items-center gap-1 rounded-r-lg bg-brand-navy px-2 py-2 text-xs font-bold text-white shadow-lg hover:bg-brand-navy-700 md:flex">☰</button>
      )}

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div className="absolute inset-0 bg-brand-navy-950/60" onClick={() => setOpen(false)} />
          <div className="absolute left-0 top-0 h-full w-64 bg-brand-navy">
            <button aria-label="Close menu" onClick={() => setOpen(false)} className="absolute right-2 top-3 grid h-9 w-9 place-items-center rounded-lg text-brand-navy-300 hover:bg-white/5 hover:text-white">
              <X size={20} />
            </button>
            {Nav}
          </div>
        </div>
      )}
    </>
  );
}

function initials(name: string): string {
  return name.split(" ").map((p) => p[0]).slice(0, 2).join("").toUpperCase();
}
