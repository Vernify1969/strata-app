import { deliverNotice } from "./notify.js";

export async function notifyBuildingManagers(db, mail, config, job, event, subject, text, now = new Date()) {
  const managers = await db.prepare(`SELECT users.id, users.email FROM users
    JOIN building_assignments ON building_assignments.user_id = users.id
    WHERE building_assignments.building_id = ? AND users.id != ''`).all(job.building_id);
  const seen = new Set();
  for (const person of managers) {
    if (!person?.id || seen.has(person.id)) continue;
    seen.add(person.id);
    await deliverNotice(db, mail, config, {
      userId: person.id,
      email: person.email,
      event,
      subject,
      text
    }, now);
  }
}

export async function notifyUser(db, mail, config, userId, event, subject, text, now = new Date()) {
  if (!userId) return;
  const row = await db.prepare("SELECT id, email FROM users WHERE id = ?").get(userId);
  if (!row) return;
  await deliverNotice(db, mail, config, {
    userId: row.id,
    email: row.email,
    event,
    subject,
    text
  }, now);
}