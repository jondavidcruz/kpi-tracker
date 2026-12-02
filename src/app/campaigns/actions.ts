"use server";
import { revalidatePath } from "next/cache";
import { getCurrentUser, isManager, isOwner } from "@/lib/auth";
import {
  createCampaign, updateCampaign, deleteCampaign, getCampaign,
  writeCampaignPool, promoteLeadToCrm,
} from "@/lib/sms-campaigns";
import type { CampaignSchedule, CampaignStatus, CampaignStep } from "@/lib/sms-campaigns-types";

async function guard(): Promise<{ ok: boolean; name: string }> {
  const me = await getCurrentUser();
  return { ok: isManager(me), name: me?.name || "owner" };
}

export async function createCampaignAction(input: { name: string; purpose?: string; goal?: string; steps: CampaignStep[]; varyWording?: boolean; perNumberCap?: number; schedule?: Partial<CampaignSchedule> }) {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  const c = await createCampaign({ name: input.name, purpose: input.purpose, goal: input.goal, steps: input.steps, varyWording: input.varyWording, perNumberCap: input.perNumberCap, schedule: input.schedule, createdBy: g.name });
  revalidatePath("/campaigns");
  return { ok: true, id: c.id };
}

export async function saveCampaignAction(id: string, patch: { name?: string; purpose?: string; goal?: string; steps?: CampaignStep[]; varyWording?: boolean; perNumberCap?: number; schedule?: CampaignSchedule }) {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  // keep legacy `template` in sync with step 0 so old readers still work
  const extra = patch.steps && patch.steps.length ? { template: patch.steps[0].sms } : {};
  await updateCampaign(id, { ...patch, ...extra });
  revalidatePath("/campaigns");
  return { ok: true };
}

export async function setCampaignStatusAction(id: string, status: CampaignStatus) {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  await updateCampaign(id, { status });
  revalidatePath("/campaigns");
  return { ok: true };
}

export async function deleteCampaignAction(id: string) {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  await deleteCampaign(id);
  revalidatePath("/campaigns");
  return { ok: true };
}

export async function sendNowAction(id: string, max = 50) {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  const camp = await getCampaign(id);
  if (!camp) return { ok: false, error: "campaign not found" };
  const { runCampaignWave } = await import("@/lib/sms-campaign-send");
  const r = await runCampaignWave({ campaignId: id, ignoreWindow: true, max });
  revalidatePath("/campaigns");
  return { ok: true, ...r };
}

export async function promoteLeadAction(id: string, phone: string, assignedTo = "") {
  const g = await guard();
  if (!g.ok) return { ok: false, error: "no access" };
  const r = await promoteLeadToCrm(id, phone, { assignedTo, by: g.name });
  revalidatePath("/campaigns");
  return r;
}

export async function setCampaignPoolAction(numbers: string[]) {
  const me = await getCurrentUser();
  if (!isOwner(me)) return { ok: false, error: "owner only" };
  await writeCampaignPool(numbers);
  revalidatePath("/campaigns");
  return { ok: true, count: numbers.length };
}
