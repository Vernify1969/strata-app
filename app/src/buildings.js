import { audit } from "./db.js";
import { centreOf } from "./area.js";
import { moneySettings } from "./payments.js";
import { locateAddress, locatePostcode } from "./geo.js";
import { emailOk, newId } from "./ids.js";

const MANAGER_WORLDS = { common: "common", private: "private" };
const MAINTENANCE_BUDGET_ROLES = new Set(["building_manager", "oc_manager"]);

export function registerBuildingRoutes(app, { db, config = {}, sendError, requireUser, requireJson }) {
  app.get("/api/area", requireUser, async (_req, res) => {
    const postcodes = (await db.prepare("SELECT postcode FROM service_postcodes ORDER BY postcode").all()).map(row => row.postcode);
    res.json({
      postcodes,
      note: "Coverage is this list of postcodes. The kilometre figure is only a rough distance from a postcode centre."
    });
  });

  app.put("/api/owner/postcodes", requireJson, requireUser, async (req, res) => {
    if (req.user.role !== "platform_owner") return sendError(res, 403, "Only the platform owner can change the postcodes we serve.");
    const codes = Array.isArray(req.body?.postcodes) ? req.body.postcodes.map(code => String(code)) : null;
    if (!codes || codes.some(code => !/^\d{4}$/.test(code))) return sendError(res, 400, "Postcodes are four digits.");
    await db.exec("BEGIN");
    try {
      await db.prepare("DELETE FROM service_postcodes").run();
      const insert = await db.prepare("INSERT INTO service_postcodes (postcode) VALUES (?)");
      for (const code of codes) insert.run(code);
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "area.postcodes_updated", subjectType: "area", subjectId: "postcodes", detail: { count: codes.length } });
      await db.exec("COMMIT");
    } catch (err) {
      await db.exec("ROLLBACK");
      throw err;
    }
    res.json({ postcodes: codes });
  });

  app.get("/api/geo", requireUser, async (req, res) => {
    const postcode = String(req.query.postcode || "");
    const address = String(req.query.address || "");
    const found = postcode ? await locatePostcode(db, postcode) : await locateAddress(db, config, address);
    if (!found) return sendError(res, 404, "That place is not on the map yet.");
    res.json(found);
  });

  app.get("/api/buildings", requireUser, async (req, res) => {
    if (!MANAGER_WORLDS[req.user.world]) return sendError(res, 403, "This account does not keep buildings or properties.");
    const rows = await db.prepare(`SELECT buildings.* FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.organisation_id = ? AND building_assignments.user_id = ?
      ORDER BY buildings.created_at`).all(req.user.organisation_id, req.user.id);
    const waiting = await db.prepare("SELECT * FROM waiting_places WHERE organisation_id = ? AND user_id = ? ORDER BY created_at").all(req.user.organisation_id, req.user.id);
    res.json({
      buildings: await Promise.all(rows.filter(row => !row.archived).map(row => publicBuilding(row, db))),
      archived: await Promise.all(rows.filter(row => row.archived).map(row => publicBuilding(row, db))),
      waiting: waiting.map(place => {
        const centre = centreOf(place.postcode);
        return {
          id: place.id,
          name: place.name,
          suburb: place.suburb,
          postcode: place.postcode,
          lat: centre ? centre.lat : null,
          lng: centre ? centre.lng : null
        };
      })
    });
  });

  app.get("/api/buildings/:id", requireUser, async (req, res) => {
    const row = await assignedBuilding(db, req.user, req.params.id);
    if (!row) return sendError(res, 404, "That building is not on your account.");
    res.json({ building: await publicBuilding(row, db) });
  });

  app.post("/api/buildings", requireJson, requireUser, async (req, res) => {
    const world = MANAGER_WORLDS[req.user.world];
    if (!world) return sendError(res, 403, "This account does not keep buildings or properties.");
    const parsed = readPlace(req.body || {}, world);
    if (parsed.error) return sendError(res, 400, parsed.error);
    const served = await db.prepare("SELECT postcode FROM service_postcodes WHERE postcode = ?").get(parsed.postcode);
    if (!served) {
      const id = newId();
      await db.prepare(`INSERT INTO waiting_places (id, organisation_id, user_id, name, street_number, street, suburb, postcode, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, req.user.organisation_id, req.user.id, parsed.name, parsed.streetNumber, parsed.street, parsed.suburb, parsed.postcode, new Date().toISOString());
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "building.waiting", subjectType: "waiting_place", subjectId: id, detail: { postcode: parsed.postcode } });
      return res.status(202).json({
        waiting: true,
        message: `We do not cover ${parsed.postcode} yet. The details are on your waiting list. Nothing was added as a ${world === "private" ? "property" : "building"}.`
      });
    }
    const id = newId();
    const now = new Date().toISOString();
    const centre = centreOf(parsed.postcode);
    await db.exec("BEGIN");
    try {
      await db.prepare(`INSERT INTO buildings (
        id, organisation_id, world, name, street_number, street, suburb, postcode, lat, lng, oc_plan,
        tier1_cents, tier1_quotes, tier2_cents, tier2_quotes, tier3_cents, tier3_quotes, tiers_confirmed, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, 0, 0, ?)`).run(
        id, req.user.organisation_id, world, parsed.name, parsed.streetNumber, parsed.street, parsed.suburb, parsed.postcode,
        centre ? centre.lat : null, centre ? centre.lng : null, parsed.ocPlan, now
      );
      await db.prepare("INSERT INTO building_assignments (user_id, building_id) VALUES (?, ?)").run(req.user.id, id);
      await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "building.created", subjectType: "building", subjectId: id, detail: { world } });
      await db.exec("COMMIT");
    } catch (err) {
      await db.exec("ROLLBACK");
      throw err;
    }
    res.status(201).json({ building: await publicBuilding(await assignedBuilding(db, req.user, id), db) });
  });

  app.patch("/api/buildings/:id", requireJson, requireUser, async (req, res) => {
    const row = await assignedBuilding(db, req.user, req.params.id);
    if (!row) return sendError(res, 404, "That building is not on your account.");
    const body = req.body || {};
    if (body.organisationId || body.world) return sendError(res, 400, "A building stays with the organisation that created it.");
    const next = { ...row };
    if (body.name != null) next.name = String(body.name).trim();
    if (body.streetNumber != null) next.street_number = String(body.streetNumber).trim();
    if (body.street != null) next.street = String(body.street).trim();
    if (body.suburb != null) next.suburb = String(body.suburb).trim();
    if (body.ocPlan != null) next.oc_plan = String(body.ocPlan).trim();
    if (body.access != null) next.access_note = String(body.access).slice(0, 2000);
    if (body.open != null) next.open_time = String(body.open);
    if (body.close != null) next.close_time = String(body.close);
    if (body.weekends != null) next.weekends = body.weekends ? 1 : 0;
    if (body.captureM != null) next.capture_m = Math.max(10, Math.min(500, Number(body.captureM) || 150));
    if (body.regionId != null) {
      const region = await db.prepare("SELECT id FROM regions WHERE id = ?").get(String(body.regionId));
      if (!region) return sendError(res, 400, "That region is not available.");
      next.region_id = region.id;
    }
    if (body.buildingUse != null) {
      const use = String(body.buildingUse);
      if (!["", "residential", "commercial", "industrial"].includes(use)) return sendError(res, 400, "The building type is residential, commercial or industrial.");
      next.building_use = use;
    }
    if (body.buildingClass != null) {
      const kind = String(body.buildingClass);
      if (kind && !["1", "2", "5", "6", "7", "8", "9"].includes(kind)) return sendError(res, 400, "The building class is 1, 2, 5, 6, 7, 8 or 9.");
      next.building_class = kind;
    }
    if (next.name.length < 2 || next.street.length < 2) return sendError(res, 400, "Add a name and a street.");
    if (body.postcode != null) {
      const postcode = String(body.postcode);
      if (!/^\d{4}$/.test(postcode)) return sendError(res, 400, "Use a 4 digit postcode.");
      if (!await db.prepare("SELECT postcode FROM service_postcodes WHERE postcode = ?").get(postcode)) {
        return sendError(res, 400, "We do not cover this area yet.");
      }
      next.postcode = postcode;
      const centre = centreOf(postcode);
      next.lat = centre ? centre.lat : null;
      next.lng = centre ? centre.lng : null;
    }
    if (row.world === "private") {
      if (body.quotesWanted != null) {
        const wanted = Number(body.quotesWanted);
        if (![1, 2, 3].includes(wanted)) return sendError(res, 400, "Quotes wanted is 1, 2 or 3. It is your choice, not a rule.");
        next.quotes_wanted = wanted;
      }
    } else if (body.tier1 != null || body.tier2 != null || body.tier3 != null || body.q1 != null || body.q2 != null || body.q3 != null || body.keepTiers) {
      const tiers = readTiers(body, row);
      if (tiers.error) return sendError(res, 400, tiers.error);
      next.tier1_cents = tiers.limits[0];
      next.tier2_cents = tiers.limits[1];
      next.tier3_cents = tiers.limits[2];
      next.tier1_quotes = tiers.quotes[0];
      next.tier2_quotes = tiers.quotes[1];
      next.tier3_quotes = tiers.quotes[2];
      next.tiers_confirmed = 1;
    }
    if (body.payer != null || body.paymentEmail != null || body.paymentTermsDays != null) {
      const payer = ["accounts", "owner", "manager"].includes(body.payer) ? body.payer : (row.payer || "accounts");
      const email = body.paymentEmail == null ? (row.payment_email || "") : String(body.paymentEmail).trim().slice(0, 120);
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendError(res, 400, "The payment email is not a valid address.");
      const maxDays = (await moneySettings(db)).maxPayDays || 14;
      const terms = body.paymentTermsDays == null ? Number(row.payment_terms_days || maxDays) : Number(body.paymentTermsDays);
      if (!Number.isInteger(terms) || terms < 0 || terms > maxDays) return sendError(res, 400, "Payment terms are a whole number of days from 0 to " + maxDays + ".");
      next.payer = payer;
      next.payment_email = email;
      next.payment_terms_days = terms;
    }
    await db.prepare(`UPDATE buildings SET name=?, street_number=?, street=?, suburb=?, postcode=?, lat=?, lng=?, oc_plan=?, quotes_wanted=?,
      tier1_cents=?, tier1_quotes=?, tier2_cents=?, tier2_quotes=?, tier3_cents=?, tier3_quotes=?, tiers_confirmed=?,
      open_time=?, close_time=?, weekends=?, access_note=?, capture_m=?, region_id=?, building_use=?, building_class=?, payer=?, payment_email=?, payment_terms_days=? WHERE id=? AND organisation_id=?`).run(
      next.name, next.street_number, next.street, next.suburb, next.postcode, next.lat, next.lng, next.oc_plan, next.quotes_wanted,
      next.tier1_cents, next.tier1_quotes, next.tier2_cents, next.tier2_quotes, next.tier3_cents, next.tier3_quotes, next.tiers_confirmed,
      next.open_time, next.close_time, next.weekends, next.access_note, next.capture_m, next.region_id, next.building_use || "", next.building_class || "",
      next.payer || row.payer || "accounts", next.payment_email == null ? (row.payment_email || "") : next.payment_email, next.payment_terms_days == null ? (row.payment_terms_days || 14) : next.payment_terms_days,
      row.id, req.user.organisation_id
    );
    if (body.annualMaintenanceBudget != null || body.budgetYearStarts != null) {
      if (!MAINTENANCE_BUDGET_ROLES.has(req.user.role)) return sendError(res, 403, "Only a building manager can set the annual maintenance budget.");
      if (row.world !== "common") return sendError(res, 400, "The annual maintenance budget is for a strata building.");
      const budget = readMaintenanceBudget(body);
      if (budget.error) return sendError(res, 400, budget.error);
      await db.prepare("UPDATE buildings SET maintenance_budget_cents = ?, budget_year_starts_on = ? WHERE id = ?")
        .run(budget.budgetCents, budget.yearStarts, row.id);
    }
    if (body.committeeEmails != null || body.ownerName != null || body.ownerEmail != null) {
      let emails = row.committee_emails || "";
      if (body.committeeEmails != null) {
        const cleaned = cleanEmails(body.committeeEmails);
        if (cleaned.error) return sendError(res, 400, cleaned.error);
        emails = cleaned.value;
      }
      const ownerName = body.ownerName == null ? (row.owner_name || "") : String(body.ownerName).trim().slice(0, 80);
      const ownerEmail = body.ownerEmail == null ? (row.owner_email || "") : String(body.ownerEmail).trim().slice(0, 120);
      if (ownerEmail && !emailOk(ownerEmail)) return sendError(res, 400, "The owner email is not a valid address.");
      await db.prepare("UPDATE buildings SET committee_emails = ?, owner_name = ?, owner_email = ? WHERE id = ?").run(emails, ownerName, ownerEmail, row.id);
    }
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "building.updated", subjectType: "building", subjectId: row.id, detail: {} });
    res.json({ building: await publicBuilding(await assignedBuilding(db, req.user, row.id), db) });
  });

  app.post("/api/buildings/:id/archive", requireJson, requireUser, async (req, res) => {
    const row = await assignedBuilding(db, req.user, req.params.id);
    if (!row) return sendError(res, 404, "That building is not on your account.");
    const active = await db.prepare(`SELECT COUNT(*) AS n FROM buildings
      JOIN building_assignments ON building_assignments.building_id = buildings.id
      WHERE buildings.organisation_id = ? AND building_assignments.user_id = ? AND buildings.archived = 0`).get(req.user.organisation_id, req.user.id);
    if (Number(active.n) <= 1) return sendError(res, 400, "The last building or property cannot be archived.");
    await db.prepare("UPDATE buildings SET archived = 1 WHERE id = ? AND organisation_id = ?").run(row.id, req.user.organisation_id);
    await audit(db, { actorId: req.user.id, organisationId: req.user.organisation_id, action: "building.archived", subjectType: "building", subjectId: row.id, detail: {} });
    res.json({ ok: true });
  });
}

async function assignedBuilding(db, user, id) {
  if (!MANAGER_WORLDS[user.world]) return null;
  return await db.prepare(`SELECT buildings.* FROM buildings
    JOIN building_assignments ON building_assignments.building_id = buildings.id
    WHERE buildings.id = ? AND buildings.organisation_id = ? AND building_assignments.user_id = ?`).get(id, user.organisation_id, user.id);
}

function readPlace(body, world) {
  const name = String(body.name || "").trim();
  const streetNumber = String(body.streetNumber || "").trim();
  const street = String(body.street || "").trim();
  const suburb = String(body.suburb || "").trim();
  const postcode = String(body.postcode || "").trim();
  const ocPlan = String(body.ocPlan || "").trim();
  if (name.length < 2 || street.length < 2 || suburb.length < 2) return { error: "Add the name, street and suburb." };
  if (!streetNumber) return { error: "Add the street number." };
  if (!/^\d{4}$/.test(postcode)) return { error: "Use a 4 digit postcode." };
  if (world === "common" && ocPlan.length < 2) return { error: "Add the OC or plan number." };
  return { name, streetNumber, street, suburb, postcode, ocPlan };
}

function dollarsToCents(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return Math.round(number * 100);
}

function readMaintenanceBudget(body) {
  const budgetGiven = body.annualMaintenanceBudget != null;
  const dateGiven = body.budgetYearStarts != null;
  if (!budgetGiven && !dateGiven) return { budgetCents: null, yearStarts: "" };
  const budgetRaw = budgetGiven ? body.annualMaintenanceBudget : "";
  const dateRaw = dateGiven ? body.budgetYearStarts : "";
  const emptyBudget = budgetRaw === "" || budgetRaw == null;
  const emptyDate = String(dateRaw || "").trim() === "";
  if (emptyBudget && emptyDate) return { budgetCents: null, yearStarts: "" };
  if (emptyBudget || emptyDate) return { error: "Add both the annual maintenance budget and the date the budget year starts, or leave both blank." };
  const cents = dollarsToCents(budgetRaw);
  if (cents == null) return { error: "The annual maintenance budget must be a positive amount." };
  const date = String(dateRaw).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: "The budget year start is a date as YYYY-MM-DD." };
  return { budgetCents: cents, yearStarts: date };
}

function readTiers(body, row) {
  const limits = [
    body.tier1 != null ? dollarsToCents(body.tier1) : row.tier1_cents,
    body.tier2 != null ? dollarsToCents(body.tier2) : row.tier2_cents,
    body.tier3 != null ? dollarsToCents(body.tier3) : row.tier3_cents
  ];
  const quotes = [
    body.q1 != null ? Number(body.q1) : row.tier1_quotes,
    body.q2 != null ? Number(body.q2) : row.tier2_quotes,
    body.q3 != null ? Number(body.q3) : row.tier3_quotes
  ];
  if (limits.some(item => item == null)) return { error: "Each budget needs an amount." };
  if (!(limits[0] < limits[1] && limits[1] < limits[2])) return { error: "Each budget must be higher than the one before." };
  if (quotes.some(item => !Number.isInteger(item) || item < 1 || item > 5)) return { error: "Quotes needed must be from 1 to 5." };
  if (quotes[1] < quotes[0] || quotes[2] < quotes[1]) return { error: "A higher budget cannot need fewer quotes than a lower one." };
  return { limits, quotes };
}

function dollars(cents) {
  return cents / 100;
}

export async function publicBuilding(row, db) {
  return {
    id: row.id,
    world: row.world,
    name: row.name,
    streetNumber: row.street_number,
    street: row.street,
    suburb: row.suburb,
    postcode: row.postcode,
    lat: row.lat,
    lng: row.lng,
    oc: row.oc_plan,
    ocAbn: "",
    quotesWanted: row.quotes_wanted,
    tier1: row.tiers_confirmed ? dollars(row.tier1_cents) : null,
    q1: row.tiers_confirmed ? row.tier1_quotes : null,
    tier2: row.tiers_confirmed ? dollars(row.tier2_cents) : null,
    q2: row.tiers_confirmed ? row.tier2_quotes : null,
    tier3: row.tiers_confirmed ? dollars(row.tier3_cents) : null,
    q3: row.tiers_confirmed ? row.tier3_quotes : null,
    tiersConfirmed: !!row.tiers_confirmed,
    limit: row.tiers_confirmed ? dollars(row.tier1_cents) : null,
    open: row.open_time,
    close: row.close_time,
    weekends: !!row.weekends,
    access: row.access_note,
    captureM: row.capture_m,
    archived: !!row.archived,
    regionId: row.region_id,
    buildingUse: row.building_use || "",
    buildingClass: row.building_class || "",
    payer: row.payer || "accounts",
    paymentEmail: row.payment_email || "",
    paymentTermsDays: row.payment_terms_days == null ? 14 : row.payment_terms_days,
    overdueCount: db ? await countOverdue(db, row.id) : 0,
    committeeEmails: row.committee_emails || "",
    ownerName: row.owner_name || "",
    ownerEmail: row.owner_email || "",
    ownerStandingLimitCents: row.owner_standing_limit_cents == null ? null : row.owner_standing_limit_cents,
    annualMaintenanceBudget: row.maintenance_budget_cents == null ? null : dollars(row.maintenance_budget_cents),
    budgetYearStarts: row.budget_year_starts_on || "",
    sample: false
  };
}

function cleanEmails(value) {
  const parts = String(value || "").split(/[,;\s]+/).map(item => item.trim()).filter(Boolean);
  if (parts.some(item => !emailOk(item))) return { error: "One of the committee emails is not a valid address." };
  return { value: parts.join(", ") };
}

async function countOverdue(db, buildingId) {
  const today = new Date().toISOString().slice(0, 10);
  return (await db.prepare(`SELECT COUNT(*) AS n FROM payment_requests
    JOIN jobs ON jobs.id = payment_requests.job_id
    WHERE jobs.building_id = ? AND payment_requests.status = 'sent' AND payment_requests.due_on != '' AND payment_requests.due_on < ?`).get(buildingId, today)).n;
}
