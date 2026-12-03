import { audit } from "./db.js";
import { newId } from "./ids.js";
import { APP_NAME } from "./branding.js";
import { calendarAddDays, wallClockToUtc } from "./rules.js";

export const QUIET_HOURS_DEFAULT = { timeZone: "Australia/Melbourne", startHour: 22, endHour: 7 };

const MANAGER_EVENTS = [
  ["quote", "A new quote arrives"],
  ["offer", "A quote you approved is waiting on payment"],
  ["arrival", "Contractor on the way or arrived"],
  ["work", "The contractor hands in work to review"],
  ["review", "The 72-hour review window"],
  ["pay", "A payment is due or overdue"],
  ["report", "A new QR report arrives"],
  ["late", "An invoice is late"],
  ["msg", "A message arrives"],
  ["expiry", "A contractor’s licence or insurance is about to end"]
];

const CONTRACTOR_EVENTS = [
  ["job", "A new job near me"],
  ["offer", "My offer is accepted or declined"],
  ["arrival", "My arrival updates were recorded"],
  ["pay", "A payment is released"],
  ["review", "The manager accepts or challenges my work"],
  ["msg", "A message arrives"],
  ["expiry", "My licence or insurance is about to expire"]
];

export const HELP_QUESTIONS = [
  ["How do I send a request?", "On Home, tap a service, say where the problem is, add photos, choose when, then send. Contractors in the area can see it straight away."],
  ["What does it cost?", `Managers pay nothing. Contractors pay a 15% fee on each job, taken from their payment. Stripe holds the money. ${APP_NAME} never holds it.`],
  ["What if the work is not right?", `You have 72 hours to accept the work or challenge it with photos. If the 72 hours end on a weekend or public holiday, the review stays open until 5 pm on the next working day. ${APP_NAME} keeps the evidence but does not decide who is right.`],
  ["Can I change a request?", "Yes, until the first quote arrives. After that, cancel it and send a new one, or ask the contractors a question in the messages."],
  ["What if no one quotes?", "The request shows the date quotes are wanted by. You can extend it by two days."],
  ["How do I stop being notified?", "Open Profile, then Notification settings. Urgent and emergency alerts always stay on, and always come by email and in-app notices."],
  ["How do I get or delete my data?", "Open Profile, then My data and privacy. You can download what the app holds about you, or send a privacy request to get a copy, correct it or delete it. Some records must be kept, such as tax records and the other person’s side of a job."]
];

export function supportEmail(config = {}) {
  return config.supportEmail || process.env.SUPPORT_EMAIL || "support@your-domain.example";
}

export function pushKeys(config = {}) {
  const publicKey = config.vapidPublicKey || process.env.VAPID_PUBLIC_KEY || "";
  const privateKey = config.vapidPrivateKey || process.env.VAPID_PRIVATE_KEY || "";
  const subject = config.vapidSubject || process.env.VAPID_SUBJECT || "mailto:" + supportEmail(config);
  return { publicKey, privateKey, subject, configured: !!(publicKey && privateKey) };
}

export function helpContent(config = {}) {
  return {
    emergency: `In an emergency call 000. ${APP_NAME} is not an emergency service.`,
    supportEmail: supportEmail(config),
    supportNote: "This address is a placeholder until the real support address exists.",
    questions: HELP_QUESTIONS.map(([question, answer]) => ({ question, answer }))
  };
}

export function eventList(role) {
  return role === "contractor" ? CONTRACTOR_EVENTS : MANAGER_EVENTS;
}

export function readPrefs(row) {
  const stored = parseJson(row?.notify_channels, { email: true, push: true });
  const events = parseJson(row?.notify_events, {});
  return {
    channels: {
      email: stored.email !== false,
      push: stored.push !== false
    },
    events
  };
}

export function planNotice(prefs, event, urgent = false) {
  if (urgent) return { email: true, push: prefs.channels.push !== false, inApp: true };
  if (prefs.events[event] === false) return { email: false, push: false, inApp: false };
  return {
    email: prefs.channels.email !== false,
    push: prefs.channels.push !== false,
    inApp: true
  };
}

export function quietHoursActive(now = new Date(), quiet = QUIET_HOURS_DEFAULT) {
  const hour = Number(new Intl.DateTimeFormat("en-AU", {
    timeZone: quiet.timeZone,
    hour: "numeric",
    hour12: false
  }).format(now));
  if (quiet.startHour > quiet.endHour) return hour >= quiet.startHour || hour < quiet.endHour;
  return hour >= quiet.startHour && hour < quiet.endHour;
}

