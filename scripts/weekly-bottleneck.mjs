#!/usr/bin/env node
// Weekly Bottleneck Analysis — Freedom Offers War Room (READ-ONLY).
// Runs on the Mac (DB reachable there). Loads prod DATABASE_URL, runs SELECT-only
// aggregates, writes docs/bottleneck/bottleneck-<date>.{json,md} + latest.md,
// and appends a trend row to history.json so week-over-week deltas show up.
//
// RUN:
//   cd ~/Claude\ Code/kpi-tracker
//   vercel env pull .env.production.local --environment=production --yes   # gets prod DATABASE_URL (once per change)
//   node scripts/weekly-bottleneck.mjs
//
import fs from 'fs';
import path from 'path';

// --- load env (prod first) without printing secrets ---
for (const f of ['.env.production.local', '.env.local', '.env']) {
  try { for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, '');
  } } catch {}
}
const DB = process.env.DATABASE_URL || '';
if (!DB || /localhost|127\.0\.0\.1/.test(DB)) {
  console.error('\nERROR: DATABASE_URL is missing or points at localhost.');
  console.error('Run:  vercel env pull .env.production.local --environment=production --yes');
  console.error('(then re-run this script) so it hits your PRODUCTION database.\n');
  process.exit(1);
}

const { PrismaClient } = await import('@prisma/client');
const p = new PrismaClient();
const today = new Date().toISOString().slice(0, 10);
const yr = new Date().getFullYear();
const J = (o) => JSON.stringify(o, (k, v) => (typeof v === 'bigint' ? Number(v) : v));
const raw = async (sql) => { try { return JSON.parse(J(await p.$queryRawUnsafe(sql))); } catch (e) { return [{ error: String(e.message).slice(0, 160) }]; } };

const R = {};
R.generatedAt = new Date().toISOString();
R.deal_by_status      = await raw(`select status, count(*)::int n from "Deal" where active group by 1 order by 2 desc`);
R.deal_by_type        = await raw(`select "dealType", count(*)::int n from "Deal" where active group by 1 order by 2 desc`);
R.deal_active_total   = (await raw(`select count(*)::int n from "Deal" where active`))[0]?.n ?? 0;
R.deal_expired        = (await raw(`select count(*)::int n from "Deal" where active and "contractExpiration"<>'' and "contractExpiration"<'${today}' and status not in ('closed','dead')`))[0]?.n ?? 0;
R.deal_on_market      = (await raw(`select count(*)::int n from "Deal" where active and "onMarketSince"<>''`))[0]?.n ?? 0;
R.deal_open_gt90d     = (await raw(`select count(*)::int n from "Deal" where active and status not in ('closed','dead') and coalesce(nullif("contractDate",''), to_char("createdAt",'YYYY-MM-DD'))<to_char(now()-interval '90 days','YYYY-MM-DD')`))[0]?.n ?? 0;
R.deal_avg_days_open  = await raw(`select status, count(*)::int n, round(avg(extract(epoch from now()-"createdAt")/86400)::numeric,0)::int avg_days from "Deal" where active and status not in ('closed','dead') group by 1 order by 3 desc`);
R.dealsend_by_outcome = await raw(`select coalesce(nullif(outcome,''),'(no outcome)') outcome, count(*)::int n from "DealSend" group by 1 order by 2 desc`);
R.dealsend_pass_reason= await raw(`select coalesce(nullif("passReason",''),'(blank)') reason, count(*)::int n from "DealSend" where outcome='pass' group by 1 order by 2 desc`);
R.dealsend_offer_vs_floor = (await raw(`select count(*)::int n, round(avg("offerAmount"/nullif("floorPrice",0))::numeric,2)::float avg_ratio, round(avg("offerAmount")::numeric,0)::int avg_offer, round(avg("floorPrice")::numeric,0)::int avg_floor from "DealSend" where outcome='offer' and "offerAmount" is not null and "floorPrice">0`))[0] ?? {};
R.dealsend_total      = (await raw(`select count(*)::int n from "DealSend"`))[0]?.n ?? 0;
R.dealsend_90d        = (await raw(`select count(*)::int n from "DealSend" where "sentAt">=now()-interval '90 days'`))[0]?.n ?? 0;
R.closing_by_status   = await raw(`select status, count(*)::int n, round(coalesce(sum(revenue),0)::numeric,0)::int rev from "Closing" group by 1 order by 2 desc`);
R.closing_fallout     = await raw(`select coalesce(nullif("falloutReason",''),'(blank)') reason, count(*)::int n from "Closing" where status='fell_through' group by 1 order by 2 desc`);
R.closing_by_exit     = await raw(`select coalesce(nullif(exit,''),'(blank)') exit, count(*)::int n from "Closing" group by 1 order by 2 desc`);
R.closed_by_year      = await raw(`select year, count(*)::int n, round(coalesce(sum(profit),0)::numeric,0)::int profit from "ClosedDeal" group by 1 order by 1`);
R.closed_by_type      = await raw(`select coalesce(nullif("dealType",''),'(blank)') type, count(*)::int n, round(coalesce(sum(profit),0)::numeric,0)::int profit from "ClosedDeal" group by 1 order by 2 desc`);
R.opp_by_stage        = await raw(`select coalesce(nullif(stage,''),'(blank)') stage, count(*)::int n from "CrmOpportunity" where "archivedAt" is null group by 1 order by 2 desc`);
R.opp_open_total      = (await raw(`select count(*)::int n from "CrmOpportunity" where "archivedAt" is null`))[0]?.n ?? 0;
R.opp_stale_followup  = (await raw(`select count(*)::int n from "CrmOpportunity" where "archivedAt" is null and "nextFollowUp"<>'' and "nextFollowUp"<'${today}'`))[0]?.n ?? 0;
R.crm_contacts_total  = (await raw(`select count(*)::int n from "CrmContact"`))[0]?.n ?? 0;
R.crm_new_leads_90d   = (await raw(`select count(*)::int n from "CrmContact" where "createdAt">=now()-interval '90 days'`))[0]?.n ?? 0;
R.crm_contact_source  = await raw(`select coalesce(nullif(source,''),'(blank)') source, count(*)::int n from "CrmContact" group by 1 order by 2 desc limit 12`);
R.buyers_total        = (await raw(`select count(*)::int n from "MarketContact"`))[0]?.n ?? 0;
R.buyers_by_vetstage  = await raw(`select "vetStage", count(*)::int n from "MarketContact" group by 1 order by 2 desc`);
R.buyertouch          = (await raw(`select (select count(*)::int from "BuyerTouch" where at>=now()-interval '30 days') d30, (select count(*)::int from "BuyerTouch" where at>=now()-interval '90 days') d90`))[0] ?? {};
R.outbound_90d        = (await raw(`select coalesce(sum(calls),0)::int calls, coalesce(sum(texts),0)::int texts, coalesce(sum(emails),0)::int emails, coalesce(sum("stageMoves"),0)::int moves from "CrmActivity" where date>=to_char(now()-interval '90 days','YYYY-MM-DD')`)) ?? {};
R.outbound_90d = R.outbound_90d[0] ?? R.outbound_90d;

