import { audit } from "./db.js";
import { complianceBlock, contractorVerification } from "./documents.js";
import { centreOf } from "./area.js";
import { abnOk, newId } from "./ids.js";
import { moneySettings, releaseJobPayments, requestCapture } from "./payments.js";
import { closeReady } from "./payment-requests.js";
import { deliverNotice } from "./notify.js";
import { notifyBuildingManagers, notifyUser } from "./notify-helpers.js";
import { takeNumber } from "./job-papers.js";
import { challengeStageForReview } from "./challenge-evidence.js";
import { approvalFor, depositAllowed, depositCents, hasContact, invoiceDecision, nextChallengeStage, reviewEndsAt } from "./rules.js";
import { withTransaction } from "./db-safety.js";
import { clampJobInsuranceMillions, jobInsuranceRequirementMillions } from "./job-insurance.js";
import { minCoverMillions } from "./documents.js";
import { locationLabel } from "./building-locations.js";
import { assetForClient, equipmentPhotosForJob, resolveAssetForJob } from "./assets.js";
import { readObject } from "./storage.js";
import {
  contractorCommissionPercent,
  favouritesForOrganisation,
  notifyFavouriteContractors
} from "./contractor-relationships.js";
import { ownerAuthorityForQuote } from "./property-approvals.js";

// TODO(owner): the Strata administrator role is not defined, so it is not a role in this app.

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);
const NO_STRIKE = new Set(["The site was unsafe", "The manager changed the job or the access"]);
/** Legacy shared-board messages used an empty contractor_user_id; managers still see these. */
export const JOB_MESSAGE_BROADCAST = "";

