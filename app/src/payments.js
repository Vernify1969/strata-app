import { audit } from "./db.js";
import { withTransaction } from "./db-safety.js";
import { newId } from "./ids.js";
import { feeOfCents } from "./rules.js";
import { liveKeyProblem, securityGateOpen } from "./security-gate.js";
import { APP_NAME } from "./branding.js";

export function cleanDesignTheme(value, fallback = "taskspeck") {
  const names = {
    clear: "taskspeck",
    warm: "harbour",
    modern: "daylight",
    taskspeck: "taskspeck",
    grove: "grove",
    harbour: "harbour",
    daylight: "daylight"
  };
  return names[value] || fallback;
}

export async function moneySettings(db, config = {}) {
  const row = await db.prepare("SELECT * FROM platform_settings WHERE id = 'main'").get();
  if (row) {
    return {
      commissionPercent: row.commission_percent,
      urgentFeeCents: row.urgent_fee_cents,
      apartmentFeeCents: row.apartment_fee_cents,
      apartmentFeeEnabled: row.apartment_fee_enabled === 1,
      depositHours: Number(row.deposit_hours || 48),
      urgentDepositHours: Number(row.urgent_deposit_hours || 12),
      depositArrivalHours: Number(row.deposit_arrival_hours || 24),
      aiCapCents: row.ai_cap_cents == null ? 500 : Number(row.ai_cap_cents),
      contractorAiCapCents: row.contractor_ai_cap_cents == null ? 200 : Number(row.contractor_ai_cap_cents),
      assistantName: row.assistant_name || "Chloe",
      assistantGreeting: row.assistant_greeting || "Hi, I'm {name}, your AI assistant. How can I help you today?",
      assistantTone: row.assistant_tone || "friendly",
      webSearchEnabled: row.web_search_enabled == null ? true : row.web_search_enabled === 1,
      reminderCheckHours: row.reminder_check_hours == null ? 3 : Number(row.reminder_check_hours),
      designTheme: cleanDesignTheme(row.design_theme),
      gstOnFee: row.gst_on_fee === 1,
      reminderEveryDays: row.reminder_every_days == null ? 7 : Number(row.reminder_every_days),
      maintenanceRanOn: row.maintenance_ran_on || "",
      maxPayDays: row.max_pay_days == null ? 14 : Number(row.max_pay_days),
      minCoverCents: row.min_cover_cents == null ? 500000000 : Number(row.min_cover_cents),
      tradeLicenceRules: (() => {
        try { return JSON.parse(row.trade_licence_rules || "{}"); } catch { return {}; }
      })(),
      assetsEnabledProperty: row.assets_enabled_property === 1,
      invitedCommissionPercent: row.invited_commission_percent == null ? Number(row.commission_percent) : Number(row.invited_commission_percent),
      platformAiCapCents: row.platform_ai_cap_cents == null ? 10_000 : Number(row.platform_ai_cap_cents),
      orgAiFairUseEnabled: row.org_ai_fair_use_enabled === 1,
      orgAiFairUseCapCents: row.org_ai_fair_use_cap_cents == null ? null : Number(row.org_ai_fair_use_cap_cents)
    };
  }
  return {
    commissionPercent: Number(config.commissionPercent ?? 15),
    urgentFeeCents: Number(config.urgentFeeCents ?? 2500),
    apartmentFeeCents: Number(config.apartmentFeeCents ?? 0),
    apartmentFeeEnabled: !!config.apartmentFeeEnabled,
    depositHours: Number(config.depositHours ?? 48),
    urgentDepositHours: Number(config.urgentDepositHours ?? 12),
    depositArrivalHours: Number(config.depositArrivalHours ?? 24),
    aiCapCents: Number(config.aiCapCents ?? 500),
    contractorAiCapCents: Number(config.contractorAiCapCents ?? 200),
    assistantName: config.assistantName || "Chloe",
    assistantGreeting: config.assistantGreeting || "Hi, I'm {name}, your AI assistant. How can I help you today?",
    assistantTone: config.assistantTone || "friendly",
    webSearchEnabled: config.webSearchEnabled !== false,
    reminderCheckHours: Number(config.reminderCheckHours ?? 3),
    designTheme: cleanDesignTheme(config.designTheme),
    gstOnFee: !!config.gstOnFee,
    reminderEveryDays: Number(config.reminderEveryDays ?? 7),
    maintenanceRanOn: "",
    maxPayDays: Number(config.maxPayDays ?? 14),
    minCoverCents: Number(config.minCoverCents ?? 500000000),
    tradeLicenceRules: config.tradeLicenceRules || {},
    assetsEnabledProperty: !!config.assetsEnabledProperty,
    invitedCommissionPercent: Number(config.invitedCommissionPercent ?? config.commissionPercent ?? 15),
    platformAiCapCents: Number(config.platformAiCapCents ?? 10_000),
    orgAiFairUseEnabled: !!config.orgAiFairUseEnabled,
    orgAiFairUseCapCents: config.orgAiFairUseCapCents ?? null
  };
}