// --- derived funnel + bottleneck heuristic ---
const sends = R.dealsend_total || 0;
const offers = (R.dealsend_by_outcome.find(o => o.outcome === 'offer')?.n) || 0;
const sendClosed = (R.dealsend_by_outcome.find(o => o.outcome === 'closed')?.n) || 0;
const noReply = (R.dealsend_by_outcome.find(o => /no_reply|\(no outcome\)/.test(o.outcome))?.n) || 0;
const closedThisYear = (R.closed_by_year.find(r => r.year === yr)?.n) || 0;
R.derived = {
  send_to_offer_pct: sends ? +(100 * offers / sends).toFixed(1) : null,
  send_no_reply_pct: sends ? +(100 * noReply / sends).toFixed(1) : null,
  offer_to_close_pct: offers ? +(100 * sendClosed / offers).toFixed(1) : null,
  avg_offer_vs_floor: R.dealsend_offer_vs_floor.avg_ratio ?? null,
  closed_this_year: closedThisYear,
};

// pick the single biggest bottleneck by simple rules
const flags = [];
if (R.derived.send_no_reply_pct >= 40) flags.push(['DISPOSITION REACH', `${R.derived.send_no_reply_pct}% of deal sends get no reply — buyers aren't engaging (wrong match or weak follow-up)`]);
if (R.derived.avg_offer_vs_floor !== null && R.derived.avg_offer_vs_floor < 1) flags.push(['PRICING / SPREAD', `avg offer is ${R.derived.avg_offer_vs_floor}x your floor — buyers are coming in BELOW your number`]);
if (R.deal_open_gt90d >= 3) flags.push(['DEALS STALLING', `${R.deal_open_gt90d} deals open >90 days — contracts aging out before they sell`]);
if (R.deal_expired >= 2) flags.push(['EXPIRED CONTRACTS', `${R.deal_expired} under-contract deals past expiration — lost control of the asset`]);
if (R.opp_stale_followup >= 5) flags.push(['LEAD FOLLOW-UP', `${R.opp_stale_followup} opportunities past their follow-up date — acquisitions leads going cold`]);
if (closedThisYear <= 3) flags.push(['DISPOSITION OUTPUT', `only ${closedThisYear} closed deals this year — the whole machine isn't converting to cash`]);
R.bottleneck_flags = flags;