export function registerJobRoutes(app, { db, config = {}, mail, sendError, requireUser, requireJson }) {
  app.patch("/api/me/work", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only a contractor sets trades and a work postcode.");
    const trades = Array.isArray(req.body?.trades) ? req.body.trades.map(String) : [];
    const postcode = String(req.body?.basePostcode || "");
    if (!trades.length) return sendError(res, 400, "Choose at least one trade.");
    if (!/^\d{4}$/.test(postcode)) return sendError(res, 400, "Add the postcode you work from.");
    await db.prepare("UPDATE users SET trades = ?, base_postcode = ?, gst_registered = ? WHERE id = ?").run(
      JSON.stringify(trades), postcode, req.body?.gst === false ? 0 : 1, req.user.id
    );
    res.json({ ok: true });
  });

  app.get("/api/jobs", requireUser, async (req, res) => {
    res.json(await workspace(db, req.user, config, String(req.query.q || "")));
  });

  app.get("/api/jobs/:id/equipment-photos", requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    res.json({ photos: await equipmentPhotosForJob(db, req.user, config, job) });
  });

  app.get("/api/jobs/:id/equipment-photos/:photoId", requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (!job.asset_id) return sendError(res, 404, "This job has no equipment.");
    if (req.user.role === "contractor" && job.contractor_user_id !== req.user.id) {
      return sendError(res, 403, "Only the booked contractor can open equipment photos on this job.");
    }
    const photo = await db.prepare("SELECT * FROM building_asset_photos WHERE id = ? AND asset_id = ?").get(req.params.photoId, job.asset_id);
    if (!photo) return sendError(res, 404, "That photo is not on this job.");
    const bytes = await readObject(config, "photo", photo.stored_name);
    if (!bytes) return sendError(res, 404, "That photo file is not stored.");
    res.setHeader("Content-Type", photo.content_type || "image/jpeg");
    res.send(bytes);
  });

  app.get("/api/jobs/:id", requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const pack = await workspace(db, req.user, config);
    res.json({
      job: pack.jobs.find(item => item.id === job.id),
      quotes: pack.quotes.filter(item => item.jobId === job.id)
    });
  });

  app.post("/api/jobs", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can post a job.");
    if (!req.user.consent || !abnOk(req.user.abn) || !req.user.business_name) {
      return sendError(res, 400, "Finish your profile before you send a request.");
    }
    const building = await db.prepare(`SELECT buildings.* FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`)
      .get(req.body?.buildingId, req.user.organisation_id, req.user.id);
    if (!building) return sendError(res, 404, "That building is not on your account.");
    const served = await db.prepare("SELECT postcode FROM service_postcodes WHERE postcode = ?").get(building.postcode);
    if (!served) return sendError(res, 400, "We do not cover this area yet.");
    const title = String(req.body?.title || "").trim();
    const area = String(req.body?.area || "").trim();
    if (title.length < 2 || area.length < 2) return sendError(res, 400, "Add a title and the place in the building.");
    const locationId = String(req.body?.locationId || "").trim();
    if (locationId) {
      const loc = await db.prepare("SELECT id FROM building_locations WHERE id = ? AND building_id = ? AND organisation_id = ? AND archived_at = ''").get(locationId, building.id, req.user.organisation_id);
      if (!loc) return sendError(res, 400, "That location is not on this building.");
    }
    let assetId = "";
    try {
      assetId = (await resolveAssetForJob(db, config, req.user, building, req.body)).assetId;
    } catch (err) {
      if (err.message === "ASSET_NOT_FOUND") return sendError(res, 400, "That asset is not on this building.");
      throw err;
    }
    const id = newId();
    const now = new Date().toISOString();
    const settings = await moneySettings(db, config);
    const platform = minCoverMillions(settings);
    const payload = {
      safety: req.body?.safety || [],
      photos: Number(req.body?.photoCount || 0),
      reference: String(req.body?.reference || ""),
      approver: String(req.body?.approver || req.user.name),
      date: String(req.body?.date || ""),
      phone: req.user.mobile || "",
      insurance: clampJobInsuranceMillions(platform, building, req.body?.insurance)
    };
    await db.prepare(`INSERT INTO jobs (id, organisation_id, building_id, created_by, title, area, trade_id, instructions, urgency, quote_deadline, owner_approval, payload, location_id, asset_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, req.user.organisation_id, building.id, req.user.id, title, area,
      String(req.body?.tradeId || "other"), String(req.body?.instructions || "").slice(0, 500),
      String(req.body?.urgency || "standard").toLowerCase(), String(req.body?.deadline || ""),
      req.body?.ownerApproval ? 1 : 0, JSON.stringify(payload), locationId, assetId, now
    );
    await addEvent(db, id, req.user.name, "Request posted.");
    if (req.body?.notifyFavourites) {
      const posted = await jobById(db, id);
      await notifyFavouriteContractors(db, mail, config, posted, req.user.organisation_id);
    }
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.posted", subjectType: "job", subjectId: id, detail: { buildingId: building.id, notifyFavourites: !!req.body?.notifyFavourites } });
    res.status(201).json({ job: await clientJob(db, await jobById(db, id), req.user) });
  });

  app.post("/api/jobs/:id/publish", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can post a request.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "draft") return sendError(res, 400, "Only a draft request can be posted this way.");
    await db.prepare("UPDATE jobs SET stage = 'open' WHERE id = ?").run(job.id);
    await addEvent(db, job.id, req.user.name, "Draft posted as a quote request. Contractors can now quote.");
    if (req.body?.notifyFavourites) {
      const posted = await jobById(db, job.id);
      await notifyFavouriteContractors(db, mail, config, posted, req.user.organisation_id);
    }
    res.json({ job: await clientJob(db, await jobById(db, job.id), req.user, [], new Map(), config) });
  });

  app.patch("/api/jobs/:id", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can edit a request.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "open" && job.stage !== "draft") return sendError(res, 400, "This request can no longer be edited.");
    const arrived = (await db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE job_id = ? AND status != 'withdrawn'").get(job.id)).n;
    if (arrived && job.stage === "open") return sendError(res, 400, "Quotes have been received, so this request can no longer be edited.");
    const title = req.body?.title == null ? job.title : String(req.body.title).trim();
    const area = req.body?.area == null ? job.area : String(req.body.area).trim();
    const instructions = req.body?.instructions == null ? job.instructions : String(req.body.instructions).slice(0, 500);
    const tradeId = req.body?.tradeId == null ? job.trade_id : String(req.body.tradeId);
    const urgency = req.body?.urgency == null ? job.urgency : String(req.body.urgency).toLowerCase();
    const deadline = req.body?.deadline == null ? job.quote_deadline : String(req.body.deadline);
    const locationId = req.body?.locationId == null ? job.location_id : String(req.body.locationId || "").trim();
    if (title.length < 2 || area.length < 2) return sendError(res, 400, "Add a title and the place in the building.");
    if (locationId) {
      const loc = await db.prepare("SELECT id FROM building_locations WHERE id = ? AND building_id = ? AND organisation_id = ? AND archived_at = ''").get(locationId, job.building_id, req.user.organisation_id);
      if (!loc) return sendError(res, 400, "That location is not on this building.");
    }
    let assetId = job.asset_id || "";
    if (req.body?.assetId != null || req.body?.assetName != null) {
      const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
      try {
        assetId = (await resolveAssetForJob(db, config, req.user, building, req.body)).assetId;
      } catch (err) {
        if (err.message === "ASSET_NOT_FOUND") return sendError(res, 400, "That asset is not on this building.");
        throw err;
      }
    }
    const payload = JSON.parse(job.payload || "{}");
    if (req.body?.date != null) payload.date = String(req.body.date);
    if (req.body?.insurance != null) {
      const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
      const platform = minCoverMillions(await moneySettings(db, config));
      payload.insurance = clampJobInsuranceMillions(platform, building, req.body.insurance);
    }
    await db.prepare(`UPDATE jobs SET title = ?, area = ?, trade_id = ?, instructions = ?, urgency = ?, quote_deadline = ?, payload = ?, location_id = ?, asset_id = ? WHERE id = ?`).run(
      title, area, tradeId, instructions, urgency, deadline || "", JSON.stringify(payload), locationId, assetId, job.id
    );
    await addEvent(db, job.id, req.user.name, "Request edited by the manager.");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.edited", subjectType: "job", subjectId: job.id, detail: {} });
    res.json({ job: await clientJob(db, await jobById(db, job.id), req.user) });
  });

  app.post("/api/jobs/:id/extend-deadline", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can extend the quote deadline.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.stage !== "open") return sendError(res, 400, "This job is not open for quotes.");
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
    const today = todayIn((await regionOf(db, building)).timeZone);
    const current = /^\d{4}-\d{2}-\d{2}$/.test(job.quote_deadline || "") ? job.quote_deadline : today;
    const base = current < today ? today : current;
    const next = addDays(base, 2);
    await db.prepare("UPDATE jobs SET quote_deadline = ? WHERE id = ?").run(next, job.id);
    await addEvent(db, job.id, req.user.name, "Quote deadline extended to " + next + ".");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.deadline_extended", subjectType: "job", subjectId: job.id, detail: { quoteDeadline: next } });
    res.json({ quoteDeadline: next });
  });

  app.post("/api/jobs/:id/quotes/:quoteId/decline", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can decline a quote.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.stage !== "open") return sendError(res, 400, "This job is not open.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ? AND status = 'open'").get(req.params.quoteId, job.id);
    if (!quote) return sendError(res, 404, "That quote is not open.");
    const reason = String(req.body?.reason || "").trim().slice(0, 120);
    const now = new Date().toISOString();
    await db.prepare("UPDATE quotes SET status = 'declined', decline_reason = ?, declined_at = ? WHERE id = ?").run(reason, now, quote.id);
    await addEvent(db, job.id, req.user.name, "Declined the quote" + (reason ? " (" + reason + ")." : "."));
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "quote.declined", subjectType: "quote", subjectId: quote.id, detail: { reason } });
    res.json({ status: "declined", reason });
  });

  app.post("/api/jobs/:id/quotes/:quoteId/undo-decline", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can restore a quote.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.stage !== "open") return sendError(res, 400, "This job is not open.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ? AND status = 'declined'").get(req.params.quoteId, job.id);
    if (!quote) return sendError(res, 404, "That quote is not declined.");
    await db.prepare("UPDATE quotes SET status = 'open', decline_reason = '', declined_at = '' WHERE id = ?").run(quote.id);
    await addEvent(db, job.id, req.user.name, "Restored the declined quote.");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "quote.decline_undone", subjectType: "quote", subjectId: quote.id, detail: {} });
    res.json({ status: "open" });
  });

  app.post("/api/jobs/:id/quotes/:quoteId/withdraw", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only the contractor who sent the offer can withdraw it.");
    const job = await jobById(db, req.params.id);
    if (!job || job.stage !== "open" || job.awarded_quote_id) return sendError(res, 400, "This offer can no longer be withdrawn.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ? AND status = 'open'").get(req.params.quoteId, job.id);
    if (!quote || quote.contractor_user_id !== req.user.id) return sendError(res, 404, "That offer is not yours.");
    await db.prepare("UPDATE quotes SET status = 'withdrawn' WHERE id = ?").run(quote.id);
    await addEvent(db, job.id, req.user.name, "Withdrew their offer.");
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "quote.withdrawn", subjectType: "quote", subjectId: quote.id, detail: {} });
    res.json({ status: "withdrawn" });
  });

  app.post("/api/jobs/:id/cancel", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "approved" && job.stage !== "paid") return sendError(res, 400, "This job can only be cancelled before the contractor arrives.");
    if (job.arrival_status === "arrived") return sendError(res, 400, "This job can no longer be cancelled here. The contractor has arrived.");
    if (!job.contractor_user_id) return sendError(res, 400, "This job has no booked contractor.");
    const held = await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND status NOT IN ('failed', 'canceled', 'cancelled')").get(job.id);
    if (held) return sendError(res, 409, "A payment is already recorded. The platform owner can refund it. This job cannot be cancelled from here.");
    const contractor = req.user.role === "contractor";
    if (contractor && job.contractor_user_id !== req.user.id) return sendError(res, 403, "Only the booked contractor can cancel their own job.");
    if (!contractor && !MANAGER.has(req.user.role)) return sendError(res, 403, "You cannot cancel this job.");
    const reason = String(req.body?.reason || "").trim().slice(0, 160);
    if (reason.length < 3) return sendError(res, 400, "Add the reason for cancelling.");
    const excused = NO_STRIKE.has(reason);
    let strikeId = "";
    if (contractor && !excused) {
      strikeId = newId();
      await db.prepare("INSERT INTO contractor_strikes (id, user_id, reason, actor_id, created_at, job_id, kind) VALUES (?, ?, ?, ?, ?, ?, 'cancel')").run(
        strikeId, req.user.id, reason, req.user.id, new Date().toISOString(), job.id
      );
    }
    await db.prepare("UPDATE quotes SET status = 'withdrawn' WHERE id = ?").run(job.awarded_quote_id);
    await db.prepare(`UPDATE jobs SET stage = 'open', approved_cents = NULL, awarded_quote_id = NULL, contractor_user_id = NULL, needs_prepay = 0, pay_after = 1, deposit_due_at = '', deposit_reminded_at = '' WHERE id = ?`).run(job.id);
    const note = contractor
      ? (excused ? "Cancelled before arrival. No strike: " + reason + "." : "Cancelled before arrival. A strike was recorded: " + reason + ".")
      : "The manager cancelled the job before arrival. No strike was recorded.";
    await addEvent(db, job.id, req.user.name, note);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.cancelled_before_arrival", subjectType: "job", subjectId: job.id, detail: { reason, strike: !!strikeId } });
    const strikes = (await db.prepare("SELECT COUNT(*) AS n FROM contractor_strikes WHERE user_id = ? AND kind = 'cancel'").get(job.contractor_user_id || req.user.id)).n;
    res.json({ stage: "open", strike: !!strikeId, strikeCount: strikes, excused });
  });

  app.post("/api/jobs/:id/quotes", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only a contractor can make an offer.");
    const job = await jobById(db, req.params.id);
    if (!job || job.stage !== "open") return sendError(res, 404, "That job is not open for offers.");
    const blocked = await complianceBlock(db, req.user.id, new Date().toISOString().slice(0, 10), config, {
      jobTradeId: job.trade_id,
      buildingId: job.building_id
    });
    if (blocked) return sendError(res, 403, blocked);
    const trades = JSON.parse(req.user.trades || "[]");
    if (!trades.includes(job.trade_id) && job.trade_id !== "other") return sendError(res, 403, "This job is outside your licence.");
    const price = Math.round(Number(req.body?.price) * 100);
    if (!price || price <= 0) return sendError(res, 400, "Add a total price.");
    const scope = Array.isArray(req.body?.scope) ? req.body.scope.map(item => String(item).trim()).filter(Boolean) : [];
    if (!scope.length) return sendError(res, 400, "Add what is included.");
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
    const depositType = String(req.body?.depositType || "none");
    if (!depositAllowed(depositType, building.dep_cap)) return sendError(res, 400, "That deposit is above what this building accepts.");
    const region = await regionOf(db, building);
    if (job.quote_deadline && job.quote_deadline < todayIn(region.timeZone)) return sendError(res, 400, "The quote deadline has passed.");
    const settings = await moneySettings(db, config);
    const commissionPercent = await contractorCommissionPercent(db, req.user.id, settings);
    const id = newId();
    await db.prepare(`INSERT INTO quotes (id, job_id, contractor_user_id, price_cents, deposit_type, deposit_cents, start_date, start_time, duration, scope, note, created_at, commission_percent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, job.id, req.user.id, price, depositType, depositCents(price, depositType),
      String(req.body?.date || ""), String(req.body?.time || "09:00"), String(req.body?.duration || "2h"),
      JSON.stringify(scope), String(req.body?.note || "").slice(0, 500), new Date().toISOString(), commissionPercent
    );
    await addEvent(db, job.id, req.user.name, "Offer sent for $" + (price / 100).toFixed(2) + ".");
    await notifyBuildingManagers(db, mail, config, job, "quote", "New quote: " + job.title,
      req.user.name + " quoted $" + (price / 100).toFixed(2) + " on \"" + job.title + "\".");
    res.status(201).json({ quoteId: id, commissionPercent, platformFeeShown: true });
  });

  app.post("/api/jobs/:id/approve", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only the building's manager can approve a quote.");
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That job is not on your account.");
    const quote = await db.prepare("SELECT * FROM quotes WHERE id = ? AND job_id = ? AND status = 'open'").get(String(req.body?.quoteId || ""), job.id);
    if (!quote) return sendError(res, 404, "That quote is not open.");
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
    const count = (await db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE job_id = ? AND status = 'open'").get(job.id)).n;
    const decision = approvalFor({
      world: building.world,
      role: req.user.role,
      urgency: job.urgency,
      priceCents: quote.price_cents,
      emLimitCents: 0,
      tiers: tiersOf(building),
      quoteCount: count,
      approvals: JSON.parse(job.approvals || "{}"),
      fewerReason: req.body?.fewerReason,
      ownerApproval: !!job.owner_approval,
      ownerDecision: req.body?.ownerDecision
    });
    if (!decision.ok) {
      const why = decision.notSet
        ? "Set all three budgets and the quotes needed for this building before you approve a quote."
        : (decision.missing[0] ? "Needs " + decision.missing[0] + "." : "More quotes are needed, or type the reason for using fewer.");
      return sendError(res, 400, why);
    }
    if (req.user.role === "property_manager") {
      if (!req.body?.confirmOwnerAuthority) {
        return sendError(res, 400, "Confirm the property owner’s recorded approval is enough authority before you commit money.");
      }
      const authority = await ownerAuthorityForQuote(db, building, job.id, quote.id, quote.price_cents);
      if (!authority.ok) {
        return sendError(res, 400, authority.needRecord
          ? "Record the owner’s approval in Maintenance reports, or set their standing limit from the management agreement."
          : "The approved amount or standing limit is not enough for this quote.");
      }
    }
    const prepay = quote.deposit_type !== "none";
    const settings = await moneySettings(db, config);
    const urgentJob = job.urgency === "urgent" || job.urgency === "after_hours" || job.urgency === "emergency";
    const depositHours = urgentJob ? settings.urgentDepositHours : settings.depositHours;
    const depositDue = prepay ? new Date(Date.now() + depositHours * 3600 * 1000).toISOString() : "";
  const workOrder = job.work_order || await takeNumber(db, "work-order", "WO-");
  const quoteNumber = quote.quote_number || await takeNumber(db, "quote", "Q-");
    const lockedFee = quote.commission_percent != null ? quote.commission_percent : await contractorCommissionPercent(db, quote.contractor_user_id, settings);
    await withTransaction(db, async () => {
      await db.prepare(`UPDATE jobs SET stage = 'approved', approved_cents = ?, awarded_quote_id = ?, contractor_user_id = ?, needs_prepay = ?, pay_after = ?, fewer_reason = ?, deposit_due_at = ?, deposit_reminded_at = '', work_order = ?, commission_percent = ? WHERE id = ?`).run(
        quote.price_cents, quote.id, quote.contractor_user_id, prepay ? 1 : 0, prepay ? 0 : 1,
        String(req.body?.fewerReason || ""), depositDue, workOrder, lockedFee, job.id
      );
      await db.prepare("UPDATE quotes SET status = 'awarded', quote_number = ? WHERE id = ?").run(quoteNumber, quote.id);
      await addEvent(db, job.id, req.user.name, (prepay ? "Quote approved. Payment before the start is still unpaid. " : "Quote approved. Nothing is paid before the work. ") + "Work order " + workOrder + ".");
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "job.approved", subjectType: "job", subjectId: job.id, detail: { prepay, quoteId: quote.id } });
    });
    const urgent = job.urgency === "urgent" || job.urgency === "after_hours";
    const payLine = prepay ? " Pay the deposit to confirm the booking." : " No deposit is required before work.";
    await notifyUser(db, mail, config, quote.contractor_user_id, "offer", "Quote approved: " + job.title,
      "Your quote on \"" + job.title + "\" was approved." + payLine);
    res.json({
      stage: "approved",
      paid: false,
      needsPrepay: prepay,
      urgent,
      urgentFeeCents: urgent ? settings.urgentFeeCents : 0,
      commissionPercent: lockedFee,
      shownBeforeApproval: true
    });
  });

  app.post("/api/jobs/:id/messages", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    const text = String(req.body?.text || "").trim();
    if (!text || text.length > 500) return sendError(res, 400, "Write a message of up to 500 characters.");
    const booked = !!job.awarded_quote_id;
    if (!booked && hasContact(text)) return sendError(res, 400, "Phone numbers and emails cannot be shared before the job is booked.");
    let contractorId;
    if (req.user.role === "contractor") {
      if (!booked) {
        const quoted = await db.prepare("SELECT 1 AS ok FROM quotes WHERE job_id = ? AND contractor_user_id = ? AND status != 'withdrawn'").get(job.id, req.user.id);
        if (!quoted) return sendError(res, 403, "Only contractors who have quoted can ask a question here.");
      }
      contractorId = req.user.id;
    } else {
      contractorId = String(req.body?.contractorId || "");
      if (!contractorId) return sendError(res, 400, "Choose the contractor this message is for.");
      const onJob = await db.prepare("SELECT 1 AS ok FROM quotes WHERE job_id = ? AND contractor_user_id = ? AND status != 'withdrawn'").get(job.id, contractorId)
        || job.contractor_user_id === contractorId;
      if (!onJob) return sendError(res, 400, "That contractor is not on this job.");
    }
    const id = newId();
    const now = new Date().toISOString();
    await db.prepare(`INSERT INTO job_messages (id, job_id, contractor_user_id, author_user_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, job.id, contractorId, req.user.id, text, now);
    await addEvent(db, job.id, req.user.name, "Message sent.");
    let recipients;
    if (req.user.role === "contractor") {
      recipients = await db.prepare(`SELECT DISTINCT users.id, users.email FROM users
        JOIN building_assignments ON building_assignments.user_id = users.id
        WHERE building_assignments.building_id = ? AND users.id != ?`).all(job.building_id, req.user.id);
    } else {
      recipients = [await db.prepare("SELECT id, email FROM users WHERE id = ?").get(contractorId)].filter(Boolean);
    }
    for (const person of recipients) {
      if (!person || person.id === req.user.id) continue;
      await deliverNotice(db, mail, config, {
        userId: person.id,
        email: person.email,
        event: "msg",
        subject: "New message on " + job.title,
        text: req.user.name + " wrote on \"" + job.title + "\": " + text
      });
    }
    res.status(201).json({ id });
  });

  app.post("/api/jobs/:id/invoice", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job) return sendError(res, 404, "That job is not on your account.");
    if (req.user.role !== "contractor" || job.contractor_user_id !== req.user.id) return sendError(res, 403, "Only the booked contractor can send the invoice.");
    const invoiceCents = Math.round(Number(req.body?.amount) * 100);
    const decision = invoiceDecision({ invoiceCents, approvedCents: job.approved_cents || 0, paidCents: 0 });
    await addEvent(db, job.id, req.user.name, decision.hold ? "Invoice held. Nothing was requested from the payer." : "Invoice received. Payment is not marked paid until Stripe confirms it.");
    res.json({ ...decision, paid: false });
  });

  app.post("/api/jobs/:id/accept", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That job is not on your account.");
    if (job.stage !== "review0" && job.stage !== "review1") return sendError(res, 400, "The work is not in review.");
    const waiting = await db.prepare("SELECT * FROM payments WHERE job_id = ? AND status IN ('requires_payment', 'requires_capture')").all(job.id);
    for (const payment of waiting) await requestCapture(db, config, payment);
    await db.prepare("UPDATE jobs SET stage = 'accepted' WHERE id = ?").run(job.id);
    await addEvent(db, job.id, req.user.name, "The manager accepted the work. The final invoice follows. The money is not released by this button.");
    res.json({ stage: "accepted", paid: false });
  });

  app.post("/api/jobs/:id/challenge", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.organisation_id !== req.user.organisation_id) return sendError(res, 404, "That job is not on your account.");
    const allowed = nextChallengeStage(job);
    if (allowed.error) return sendError(res, 400, allowed.error);
    if (!Array.isArray(req.body?.items) || !req.body.items.length) return sendError(res, 400, "Choose at least one item to challenge.");
    const items = req.body.items.map(item => String(item).slice(0, 200)).slice(0, 20);
    const note = String(req.body?.note || "").slice(0, 500);
    const photoStage = challengeStageForReview(job.stage);
    const photos = await db.prepare("SELECT id FROM job_evidence WHERE job_id = ? AND stage = ? AND kind = 'photo'").all(job.id, photoStage);
    if (!photos.length) return sendError(res, 400, "Add at least one photo showing what is wrong before you challenge. The review window is 72 hours.");
    const rounds = JSON.parse(job.challenges || "[]");
    rounds.push({ items, note, at: new Date().toISOString(), photoIds: photos.map(row => row.id) });
    const next = allowed.stage;
    await db.prepare("UPDATE jobs SET stage = ?, challenges = ? WHERE id = ?").run(next, JSON.stringify(rounds), job.id);
    await addEvent(db, job.id, req.user.name, "Manager challenged: " + items.join(", ") + ".");
    await notifyUser(db, mail, config, job.contractor_user_id, "review", "Fix requested: " + job.title,
      req.user.name + " asked for a fix on \"" + job.title + "\": " + items.join(", ") + ".");
    res.json({ stage: next, round: rounds.length });
  });

  app.post("/api/jobs/:id/submit-work", requireJson, requireUser, async (req, res) => {
    const job = await visibleJob(db, req.user, req.params.id);
    if (!job || job.contractor_user_id !== req.user.id) return sendError(res, 403, "Only the booked contractor can hand in the work.");
    if (!["onsite", "fix1", "fix2"].includes(job.stage)) return sendError(res, 400, "The work is not ready to hand in.");
    const missing = await evidenceGap(db, job);
    if (missing) return sendError(res, 400, missing);
    if (job.stage === "fix2") {
      const held = await releaseJobPayments(db, config, job);
      await db.prepare("UPDATE jobs SET stage = 'released' WHERE id = ?").run(job.id);
      await addEvent(db, job.id, req.user.name,
        "The final fix was submitted. Payment was released. The platform does not judge disputes—take any further concern up with the contractor outside the app.");
      return res.json({ stage: "released", paid: held.length > 0, released: held.length });
    }
    const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
    const region = await regionOf(db, building);
    const holidays = (await db.prepare("SELECT day FROM public_holidays WHERE region_id = ?").all(region.id)).map(row => row.day);
    const end = reviewEndsAt(Date.now(), holidays, region.timeZone);
    const stage = job.stage === "fix1" ? "review1" : "review0";
    await db.prepare("UPDATE jobs SET stage = ?, review_ends_at = ? WHERE id = ?").run(stage, end.at, job.id);
    await addEvent(db, job.id, req.user.name, "Work submitted. The review stays open until " + end.at + (end.extended ? " because the 72 hours land on a weekend or public holiday." : "."));
    const reviewJob = await jobById(db, job.id);
    await notifyBuildingManagers(db, mail, config, reviewJob, "review", "Review window open: " + job.title,
      req.user.name + " submitted work on \"" + job.title + "\". Accept or challenge before " + end.at + ".");
    res.json({ stage, reviewEndsAt: end.at, extended: end.extended });
  });
}

function safetyAnswers(raw) {
  let list = [];
  try { list = JSON.parse(raw || "[]"); } catch { list = []; }
  if (!Array.isArray(list)) list = [];
  const answers = list.slice(0, 5);
  while (answers.length < 5) answers.push(null);
  return answers;
}

async function evidenceBundle(db, jobId) {
  const bundle = { before: [], after: [], fix1: [], fix2: [], challenge1: [], challenge2: [] };
  const rows = await db.prepare("SELECT * FROM job_evidence WHERE job_id = ? ORDER BY created_at").all(jobId);
  for (const row of rows) {
    if (!bundle[row.stage]) continue;
    bundle[row.stage].push({
      id: row.id,
      kind: row.kind,
      at: Date.parse(row.created_at) || Date.now(),
      distanceM: row.distance_m,
      seconds: row.kind === "video" ? 1 : 0
    });
  }
  return bundle;
}

async function evidenceGap(db, job) {
  const count = async (stage) => {
    const rows = await db.prepare("SELECT kind FROM job_evidence WHERE job_id = ? AND stage = ?").all(job.id, stage);
    return { photos: rows.filter(row => row.kind === "photo").length, video: rows.some(row => row.kind === "video") };
  };
  if (job.stage === "onsite") {
    const before = await count("before");
    const after = await count("after");
    if (before.photos < 3 || after.photos < 3 || !after.video) return "Add the before photos, the after photos, and an after video.";
  } else {
    const fix = await count(job.stage);
    if (fix.photos < 2 || !fix.video) return "Add the fix photos and a video.";
  }
  return "";
}

async function jobById(db, id) {
  return await db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
}

async function visibleJob(db, user, id) {
  const job = await jobById(db, id);
  if (!job) return null;
  if (MANAGER.has(user.role)) {
    const assigned = await db.prepare("SELECT 1 AS ok FROM building_assignments WHERE user_id = ? AND building_id = ?").get(user.id, job.building_id);
    if (job.organisation_id === user.organisation_id && assigned) return job;
    return null;
  }
  if (user.role === "contractor") {
    if (job.stage === "draft") return null;
    if (job.contractor_user_id === user.id) return job;
    if (job.stage === "open") return job;
  }
  return null;
}

function tiersOf(building) {
  return [
    { limitCents: building.tier1_cents, quotes: building.tier1_quotes },
    { limitCents: building.tier2_cents, quotes: building.tier2_quotes },
    { limitCents: building.tier3_cents, quotes: building.tier3_quotes }
  ];
}

async function addEvent(db, jobId, actor, body) {
  await db.prepare("INSERT INTO job_events (job_id, at, actor_name, body) VALUES (?, ?, ?, ?)").run(jobId, new Date().toISOString(), actor, body);
}

async function contractorPeerNames(db, jobId, viewerId) {
  const rows = await db.prepare(`SELECT DISTINCT users.name FROM quotes
    JOIN users ON users.id = quotes.contractor_user_id
    WHERE quotes.job_id = ? AND quotes.status != 'withdrawn' AND quotes.contractor_user_id != ?`).all(jobId, viewerId);
  return new Set(rows.map(row => row.name));
}

async function timelineForJob(db, job, user) {
  const rows = await db.prepare("SELECT at, actor_name, body FROM job_events WHERE job_id = ? ORDER BY id").all(job.id);
  if (user.role !== "contractor") {
    return rows.map(event => ({ t: event.at, who: event.actor_name, text: event.body, x: event.body }));
  }
  const peers = await contractorPeerNames(db, job.id, user.id);
  return rows.filter(event => {
    if (event.actor_name === user.name) return true;
    if (peers.has(event.actor_name)) return false;
    if (/Offer sent for \$/.test(event.body) && event.actor_name !== user.name) return false;
    return true;
  }).map(event => ({ t: event.at, who: event.actor_name, text: event.body, x: event.body }));
}

function todayIn(timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

function addDays(iso, days) {
  const [year, month, day] = iso.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function fundsStatus(db, job) {
  if (!job.needs_prepay || (job.stage !== "approved" && job.stage !== "paid")) return "";
  const confirmed = await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND funds_confirmed_at != ''").get(job.id);
  return confirmed ? "Funds secured by Stripe – OK to start" : "Waiting for deposit – do not start work";
}

async function regionOf(db, building) {
  const region = await db.prepare("SELECT * FROM regions WHERE id = ?").get(building?.region_id || "AU-VIC");
  return { id: region?.id || "AU-VIC", timeZone: region?.time_zone || "Australia/Melbourne" };
}

async function workspace(db, user, config = {}, query = "") {
  let jobs;
  if (user.role === "contractor") {
    jobs = await db.prepare("SELECT * FROM jobs WHERE stage = 'open' OR contractor_user_id = ?").all(user.id);
  } else if (MANAGER.has(user.role)) {
    jobs = await db.prepare(`SELECT jobs.* FROM jobs
      JOIN building_assignments ON building_assignments.building_id = jobs.building_id
      WHERE jobs.organisation_id = ? AND building_assignments.user_id = ?`).all(user.organisation_id, user.id);
    const needle = String(query || "").trim().toLowerCase();
    if (needle) {
      const matched = [];
      for (const job of jobs) {
        const building = await db.prepare("SELECT name, suburb FROM buildings WHERE id = ?").get(job.building_id);
        const hay = [job.title, job.area, job.instructions, job.trade_id, job.stage, building && building.name, building && building.suburb].join(" ").toLowerCase();
        if (hay.includes(needle)) matched.push(job);
      }
      jobs = matched;
    }
  } else jobs = [];
  const quotes = [];
  const contractors = new Map();
  const clientJobs = [];
  const favourites = MANAGER.has(user.role) ? await favouritesForOrganisation(db, user.organisation_id) : {};
  for (const job of jobs) clientJobs.push(await clientJob(db, job, user, quotes, contractors, config, favourites));
  const people = [...contractors.values()];
  for (const [contractorId, fav] of Object.entries(favourites)) {
    if (contractors.has(contractorId)) {
      const entry = contractors.get(contractorId);
      entry.favourite = true;
      entry.favouriteNote = fav.note || "";
    }
  }
  return {
    jobs: clientJobs,
    quotes,
    contractors: user.role === "contractor" ? people.filter(person => person.id === user.id) : people,
    contractorFavourites: favourites
  };
}

async function clientJob(db, job, user, quotes = [], contractors = new Map(), config = {}, favourites = {}) {
  const building = await db.prepare("SELECT * FROM buildings WHERE id = ?").get(job.building_id);
  const booked = job.contractor_user_id && (user.role !== "contractor" || job.contractor_user_id === user.id);
  const showAddress = user.role !== "contractor" || (job.contractor_user_id === user.id && job.stage !== "open");
  const approximate = user.role === "contractor" && !showAddress;
  const areaCentre = approximate ? centreOf(building.postcode || "") : null;
  const payload = JSON.parse(job.payload || "{}");
  const rows = (await db.prepare("SELECT * FROM quotes WHERE job_id = ? AND status != 'withdrawn'").all(job.id))
    .filter(quote => user.role !== "contractor" || quote.contractor_user_id === user.id);
  for (const quote of rows) {
    const person = await db.prepare("SELECT * FROM users WHERE id = ?").get(quote.contractor_user_id);
    if (!contractors.has(person.id)) {
      const home = centreOf(person.base_postcode || "");
      const status = await contractorVerification(db, person.id, config);
      const managerView = ["building_manager", "oc_manager", "property_manager"].includes(user.role);
      const entry = {
        id: person.id,
        name: person.name,
        verified: status.verified,
        badge: managerView ? (status.verified ? "Verified" : "") : status.badge,
        description: person.business_name,
        years: 0,
        consentPublic: true,
        sample: false
      };
      if (!managerView) {
        Object.assign(entry, {
          trades: JSON.parse(person.trades || "[]"),
          gst: !!person.gst_registered,
          abn: person.abn,
          licence: status.licenceLabel,
          licenceUntil: status.licenceExpiry || "",
          insuranceUntil: status.insuranceExpiry || "",
          cover: status.coverMillions || 0,
          postcode: person.base_postcode || "",
          lat: home ? home.lat : null,
          lng: home ? home.lng : null
        });
      } else {
        entry.trades = JSON.parse(person.trades || "[]");
      }
      const fav = favourites[person.id];
      if (fav) {
        entry.favourite = true;
        entry.favouriteNote = fav.note || "";
      }
      contractors.set(person.id, entry);
    }
    quotes.push({
      id: quote.id,
      jobId: job.id,
      contractorId: person.id,
      price: quote.price_cents / 100,
      date: quote.start_date,
      time: quote.start_time,
      duration: quote.duration,
      scope: JSON.parse(quote.scope || "[]"),
      note: quote.note,
      at: Date.parse(quote.created_at),
      committeeApproved: false,
      depositType: quote.deposit_type,
      status: quote.status || "open",
      declineReason: quote.decline_reason || "",
      number: quote.quote_number || "",
      commissionPercent: quote.commission_percent != null ? quote.commission_percent : null
    });
  }
  return {
    id: job.id,
    owned: user.role !== "contractor",
    sample: false,
    buildingId: showAddress ? building.id : null,
    area: job.area,
    title: job.title,
    tradeId: job.trade_id,
    instructions: job.instructions,
    photos: [],
    video: null,
    safety: payload.safety || ["no", "no", "no", "no", "no", "no", "no"],
    urgency: job.urgency,
    date: payload.date || "",
    insuranceMillions: await jobInsuranceRequirementMillions(db, config, job, building),
    quoteDeadline: job.quote_deadline || "",
    workOrder: job.work_order || "",
    budgetCodeId: job.budget_code_id || "",
    locationId: showAddress ? (job.location_id || "") : "",
    locationName: showAddress ? await locationLabel(db, job.location_id) : "",
    assetId: job.asset_id || "",
    asset: await assetForClient(db, user, config, job),
    equipmentPhotos: await equipmentPhotosForJob(db, user, config, job),
    variations: (await db.prepare("SELECT * FROM job_variations WHERE job_id = ? ORDER BY created_at").all(job.id)).map(row => ({
      id: row.id, number: row.number, amount: row.amount_cents / 100, reason: row.reason, status: row.status, declineReason: row.decline_reason
    })),
    invoice: (async () => {
      const row = await db.prepare("SELECT * FROM job_invoices WHERE job_id = ? ORDER BY created_at DESC LIMIT 1").get(job.id);
      return row ? { id: row.id, number: row.number, amount: row.amount_cents / 100, status: row.status, reason: row.return_reason, fileName: row.original_name } : null;
    })(),
    paymentRequests: (await db.prepare("SELECT * FROM payment_requests WHERE job_id = ? ORDER BY created_at").all(job.id)).map(row => ({
      id: row.id, number: row.number, kind: row.kind, amount: row.amount_cents / 100, amountCents: row.amount_cents,
      dueOn: row.due_on, status: row.status, failureReason: row.failure_reason || ""
    })),
    messages: (await db.prepare(`SELECT job_messages.id, job_messages.body, job_messages.created_at, job_messages.contractor_user_id, users.name AS author
      FROM job_messages JOIN users ON users.id = job_messages.author_user_id
      WHERE job_messages.job_id = ? ORDER BY job_messages.created_at`).all(job.id))
      .filter(row => {
        if (user.role !== "contractor") return true;
        return row.contractor_user_id === user.id;
      })
      .map(row => ({ id: row.id, contractorId: row.contractor_user_id, author: row.author, text: row.body, at: row.created_at })),
    messagesShared: false,
    closeState: job.closed_at ? "closed" : (await closeReady(db, job)).ok ? "ready" : "",
    closedAt: job.closed_at || "",
    stage: job.stage,
    complianceReview: !!job.compliance_review,
    reviewEndsAt: job.review_ends_at || "",
    depositDueAt: job.deposit_due_at || "",
    postedAt: Date.parse(job.created_at) || Date.now(),
    access: showAddress ? building.access_note : "",
    phone: showAddress ? (payload.phone || "") : "",
    awardedQuoteId: job.awarded_quote_id,
    awardedTo: showAddress ? job.contractor_user_id : null,
    payAfter: !!job.pay_after,
    needsPrepay: !!job.needs_prepay,
    fundsStatus: await fundsStatus(db, job),
    approved: (job.approved_cents || 0) / 100,
    timeline: await timelineForJob(db, job, user),
    evidence: await evidenceBundle(db, job.id),
    challenges: JSON.parse(job.challenges || "[]"),
    arrival: job.arrival_status || null,
    eta: job.arrival_eta || null,
    arrivalAt: job.arrival_at ? Date.parse(job.arrival_at) : null,
    arrivalDistance: job.arrival_distance_m,
    arrivalConfirmed: job.arrival_confirmed === 1,
    arrivalReleaseDueAt: job.arrival_release_due_at || "",
    arrivalDisputed: !!job.arrival_dispute_at,
    arrivalDisputeReason: job.arrival_dispute_reason || "",
    depositArrivalReleased: !!(await db.prepare("SELECT 1 AS ok FROM payments WHERE job_id = ? AND release_on = 'arrival' AND status = 'succeeded' AND released_at != ''").get(job.id)),
    safetyOnSite: safetyAnswers(job.safety_answers),
    stoppedUnsafe: job.stopped_unsafe === 1,
    place: {
      buildingName: showAddress ? building.name : building.suburb,
      streetNumber: showAddress ? building.street_number : "",
      street: showAddress ? building.street : "",
      suburb: building.suburb,
      lat: showAddress ? building.lat : (areaCentre ? areaCentre.lat : null),
      lng: showAddress ? building.lng : (areaCentre ? areaCentre.lng : null),
      oc: showAddress ? building.oc_plan : "",
      access: showAddress ? building.access_note : "",
      open: building.open_time,
      close: building.close_time,
      weekends: !!building.weekends,
      captureM: building.capture_m,
      limit: building.tier1_cents / 100
    }
  };
}