function localDateIso(now, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function nextQuietPushAt(now = new Date(), quiet = QUIET_HOURS_DEFAULT) {
  const hour = Number(new Intl.DateTimeFormat("en-AU", {
    timeZone: quiet.timeZone,
    hour: "numeric",
    hour12: false
  }).format(now));
  const today = localDateIso(now, quiet.timeZone);
  const day = hour >= quiet.startHour ? calendarAddDays(today, 1) : today;
  const hm = String(quiet.endHour).padStart(2, "0") + ":00";
  let deliverAt = wallClockToUtc(day, hm, quiet.timeZone);
  if (Date.parse(deliverAt) <= now.getTime()) {
    deliverAt = wallClockToUtc(calendarAddDays(day, 1), hm, quiet.timeZone);
  }
  return deliverAt;
}

export function genericPushText({ event, subject = "", urgent = false }) {
  const topic = String(subject).toLowerCase();
  if (event === "quote") return phrase("New quote received");
  if (event === "offer") return phrase("Quote approved");
  if (event === "msg") return phrase("Message received");
  if (event === "expiry") return phrase("A document is expiring");
  if (event === "arrival" || topic.includes("on the way") || topic.includes("running late") || topic.includes("arrived")) {
    if (topic.includes("just arrived") || (topic.includes("arrived") && !topic.includes("on the way"))) {
      return phrase("Contractor has arrived");
    }
    return phrase("Contractor is on the way");
  }
  if (event === "review" || topic.includes("review") || topic.includes("fix requested") || topic.includes("challenge")) {
    if (topic.includes("fix requested") || topic.includes("challenge")) return phrase("Challenge received");
    if (topic.includes("24 hours") || topic.includes("left to review") || topic.includes("ends soon")) {
      return phrase("Review ends soon");
    }
    return phrase("Review window is open");
  }
  if (urgent) return phrase("Message received");
  return phrase("Message received");
}

function phrase(line) {
  return { title: line, body: line };
}

export async function alertScheduleApproved(db, config = {}) {
  if (config.alertScheduleApproved === true) return true;
  try {
    const row = await db.prepare("SELECT alert_schedule_approved FROM platform_settings WHERE id = 'main'").get();
    return !!row?.alert_schedule_approved;
  } catch {
    return false;
  }
}

async function queuePush(db, userId, payload, deliverAt, now = new Date()) {
  await db.prepare(`INSERT INTO queued_pushes (id, user_id, title, body, deliver_at, created_at, sent_at)
    VALUES (?, ?, ?, ?, ?, ?, '')`).run(
    newId(), userId, payload.title, payload.body, deliverAt, now.toISOString()
  );
  return 1;
}

export async function flushQueuedPushes(db, config, now = new Date()) {
  const due = await db.prepare(`SELECT * FROM queued_pushes WHERE sent_at = '' AND deliver_at <= ? ORDER BY deliver_at, created_at`).all(now.toISOString());
  let sent = 0;
  for (const row of due) {
    const delivered = await sendPush(db, config, row.user_id, { title: row.title, body: row.body });
    if (delivered) {
      await db.prepare("UPDATE queued_pushes SET sent_at = ? WHERE id = ?").run(now.toISOString(), row.id);
      sent += delivered;
    }
  }
  return { due: due.length, sent };
}

export async function deliverNotice(db, mail, config, { userId, email, event, urgent = false, subject, text }, now = new Date()) {
  const row = userId ? await db.prepare("SELECT id, email, notify_channels, notify_events FROM users WHERE id = ?").get(userId) : null;
  const prefs = readPrefs(row);
  const plan = planNotice(prefs, event, urgent);
  const to = email || row?.email || "";
  let emailed = false;
  if (plan.email && to && mail) {
    await mail.send({ to, subject, text });
    emailed = true;
  }
  if (plan.inApp && userId) {
    await db.prepare("INSERT INTO notifications (id, user_id, body, created_at) VALUES (?, ?, ?, ?)").run(newId(), userId, text, now.toISOString());
  }
  const pushCopy = genericPushText({ event, subject, urgent });
  let allowPush = plan.push;
  let quietDeferred = false;
  let pushQueued = 0;
  if (allowPush && !urgent && !(await alertScheduleApproved(db, config)) && quietHoursActive(now)) {
    allowPush = false;
    quietDeferred = true;
    if (userId) {
      pushQueued = await queuePush(db, userId, pushCopy, nextQuietPushAt(now), now);
    }
  }
  const pushed = allowPush ? await sendPush(db, config, userId, pushCopy) : 0;
  return { emailed, pushed, quietSkipped: quietDeferred, pushQueued, inApp: plan.inApp };
}

export function registerNotifyRoutes(app, { db, config, sendError, requireUser, requireJson }) {
  app.get("/api/help", (_req, res) => {
    res.json(helpContent(config));
  });

  app.get("/api/push/vapid", (_req, res) => {
    const keys = pushKeys(config);
    res.json({ configured: keys.configured, publicKey: keys.configured ? keys.publicKey : "" });
  });

  app.get("/api/me/notifications", requireUser, async (req, res) => {
    const prefs = readPrefs(req.user);
    const scheduleApproved = await alertScheduleApproved(db, config);
    res.json({
      channels: prefs.channels,
      events: eventState(req.user.role, prefs.events),
      urgentAlwaysEmail: true,
      scheduleApproved,
      quietDefaults: scheduleApproved ? null : QUIET_HOURS_DEFAULT
    });
  });

  app.patch("/api/me/notifications", requireJson, requireUser, async (req, res) => {
    if (req.body?.events && Object.prototype.hasOwnProperty.call(req.body.events, "urgent")) {
      return sendError(res, 400, "Urgent and emergency alerts always stay on, and they always come by email.");
    }
    const current = readPrefs(req.user);
    const channels = {
      email: req.body?.channels?.email == null ? current.channels.email : !!req.body.channels.email,
      push: req.body?.channels?.push == null ? current.channels.push : !!req.body.channels.push
    };
    const allowed = new Set(eventList(req.user.role).map(item => item[0]));
    const events = { ...current.events };
    const incoming = req.body?.events || {};
    for (const key of Object.keys(incoming)) {
      if (!allowed.has(key)) return sendError(res, 400, "That notice is not one you can change.");
      events[key] = !!incoming[key];
    }
    await db.prepare("UPDATE users SET notify_channels = ?, notify_events = ? WHERE id = ?").run(JSON.stringify(channels), JSON.stringify(events), req.user.id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "notify.updated", subjectType: "user", subjectId: req.user.id, detail: { channels } });
    const saved = readPrefs(await db.prepare("SELECT notify_channels, notify_events FROM users WHERE id = ?").get(req.user.id));
    const scheduleApproved = await alertScheduleApproved(db, config);
    res.json({
      channels: saved.channels,
      events: eventState(req.user.role, saved.events),
      urgentAlwaysEmail: true,
      scheduleApproved,
      quietDefaults: scheduleApproved ? null : QUIET_HOURS_DEFAULT
    });
  });

  app.post("/api/me/push", requireJson, requireUser, async (req, res) => {
    const keys = pushKeys(config);
    const demo = req.body?.demo === true || !keys.configured;
    const endpoint = demo ? "" : String(req.body?.endpoint || "");
    const p256dh = demo ? "" : String(req.body?.keys?.p256dh || "");
    const authKey = demo ? "" : String(req.body?.keys?.auth || "");
    if (!demo && (!endpoint.startsWith("https://") || !p256dh || !authKey)) {
      return sendError(res, 400, "A push subscription needs an https address and its keys.");
    }
    const id = newId();
    await db.prepare("INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth_key, demo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id, req.user.id, endpoint, p256dh, authKey, demo ? 1 : 0, new Date().toISOString()
    );
    res.status(201).json({
      id,
      stored: true,
      delivered: false,
      message: demo ? "Push is saved on this account. It is sent when push keys are configured." : "Push is saved on this phone."
    });
  });

  app.delete("/api/me/push", requireUser, async (req, res) => {
    await db.prepare("DELETE FROM push_subscriptions WHERE user_id = ?").run(req.user.id);
    res.json({ removed: true });
  });
}