export async function feePercentForJob(db, job, settings) {
  if (job?.commission_percent != null && job.commission_percent >= 0) return job.commission_percent;
  if (!job?.awarded_quote_id) return settings.commissionPercent;
  const quote = await db.prepare("SELECT commission_percent FROM quotes WHERE id = ?").get(job.awarded_quote_id);
  if (quote?.commission_percent != null) return quote.commission_percent;
  return settings.commissionPercent;
}

export async function ensureMoneySettings(db, config = {}) {
  if (await db.prepare("SELECT id FROM platform_settings WHERE id = 'main'").get()) return;
  const settings = await moneySettings(db, config);
  await db.prepare(`INSERT INTO platform_settings (id, commission_percent, urgent_fee_cents, apartment_fee_cents, apartment_fee_enabled)
    VALUES ('main', ?, ?, ?, ?)`).run(settings.commissionPercent, settings.urgentFeeCents, settings.apartmentFeeCents, settings.apartmentFeeEnabled ? 1 : 0);
}

export function registerPaymentRoutes(app, { db, config, sendError, requireUser, requireJson }) {
  app.post("/api/jobs/:id/payments", requireJson, requireUser, async (req, res) => {
    if (config.demoMode && (config.stripeSecretKey || config.stripePublishableKey)) {
      return sendError(res, 400, "Demo mode does not use Stripe keys.");
    }
    const problem = liveKeyProblem(config.stripeSecretKey, config.stripePublishableKey);
    if (problem) return sendError(res, 400, problem);
    if (!config.demoMode && !securityGateOpen(config)) return sendError(res, 403, "Payments stay off until the security tests pass.");
    const job = await db.prepare(`SELECT jobs.* FROM jobs
      JOIN building_assignments ON building_assignments.building_id = jobs.building_id
      WHERE jobs.id = ? AND jobs.organisation_id = ? AND building_assignments.user_id = ?`).get(req.params.id, req.user.organisation_id, req.user.id);
    if (!job || !job.approved_cents) return sendError(res, 404, "That job is not ready for a payment.");
    if (job.needs_prepay !== 1 && job.stage !== "accepted") {
      return sendError(res, 400, "Nothing is due before the work, unless the approved quote asked for a deposit.");
    }
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ?").get(job.awarded_quote_id);
    const settings = await moneySettings(db, config);
    const paidSoFar = (await db.prepare("SELECT COALESCE(SUM(amount_cents - urgent_fee_cents), 0) AS n FROM payments WHERE job_id = ? AND status = 'succeeded'").get(job.id)).n;
    const jobPart = job.needs_prepay && paidSoFar === 0 ? (quote?.deposit_cents || job.approved_cents) : Math.max(0, (job.approved_cents || 0) - paidSoFar);
    if (!jobPart) return sendError(res, 400, "Nothing more is due on this job.");
    const urgent = (job.urgency === "urgent" || job.urgency === "after_hours") && paidSoFar === 0 ? settings.urgentFeeCents : 0;
    const commissionPercent = await feePercentForJob(db, job, settings);
    const split = feeOfCents(jobPart, commissionPercent, settings.gstOnFee);
    const fee = split.fee + urgent;
    const amount = jobPart + urgent;
    const net = amount - fee;
    const kind = job.needs_prepay && paidSoFar === 0 && jobPart < job.approved_cents ? "deposit" : (paidSoFar > 0 ? "final" : "full");
    const key = String(req.body?.idempotencyKey || "");
    if (key.length < 8) return sendError(res, 400, "Send an idempotency key so a repeated tap cannot charge twice.");
    const existing = await db.prepare("SELECT * FROM payments WHERE idempotency_key = ?").get(key);
    if (existing) return res.json(publicPayment(existing));
    const id = newId();
    const now = new Date().toISOString();
    let providerRef = "test_" + id;
    const releaseOn = kind === "deposit" ? "arrival" : "complete";
    if (config.stripeSecretKey) {
      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(config.stripeSecretKey);
      const contractor = await db.prepare("SELECT stripe_account_id FROM users WHERE id = ?").get(job.contractor_user_id);
      if (!contractor?.stripe_account_id) return sendError(res, 400, "The contractor has not finished Stripe Connect in test mode.");
      // Separate charge. The contractor is not paid yet. The transfer happens when the manager marks the job complete.
      // The platform owner refunds or records a dispute from the owner payment routes.
      const intent = await stripe.paymentIntents.create({
        amount,
        currency: "aud",
        capture_method: "manual",
        transfer_group: job.id,
        metadata: { jobId: job.id, paymentId: id, feeCents: String(fee) }
      }, { idempotencyKey: key });
      providerRef = intent.id;
    }
    const status = "requires_payment";
    const authorizeExpires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    await withTransaction(db, async () => {
      await db.prepare(`INSERT INTO payments (id, job_id, organisation_id, amount_cents, fee_cents, net_cents, status, idempotency_key, provider_ref, holder, created_at, kind, urgent_fee_cents, authorize_expires_at, release_on)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'stripe', ?, ?, ?, ?, ?)`).run(
        id, job.id, job.organisation_id, amount, fee, net, status, key, providerRef, now, kind, urgent, authorizeExpires, releaseOn
      );
      await audit(db, { actorId: req.user.id, organisationId: job.organisation_id, action: "payment.created", subjectType: "payment", subjectId: id, detail: { holder: "stripe", amount, kind, releaseOn } });
    });
    const body = publicPayment(await db.prepare("SELECT * FROM payments WHERE id = ?").get(id));
    res.status(201).json(body);
  });

  app.post("/api/jobs/:id/release", requireJson, requireUser, async (req, res) => {
    if (!["building_manager", "oc_manager", "property_manager"].includes(req.user.role)) {
      return sendError(res, 403, "Only the manager can release the contractor's share.");
    }
    const job = await db.prepare(`SELECT jobs.* FROM jobs
      JOIN building_assignments ON building_assignments.building_id = jobs.building_id
      WHERE jobs.id = ? AND jobs.organisation_id = ? AND building_assignments.user_id = ?`).get(req.params.id, req.user.organisation_id, req.user.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "accepted") return sendError(res, 400, "The contractor is not paid until you mark the job complete.");
    const held = await releaseJobPayments(db, config, job);
    if (!held.length) {
      const waiting = await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND status IN ('requires_payment', 'requires_capture') AND released_at = ''").get(job.id);
      return sendError(res, 400, waiting ? "Stripe has not confirmed the capture yet. The contractor is not paid." : "There is no held payment to release.");
    }
    await db.prepare("UPDATE jobs SET stage = 'released' WHERE id = ?").run(job.id);
    await audit(db, { actorId: req.user.id, organisationId: job.organisation_id, action: "payment.released", subjectType: "job", subjectId: job.id, detail: { count: held.length } });
    res.json({ released: true, payments: await Promise.all(held.map(async row => publicPayment(await db.prepare("SELECT * FROM payments WHERE id = ?").get(row.id)))) });
  });

  app.post("/api/me/connect", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only a contractor connects Stripe.");
    const problem = liveKeyProblem(config.stripeSecretKey, config.stripePublishableKey);
    if (problem) return sendError(res, 400, problem);
    if (config.demoMode || !config.stripeSecretKey) {
      const accountId = "acct_test_" + req.user.id.slice(0, 12);
      await db.prepare("UPDATE users SET stripe_account_id = ? WHERE id = ?").run(accountId, req.user.id);
      return res.json({ accountId, simulated: true, message: "Test mode. No live Stripe account was created." });
    }
    const Stripe = (await import("stripe")).default;
    const stripe = new Stripe(config.stripeSecretKey);
    const account = await stripe.accounts.create({ type: "express", country: "AU", capabilities: { card_payments: { requested: true }, transfers: { requested: true } } });
    await db.prepare("UPDATE users SET stripe_account_id = ? WHERE id = ?").run(account.id, req.user.id);
    const link = await stripe.accountLinks.create({
      account: account.id,
      refresh_url: config.publicBaseUrl + "/profile",
      return_url: config.publicBaseUrl + "/profile",
      type: "account_onboarding"
    });
    res.json({ accountId: account.id, url: link.url, simulated: false });
  });

}

