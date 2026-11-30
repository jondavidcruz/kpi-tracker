import { db } from "@/lib/db";

// Full export of every War Room table as one JSON object. Used by the on-demand
// admin download and the nightly emailed backup. (Software secrets are stored
// encrypted, so they're ciphertext here too.)
export async function buildBackup() {
  const [
    user, kpi, target, entry, alert, pip, ticket, closedDeal, resource, monthlyMetric,
    callScore, teamProfile, weeklyAward, callScript, suggestion, deal, settings,
    meetingRecording, meetingNote, changeRequest, changeComment, aiSubmission, rock,
    marketContact, targetMarket, roadmapItem, software, secretAccess, seat, vto, issue,
    toDo, trainingTip, timeOff, punch,
  ] = await Promise.all([
    db.user.findMany(), db.kpi.findMany(), db.target.findMany(), db.entry.findMany(),
    db.alert.findMany(), db.pip.findMany(), db.ticket.findMany(), db.closedDeal.findMany(),
    db.resource.findMany(), db.monthlyMetric.findMany(), db.callScore.findMany(),
    db.teamProfile.findMany(), db.weeklyAward.findMany(), db.callScript.findMany(),
    db.suggestion.findMany(), db.deal.findMany(), db.settings.findMany(),
    db.meetingRecording.findMany(), db.meetingNote.findMany(), db.changeRequest.findMany(),
    db.changeComment.findMany(), db.aiSubmission.findMany(), db.rock.findMany(),
    db.marketContact.findMany(), db.targetMarket.findMany(), db.roadmapItem.findMany(),
    db.software.findMany(), db.secretAccess.findMany(), db.seat.findMany(), db.vto.findMany(),
    db.issue.findMany(), db.toDo.findMany(), db.trainingTip.findMany(), db.timeOff.findMany(),
    db.punch.findMany(),
  ]);

  const tables = {
    user, kpi, target, entry, alert, pip, ticket, closedDeal, resource, monthlyMetric,
    callScore, teamProfile, weeklyAward, callScript, suggestion, deal, settings,
    meetingRecording, meetingNote, changeRequest, changeComment, aiSubmission, rock,
    marketContact, targetMarket, roadmapItem, software, secretAccess, seat, vto, issue,
    toDo, trainingTip, timeOff, punch,
  };
  const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, (v as unknown[]).length]));
  const totalRows = Object.values(counts).reduce((a, b) => a + (b as number), 0);

  return { app: "Freedom Offers War Room", generatedAt: new Date().toISOString(), totalRows, counts, tables };
}

// Owner-set recipients for the NIGHTLY backup email (Jon 2026-11-29: "send it to
// our business email only, not my personal gmail"). Stored in a Resource so it is
// completely independent of anyone's LOGIN email — changing this can never lock a
// user out. Empty ⇒ fall back to every active admin's email (legacy behavior).
const BACKUP_TO_CAT = "__backup_to__";
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export async function readBackupRecipients(): Promise<string[]> {
  const row = await db.resource.findFirst({ where: { category: BACKUP_TO_CAT } }).catch(() => null);
  return (row?.description ?? "").split(/[,\s;]+/).map((s) => s.trim()).filter((s) => EMAIL_RE.test(s));
}
export async function writeBackupRecipients(csv: string): Promise<void> {
  const clean = csv.split(/[,\s;]+/).map((s) => s.trim()).filter((s) => EMAIL_RE.test(s)).join(", ");
  const row = await db.resource.findFirst({ where: { category: BACKUP_TO_CAT } });
  if (row) await db.resource.update({ where: { id: row.id }, data: { description: clean } });
  else await db.resource.create({ data: { title: "backup-recipients", category: BACKUP_TO_CAT, url: "", description: clean } });
}