function eventState(role, events) {
  const out = {};
  for (const [key] of eventList(role)) out[key] = events[key] !== false;
  return out;
}

async function sendPush(db, config, userId, payload) {
  if (!userId) return 0;
  let sent = 0;
  const demoRows = await db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ? AND demo = 1").all(userId);
  const now = new Date().toISOString();
  for (const row of demoRows) {
    await db.prepare("INSERT INTO push_deliveries (id, user_id, subscription_id, title, body, quiet_skipped, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)").run(
      newId(), userId, row.id, String(payload.title || "").slice(0, 200), String(payload.body || "").slice(0, 2000), now
    );
    sent += 1;
  }
  const keys = pushKeys(config);
  if (!keys.configured) return sent;
  const rows = await db.prepare("SELECT * FROM push_subscriptions WHERE user_id = ? AND demo = 0 AND endpoint != ''").all(userId);
  if (!rows.length) return sent;
  const webpush = (await import("web-push")).default;
  webpush.setVapidDetails(keys.subject, keys.publicKey, keys.privateKey);
  for (const row of rows) {
    try {
      await webpush.sendNotification({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth_key } }, JSON.stringify(payload));
      sent += 1;
    } catch (err) {
      const status = err && err.statusCode;
      if (status === 404 || status === 410) await db.prepare("DELETE FROM push_subscriptions WHERE id = ?").run(row.id);
    }
  }
  return sent;
}

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(value || "");
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}