// --- trend history ---
const histPath = path.join('docs','bottleneck','history.json');
let hist = []; try { hist = JSON.parse(fs.readFileSync(histPath,'utf8')); } catch {}
const snap = { date: today, deal_active: R.deal_active_total, open_gt90d: R.deal_open_gt90d, expired: R.deal_expired,
  sends_total: sends, send_to_offer_pct: R.derived.send_to_offer_pct, no_reply_pct: R.derived.send_no_reply_pct,
  avg_offer_vs_floor: R.derived.avg_offer_vs_floor, closed_this_year: closedThisYear, buyers: R.buyers_total };
hist = hist.filter(h => h.date !== today).concat(snap).slice(-26);
fs.writeFileSync(histPath, JSON.stringify(hist, null, 1));
const prev = hist.length >= 2 ? hist[hist.length - 2] : null;
const delta = (k) => prev && prev[k] != null && snap[k] != null ? (snap[k] - prev[k] >= 0 ? '▲+' : '▼') + (snap[k]-prev[k]) : '—';

// --- write outputs ---
fs.writeFileSync(path.join('docs','bottleneck',`bottleneck-${today}.json`), JSON.stringify(R, null, 1));
const tbl = (rows, cols) => rows.map(r => '| ' + cols.map(c => r[c] ?? '').join(' | ') + ' |').join('\n');
const md = `# Weekly Bottleneck — ${today}

## 🚦 Biggest bottleneck(s) this week
${flags.length ? flags.map(f => `- **${f[0]}** — ${f[1]}`).join('\n') : '- No red flags tripped by the rules. Review the funnel below.'}

## Funnel (the money path)
- Deal sends (all-time): **${sends}** · last 90d: **${R.dealsend_90d}**
- Send → offer: **${R.derived.send_to_offer_pct ?? '—'}%** · No-reply: **${R.derived.send_no_reply_pct ?? '—'}%** · Offer → close: **${R.derived.offer_to_close_pct ?? '—'}%**
- Avg offer vs your floor: **${R.derived.avg_offer_vs_floor ?? '—'}x** ${R.dealsend_offer_vs_floor.avg_offer?`(avg offer $${R.dealsend_offer_vs_floor.avg_offer} vs floor $${R.dealsend_offer_vs_floor.avg_floor})`:''}
- Closed deals this year: **${closedThisYear}**

## Week-over-week
| metric | now | Δ vs last |
|---|---|---|
| active deals | ${snap.deal_active} | ${delta('deal_active')} |
| open >90 days | ${snap.open_gt90d} | ${delta('open_gt90d')} |
| expired contracts | ${snap.expired} | ${delta('expired')} |
| send→offer % | ${snap.send_to_offer_pct ?? '—'} | ${delta('send_to_offer_pct')} |
| no-reply % | ${snap.no_reply_pct ?? '—'} | ${delta('no_reply_pct')} |
| offer vs floor | ${snap.avg_offer_vs_floor ?? '—'} | ${delta('avg_offer_vs_floor')} |
| closed YTD | ${snap.closed_this_year} | ${delta('closed_this_year')} |
| vetted buyers | ${snap.buyers} | ${delta('buyers')} |

## Deal board (active)
${tbl(R.deal_by_status, ['status','n']) || '(none)'}
- expired contracts: ${R.deal_expired} · on market: ${R.deal_on_market} · open >90d: ${R.deal_open_gt90d}

## Disposition — why sends die
${tbl(R.dealsend_by_outcome, ['outcome','n']) || '(none)'}

Pass reasons:
${tbl(R.dealsend_pass_reason, ['reason','n']) || '(none)'}

## Closings & fallout
${tbl(R.closing_by_status, ['status','n','rev']) || '(none)'}
Fallout reasons: ${tbl(R.closing_fallout, ['reason','n']).replace(/\n/g,' ') || '(none)'}

## Acquisitions pipeline
- open opportunities: ${R.opp_open_total} · past follow-up date: ${R.opp_stale_followup}
- new leads 90d: ${R.crm_new_leads_90d} · outbound 90d: ${R.outbound_90d.calls||0} calls / ${R.outbound_90d.texts||0} texts / ${R.outbound_90d.emails||0} emails
- buyers: ${R.buyers_total} · buyer touches 30d/90d: ${R.buyertouch.d30||0}/${R.buyertouch.d90||0}

*Read-only snapshot. Full JSON: docs/bottleneck/bottleneck-${today}.json*
`;
fs.writeFileSync(path.join('docs','bottleneck',`bottleneck-${today}.md`), md);
fs.writeFileSync(path.join('docs','bottleneck','latest.md'), md);
await p.$disconnect();
console.log(md);
console.log('\nWrote docs/bottleneck/bottleneck-'+today+'.{json,md} and latest.md');
