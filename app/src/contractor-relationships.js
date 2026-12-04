import { audit } from "./db.js";
import { contractorVerification } from "./documents.js";
import { abnOk, emailOk, hashToken, mobileOk, newId, newToken, normalEmail } from "./ids.js";
import { moneySettings } from "./payments.js";
import { notifyUser } from "./notify-helpers.js";
import { APP_NAME } from "./branding.js";

const MANAGER = new Set(["building_manager", "oc_manager", "property_manager"]);

export async function contractorCommissionPercent(db, contractorUserId, settings) {
  if (!contractorUserId) return settings.commissionPercent;
  const row = await db.prepare("SELECT 1 AS ok FROM contractor_invite_origins WHERE contractor_user_id = ?").get(contractorUserId);
  return row ? settings.invitedCommissionPercent : settings.commissionPercent;
}

export async function favouritesForOrganisation(db, organisationId) {
  const rows = await db.prepare(
    "SELECT contractor_user_id, note, created_at FROM organisation_contractor_favourites WHERE organisation_id = ?"
  ).all(organisationId);
  const map = {};
  for (const row of rows) {
    map[row.contractor_user_id] = { favourite: true, note: row.note || "", at: row.created_at };
  }
  return map;
}

async function publicContractorCard(db, config, person, managerView = false) {
  const status = await contractorVerification(db, person.id, config);
  const entry = {
    id: person.id,
    name: person.name,
    verified: status.verified,
    badge: managerView ? (status.verified ? "Verified" : "") : status.badge,
    description: person.business_name || "",
    years: 0,
    consentPublic: true,
    sample: false,
    trades: JSON.parse(person.trades || "[]")
  };
  if (!managerView) {
    Object.assign(entry, {
      gst: !!person.gst_registered,
      abn: person.abn,
      licence: status.licenceLabel,
      licenceUntil: status.licenceExpiry || "",
      insuranceUntil: status.insuranceExpiry || "",
      cover: status.coverMillions || 0,
      postcode: person.base_postcode || ""
    });
  }
  return entry;
}

async function sendInviteEmail(mail, config, { to, name, link, invitedBy, buildingName }) {
  const subject = `${APP_NAME}: you are invited to quote on work`;
  const text = [
    `Hello${name ? " " + name : ""},`,
    "",
    `${invitedBy} invited you to join ${APP_NAME} as a contractor.`,
    buildingName ? `They work with ${buildingName}.` : "",
    "",
    "Open this link to register or sign in and complete verification:",
    link,
    "",
    "The same platform fee rules apply as for every contractor."
  ].filter(Boolean).join("\n");
  return mail.send({ to, subject, text });
}

