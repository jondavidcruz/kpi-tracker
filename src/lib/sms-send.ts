import "server-only";

// 📤 One low-level Telnyx SMS primitive, shared by the mass-texting CAMPAIGN engine (sms-campaigns.ts).
// The Seller-CRM drip sender (drip.ts → autoSendDripSms) deliberately keeps its own copy because it
// also writes a CrmEvent to the seller's timeline — campaigns must NEVER touch the CRM timeline, so
// they log send status onto their own lead shards instead. This helper is just the raw wire call;
// scrubbing / quiet-hours / DNC / line-caps are enforced by the caller before it runs.
export async function sendRawSms(from: string, to: string, text: string): Promise<{ ok: boolean; err?: string }> {
  if (!process.env.TELNYX_API_KEY) return { ok: false, err: "no api key" };
  if (!from || !to || !text) return { ok: false, err: "missing from/to/text" };
  try {
    const res = await fetch("https://api.telnyx.com/v2/messages", {
      method: "POST",
      headers: { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) return { ok: true };
    return { ok: false, err: (await res.text()).slice(0, 160) };
  } catch (e) {
    return { ok: false, err: String(e).slice(0, 160) };
  }
}
