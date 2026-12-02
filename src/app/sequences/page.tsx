import { getCurrentUser, isManager, isOwner } from "@/lib/auth";
import { DRIP_SEQUENCES, STAGE_SEQ, getDripSeq, isDripAutoSendPaused, type DripSeq } from "@/lib/drip";
import { readDripOverrides, applyDripOverrides } from "@/lib/drip-overrides";
import { readMsgTemplates, readWelcomeSmsEnabled } from "@/lib/msg-templates";
import { setDripPauseAction, saveDripTextsAction, setWelcomeSmsEnabledAction, saveWelcomeSmsAction } from "@/app/crm/actions";
import { ACQ_STAGES } from "@/lib/stage-aliases";

export const dynamic = "force-dynamic";

// 📨 Automation sequences — the one place to SEE and (as owner) EDIT, per acquisition stage,
// how often we text/email the seller and exactly what goes out. Defaults live in src/lib/drip.ts;
// owner edits are stored as overrides (src/lib/drip-overrides.ts) and merged in at send time, so
// Jon can change the wording himself with no redeploy (Jon 2026-12-02).
function cadence(seq: DripSeq) {
  const texts = seq.steps.filter((s) => s.channel === "sms").length;
  const emails = seq.steps.filter((s) => s.channel === "email").length;
  const span = Math.max(0, ...seq.steps.map((s) => s.delayDays));
  return { texts, emails, span };
}

// One sequence card — read-only for managers, fully editable for the owner.
function SeqCard({ seq, heading, badge, editable }: { seq: DripSeq; heading: React.ReactNode; badge?: React.ReactNode; editable: boolean }) {
  const c = cadence(seq);
  const inner = (
    <>
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 bg-slate-50 px-4 py-3">
        <span className="text-[15px] font-black text-slate-800">{heading}</span>
        {badge}
        <span className="ml-auto text-[12px] font-semibold text-slate-500">
          📱 {c.texts} text{c.texts === 1 ? "" : "s"} · 📧 {c.emails} email{c.emails === 1 ? "" : "s"} over {c.span} day{c.span === 1 ? "" : "s"}
        </span>
      </div>
      <ol className="divide-y divide-slate-100">
        {seq.steps.map((step, i) => (
          <li key={i} className="flex gap-3 px-4 py-3">
            <div className="flex w-16 shrink-0 flex-col items-center">
              <span className="rounded-md bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">Day {step.delayDays}</span>
              <span className="mt-1 text-[11px] font-semibold">{step.channel === "sms" ? "📱 Text" : "📧 Email"}</span>
            </div>
            <div className="min-w-0 flex-1">
              {editable ? (
                <>
                  {step.channel === "email" && (
                    <input name={`s${i}_emailSubject`} defaultValue={step.emailSubject}
                      placeholder="Subject…"
                      className="mb-1 w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-[12px] font-bold text-slate-700" />
                  )}
                  <textarea
                    name={step.channel === "sms" ? `s${i}_sms` : `s${i}_emailBody`}
                    defaultValue={step.channel === "sms" ? step.sms : step.emailBody}
                    rows={step.channel === "sms" ? 3 : 5}
                    className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-[13px] leading-relaxed text-slate-700" />
                  {step.channel === "sms" && step.book && (
                    <div className="mt-1 text-[11px] text-slate-400">📅 A one-tap “pick a time” booking link is auto-added to this text.</div>
                  )}
                </>
              ) : (
                <>
                  {step.channel === "email" && <div className="text-[12px] font-bold text-slate-700">Subject: {step.emailSubject}</div>}
                  <div className="whitespace-pre-line text-[13px] leading-relaxed text-slate-600">{step.channel === "sms" ? step.sms : step.emailBody}</div>
                </>
              )}
            </div>
          </li>
        ))}
      </ol>
      {editable && (
        <div className="flex items-center gap-2 border-t border-slate-100 bg-slate-50 px-4 py-2.5">
          <button className="rounded-lg bg-brand-navy px-3 py-1.5 text-[12px] font-bold text-white hover:bg-brand-navy-700">💾 Save wording</button>
          <span className="text-[11px] text-slate-400">Clear a box to restore the original wording. Timing &amp; who-it-goes-to are unchanged.</span>
        </div>
      )}
    </>
  );
  return (
    <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      {editable ? (
        <form action={saveDripTextsAction}>
          <input type="hidden" name="seqKey" value={seq.key} />
          {inner}
        </form>
      ) : inner}
    </div>
  );
}