export function registerContractorRelationshipRoutes(app, ctx) {
  const { db, config, mail, sendError, requireUser, requireJson } = ctx;

  app.get("/api/me/contractor-favourites", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can view favourites.");
    res.json({ favourites: await favouritesForOrganisation(db, req.user.organisation_id) });
  });

  app.put("/api/me/contractor-favourites/:contractorUserId", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can change favourites.");
    const contractorUserId = String(req.params.contractorUserId || "");
    const contractor = await db.prepare("SELECT id, role FROM users WHERE id = ?").get(contractorUserId);
    if (!contractor || contractor.role !== "contractor") return sendError(res, 404, "That contractor was not found.");
    const favourite = !!req.body?.favourite;
    const note = String(req.body?.note ?? "").trim().slice(0, 500);
    const existing = await db.prepare(
      "SELECT contractor_user_id FROM organisation_contractor_favourites WHERE organisation_id = ? AND contractor_user_id = ?"
    ).get(req.user.organisation_id, contractorUserId);
    if (favourite) {
      if (!existing) {
        await db.prepare(
          `INSERT INTO organisation_contractor_favourites (organisation_id, contractor_user_id, note, created_by, created_at)
           VALUES (?, ?, ?, ?, ?)`
        ).run(req.user.organisation_id, contractorUserId, note, req.user.id, new Date().toISOString());
      } else {
        await db.prepare(
          "UPDATE organisation_contractor_favourites SET note = ?, created_by = ? WHERE organisation_id = ? AND contractor_user_id = ?"
        ).run(note, req.user.id, req.user.organisation_id, contractorUserId);
      }
    } else if (existing) {
      await db.prepare(
        "DELETE FROM organisation_contractor_favourites WHERE organisation_id = ? AND contractor_user_id = ?"
      ).run(req.user.organisation_id, contractorUserId);
    }
    await audit(db, {
      actorId: req.user.id,
      organisationId: req.user.organisation_id,
      action: favourite ? "contractor.favourited" : "contractor.unfavourited",
      subjectType: "user",
      subjectId: contractorUserId,
      detail: { note: favourite ? note : "" }
    });
    res.json({ ok: true, favourite, note });
  });

  app.get("/api/me/contractor-directory", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can browse contractors.");
    const trade = String(req.query.trade || "all");
    const query = String(req.query.q || "").trim().toLowerCase();
    const served = await db.prepare("SELECT postcode FROM service_postcodes").all();
    const postcodes = new Set(served.map(row => row.postcode));
    const users = await db.prepare(
      "SELECT * FROM users WHERE role = 'contractor' AND email_verified_at IS NOT NULL ORDER BY name LIMIT 200"
    ).all();
    const favourites = await favouritesForOrganisation(db, req.user.organisation_id);
    const cards = [];
    for (const person of users) {
      if (person.base_postcode && !postcodes.has(person.base_postcode)) continue;
      const trades = JSON.parse(person.trades || "[]");
      if (trade !== "all" && !trades.includes(trade) && trade !== "other") continue;
      const card = await publicContractorCard(db, config, person, true);
      const hay = [card.name, card.description, trades.join(" ")].join(" ").toLowerCase();
      if (query && !hay.includes(query)) continue;
      const fav = favourites[person.id];
      if (fav) {
        card.favourite = true;
        card.favouriteNote = fav.note;
      }
      cards.push(card);
      if (cards.length >= 60) break;
    }
    res.json({ contractors: cards });
  });

  app.get("/api/me/contractor-invitations", requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can view invitations.");
    const rows = await db.prepare(
      `SELECT ci.id, ci.email, ci.invitee_name, ci.trade_id, ci.mobile, ci.status, ci.created_at, ci.accepted_at,
              ci.building_id, buildings.name AS building_name, users.name AS invited_by_name
       FROM contractor_invitations ci
       LEFT JOIN buildings ON buildings.id = ci.building_id
       JOIN users ON users.id = ci.invited_by_user_id
       WHERE ci.organisation_id = ?
       ORDER BY ci.created_at DESC LIMIT 100`
    ).all(req.user.organisation_id);
    res.json({ invitations: rows });
  });

  app.post("/api/me/contractor-invitations", requireJson, requireUser, async (req, res) => {
    if (!MANAGER.has(req.user.role)) return sendError(res, 403, "Only a manager can invite a contractor.");
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const invitesToday = (await db.prepare(
      "SELECT COUNT(*) AS n FROM contractor_invitations WHERE organisation_id = ? AND created_at > ?"
    ).get(req.user.organisation_id, since)).n;
    if (invitesToday >= 15) return sendError(res, 429, "Too many invitations today. Try again tomorrow.");
    const email = normalEmail(req.body?.email);
    const name = String(req.body?.name || "").trim();
    const tradeId = String(req.body?.tradeId || "other");
    const mobile = String(req.body?.mobile || "").trim();
    const buildingId = String(req.body?.buildingId || "").trim();
    if (!emailOk(email)) return sendError(res, 400, "Add a valid email address.");
    if (name.length < 2) return sendError(res, 400, "Add the contractor's name.");
    if (mobile && !mobileOk(mobile)) return sendError(res, 400, "The mobile number is not valid.");
    const building = buildingId
      ? await db.prepare(
          `SELECT buildings.* FROM buildings
           JOIN building_assignments ON building_assignments.building_id = buildings.id
           WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`
        ).get(buildingId, req.user.organisation_id, req.user.id)
      : null;
    if (buildingId && !building) return sendError(res, 400, "That building is not on your account.");
    const pending = await db.prepare(
      `SELECT id FROM contractor_invitations WHERE organisation_id = ? AND lower(email) = lower(?) AND status = 'pending'`
    ).get(req.user.organisation_id, email);
    if (pending) return sendError(res, 400, "An invitation is already waiting for that email.");
    const existing = await db.prepare("SELECT id, role FROM users WHERE lower(email) = lower(?)").get(email);
    if (existing) {
      if (existing.role !== "contractor") return sendError(res, 400, "That email already belongs to a manager account.");
      const linked = await db.prepare("SELECT 1 AS ok FROM contractor_invite_origins WHERE contractor_user_id = ? AND organisation_id = ?")
        .get(existing.id, req.user.organisation_id);
      if (linked) return sendError(res, 400, "That contractor is already linked to your organisation.");
    }
    const id = newId();
    const token = newToken();
    const tokenHash = hashToken(token);
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString();
    await db.prepare(
      `INSERT INTO contractor_invitations (id, organisation_id, building_id, invited_by_user_id, email, invitee_name, trade_id, mobile,
       token_hash, status, contractor_user_id, created_at, accepted_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', ?)`
    ).run(
      id, req.user.organisation_id, building ? building.id : "", req.user.id, email, name, tradeId, mobile,
      tokenHash, existing?.id || "", now, expires
    );
    const link = `${config.publicBaseUrl}/?invite=${encodeURIComponent(token)}`;
    const delivery = await sendInviteEmail(mail, config, {
      to: email,
      name,
      link,
      invitedBy: req.user.name,
      buildingName: building?.name || ""
    });
    await audit(db, {
      actorId: req.user.id,
      organisationId: req.user.organisation_id,
      action: "contractor.invited",
      subjectType: "contractor_invitation",
      subjectId: id,
      detail: { email, tradeId, buildingId: building?.id || "", resent: false }
    });
    res.status(201).json({
      invitationId: id,
      emailSent: delivery.sent,
      devLink: !delivery.sent && (config.devMailbox || config.demoMode) ? link : ""
    });
  });

  app.get("/api/contractor-invitations/preview", async (req, res) => {
    const token = String(req.query.token || "");
    const row = await db.prepare(
      `SELECT ci.invitee_name, ci.email, ci.trade_id, ci.status, ci.expires_at, ci.organisation_id,
              organisations.name AS organisation_name
       FROM contractor_invitations ci
       JOIN organisations ON organisations.id = ci.organisation_id
       WHERE ci.token_hash = ?`
    ).get(hashToken(token));
    if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) {
      return sendError(res, 404, "That invitation is not valid.");
    }
    res.json({
      name: row.invitee_name,
      email: row.email,
      tradeId: row.trade_id,
      organisationName: row.organisation_name
    });
  });

  app.post("/api/contractor-invitations/accept", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "contractor") return sendError(res, 403, "Only a contractor can accept an invitation.");
    const token = String(req.body?.token || "");
    const row = await db.prepare("SELECT * FROM contractor_invitations WHERE token_hash = ?").get(hashToken(token));
    if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) {
      return sendError(res, 404, "That invitation is not valid.");
    }
    if (normalEmail(row.email) !== normalEmail(req.user.email)) {
      return sendError(res, 403, "Sign in with the email that received the invitation.");
    }
    await acceptInvitation(db, row, req.user.id);
    await audit(db, {
      actorId: req.user.id,
      organisationId: req.user.organisation_id,
      action: "contractor.invite_accepted",
      subjectType: "contractor_invitation",
      subjectId: row.id,
      detail: { invitedOrganisationId: row.organisation_id }
    });
    res.json({ ok: true });
  });
}