const DAY_MS = 24 * 3600 * 1000;

export function holdAction(payment, nowMs = Date.now()) {
  if (!payment || payment.released_at || payment.status === "succeeded" || payment.status === "failed") return "none";
  const expires = Date.parse(payment.authorize_expires_at || "");
  if (!Number.isFinite(expires)) return "none";
  if (expires - nowMs <= DAY_MS) return "capture";
  return "none";
}

export async function requestCapture(db, config, payment) {
  if (!payment || payment.status === "succeeded" || payment.status === "failed" || payment.capture_requested_at) return;
  await db.prepare("UPDATE payments SET capture_requested_at = ? WHERE id = ?").run(new Date().toISOString(), payment.id);
  if (typeof config.capturePayment === "function") {
    await config.capturePayment(payment);
    return;
  }
  if (!config.stripeSecretKey || !String(payment.provider_ref || "").startsWith("pi_")) return;
  const Stripe = (await import("stripe")).default;
  const stripe = new Stripe(config.stripeSecretKey);
  await stripe.paymentIntents.capture(payment.provider_ref);
}

export function arrivalDepositDeadline(job, depositArrivalHours) {
  if (!job?.arrival_at) return null;
  if (job.arrival_release_due_at) return job.arrival_release_due_at;
  const hours = Number(depositArrivalHours) || 24;
  return new Date(Date.parse(job.arrival_at) + hours * 3600 * 1000).toISOString();
}