export default async function SequencesPage() {
  const me = await getCurrentUser();
  if (!isManager(me)) {
    return (
      <div className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <div className="mb-2 text-3xl">🔒</div>
        <h1 className="text-xl font-bold">Managers only</h1>
        <p className="mt-2 text-sm text-slate-500">The automation sequences are limited to managers.</p>
      </div>
    );
  }

  const owner = isOwner(me);
  const [paused, ov, templates, welcomeOn] = await Promise.all([
    isDripAutoSendPaused(),
    readDripOverrides(),
    readMsgTemplates(),
    readWelcomeSmsEnabled(),
  ]);

  // Group acquisition stages by the sequence they run, so a sequence shared by two stages shows
  // ONE editable card (editing it once changes it for every stage that uses it).
  const groups: Array<{ seq: DripSeq; labels: string[] }> = [];
  const noAuto: string[] = [];
  for (const st of ACQ_STAGES) {
    const sk = STAGE_SEQ[st.key];
    const base = sk ? getDripSeq(sk) : undefined;
    if (!base) { noAuto.push(st.label); continue; }
    const g = groups.find((x) => x.seq.key === base.key);
    if (g) g.labels.push(st.label);
    else groups.push({ seq: applyDripOverrides(base, ov), labels: [st.label] });
  }

  // The non-stage sequences (manual-only, started from the deal dropdown).
  const stageSeqKeys = new Set(Object.values(STAGE_SEQ));
  const manualOnly = DRIP_SEQUENCES.filter((s) => !stageSeqKeys.has(s.key)).map((s) => applyDripOverrides(s, ov));

  return (
    <div className="mx-auto max-w-4xl space-y-4 pb-16">
      <div>
        <h1 className="text-2xl font-black text-slate-800">📨 Automation sequences</h1>
        <p className="mt-1 text-sm text-slate-500">
          Every acquisition stage auto-starts a follow-up sequence the moment a seller lands on it. Below is
          exactly how often we text/email and what we send{owner ? " — and you can edit every word yourself." : "."}
        </p>
        <div className="mt-2 space-y-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-600">
          <div>🛑 <b>Any reply — text OR email — stops the sequence</b> and hands the lead to a human (a price → Comp/Offer, otherwise → Follow Up), so no one keeps getting the same message.</div>
          <div>📧 <b>Emails only go to sellers we&apos;ve already sent an offer to</b> (by then they gave us their real email) — everything before that is text-only.</div>
          <div>🕶 Every message is scrubbed of the company name and website before it sends — only a rep&apos;s first name goes out.</div>
          {owner && <div>✏️ <b>Edit any text below and hit “Save wording.”</b> Your words send from the next touch on — clear a box to restore the original.</div>}
        </div>
        <div className="mt-2 flex flex-wrap gap-3 text-[12px]">
          <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2.5 py-1 font-semibold text-sky-700 ring-1 ring-sky-200">📱 text</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2.5 py-1 font-semibold text-violet-700 ring-1 ring-violet-200">📧 email</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 font-semibold text-amber-700 ring-1 ring-amber-200">⚡ Level 2 — auto-sends itself</span>
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-700 ring-1 ring-emerald-200">✋ Level 1 — drops a ready-to-send task</span>
        </div>
      </div>

      {/* ⚡ Speed-to-lead welcome text — the instant "we're calling you in 5 minutes" SMS on a brand-new lead.
          On/off + wording, owner-editable (Jon 2026-12-02). Shares its text with /crm/automations. */}
      <div className={`rounded-2xl border px-4 py-3 ${welcomeOn ? "border-sky-300 bg-sky-50" : "border-slate-300 bg-slate-50"}`}>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[14px] font-black text-slate-800">⚡ New-lead welcome text</span>
          <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ring-1 ${welcomeOn ? "bg-sky-100 text-sky-800 ring-sky-300" : "bg-slate-200 text-slate-600 ring-slate-300"}`}>
            {welcomeOn ? "ON — auto-sends" : "OFF — not sending"}
          </span>
          {owner && (
            <form action={setWelcomeSmsEnabledAction} className="ml-auto">
              <input type="hidden" name="on" value={welcomeOn ? "0" : "1"} />
              <button className={`rounded-lg px-3 py-1.5 text-[12px] font-bold text-white ${welcomeOn ? "bg-slate-600 hover:bg-slate-700" : "bg-sky-600 hover:bg-sky-700"}`}>
                {welcomeOn ? "⏸ Turn OFF" : "▶ Turn ON"}
              </button>
            </form>
          )}
        </div>
        <p className="mt-1 text-[12px] text-slate-500">
          Fires the moment a brand-new seller lead lands (website form, iSpeedToLead, or a rep adds one) — the
          “save our number, we&apos;re calling you in ~5 minutes” text. {welcomeOn ? "It is sending now." : "It is turned off, so brand-new leads get a human call/text instead — no auto-SMS."}
        </p>
        {owner ? (
          <form action={saveWelcomeSmsAction} className="mt-2">
            <textarea name="welcome_sms" defaultValue={templates.welcome_sms} rows={2}
              className="w-full rounded-lg border border-slate-200 px-2.5 py-1.5 text-[13px] leading-relaxed text-slate-700" />
            <div className="mt-1.5 flex items-center gap-2">
              <button className="rounded-lg bg-brand-navy px-3 py-1.5 text-[12px] font-bold text-white hover:bg-brand-navy-700">💾 Save text</button>
              <span className="text-[11px] text-slate-400">Tokens: <b>{"{first}"}</b> = lead, <b>{"{rep}"}</b> = rep. Saving here also updates it in Automations.</span>
            </div>
          </form>
        ) : (
          <div className="mt-2 whitespace-pre-line rounded-lg bg-white px-3 py-2 text-[13px] text-slate-600 ring-1 ring-slate-100">{templates.welcome_sms}</div>
        )}
      </div>

      <div className={`flex flex-wrap items-center gap-3 rounded-2xl border px-4 py-3 ${paused ? "border-amber-300 bg-amber-50" : "border-emerald-300 bg-emerald-50"}`}>
        <span className="text-[13px] font-bold">
          {paused
            ? "🛑 Auto-send is PAUSED — Level 2 stages are dropping ready-to-send tasks instead of sending."
            : "⚡ Auto-send is LIVE — Level 2 stages (Contract Sent, Nurture) send texts/emails on schedule."}
        </span>
        {owner && (
          <form action={async (fd: FormData) => { "use server"; await setDripPauseAction(fd); }} className="ml-auto">
            <input type="hidden" name="paused" value={paused ? "0" : "1"} />
            <button className={`rounded-lg px-3 py-1.5 text-[12px] font-bold text-white ${paused ? "bg-emerald-600 hover:bg-emerald-700" : "bg-amber-600 hover:bg-amber-700"}`}>
              {paused ? "▶ Resume auto-send" : "⏸ Pause all auto-send"}
            </button>
          </form>
        )}
      </div>

      {noAuto.length > 0 && (
        <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-bold text-slate-700">{noAuto.join(" · ")}</span>
            <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[11px] font-bold text-slate-600">Human — no automation</span>
          </div>
          <p className="mt-1 text-[13px] text-slate-500">Brand-new leads stay a manual speed-to-lead call/text — no automated messages here.</p>
        </div>
      )}

      {groups.map(({ seq, labels }) => {
        const auto = seq.autoSend === true;
        return (
          <SeqCard
            key={seq.key}
            seq={seq}
            editable={owner}
            heading={labels.join(" · ")}
            badge={auto
              ? <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-800 ring-1 ring-amber-300">⚡ Level 2 · auto-sends</span>
              : <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800 ring-1 ring-emerald-300">✋ Level 1 · ready-to-send task</span>}
          />
        );
      })}

      <p className="px-1 pt-2 text-[12px] text-slate-400">
        <span className="font-semibold">{"{first}"}</span>, <span className="font-semibold">{"{address}"}</span> and <span className="font-semibold">{"{rep}"}</span> fill in automatically from the lead. Every outbound message is scrubbed of any company/owner name before it sends.{owner ? "" : " To change the wording, ask Jon (owner) — it's editable right on this page."}
      </p>

      {manualOnly.length > 0 && (
        <div className="mt-6 space-y-3">
          <div>
            <h2 className="text-lg font-black text-slate-800">🖐 Manual-start sequences</h2>
            <p className="mt-1 text-[13px] text-slate-500">Not tied to a stage — started by hand from a deal&apos;s &quot;Start sequence&quot; dropdown.</p>
          </div>
          {manualOnly.map((seq) => (
            <SeqCard key={seq.key} seq={seq} editable={owner} heading={seq.name} />
          ))}
        </div>
      )}
    </div>
  );
}
