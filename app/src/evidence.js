import { audit } from "./db.js";
import { newId } from "./ids.js";
import { deliverNotice } from "./notify.js";
import { notifyBuildingManagers, notifyUser } from "./notify-helpers.js";
import { ensureArrivalReleaseDue, moneySettings, tryReleaseArrivalDeposits } from "./payments.js";
import { saveObject, readObject } from "./storage.js";
import { APP_NAME } from "./branding.js";
import {
  JOB_PHOTO_LIMIT,
  evidenceBytesOk,
  evidenceExtension,
  evidenceStorageName,
  parseDataUrl
} from "./evidence-media.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);
const ARRIVAL = new Set(["on_way", "late", "arrived", "cannot_get_in"]);
const STAGES = new Set(["before", "after", "fix1", "fix2"]);

export function registerEvidenceRoutes(app, { db, config, mail, sendError, requireUser, requireJson }) {
  app.post("/api/jobs/:id/arrival", requireJson, requireUser, async (req, res) => {
    const job = await bookedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    if (job.stage !== "paid" && job.stage !== "approved") return sendError(res, 400, "Arrival is recorded once the job is booked.");
    const status = String(req.body?.status || "");
    if (!ARRIVAL.has(status)) return sendError(res, 400, "Choose on the way, running late, arrived, or cannot get in.");
    const eta = Math.max(0, Math.min(240, Math.round(Number(req.body?.eta) || 0)));
    let distance = null;
    if (status === "arrived" || status === "cannot_get_in") {
      const check = await distanceCheck(db, job, req.body);
      if (check.error) return sendError(res, 400, check.error);
      distance = check.metres;
    }
    const now = new Date().toISOString();
    let releaseDue = job.arrival_release_due_at || "";
    if (status === "arrived") {
      const settings = await moneySettings(db, config);
      releaseDue = new Date(Date.now() + settings.depositArrivalHours * 3600 * 1000).toISOString();
    }
    await db.prepare(`UPDATE jobs SET arrival_status = ?, arrival_eta = ?, arrival_at = ?, arrival_distance_m = ?,
      arrival_confirmed = 0, arrival_release_due_at = ?, arrival_dispute_at = '', arrival_dispute_reason = '' WHERE id = ?`).run(
      status, eta, now, distance, status === "arrived" ? releaseDue : "", job.id
    );
    const line = status === "on_way" ? "On the way, about " + eta + " minutes."
      : status === "late" ? "Running late, about " + eta + " minutes."
        : status === "arrived" ? "Arrived, " + distance + " m from the building."
          : "Contractor cannot get in.";
    await addEvent(db, job.id, req.user.name, line);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.arrival", subjectType: "job", subjectId: job.id, detail: { status, distance } });
    if (status === "on_way") {
      await notifyBuildingManagers(db, mail, config, job, "arrival", "On the way: " + job.title,
        req.user.name + " is on the way to \"" + job.title + "\" (about " + eta + " minutes).");
    } else if (status === "late") {
      await notifyBuildingManagers(db, mail, config, job, "arrival", "Running late: " + job.title,
        req.user.name + " is running late for \"" + job.title + "\" (about " + eta + " minutes).");
    } else if (status === "arrived") {
      const depositWaiting = await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND release_on = 'arrival' AND status = 'succeeded' AND released_at = ''").get(job.id);
      const settings = await moneySettings(db, config);
      const body = req.user.name + " tapped I've arrived on \"" + job.title + "\" (" + distance + " m from the building)." +
        (depositWaiting
          ? (" If they did not arrive, say so in the job or notices within " + settings.depositArrivalHours + " hours. " +
            "If you do nothing, Stripe releases the deposit to the contractor when that time ends.")
          : "") + " " + APP_NAME + " does not decide who is right.";
      await notifyBuildingManagers(db, mail, config, job, "arrival", "Just arrived: " + job.title, body);
      await tryReleaseArrivalDeposits(db, config, job.id, new Date());
    }
    res.json({ status, distanceM: distance, eta, releaseDueAt: status === "arrived" ? releaseDue : "" });
  });

  app.post("/api/jobs/:id/dispute-arrival", requireJson, requireUser, async (req, res) => {
    const job = await managerJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.arrival_status !== "arrived") return sendError(res, 400, "The contractor has not recorded an arrival.");
    if (job.arrival_dispute_at) return sendError(res, 400, "You have already reported that they did not arrive.");
    const reason = String(req.body?.reason || "").trim();
    if (!reason || reason.length > 240) return sendError(res, 400, "Write a short reason, up to 240 characters.");
    const waiting = await db.prepare("SELECT * FROM payments WHERE job_id = ? AND release_on = 'arrival' AND status = 'succeeded' AND released_at = ''").all(job.id);
    if (!waiting.length) return sendError(res, 400, "There is no deposit waiting on arrival for this job.");
    const now = new Date().toISOString();
    await db.prepare("UPDATE jobs SET arrival_dispute_at = ?, arrival_dispute_reason = ? WHERE id = ?").run(now, reason, job.id);
    for (const payment of waiting) {
      await db.prepare("UPDATE payments SET payout_paused = 1, payout_pause_reason = ? WHERE id = ?").run(reason, payment.id);
    }
    await addEvent(db, job.id, req.user.name, "The manager reported the contractor did not arrive: " + reason);
    const notice = req.user.name + " reported the contractor did not arrive on \"" + job.title + "\": " + reason +
      ". The deposit payout is paused. " + APP_NAME + " does not decide who is right.";
    await notifyBuildingManagers(db, mail, config, job, "Arrival disputed: " + job.title, notice);
    const contractor = await db.prepare("SELECT id, email, name FROM users WHERE id = ?").get(job.contractor_user_id);
    if (contractor) {
      await deliverNotice(db, mail, config, {
        userId: contractor.id,
        email: contractor.email,
        event: "pay",
        subject: "Arrival disputed: " + job.title,
        text: notice
      });
    }
    res.json({ disputed: true, reason });
  });

  app.post("/api/jobs/:id/confirm-arrival", requireJson, requireUser, async (_req, res) => {
    return sendError(res, 400, "You do not confirm arrival. If they did not arrive, report that with a reason. Otherwise the deposit releases automatically after the platform owner's deposit-on-arrival time.");
  });

  app.post("/api/jobs/:id/let-in", requireJson, requireUser, async (req, res) => {
    const job = await managerJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.arrival_status !== "cannot_get_in") return sendError(res, 400, "The contractor has not said they cannot get in.");
    const settings = await moneySettings(db, config);
    const arrivedAt = new Date().toISOString();
    const releaseDue = new Date(Date.now() + settings.depositArrivalHours * 3600 * 1000).toISOString();
    await db.prepare("UPDATE jobs SET arrival_status = 'arrived', arrival_at = ?, arrival_release_due_at = ? WHERE id = ?").run(arrivedAt, releaseDue, job.id);
    const updated = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id);
    await tryReleaseArrivalDeposits(db, config, updated, new Date());
    await addEvent(db, job.id, req.user.name, "The manager let the contractor in.");
    res.json({ status: "arrived" });
  });

  app.post("/api/jobs/:id/safety", requireJson, requireUser, async (req, res) => {
    const job = await bookedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    const answers = Array.isArray(req.body?.answers) ? req.body.answers.slice(0, 5) : [];
    const clean = answers.map(value => (value === "yes" || value === "no" ? value : null));
    while (clean.length < 5) clean.push(null);
    await db.prepare("UPDATE jobs SET safety_answers = ? WHERE id = ?").run(JSON.stringify(clean), job.id);
    res.json({ answers: clean });
  });

  app.post("/api/jobs/:id/start", requireJson, requireUser, async (req, res) => {
    const job = await bookedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    if (job.arrival_status !== "arrived") return sendError(res, 400, "Arrive before you start work.");
    const answers = JSON.parse(job.safety_answers || "[]");
    if (!Array.isArray(answers) || answers.length < 5 || answers.some(value => value !== "yes")) {
      return sendError(res, 400, "Answer yes to every safety question before you start.");
    }
    await db.prepare("UPDATE jobs SET stage = 'onsite' WHERE id = ?").run(job.id);
    await addEvent(db, job.id, req.user.name, "Work started. On-site safety answers saved.");
    res.json({ stage: "onsite" });
  });

  app.post("/api/jobs/:id/unsafe", requireJson, requireUser, async (req, res) => {
    const job = await bookedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    const bookedStage = job.pay_after ? "approved" : "paid";
    await db.prepare("UPDATE jobs SET stage = ?, safety_answers = '[]', stopped_unsafe = 1 WHERE id = ?").run(bookedStage, job.id);
    await addEvent(db, job.id, req.user.name, "Stopped as unsafe and left. No penalty and no strike.");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.stopped_unsafe", subjectType: "job", subjectId: job.id, detail: {} });
    res.json({ stage: bookedStage, strike: false });
  });

  app.post("/api/jobs/:id/evidence", requireJson, requireUser, async (req, res) => {
    const job = await bookedJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not booked to you.");
    const stage = String(req.body?.stage || "");
    const kind = req.body?.kind === "video" ? "video" : "photo";
    if (!STAGES.has(stage)) return sendError(res, 400, "Choose which part of the job this evidence is for.");
    const stageRows = await db.prepare("SELECT kind FROM job_evidence WHERE job_id = ? AND stage = ?").all(job.id, stage);
    if (kind === "video" && stageRows.some(row => row.kind === "video")) return sendError(res, 400, "You can add one video for this stage.");
    const photoCount = (await db.prepare(`SELECT COUNT(*) AS n FROM job_evidence
      WHERE job_id = ? AND kind = 'photo' AND stage IN ('before', 'after', 'fix1', 'fix2')`).get(job.id)).n;
    if (kind === "photo" && photoCount >= JOB_PHOTO_LIMIT) return sendError(res, 400, "You can add up to 10 photos for this job.");
    const check = await distanceCheck(db, job, req.body);
    if (check.error) return sendError(res, 400, check.error);
    const capturedAt = typeof req.body?.capturedAt === "string" && req.body.capturedAt ? req.body.capturedAt : new Date().toISOString();
    const id = newId();
    const stored = await writeEvidence(config, job.id, id, kind, req.body?.data);
    if (stored.error) return sendError(res, 400, stored.error);
    await db.prepare("INSERT INTO job_evidence (id, job_id, stage, kind, distance_m, stored_name, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      id, job.id, stage, kind, check.metres, stored.name, stored.type, capturedAt
    );
    await addEvent(db, job.id, req.user.name, (kind === "photo" ? "Photo" : "Video") + " added (" + stage + ") at " + capturedAt + ", " + check.metres + " m from the building.");
    res.status(201).json({ id, distanceM: check.metres, kind, stage, storedAt: capturedAt, storageKey: stored.name, bytes: stored.bytes });
  });

  app.get("/api/jobs/:id/evidence/:evidenceId", requireUser, async (req, res) => {
    const job = await visible(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const row = await db.prepare("SELECT * FROM job_evidence WHERE id = ? AND job_id = ?").get(req.params.evidenceId, job.id);
    if (!row) return sendError(res, 404, "That evidence is not on this job.");
    const bytes = await readObject(config, "photo", row.stored_name);
    if (!bytes) return sendError(res, 404, "That file is no longer stored.");
    res.setHeader("Content-Type", row.content_type || "application/octet-stream");
    res.send(bytes);
  });

  app.post("/api/jobs/:id/challenge-evidence", requireJson, requireUser, async (req, res) => {
    const job = await managerJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "review0" && job.stage !== "review1") {
      return sendError(res, 400, "Photos for a challenge can only be added during the 72-hour review.");
    }
    const stage = job.stage === "review0" ? "challenge1" : "challenge2";
    const existing = await db.prepare("SELECT kind FROM job_evidence WHERE job_id = ? AND stage = ?").all(job.id, stage);
    if (existing.filter(row => row.kind === "photo").length >= 10) return sendError(res, 400, "You can add up to 10 photos for this challenge.");
    const id = newId();
    const stored = await writeEvidence(config, job.id, id, "photo", req.body?.data);
    if (stored.error) return sendError(res, 400, stored.error);
    await db.prepare("INSERT INTO job_evidence (id, job_id, stage, kind, distance_m, stored_name, content_type, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      id, job.id, stage, "photo", null, stored.name, stored.type, new Date().toISOString()
    );
    await addEvent(db, job.id, req.user.name, "Manager photo added for a challenge (" + stage + ").");
    res.status(201).json({ id, kind: "photo", stage });
  });

  app.get("/api/jobs/:id/evidence.txt", requireUser, async (req, res) => {
    const job = await visible(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
    const rows = await db.prepare("SELECT * FROM job_evidence WHERE job_id = ? ORDER BY created_at").all(job.id);
    const lines = [
      "Evidence record",
      job.title,
      [building.street_number, building.street, building.suburb].filter(Boolean).join(" "),
      "Arrival: " + (job.arrival_status || "not recorded") + (job.arrival_distance_m == null ? "" : " (" + job.arrival_distance_m + " m)"),
      "Safety: " + (job.safety_answers || "[]"),
      "Stopped as unsafe: " + (job.stopped_unsafe ? "yes" : "no")
    ];
    for (const row of rows) lines.push(row.created_at + " " + row.stage + " " + row.kind + " " + row.distance_m + " m");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.send(lines.join("\n"));
  });
}

