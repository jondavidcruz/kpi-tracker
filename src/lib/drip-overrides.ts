import "server-only";
import { db } from "@/lib/db";
import type { DripSeq } from "@/lib/drip";

// ✏️ Owner-editable drip wording (Jon 2026-12-02: "make all the texts editable
// myself"). The default copy lives in src/lib/drip.ts; any step the owner edits
// on /sequences is stored here as an override and merged in at both SEND time
// (runDueDrips) and in the viewer — so editing the words needs no redeploy.
// Code-only: one reserved Resource row, JSON map. Keys: `${seqKey}#${idx}#${field}`
// where field ∈ sms | emailSubject | emailBody. An absent/blank override = use
// the default, so clearing a box reverts that step to the shipped wording.
const CAT = "__drip_overrides__";

export async function readDripOverrides(): Promise<Record<string, string>> {
  try {
    const row = await db.resource.findFirst({ where: { category: CAT } });
    if (row?.description) return JSON.parse(row.description) as Record<string, string>;
  } catch { /* defaults */ }
  return {};
}

export async function saveDripOverrides(patch: Record<string, string | null>): Promise<void> {
  const row = await db.resource.findFirst({ where: { category: CAT } });
  let cur: Record<string, string> = {};
  try { cur = row?.description ? JSON.parse(row.description) : {}; } catch { /* fresh */ }
  for (const [k, v] of Object.entries(patch)) {
    if (v == null || !v.trim()) delete cur[k]; // blank = revert to shipped default
    else cur[k] = v.trim().slice(0, 2000);
  }
  const next = JSON.stringify(cur);
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: next } });
  else await db.resource.create({ data: { title: "drip-overrides", category: CAT, url: "", description: next } });
}

/** Merge owner overrides onto a sequence's step text. Pure — safe on the client-free server path. */
export function applyDripOverrides(seq: DripSeq, ov: Record<string, string>): DripSeq {
  return {
    ...seq,
    steps: seq.steps.map((s, i) => {
      const g = (f: string) => ov[`${seq.key}#${i}#${f}`];
      return {
        ...s,
        sms: s.channel === "sms" ? (g("sms") || s.sms) : s.sms,
        emailSubject: s.channel === "email" ? (g("emailSubject") || s.emailSubject) : s.emailSubject,
        emailBody: s.channel === "email" ? (g("emailBody") || s.emailBody) : s.emailBody,
      };
    }),
  };
}
