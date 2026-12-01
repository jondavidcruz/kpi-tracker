// 📣 Mass-texting CAMPAIGN types — client-safe (no server-only import), so the /campaigns UI can
// import these without pulling the DB into the browser bundle. The engine lives in sms-campaigns.ts.
//
// WHY A SEPARATE SYSTEM: DirectREI caps uploads at ~5k leads and errors past that. Jon wants the War
// Room to run big scheduled text blasts WITHOUT any of it touching the Seller CRM — the CRM is only
// for sellers we're actually working one-on-one. So campaign leads live in their own Resource-backed
// store (sharded JSON), never as CrmContact/CrmOpportunity, and only cross over into the CRM when a
// human clicks "Promote" on a hot reply.

export type CampaignStatus = "draft" | "scheduled" | "sending" | "paused" | "done";

// Per-lead send status. Kept as short keys to keep the sharded JSON blobs small at tens of thousands.
export type LeadStatus =
  | "queued"      // not yet sent
  | "sent"        // delivered to Telnyx
  | "failed"      // Telnyx rejected
  | "replied"     // lead texted back (see rc for classification)
  | "optout"      // STOP / opted out → added to internal DNC
  | "promoted"    // copied into the Seller CRM by a human
  | "dup"         // duplicate within this campaign (never sent)
  | "suppressed"; // on our internal DNC / legal-watch at import (never sent)

export type ReplyClass = "hot" | "stop" | "no" | "neutral";

export type CampaignLead = {
  p: string;          // last-10 phone (the key)
  n?: string;         // name / first name
  a?: string;         // property address
  s: LeadStatus;
  at?: number;        // last-sent-at epoch ms
  ln?: string;        // STICKY from-line last-10 — a lead stays on the number it was first texted from
  r?: string;         // last inbound reply text (truncated)
  rc?: ReplyClass;    // reply classification
  rat?: number;       // reply-at epoch ms
  step?: number;      // next sequence step to send (0-based); >= steps.length means the sequence is done
  nextAt?: number;    // epoch ms the next step is due (absent = due now)
  e?: number;         // enrolled-at epoch ms (first send) — step delays are measured from here
};

// One message in a campaign's drip sequence (like DirectREI's SMS 1..5). Step 0 fires on enroll;
// later steps fire delayDays after enroll, and ANY reply stops the rest.
export type CampaignStep = {
  sms: string;
  delayDays: number;  // days after enroll this step sends (step 0 = 0)
};

export type CampaignSchedule = {
  days: number[];     // 0=Sun … 6=Sat, days the blast may send
  startHour: number;  // send window start (0-23), lead-local nothing — this is PT business window
  endHour: number;    // send window end (0-23)
  dailyCap: number;   // max sends per day for this campaign (0 = no cap beyond per-line safety)
};

export type CampaignStats = {
  total: number;
  queued: number;
  sent: number;      // at least one step sent
  active: number;    // still in the sequence (more steps to go, not replied/stopped)
  failed: number;
  replied: number;
  hot: number;        // replies classified hot (interested)
  optout: number;
  promoted: number;
  suppressed: number;
};

export type Campaign = {
  id: string;
  name: string;
  template: string;   // LEGACY single body (kept for back-compat); normalized into steps[0] on read
  steps?: CampaignStep[]; // the drip sequence (SMS 1..N). Falls back to [{sms: template, delayDays: 0}]
  varyWording?: boolean;  // spin {a|b} alternates per contact so no two texts are identical (anti-spam)
  perNumberCap?: number;  // max texts per number per day for this campaign (0 = use global TEXT_SAFE_CAP)
  status: CampaignStatus;
  schedule: CampaignSchedule;
  shards: number;     // number of lead shard rows
  stats: CampaignStats;
  createdAt: string;
  createdBy: string;
  lastRunAt?: string;
};

/** Normalize a campaign's sequence — old single-template campaigns become a one-step sequence. */
export function campaignSteps(c: { steps?: CampaignStep[]; template?: string }): CampaignStep[] {
  if (c.steps && c.steps.length) return c.steps;
  return [{ sms: c.template || "", delayDays: 0 }];
}

export type NumberHealth = { d10: string; label: string; sentToday: number; cap: number; tone: "good" | "warn" | "bad"; live: boolean };
export type TextingHealth = {
  numbers: NumberHealth[];
  totals: { poolSize: number; liveLines: number; sentToday: number; capToday: number; campaigns: number; active: number; sentLifetime: number; replied: number; hot: number; optout: number; failed: number; replyRate: number; deliveredRate: number };
};

export const CAMP_SHARD_SIZE = 500;

export const DEFAULT_SCHEDULE: CampaignSchedule = {
  days: [1, 2, 3, 4, 5],   // weekdays
  startHour: 9,
  endHour: 17,
  dailyCap: 1000,
};

export function emptyStats(): CampaignStats {
  return { total: 0, queued: 0, sent: 0, active: 0, failed: 0, replied: 0, hot: 0, optout: 0, promoted: 0, suppressed: 0 };
}