export async function acceptInvitation(db, invitation, contractorUserId) {
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE contractor_invitations SET status = 'accepted', contractor_user_id = ?, accepted_at = ? WHERE id = ?"
  ).run(contractorUserId, now, invitation.id);
  const existing = await db.prepare("SELECT contractor_user_id FROM contractor_invite_origins WHERE contractor_user_id = ?").get(contractorUserId);
  if (!existing) {
    await db.prepare(
      `INSERT INTO contractor_invite_origins (contractor_user_id, invitation_id, organisation_id, building_id, invited_by_user_id, invited_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(contractorUserId, invitation.id, invitation.organisation_id, invitation.building_id || "", invitation.invited_by_user_id, now);
  }
}

export async function completeInvitationAfterRegister(db, inviteToken, contractorUserId, email) {
  if (!inviteToken) return;
  const row = await db.prepare("SELECT * FROM contractor_invitations WHERE token_hash = ?").get(hashToken(inviteToken));
  if (!row || row.status !== "pending" || row.expires_at < new Date().toISOString()) return;
  if (normalEmail(row.email) !== normalEmail(email)) return;
  await acceptInvitation(db, row, contractorUserId);
}

export async function notifyFavouriteContractors(db, mail, config, job, organisationId) {
  const tradeId = job.trade_id;
  const rows = await db.prepare(
    `SELECT f.contractor_user_id, users.email, users.name, users.trades
     FROM organisation_contractor_favourites f
     JOIN users ON users.id = f.contractor_user_id
     WHERE f.organisation_id = ?`
  ).all(organisationId);
  for (const row of rows) {
    const trades = JSON.parse(row.trades || "[]");
    if (tradeId !== "other" && !trades.includes(tradeId)) continue;
    await notifyUser(db, mail, config, row.contractor_user_id, "job", "A quote request for your trade",
      `A manager asked their favourites to quote on "${job.title}". Open ${APP_NAME} to view the job.`);
  }
}