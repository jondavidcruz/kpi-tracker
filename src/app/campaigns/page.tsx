import { getCurrentUser, isManager, isOwner } from "@/lib/auth";
import { getActiveReps } from "@/lib/data";
import { readCampaigns, readCampaignPool, readLeadsByStatus, campaignTextingHealth } from "@/lib/sms-campaigns";
import { partitionNumbers, digits } from "@/lib/telnyx-numbers";
import CampaignManager from "@/components/CampaignManager";

export const dynamic = "force-dynamic";

// 📣 Mass-texting Campaigns — the DirectREI replacement (Jon 2026-12-01). Upload big lead lists, blast
// scheduled texts from a DEDICATED number pool, and work replies in a campaign inbox — all WALLED OFF
// from the Seller CRM. Nothing here is a CrmContact; only a one-click "Promote" copies a hot reply in.
export default async function CampaignsPage({ searchParams }: { searchParams: Promise<{ c?: string }> }) {
  const me = await getCurrentUser();
  if (!isManager(me)) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <div className="mb-2 text-3xl">🔒</div>
        <h1 className="text-xl font-bold">Managers only</h1>
        <p className="mt-2 text-sm text-slate-500">Text campaigns are limited to managers.</p>
      </div>
    );
  }

  const sp = await searchParams;
  const [campaigns, pool, reps, health] = await Promise.all([readCampaigns(), readCampaignPool(), getActiveReps(), campaignTextingHealth()]);

  // live SMS-capable lines for the pool picker (owner sets which are campaign-only)
  let smsLines: { number: string; d10: string; connection: string; inPool: boolean }[] = [];
  try {
    const { live } = await partitionNumbers();
    const poolSet = new Set(pool);
    smsLines = live.filter((n) => n.msgProfile).map((n) => ({ number: n.number, d10: digits(n.number), connection: n.connection, inPool: poolSet.has(digits(n.number)) }));
  } catch { /* lines optional */ }

  // selected campaign's inbox (replies + hot)
  const selId = sp.c && campaigns.some((c) => c.id === sp.c) ? sp.c : campaigns[0]?.id ?? "";
  const sel = campaigns.find((c) => c.id === selId) ?? null;
  const inbox = sel ? await readLeadsByStatus(sel.id, sel.shards, ["replied"], 200) : [];

  return (
    <CampaignManager
      me={{ owner: isOwner(me), name: me?.name ?? "" }}
      campaigns={campaigns}
      selectedId={selId}
      inbox={inbox}
      pool={pool}
      smsLines={smsLines}
      reps={reps.map((r) => r.name)}
      health={health}
    />
  );
}