export async function ensureArrivalReleaseDue(db, config, job) {
  if (!job || job.arrival_status !== "arrived" || job.arrival_release_due_at) return job;
  const settings = await moneySettings(db, config);
  const due = arrivalDepositDeadline(job, settings.depositArrivalHours);
  if (!due) return job;
  await db.prepare("UPDATE jobs SET arrival_release_due_at = ? WHERE id = ?").run(due, job.id);
  return await db.prepare("SELECT * FROM jobs WHERE id = ?").get(job.id);
}

export async function tryReleaseArrivalDeposits(db, config, jobOrId, now = new Date()) {
  const job = typeof jobOrId === "string"
    ? await db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobOrId)
    : jobOrId;
  if (!job || job.arrival_status !== "arrived" || job.arrival_dispute_at) return [];
  const full = await ensureArrivalReleaseDue(db, config, job);
  const due = Date.parse(full.arrival_release_due_at || "");
  if (!Number.isFinite(due) || now.getTime() < due) return [];
  const held = await db.prepare("SELECT * FROM payments WHERE job_id = ? AND status = 'succeeded' AND released_at = '' AND payout_paused = 0 AND release_on = 'arrival'").all(full.id);
  if (!held.length) return [];
  const released = await payOut(db, config, full, held);
  if (released.length) {
    await db.prepare("UPDATE jobs SET arrival_confirmed = 1 WHERE id = ?").run(full.id);
    await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(
      full.id, now.toISOString(), APP_NAME,
      "The manager did not dispute the arrival in time, so the deposit was released to the contractor."
    );
  }
  return released;
}

/** @deprecated use tryReleaseArrivalDeposits */
export async function releasePrepaidOnArrival(db, config, job) {
  return await tryReleaseArrivalDeposits(db, config, job, new Date());
}

export async function releaseJobPayments(db, config, job) {
  const waiting = await db.prepare("SELECT * FROM payments WHERE job_id = ? AND status IN ('requires_payment', 'requires_capture') AND released_at = ''").all(job.id);
  for (const payment of waiting) await requestCapture(db, config, payment);
  const held = await db.prepare("SELECT * FROM payments WHERE job_id = ? AND status = 'succeeded' AND released_at = '' AND payout_paused = 0 AND release_on != 'arrival'").all(job.id);
  return await payOut(db, config, job, held);
}

async function payOut(db, config, job, held) {
  if (!held.length) return [];
  const contractor = await db.prepare("SELECT stripe_account_id FROM users WHERE id = ?").get(job.contractor_user_id);
  const now = new Date().toISOString();
  for (const payment of held) {
    let transferRef = "tr_test_" + payment.id;
    if (config.stripeSecretKey && contractor?.stripe_account_id) {
      const Stripe = (await import("stripe")).default;
      const stripe = new Stripe(config.stripeSecretKey);
      const transfer = await stripe.transfers.create({
        amount: payment.net_cents,
        currency: "aud",
        destination: contractor.stripe_account_id,
        transfer_group: job.id,
        metadata: { paymentId: payment.id }
      });
      transferRef = transfer.id;
    }
    await db.prepare("UPDATE payments SET released_at = ?, transfer_ref = ? WHERE id = ?").run(now, transferRef, payment.id);
  }
  return held;
}