async function bookedJob(db, user, id) {
  if (user.role !== "contractor") return null;
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  if (!job || job.contractor_user_id !== user.id) return null;
  return job;
}

async function managerJob(db, user, id) {
  if (!MANAGER.has(user.role)) return null;
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  if (!job || job.organisation_id !== user.organisation_id) return null;
  const assigned = await db.prepare("SELECT 1 AS ok FROM building_assignments WHERE user_id = ? AND building_id = ?").get(user.id, job.building_id);
  return assigned ? job : null;
}

async function visible(db, user, id) {
  return await bookedJob(db, user, id) || await managerJob(db, user, id);
}

async function distanceCheck(db, job, body) {
  if (body?.far === true) return { error: "You are 640 m from the building. Move closer and retake it." };
  const lat = Number(body?.lat);
  const lng = Number(body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { error: "Share your location so the distance can be checked." };
  const building = await db.prepare("SELECT lat, lng, capture_m FROM buildings WHERE id = ?").get(job.building_id);
  if (building?.lat == null || building?.lng == null) return { error: "This building has no map location yet, so the distance cannot be checked." };
  const limit = Number(building.capture_m) || 150;
  const metres = Math.round(metresBetween(Number(building.lat), Number(building.lng), lat, lng));
  if (metres > limit) return { error: "You are " + metres + " m from the building. The limit here is " + limit + " m. Move closer and retake it." };
  return { metres };
}

function metresBetween(lat1, lng1, lat2, lng2) {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function writeEvidence(config, jobId, id, kind, data) {
  const parsed = parseDataUrl(data);
  if (parsed.error) return parsed;
  if (!evidenceBytesOk(parsed.bytes, kind, parsed.mime)) return { error: "That file could not be read." };
  const ext = evidenceExtension(kind, parsed.mime);
  const name = evidenceStorageName(jobId, id, ext);
  await saveObject(config, "photo", name, parsed.bytes, parsed.mime);
  return { name, type: parsed.mime, bytes: parsed.bytes.length };
}

async function addEvent(db, jobId, actor, body) {
  await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(jobId, new Date().toISOString(), actor, body);
}