import { redirect } from "next/navigation";
import { getCurrentUser, isManager, isCSuitePerson } from "@/lib/auth";
import { SectionTitle } from "@/components/ui";
import { PLAYBOOKS, PLAYBOOK_CATEGORIES } from "@/lib/playbooks-data";
import PlaybookCard from "@/components/PlaybookCard";

export const dynamic = "force-dynamic";

// 📚 Playbooks — shared with the WHOLE team (Jon 2026-10-19). Our proprietary land
// plays ("Land Courses") are intentionally excluded here; they live C-suite-only on
// the Land Master Plan. Any signed-in teammate can read these.
export default async function PlaybooksPage() {
  const me = await getCurrentUser();
  if (!me) redirect("/login");
  // Acquisitions reps don't see dispositions-only plays; dispo (works both sides), managers and
  // C-suite see everything (Jon 2026-11-10).
  const hideDispo = me.position === "acquisitions" && !isManager(me) && !isCSuitePerson(me);
  // Per-person exclusion: a play can name first names it should be hidden from
  // ("select people only"). C-suite/owner always see every play. (Jon 2026-12-04)
  const myFirst = (me.name ?? "").trim().split(/\s+/)[0].toLowerCase();
  const hiddenForMe = (p: (typeof PLAYBOOKS)[number]) =>
    !isCSuitePerson(me) && !!p.hideFrom?.includes(myFirst);

  return (
    <div className="space-y-5">
      <SectionTitle title="📚 Playbooks" subtitle="Reference guides on how deals actually get done — taught visually: follow the pipeline, the numbered steps, and the highlighted numbers." accent="bg-brand-gold" />

      {PLAYBOOK_CATEGORIES.map((cat) => {
        const items = PLAYBOOKS.filter((p) => p.category === cat && !(hideDispo && p.dept === "dispo") && !hiddenForMe(p));
        if (items.length === 0) return null;
        return (
          <div key={cat} className="space-y-2">
            <div className="text-[11px] font-bold uppercase tracking-wide text-slate-400">{cat}</div>
            {items.map((pb) => <PlaybookCard key={pb.key} pb={pb} />)}
          </div>
        );
      })}

      <p className="text-[11px] text-slate-400">For training only — always confirm contract language + closing structure with a licensed attorney and your title/escrow company before acting.</p>
    </div>
  );
}