export async function captureExpiringHolds(db, config, now = new Date()) {
  const rows = await db.prepare(`SELECT * FROM payments
    WHERE status IN ('requires_payment', 'requires_capture') AND released_at = '' AND authorize_expires_at != ''`).all();
  let count = 0;
  for (const payment of rows) {
    if (holdAction(payment, now.getTime()) !== "capture") continue;
    await requestCapture(db, config, payment);
    count += 1;
  }
  return count;
}

export async function handleStripeWebhook(req, res, { db, config }) {
  const secret = config.stripeWebhookSecret || "";
  if (!secret) {
    console.warn("Stripe webhook rejected: STRIPE_WEBHOOK_SECRET is not set.");
    res.status(400).json({ error: "The payment notice could not be verified." });
    return;
  }
  if (liveKeyProblem(config.stripeSecretKey, config.stripePublishableKey)) {
    res.status(400).json({ error: "Live Stripe keys are refused." });
    return;
  }
  const Stripe = (await import("stripe")).default;
  const stripe = new Stripe(config.stripeSecretKey || "sk_test_webhook_only");
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.get("stripe-signature") || "", secret);
  } catch {
    res.status(400).json({ error: "The payment notice could not be verified." });
    return;
  }
  const intent = event.data?.object || {};
  const paymentId = intent.metadata?.paymentId || "";
  const payment = await db.prepare("SELECT * FROM payments WHERE id = ?").get(paymentId);
  if (!payment) {
    res.status(404).json({ error: "That payment is not known." });
    return;
  }
  if (event.type === "payment_intent.payment_failed") {
    const reason = String(intent.last_payment_error?.message || "The card was declined.");
    await db.prepare("UPDATE payments SET status = 'failed', failure_reason = ? WHERE id = ?").run(reason, payment.id);
    await db.prepare("UPDATE payment_requests SET status = 'failed', failure_reason = ? WHERE payment_id = ?").run(reason, payment.id);
  } else if (event.type === "payment_intent.amount_capturable_updated" && Number(intent.amount_capturable || 0) > 0) {
    await db.prepare("UPDATE payments SET status = 'requires_capture', provider_ref = ? WHERE id = ?").run(String(intent.id || payment.provider_ref), payment.id);
  } else if (event.type === "payment_intent.succeeded") {
    const confirmedAt = new Date().toISOString();
    await db.prepare("UPDATE payments SET status = 'succeeded', captured_at = ?, funds_confirmed_at = ?, provider_ref = ? WHERE id = ?").run(
      confirmedAt, confirmedAt, String(intent.id || payment.provider_ref), payment.id
    );
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ?").get(payment.job_id);
    await db.prepare("UPDATE payment_requests SET status = 'paid', paid_at = ?, failure_reason = '' WHERE payment_id = ?").run(confirmedAt, payment.id);
    if (job && job.needs_prepay && job.stage === "approved") {
      await db.prepare("UPDATE jobs SET stage = 'paid' WHERE id = ?").run(job.id);
    }
    if (job) await tryReleaseArrivalDeposits(db, config, job.id, new Date());
    if (!payment.funds_confirmed_at && job?.contractor_user_id && config.mail) {
      const contractor = await db.prepare("SELECT email FROM users WHERE id = ?").get(job.contractor_user_id);
      if (contractor?.email) {
        await config.mail.send({
          to: contractor.email,
          subject: "Funds secured by Stripe",
          text: "Funds secured by Stripe – OK to start.\n\nThe deposit for \"" + job.title + "\" is held. You can start the work."
        });
      }
    }
  } else {
    res.json({ ok: true, ignored: true });
    return;
  }
  await audit(db, { actorId: null, organisationId: payment.organisation_id, action: "payment.event", subjectType: "payment", subjectId: payment.id, detail: { type: event.type } });
  res.json({ ok: true, status: (await db.prepare("SELECT status FROM payments WHERE id = ?").get(payment.id)).status });
}

function publicPayment(row) {
  return {
    id: row.id,
    status: row.status,
    amountCents: row.amount_cents,
    feeCents: row.fee_cents,
    netCents: row.net_cents,
    holder: "stripe",
    providerRef: row.provider_ref,
    paid: row.status === "succeeded",
    released: !!row.released_at,
    kind: row.kind || "full",
    urgentFeeCents: row.urgent_fee_cents || 0
  };
}
