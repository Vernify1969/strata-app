(function () {
  const ROLE = {
    building: "building_manager",
    oc: "oc_manager",
    property: "property_manager"
  };

  function hooks() { return window.StrataWire.hooks; }

  function rememberedEmail() {
    try {
      const value = localStorage.getItem("strata-last-email") || "";
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : "";
    } catch (err) {
      return "";
    }
  }

  function rememberEmail(email) {
    try { localStorage.setItem("strata-last-email", email); } catch (err) { /* this browser cannot store the email */ }
  }

  function normalizeDesignTheme(value) {
    const raw = String(value || "taskspeck").trim().toLowerCase();
    if (raw === "clear") return "taskspeck";
    if (raw === "warm") return "harbour";
    if (raw === "modern") return "daylight";
    if (raw === "taskspeck" || raw === "grove" || raw === "harbour" || raw === "daylight") return raw;
    return "taskspeck";
  }

  function isoDay(date) {
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return date.getFullYear() + "-" + month + "-" + day;
  }

  function shiftCal(cal, dir) {
    cal.month += Number(dir) || 0;
    if (cal.month < 0) { cal.month = 11; cal.year -= 1; }
    if (cal.month > 11) { cal.month = 0; cal.year += 1; }
  }

  function shiftIsoDay(iso, days) {
    const d = new Date(iso + "T12:00:00");
    d.setDate(d.getDate() + (Number(days) || 0));
    return isoDay(d);
  }

  function vapidBytes(value) {
    const pad = "=".repeat((4 - (value.length % 4)) % 4);
    const raw = atob(String(value).replace(/-/g, "+").replace(/_/g, "/") + pad);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function call(method, path, body) {
    const res = await fetch(path, {
      method: method,
      headers: { "content-type": "application/json", "x-requested-with": "StrataApp" },
      body: body == null ? undefined : JSON.stringify(body)
    });
    let json = {};
    try { json = await res.json(); } catch (e) { json = {}; }
    return { ok: res.ok, status: res.status, json: json };
  }

  function applyAccount() {
    const state = hooks().state;
    const me = state.account;
    if (!me) return;
    state.role = me.role === "contractor" ? "contractor" : "manager";
    if (me.role === "contractor") {
      const person = state.contractors.find(item => item.id === "c-sam");
      if (person) person.name = me.name;
      state.meId = "c-sam";
      return;
    }
    state.manager.name = me.name;
    state.manager.email = me.email;
    state.manager.phone = me.mobile || "";
    state.manager.company = me.businessName || "";
    state.manager.role = me.managerRole || "";
    state.manager.abn = me.abn || "";
    state.manager.consent = !!me.consent;
    state.manager.payment = me.payment || "";
  }

  function toClientBuilding(item) {
    return {
      id: item.id,
      name: item.name,
      streetNumber: item.streetNumber,
      street: item.street,
      suburb: item.suburb,
      postcode: item.postcode,
      lat: item.lat == null ? -37.8136 : item.lat,
      lng: item.lng == null ? 144.9631 : item.lng,
      oc: item.oc || "",
      ocAbn: "",
      limit: item.limit,
      tier1: item.tier1,
      q1: item.q1,
      tier2: item.tier2,
      q2: item.q2,
      tier3: item.tier3,
      q3: item.q3,
      tiersConfirmed: !!item.tiersConfirmed,
      quotesWanted: item.quotesWanted,
      open: item.open,
      close: item.close,
      weekends: !!item.weekends,
      access: item.access || "",
      captureM: item.captureM || 150,
      payer: item.payer || "accounts",
      paymentEmail: item.paymentEmail || "",
      paymentTermsDays: item.paymentTermsDays == null ? 14 : item.paymentTermsDays,
      overdueCount: Number(item.overdueCount || 0),
      world: item.world || "",
      committeeEmails: item.committeeEmails || "",
      ownerName: item.ownerName || "",
      ownerEmail: item.ownerEmail || "",
      ownerStandingLimitCents: item.ownerStandingLimitCents == null ? null : item.ownerStandingLimitCents,
      annualMaintenanceBudget: item.annualMaintenanceBudget == null ? null : item.annualMaintenanceBudget,
      budgetYearStarts: item.budgetYearStarts || "",
      sample: false
    };
  }

  async function loadReportState() {
    const api = hooks();
    const schedule = await call("GET", "/api/me/report-schedule");
    if (schedule.ok) api.state.reportSchedule = schedule.json.schedule;
    const due = await call("GET", "/api/reports/due");
    if (due.ok) api.state.reportDue = due.json;
    const submitted = await call("GET", "/api/reports/submitted");
    if (submitted.ok) api.state.submittedReports = submitted.json.reports || [];
  }

  async function loadBuildings() {
    const state = hooks().state;
    if (!state.account || state.account.role === "contractor" || state.account.role === "platform_owner") return;
    const res = await call("GET", "/api/buildings");
    if (!res.ok) return;
    state.buildings = (res.json.buildings || []).map(toClientBuilding);
    if (state.preferredBuildingId && !state.buildings.some(item => item.id === state.preferredBuildingId)) state.preferredBuildingId = "";
    state.waiting = (res.json.waiting || []).map(item => ({
      id: item.id,
      name: item.name,
      suburb: item.suburb,
      postcode: item.postcode,
      streetNumber: "",
      street: "",
      lat: item.lat == null ? 0 : item.lat,
      lng: item.lng == null ? 0 : item.lng
    }));
  }

  async function loadResident() {
    const state = hooks().state;
    const role = state.account && state.account.role;
    if (!state.account || role === "contractor" || role === "property_manager" || role === "platform_owner") {
      state.qrCodes = [];
      state.residentReports = [];
      return;
    }
    const codes = await call("GET", "/api/qr-codes");
    state.qrCodes = codes.ok ? (codes.json.codes || []) : [];
    const reports = await call("GET", "/api/reports");
    state.residentReports = reports.ok ? (reports.json.reports || []) : [];
  }

  async function loadContractorCompliance() {
    const state = hooks().state;
    if (!state.account || state.account.role !== "contractor") return;
    const res = await call("GET", "/api/documents");
    if (!res.ok) return;
    state.contractorDocs = res.json.documents || [];
    state.compliance = {
      badge: res.json.badge,
      status: res.json.status,
      verified: res.json.verified,
      checklist: res.json.checklist || [],
      disclaimer: res.json.disclaimer,
      minCoverMillions: res.json.minCoverMillions,
      coverMillions: res.json.coverMillions,
      licenceUntil: res.json.licenceUntil,
      insuranceUntil: res.json.insuranceUntil,
      needsLicence: res.json.needsLicence,
      realId: res.json.realId,
      register: res.json.register
    };
    state.docCoverMillions = res.json.minCoverMillions || 5;
    const self = (state.contractors || []).find(item => item.id === state.meId);
    if (self) {
      self.verified = !!res.json.verified;
      self.badge = res.json.badge;
      if (res.json.licenceUntil) self.licenceUntil = res.json.licenceUntil;
      if (res.json.insuranceUntil) self.insuranceUntil = res.json.insuranceUntil;
      if (res.json.coverMillions) self.cover = res.json.coverMillions;
    }
  }

  async function loadNeedsYou() {
    const state = hooks().state;
    if (!state.account || state.account.role === "platform_owner") {
      state.needsYou = null;
      return;
    }
    const res = await call("GET", "/api/needs-you");
    state.needsYou = res.ok ? res.json : null;
  }

  async function loadJobs() {
    const state = hooks().state;
    const res = await call("GET", "/api/jobs");
    if (!res.ok) return;
    state.jobs = (res.json.jobs || []).map(job => Object.assign({
      photos: [], video: null, safetyNote: "", parking: "", parkingNote: "", siteRules: "",
      timeMode: "morning", exactTime: "", flexible: false, deadline: "", materials: "contractor",
      insurance: job.insuranceMillions != null ? job.insuranceMillions : (state.platformMinCoverMillions || 5),
      swms: false, notice: "", lift: "", reference: "", otherTrade: "",
      safetyOnSite: [null, null, null, null, null], contractorAlert: false, alertSeen: false,
      paidAt: null, payMethod: null, releasedAt: null, reviewStartedAt: null, farDemo: false,
      arrival: null, eta: null, arrivalAt: null, arrivalDistance: null, arrivalConfirmed: false,
      arrivalReleaseDueAt: "", arrivalDisputed: false, arrivalDisputeReason: "", depositArrivalReleased: false
    }, job, {
      evidence: job.evidence || { before: [], after: [], fix1: [], fix2: [] },
      challenges: job.challenges || [],
      timeline: (job.timeline || []).map(event => ({ at: Date.parse(event.t) || Date.now(), text: (event.who ? event.who + ": " : "") + (event.x || "") }))
    }));
    state.quotes = res.json.quotes || [];
    const people = res.json.contractors || [];
    if (state.account && state.account.role === "contractor") {
      state.meId = state.account.id;
      if (!people.some(person => person.id === state.account.id)) {
        people.push({
          id: state.account.id, name: state.account.name, trades: state.myTrades || ["plumbing"],
          years: 1, gst: true, abn: state.account.abn || "", licence: "To be checked",
          licenceUntil: "2099-01-01", insuranceUntil: "2099-01-01", cover: 20,
          description: state.account.businessName || "", consentPublic: true, bankLast4: "0000",
          guideDone: false, sample: false, basePostcode: state.basePostcode || ""
        });
      }
    }
    state.contractors = people;
    if (res.json.contractorFavourites) state.contractorFavourites = res.json.contractorFavourites;
    if (state.remote) await loadNeedsYou();
  }

  async function loadContractorDirectory() {
    const state = hooks().state;
    if (!state.account || state.account.role === "contractor" || state.account.role === "platform_owner") return;
    const trade = state.peopleTrade && state.peopleTrade !== "all" ? state.peopleTrade : "";
    const q = String(state.peopleQuery || "").trim();
    const query = trade ? "?trade=" + encodeURIComponent(trade) + (q ? "&q=" + encodeURIComponent(q) : "") : (q ? "?q=" + encodeURIComponent(q) : "");
    const res = await call("GET", "/api/me/contractor-directory" + query);
    if (!res.ok) return;
    const extra = res.json.contractors || [];
    const seen = new Set(state.contractors.map(c => c.id));
  for (const card of extra) {
      if (!seen.has(card.id)) {
        state.contractors.push(card);
        seen.add(card.id);
      } else {
        const idx = state.contractors.findIndex(c => c.id === card.id);
        if (idx >= 0) state.contractors[idx] = Object.assign({}, state.contractors[idx], card);
      }
    }
  }

  async function loadArea() {
    const res = await call("GET", "/api/area");
    if (res.ok) hooks().state.owner.postcodes = res.json.postcodes || [];
  }

  async function loadInAppNotifications() {
    const state = hooks().state;
    if (!state.account) {
      state.inAppNotifications = [];
      return;
    }
    const res = await call("GET", "/api/notifications");
    state.inAppNotifications = res.ok ? (res.json.notifications || []) : [];
  }

  async function loadNotes() {
    const state = hooks().state;
    if (!state.account) {
      state.notes = [];
      return;
    }
    const res = await call("GET", "/api/notes");
    state.noteDraft = state.noteDraft || "";
    state.noteDay = state.noteDay || "all";
    state.notes = (res.json.notes || []).map(note => ({
      id: note.id,
      date: note.notice_on || String(note.created_at).slice(0, 10),
      at: Date.parse(note.created_at),
      author: note.author_name,
      text: note.body,
      sample: false
    }));
  }

  function applyPreferences(prefs) {
    const state = hooks().state;
    if (!prefs) return;
    if (Number.isInteger(prefs.calYear) && prefs.calMonth >= 0 && prefs.calMonth <= 11) {
      state.cal.year = prefs.calYear;
      state.cal.month = prefs.calMonth;
    }
    if (Number.isInteger(prefs.noteYear) && prefs.noteMonth >= 0 && prefs.noteMonth <= 11) {
      state.noteCal = { year: prefs.noteYear, month: prefs.noteMonth };
    }
    if (prefs.noteDay) state.noteDay = prefs.noteDay;
    if (prefs.buildingId) state.preferredBuildingId = prefs.buildingId;
  }

  window.StrataWire = {
    hooks: null,
    saveTimer: 0,
    buildingTimer: 0,
    async boot(api) {
      this.hooks = api;
      const now = new Date();
      if (!api.state.cal.year) {
        api.state.cal.year = now.getFullYear();
        api.state.cal.month = now.getMonth();
      }
      if (!api.state.offerCal.year) {
        api.state.offerCal.year = now.getFullYear();
        api.state.offerCal.month = now.getMonth();
      }
      const params = new URLSearchParams(location.search);
      const state = api.state;
      state.auth = state.auth || { kind: "manager", role: "building_manager", name: "", email: "", mobile: "", password: "", confirm: "", businessName: "", agree: false, current: "", token: "" };
      if (!state.auth.email && state.screen !== "register") state.auth.email = rememberedEmail();
      if (location.pathname === "/reset") state.auth.token = params.get("token") || "";
      try {
        const health = await fetch("/api/health");
        const info = await health.json();
        api.state.demo = !!info.demo;
        if (info.minCoverMillions != null) api.state.platformMinCoverMillions = info.minCoverMillions;
        api.state.branding = { appName: info.appName || "", appSubtitle: info.appSubtitle || "" };
      } catch (err) {
        api.state.demo = false;
      }
      await this.refresh();
      if (params.get("verified") === "1") api.toast("Email confirmed. You can sign in.");
      if (params.get("verify") === "invalid") api.toast("That confirmation link has expired. Ask for a new one.");
    },
    async refresh() {
      const api = hooks();
      const res = await call("GET", "/api/me");
      api.state.remote = true;
      if (!res.ok) {
        api.state.account = null;
        api.state.jobs = [];
        api.state.buildings = [];
        api.state.notes = [];
        api.state.devices = [];
        const health = await call("GET", "/api/health");
        if (health.ok) {
          if (health.json.designTheme) api.state.look = normalizeDesignTheme(health.json.designTheme);
          if (health.json.minCoverMillions != null) api.state.platformMinCoverMillions = health.json.minCoverMillions;
          api.state.branding = { appName: health.json.appName || "", appSubtitle: health.json.appSubtitle || "" };
        }
        api.state.screen = location.pathname === "/reset" ? "reset" : (api.state.screen === "checkmail" ? "checkmail" : "welcome");
        api.render();
        return;
      }
      if (res.json.designTheme) api.state.look = normalizeDesignTheme(res.json.designTheme);
      if (res.json.minCoverMillions != null) api.state.platformMinCoverMillions = res.json.minCoverMillions;
      api.state.assetsEnabled = !!res.json.assetsEnabled;
      api.state.account = res.json.user;
      api.state.account.banner = res.json.banner;
      if (res.json.platformFeePercent != null) {
        api.state.account.platformFeePercent = res.json.platformFeePercent;
        api.state.account.platformGstOnFee = res.json.platformGstOnFee;
      }
      api.state.devices = res.json.devices || [];
      applyPreferences(res.json.preferences);
      if (res.json.user.role === "contractor") {
        api.seed();
        applyAccount();
      } else if (res.json.user.role === "platform_owner") {
        api.state.buildings = [];
        api.state.jobs = [];
        api.state.quotes = [];
        api.state.contractors = [];
        applyAccount();
        const overdue = await call("GET", "/api/owner/overdue-payments");
        api.state.overdue = overdue.ok ? (overdue.json.overdue || []) : [];
      } else {
        api.state.jobs = [];
        api.state.quotes = [];
        api.state.contractors = [];
        applyAccount();
        await loadArea();
        await loadBuildings();
        if (api.state.draft && api.state.draft.buildingId) {
          await this.loadLocations(api.state.draft.buildingId);
          if (api.state.assetsEnabled) await this.loadAssets(api.state.draft.buildingId);
        }
        await loadJobs();
        await loadResident();
        await loadReportState();
      }
      if (res.json.user.role === "contractor") {
        await loadContractorCompliance();
        await loadJobs();
      }
      await loadNotes();
      await loadInAppNotifications();
      if (["welcome", "signin", "register", "verify", "forgot", "reset", "checkmail", "terms"].indexOf(api.state.screen) !== -1) {
        api.state.screen = "home";
        api.state.history = [];
      }
      api.render();
    },
    handle(act, t) {
      const api = hooks();
      const state = api.state;
      if (!state.auth) state.auth = { kind: "manager", role: "building_manager", name: "", email: "", mobile: "", password: "", confirm: "", businessName: "", agree: false, current: "", token: "" };
      if (act === "auth-goto") {
        const next = t.dataset.screen;
        const flip = ["welcome", "signin", "register"];
        const keepScroll = flip.indexOf(state.screen) !== -1 && flip.indexOf(next) !== -1;
        if (next === "register") {
          state.auth.name = "";
          state.auth.email = "";
          state.auth.mobile = "";
          state.auth.password = "";
          state.auth.confirm = "";
          state.auth.businessName = "";
          state.auth.agree = false;
        }
        state.screen = next;
        state.history = [];
        state.title = "";
        api.render(keepScroll ? { keepScroll: true } : undefined);
        return true;
      }
      if (act === "auth-kind") {
        state.auth.kind = t.dataset.kind;
        if (t.dataset.kind === "contractor") state.auth.role = "contractor";
        if (t.dataset.kind === "manager" && state.auth.role === "contractor") state.auth.role = "building_manager";
        api.render();
        return true;
      }
      if (act === "auth-role") { state.auth.role = t.dataset.role; api.render(); return true; }
      if (act === "auth-register") { this.register(); return true; }
      if (act === "auth-signin") { this.signin(); return true; }
      if (act === "auth-forgot") { this.forgot(); return true; }
      if (act === "auth-reset") { this.reset(); return true; }
      if (act === "auth-resend") { this.resend(); return true; }
      if (act === "sign-out") { this.signOut(); return true; }
      if (act === "sign-out-all") { this.signOutAll(); return true; }
      if (act === "note-today") {
        const now = new Date();
        state.noteCal = { year: now.getFullYear(), month: now.getMonth() };
        state.noteDay = isoDay(now);
        this.schedulePrefs();
        api.render();
        return true;
      }
      if (act === "note-day") {
        state.noteDay = t.dataset.date;
        this.schedulePrefs();
        api.render();
        return true;
      }
      if (act === "note-nav") {
        const base = state.noteDay && state.noteDay !== "all" ? state.noteDay : isoDay(new Date());
        state.noteDay = shiftIsoDay(base, t.dataset.dir);
        const picked = new Date(state.noteDay + "T12:00:00");
        state.noteCal = { year: picked.getFullYear(), month: picked.getMonth() };
        this.schedulePrefs();
        api.render();
        return true;
      }
      if (act === "cal-nav" && state.remote && state.cal) {
        shiftCal(state.cal, t.dataset.dir);
        this.loadCalendar().then(() => { this.schedulePrefs(); api.render(); });
        return true;
      }
      if (act === "cal-day" && state.remote && state.cal) {
        state.cal.selected = t.dataset.date;
        state.noteDay = t.dataset.date;
        const picked = new Date(t.dataset.date + "T12:00:00");
        state.noteCal = { year: picked.getFullYear(), month: picked.getMonth() };
        this.schedulePrefs();
        api.render();
        return true;
      }
      if (act === "open-password") { state.screen = "password"; state.title = "Change password"; api.render(); return true; }
      if (act === "change-password") { this.changePassword(); return true; }
      if (act === "download-data") { this.download(); return true; }
      if (act === "privacy-request") { this.privacy(t.dataset.kind); return true; }
      if (act === "set-manager-role" && state.remote) { this.setRole(t.dataset.value); return true; }
      if (act === "add-note" && state.remote) { this.addNote(); return true; }
      if (act === "submit-work" && state.remote) { this.submitWork(t.dataset.id); return true; }
      if (act === "on-way" && state.remote) { this.arrival(t.dataset.id, "on_way", t.dataset.v); return true; }
      if (act === "late" && state.remote) { this.arrival(t.dataset.id, "late", t.dataset.v); return true; }
      if (act === "arrived" && state.remote) { this.arrival(t.dataset.id, "arrived"); return true; }
      if (act === "cannot" && state.remote) { this.arrival(t.dataset.id, "cannot_get_in"); return true; }
      if (act === "dispute-arrival" && state.remote) { this.disputeArrival(t.dataset.id); return true; }
      if (act === "let-in" && state.remote) { this.letIn(t.dataset.id); return true; }
      if (act === "onsite" && state.remote) { this.answerSafety(t.dataset.i, t.dataset.v); return true; }
      if (act === "start-work" && state.remote) { this.startWork(t.dataset.id); return true; }
      if (act === "stop-unsafe" && state.remote) { this.stopUnsafe(t.dataset.id); return true; }
      if ((act === "take-photo" || act === "take-video") && state.remote) { this.saveEvidence(t.dataset.id, t.dataset.stage, act === "take-photo" ? "photo" : "video"); return true; }
      if (act === "challenge" && state.remote) { this.challengeWork(t.dataset.id); return true; }
      if (act === "export" && state.remote) { this.exportEvidence(t.dataset.id); return true; }
      if (act === "request-variation" && state.remote) { this.requestVariation(t.dataset.id); return true; }
      if (act === "approve-variation" && state.remote) { this.decideVariation(t.dataset.job, t.dataset.id, "approve"); return true; }
      if (act === "decline-variation" && state.remote) { this.decideVariation(t.dataset.job, t.dataset.id, "decline"); return true; }
      if (act === "return-invoice" && state.remote) { this.returnInvoice(t.dataset.job, t.dataset.id); return true; }
      if (act === "make-request" && state.remote) { this.makeRequest(t.dataset.id); return true; }
      if (act === "send-request" && state.remote) { this.sendRequest(t.dataset.job, t.dataset.id); return true; }
      if ((act === "pay-request" || act === "retry-request") && state.remote) { this.payRequest(t.dataset.job, t.dataset.id, act === "retry-request"); return true; }
      if (act === "close-job" && state.remote) { this.closeJob(t.dataset.id); return true; }
      if (act === "toggle-gst" && state.remote) { this.saveGst(!state.owner.gstOnFee); return true; }
      if (act === "open-help" && state.remote) { this.openHelp(); return true; }
      if (act === "open-notify" && state.remote) { this.openNotify(); return true; }
      if (act === "enable-push" && state.remote) { this.enablePush(); return true; }
      if (act === "send-message" && state.remote) { this.sendMessage(t.dataset.id, t.dataset.contractor); return true; }
      if (act === "accept" && state.remote) { this.acceptWork(t.dataset.id); return true; }
      if ((act === "save-building" || act === "join-wait") && state.remote) { this.saveBuilding(); return true; }
      if (act === "owner" && state.account && state.account.role !== "platform_owner") {
        api.toast("Only the platform owner can open these settings.");
        return true;
      }
      if (act === "needs-you" && state.remote) { this.openNeedsYou(t.dataset.key); return true; }
      if (act === "open-reports" && state.remote) { this.openReports(); return true; }
      if (act === "save-look" && state.remote) { this.saveLook(t.dataset.look); return true; }
      if (act === "decline-quote" && state.remote) { this.declineQuote(t.dataset.id); return true; }
      if (act === "undo-decline" && state.remote) { this.undoDecline(t.dataset.id); return true; }
      if (act === "withdraw-offer" && state.remote) { this.withdrawOffer(t.dataset.id); return true; }
      if (act === "extend-deadline" && state.remote) { this.extendDeadline(t.dataset.id); return true; }
      if (act === "cancel-job" && state.remote) { this.cancelJob(t.dataset.id); return true; }
      if (act === "chloe-open" && state.remote) { this.openChloe(); return true; }
      if (act === "chloe-close" && state.remote) { state.chloeOpen = false; hooks().render(); return true; }
      if (act === "chloe-new" && state.remote) { state.chloeLog = []; hooks().render(); return true; }
      if (act === "chloe-chip" && state.remote) { this.sendChloe(t.textContent); return true; }
      if (act === "chloe-send" && state.remote) {
        const form = t.closest("form");
        const input = form && form.querySelector("input");
        this.sendChloe(input && input.value);
        return true;
      }
      if (act === "chloe-copy" && state.remote) { this.copyChloe(); return true; }
      if (act === "chloe-use" && state.remote) { this.useChloe(); return true; }
      if (act === "chloe-vote" && state.remote) { this.voteChloe(t.dataset.vote); return true; }
      if (act === "save-assistant" && state.remote) { this.saveAssistant(); return true; }
      if (act === "assistant-tone" && state.remote) { state.assistantTone = t.dataset.tone; return true; }
      if (act === "load-memory" && state.remote) { this.loadMemory(); return true; }
      if (act === "web-emergency" && state.remote) { this.pauseWebSearch(); return true; }
      if (act === "office-save-ai-cap" && state.remote) { this.officeSaveAiCap(); return true; }
      if (act === "chloe-approve-knowledge" && state.remote) { this.chloeApproveKnowledge(t.dataset.id); return true; }
      if (act === "chloe-reject-knowledge" && state.remote) { this.chloeRejectKnowledge(t.dataset.id); return true; }
      if (act === "chloe-run-regression" && state.remote) { this.chloeRunRegression(); return true; }
      if (act === "ai-run" && state.remote) { this.runAssistant(t.dataset.helper); return true; }
      if (act === "open-office" && state.remote) { this.openOffice(); return true; }
      if (act === "office-section" && state.remote) { this.officeSection(t.dataset.section); return true; }
      if (act === "office-suspend" && state.remote) { this.officeSuspend(t.dataset.id, t.dataset.on === "1"); return true; }
      if (act === "office-reset" && state.remote) { this.officeReset(t.dataset.id); return true; }
      if (act === "office-pause" && state.remote) { this.officePause(t.dataset.id, t.dataset.on === "1"); return true; }
      if (act === "office-disable-code" && state.remote) { this.officeDisableCode(t.dataset.id); return true; }
      if (act === "office-doc-review" && state.remote) { this.officeDocReview(t.dataset.id, t.dataset.decision); return true; }
      if (act === "office-trade-licence" && state.remote) { this.officeTradeLicence(t.dataset.trade, t.dataset.on === "1"); return true; }
      if (act === "office-save-min-cover" && state.remote) { this.officeSaveMinCover(); return true; }
      if (act === "create-code" && state.remote) { this.createCode(); return true; }
      if (act === "code-active" && state.remote) { this.setCodeActive(t.dataset.id, t.dataset.on === "1"); return true; }
      if (act === "code-replace" && state.remote) { this.replaceCode(t.dataset.id); return true; }
      if (act === "open-report" && state.remote) { this.openReport(t.dataset.id); return true; }
      if (act === "convert-report" && state.remote) { this.convertReport(t.dataset.id); return true; }
      if (act === "dismiss-report" && state.remote) { this.dismissReport(t.dataset.id); return true; }
      if (act === "pack-schedule" && state.remote) { this.saveReportSchedule(t.dataset.schedule); return true; }
      if (act === "open-budget-codes" && state.remote) { this.openBudgetCodes(t.dataset.id); return true; }
      if (act === "add-budget-code" && state.remote) { this.addBudgetCode(t.dataset.building); return true; }
      if (act === "archive-budget-code" && state.remote) { this.archiveBudgetCode(t.dataset.id, t.dataset.building); return true; }
      if (act === "save-job-budget" && state.remote) { this.saveJobBudgetCode(t.dataset.id); return true; }
      if (act === "open-building-locations" && state.remote) { this.openBuildingLocations(t.dataset.id); return true; }
      if (act === "add-location" && state.remote) { this.addLocation(t.dataset.building); return true; }
      if (act === "archive-location" && state.remote) { this.archiveLocation(t.dataset.id, t.dataset.building); return true; }
      if (act === "open-building-assets" && state.remote) { this.openBuildingAssets(t.dataset.id); return true; }
      if (act === "add-asset" && state.remote) { this.addAsset(t.dataset.building); return true; }
      if (act === "archive-asset" && state.remote) { this.archiveAsset(t.dataset.id); return true; }
      if (act === "open-asset" && state.remote) { this.openAsset(t.dataset.id); return true; }
      if (act === "save-asset" && state.remote) { this.saveAsset(t.dataset.id); return true; }
      if (act === "office-save-property-assets" && state.remote) { this.officeSavePropertyAssets(); return true; }
      if (act === "open-building-maintenance" && state.remote) { this.openBuildingMaintenance(t.dataset.id); return true; }
      if (act === "add-maintenance-plan" && state.remote) { this.addMaintenancePlan(t.dataset.building); return true; }
      if (act === "pause-plan" && state.remote) { this.patchMaintenancePlan(t.dataset.id, { status: "paused" }); return true; }
      if (act === "resume-plan" && state.remote) { this.patchMaintenancePlan(t.dataset.id, { status: "active" }); return true; }
      if (act === "archive-plan" && state.remote) { this.patchMaintenancePlan(t.dataset.id, { status: "archived" }); return true; }
      if (act === "publish-job" && state.remote) { this.publishJob(t.dataset.id); return true; }
      if (act === "save-committee" && state.remote) { this.saveCommittee(t.dataset.id); return true; }
      if (act === "submit-committee" && state.remote) { this.submitCommittee(t.dataset.id); return true; }
      if (act === "save-owner" && state.remote) { this.saveOwner(t.dataset.id); return true; }
      if (act === "send-statement" && state.remote) { this.sendStatement(t.dataset.id); return true; }
      if (act === "send-job-report" && state.remote) { this.sendJobReport(t.dataset.id); return true; }
      if (act === "toggle-favourite" && state.remote) { this.toggleFavourite(t.dataset.id); return true; }
      if (act === "save-favourite-note" && state.remote) { this.saveFavouriteNote(t.dataset.id); return true; }
      if (act === "send-invite" && state.remote) { this.sendInvite(); return true; }
      if (act === "submit-support" && state.remote) { this.submitSupport(); return true; }
      if (act === "office-resolve-support" && state.remote) { this.officeResolveSupport(t.dataset.id); return true; }
      if (act === "save-standing-limit" && state.remote) { this.saveStandingLimit(t.dataset.id); return true; }
      if (act === "open-owner-approval" && state.remote) { this.openOwnerApproval(t.dataset.id); return true; }
      if (act === "save-owner-approval" && state.remote) { this.saveOwnerApproval(); return true; }
      if (act === "open-owner-link-send" && state.remote) { this.openOwnerLinkSend(t.dataset.job, t.dataset.quote); return true; }
      if (act === "send-owner-link" && state.remote) { this.sendOwnerLink(t.dataset.job, t.dataset.quote); return true; }
      if (act === "cancel-owner-link" && state.remote) { this.cancelOwnerLink(t.dataset.id); return true; }
      if (act === "resend-owner-link" && state.remote) { this.resendOwnerLink(t.dataset.id); return true; }
      return false;
    },
    scheduleProfile() {
      const self = this;
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(function () { self.saveProfile(); }, 400);
    },
    async register() {
      const api = hooks();
      const auth = api.state.auth;
      const res = await call("POST", "/api/register", {
        kind: auth.kind,
        role: auth.kind === "contractor" ? "contractor" : auth.role,
        name: auth.name,
        email: auth.email,
        mobile: auth.mobile,
        businessName: auth.businessName,
        password: auth.password,
        confirm: auth.confirm,
        agree: auth.agree
      });
      if (!res.ok) { api.toast(res.json.error || "The account could not be created."); return; }
      api.state.pendingEmail = auth.email;
      api.state.checkMessage = res.json.message;
      api.state.verifyLink = res.json.devLink || "";
      api.state.screen = "checkmail";
      api.render();
    },
    async signin() {
      const api = hooks();
      const auth = api.state.auth;
      const res = await call("POST", "/api/login", { email: auth.email, password: auth.password, keep: auth.keep !== false });
      if (!res.ok) { api.toast(res.json.error || "The email or password is not right."); return; }
      rememberEmail(auth.email);
      auth.password = "";
      api.toast("Signed in.");
      await this.refresh();
    },
    async forgot() {
      const api = hooks();
      const res = await call("POST", "/api/forgot-password", { email: api.state.auth.email });
      api.toast(res.json.message || res.json.error || "If an account uses that email, a reset link is on its way.");
    },
    async resend() {
      const api = hooks();
      const res = await call("POST", "/api/resend-verification", { email: api.state.pendingEmail || api.state.auth.email });
      if (res.json.devLink) api.state.verifyLink = res.json.devLink;
      api.toast(res.json.message || "If that account is waiting, a new link is on its way.");
      if (res.json.devLink) api.render();
    },
    async reset() {
      const api = hooks();
      const auth = api.state.auth;
      const res = await call("POST", "/api/reset-password", { token: auth.token, password: auth.password, confirm: auth.confirm });
      if (!res.ok) { api.toast(res.json.error || "That reset link has expired."); return; }
      auth.password = "";
      auth.confirm = "";
      api.toast(res.json.message);
      api.state.screen = "signin";
      history.replaceState(null, "", "/");
      api.render();
    },
    async loadAiUsage() {
      const res = await call("GET", "/api/ai/usage");
      if (res.ok) hooks().state.aiUsage = res.json;
    },
    async saveLook(look) {
      const api = hooks();
      const res = await call("PATCH", "/api/owner/settings", { designTheme: look });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Only the owner can save the look."); return; }
      api.state.look = normalizeDesignTheme(res.json.designTheme || look);
      api.state.lookTry = "";
      try { sessionStorage.removeItem("strata-look-try"); } catch (err) { /* storage unavailable */ }
      api.toast("Saved this look for everyone.");
      api.render();
    },
    async openChloe() {
      const api = hooks();
      const res = await call("GET", "/api/ai/persona");
      if (res.ok) api.state.chloePersona = res.json;
      api.state.chloeOpen = true;
      api.render();
    },
    async sendChloe(text) {
      const api = hooks();
      const message = String(text || "").trim();
      if (!message) return;
      const state = api.state;
      state.chloeLog = state.chloeLog || [];
      state.chloeLog.push({ mine: true, text: message });
      const building = (state.buildings || [])[0];
      const res = await call("POST", "/api/ai/chat", { message: message, buildingId: building && building.id });
      if (!res.ok) state.chloeLog.push({ text: (res.json && res.json.error) || "Chloe could not answer." });
      else state.chloeLog.push({ text: res.json.text, disclaimer: res.json.disclaimer, citations: res.json.citations, prefill: res.json.prefill });
      state.chloeOpen = true;
      api.render();
    },
    useChloe() {
      const api = hooks();
      const last = (api.state.chloeLog || []).filter(item => !item.mine).pop();
      if (!last) return;
      if (!api.state.draft) api.state.draft = {};
      api.state.draft.instructions = last.text;
      call("POST", "/api/ai/decision", { helper: "chloe", action: "use_prefill", excerpt: String(last.text || "").slice(0, 200) });
      api.toast("Filled the draft. You still press the real button. Nothing was sent.");
    },
    copyChloe() {
      const api = hooks();
      const last = (api.state.chloeLog || []).filter(item => !item.mine).pop();
      if (!last || !navigator.clipboard) return;
      navigator.clipboard.writeText(last.text);
      call("POST", "/api/ai/decision", { helper: "chloe", action: "copy", excerpt: String(last.text || "").slice(0, 200) });
    },
    async voteChloe(vote) {
      const api = hooks();
      const lastUser = (api.state.chloeLog || []).filter(item => item.mine).pop();
      let correction = "";
      if (vote === "down") correction = window.prompt("What was wrong? (optional but helps the owner review list)") || "";
      await call("POST", "/api/ai/feedback", { vote: vote, correction: correction, messageExcerpt: lastUser ? lastUser.text.slice(0, 300) : "" });
      hooks().toast(vote === "up" ? "Marked helpful." : "Marked not helpful. The owner can review it.");
    },
    async officeSaveAiCap() {
      const input = document.querySelector("[data-field='office.platformAiCapCents']");
      const capCents = Math.round(Number(input && input.value));
      const res = await call("PATCH", "/api/owner/ai/cap", { capCents: capCents });
      hooks().toast(res.ok ? "Saved the platform AI budget." : ((res.json && res.json.error) || "Not saved."));
      if (res.ok) await this.officeSection("ai");
    },
    async chloeApproveKnowledge(id) {
      const res = await call("POST", "/api/owner/chloe/knowledge/" + id + "/approve", {});
      hooks().toast(res.ok ? "Approved for Chloe to use." : ((res.json && res.json.error) || "Not approved."));
      if (res.ok) await this.officeSection("chloe-review");
    },
    async chloeRejectKnowledge(id) {
      const res = await call("POST", "/api/owner/chloe/knowledge/" + id + "/reject", {});
      hooks().toast(res.ok ? "Rejected." : ((res.json && res.json.error) || "Not saved."));
      if (res.ok) await this.officeSection("chloe-review");
    },
    async chloeRunRegression() {
      const res = await call("POST", "/api/owner/chloe/regression/run", {});
      if (!res.ok) { hooks().toast((res.json && res.json.error) || "Test did not run."); return; }
      hooks().toast(res.json.passed ? "Weekly source test passed." : "Test failed — check review list.");
    },
    async saveAssistant() {
      const api = hooks();
      const input = document.querySelector("[data-field='assistant.name']");
      const res = await call("PATCH", "/api/me/assistant", { name: input ? input.value : "", tone: api.state.assistantTone || "friendly" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "That name was not saved."); return; }
      api.state.chloePersona = res.json;
      api.toast("Saved " + res.json.name + ".");
    },
    async pauseWebSearch() {
      if (!window.confirm("Pause web search? This is the emergency stop.")) return;
      const reason = window.prompt("Reason") || "";
      const res = await call("POST", "/api/owner/web-search", { enabled: false, confirm: true, reason: reason });
      hooks().toast((res.json && (res.json.error || (res.json.emergency ? "Web search is paused." : "Saved."))) || "Done.");
    },
    async loadMemory() {
      const res = await call("GET", "/api/ai/memory");
      const box = document.getElementById("memory-list");
      if (box && res.ok) box.textContent = (res.json.memory || []).map(item => item.body).join(" · ") || "Nothing saved.";
    },
    async openAssistant() {
      const api = hooks();
      const state = api.state;
      await this.loadAiUsage();
      state.history = [];
      state.screen = "assistant";
      state.title = "AI Assistant";
      api.render();
    },
    async runAssistant(helper) {
      const api = hooks();
      const state = api.state;
      const report = (state.residentReports || [])[0];
      const job = state.ctx && state.ctx.id ? { id: state.ctx.id } : (state.jobs || [])[0];
      const building = (state.buildings || []).find(item => item.id === state.preferredBuildingId) || (state.buildings || [])[0];
      const body = {};
      if (helper === "triage" || helper === "job-draft" || helper === "reply-draft") body.reportId = report && report.id;
      if (helper === "quote-compare" || helper === "committee" || helper === "budget-warning" || helper === "contractor-quote" || helper === "contractor-reply") body.jobId = job && job.id;
      if (helper === "reply-draft") body.audience = "resident";
      if (helper === "handover") body.buildingId = building && building.id;
      if (helper === "missing-info") {
        body.title = (state.draft && state.draft.title) || "";
        body.area = (state.draft && state.draft.area) || "";
        body.instructions = (state.draft && state.draft.instructions) || "";
      }
      if (helper === "paperwork") body.documentId = state.aiDocumentId || "";
      const res = await call("POST", "/api/ai/" + helper, body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The draft was not prepared."); return; }
      state.aiResult = res.json;
      await this.loadAiUsage();
      api.render();
    },
    async openOffice() {
      const api = hooks();
      api.state.screen = "office";
      api.state.title = "Back office";
      await this.officeSection("dashboard");
    },
    async officeSection(section) {
      const api = hooks();
      const path = {
        dashboard: "/api/owner/dashboard",
        overview: "/api/owner/overview",
        support: "/api/owner/support-enquiries",
        users: "/api/owner/users",
        buildings: "/api/owner/buildings",
        jobs: "/api/owner/jobs",
        payments: "/api/owner/payments",
        overdue: "/api/owner/overdue-payments",
        documents: "/api/owner/documents",
        places: "/api/owner/places",
        ai: "/api/owner/ai",
        "chloe-review": "/api/owner/chloe/review",
        settings: "/api/owner/holidays",
        sources: "/api/owner/sources",
        audit: "/api/owner/audit"
      }[section] || "/api/owner/overview";
      const res = await call("GET", path);
      if (!res.ok) { api.toast((res.json && res.json.error) || "That section is not available."); return; }
      if (section === "settings") {
        const money = await call("GET", "/api/owner/settings");
        if (money.ok) {
          api.state.owner.gstOnFee = !!money.json.gstOnFee;
          api.state.officeTradeLicence = money.json.tradeLicenceTrades || [];
          api.state.officeMinCoverMillions = money.json.minCoverMillions != null ? money.json.minCoverMillions : 5;
          api.state.officeAssetsProperty = !!money.json.assetsEnabledProperty;
        }
      }
      api.state.officeSection = section;
      api.state.officeData = res.json;
      api.state.screen = "office";
      api.render();
    },
    async officeSuspend(id, suspend) {
      if (!window.confirm(suspend ? "Suspend this account?" : "Reactivate this account?")) return;
      const reason = window.prompt("Reason") || "";
      const res = await call("POST", "/api/owner/users/" + id + "/suspend", { suspended: suspend, reason: reason });
      if (!res.ok) { hooks().toast((res.json && res.json.error) || "That account was not changed."); return; }
      await this.officeSection("users");
    },
    async officeReset(id) {
      const res = await call("POST", "/api/owner/users/" + id + "/send-reset", {});
      hooks().toast((res.json && (res.json.message || res.json.error)) || "Done.");
    },
    async officePause(id, pause) {
      if (!window.confirm(pause ? "Pause this payout?" : "Resume this payout?")) return;
      const reason = window.prompt("Reason") || "";
      const res = await call("POST", "/api/owner/payments/" + id + "/pause", { paused: pause, reason: reason });
      if (!res.ok) { hooks().toast((res.json && res.json.error) || "That payout was not changed."); return; }
      await this.officeSection("payments");
    },
    async officeDisableCode(id) {
      if (!window.confirm("Disable this QR code?")) return;
      const res = await call("POST", "/api/owner/places/" + id + "/active", { active: false });
      if (!res.ok) { hooks().toast((res.json && res.json.error) || "That code was not changed."); return; }
      await this.officeSection("places");
    },
    async officeSavePropertyAssets() {
      const api = hooks();
      const res = await call("PATCH", "/api/owner/settings", { assetsEnabledProperty: !!api.state.officeAssetsProperty });
      if (!res.ok) { api.toast((res.json && res.json.error) || "That setting was not saved."); return; }
      api.state.officeAssetsProperty = !!res.json.assetsEnabledProperty;
      api.toast(res.json.assetsEnabledProperty ? "Property managers can use equipment." : "Property managers cannot use equipment.");
      api.render();
    },
    async officeSaveMinCover() {
      const api = hooks();
      const millions = Math.round(Number(api.state.officeMinCoverMillions));
      if (!Number.isFinite(millions) || millions < 5) {
        api.toast("Minimum cover is at least $5 million.");
        return;
      }
      const res = await call("PATCH", "/api/owner/settings", { minCoverCents: millions * 100_000_000 });
      if (!res.ok) { api.toast((res.json && res.json.error) || "That minimum was not saved."); return; }
      api.state.officeMinCoverMillions = res.json.minCoverMillions;
      api.toast("Minimum insurance set to $" + res.json.minCoverMillions + " million.");
      api.render();
    },
    async officeTradeLicence(tradeId, requires) {
      const api = hooks();
      const rules = {};
      (api.state.officeTradeLicence || []).forEach(row => { rules[row.id] = row.id === tradeId ? requires : row.requiresLicence; });
      const res = await call("PATCH", "/api/owner/settings", { tradeLicenceRules: rules });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Those trade rules were not saved."); return; }
      api.state.officeTradeLicence = res.json.tradeLicenceTrades || [];
      api.render();
    },
    async officeDocReview(id, decision) {
      const note = window.prompt(decision === "rejected" ? "Short reason for the contractor" : "Note (optional)", decision === "checked" ? "Approved." : "") || "";
      if (decision === "rejected" && note.trim().length < 3) { hooks().toast("Add a short reason."); return; }
      const res = await call("POST", "/api/owner/documents/" + id + "/review", { decision: decision, note: note.trim() });
      if (!res.ok) { hooks().toast((res.json && res.json.error) || "That document was not reviewed."); return; }
      hooks().toast(res.json.contractorBadge || "Saved.");
      await this.officeSection("documents");
    },
    async openReports() {
      const api = hooks();
      const state = api.state;
      await loadResident();
      if (state.screen !== "reports") {
        state.history.push({ screen: state.screen, ctx: Object.assign({}, state.ctx || {}), step: state.step, title: state.title });
        state.screen = "reports";
        state.title = "Resident reports";
      }
      api.render();
    },
    openNeedsYou(key) {
      const api = hooks();
      if (typeof api.openNeedsYou === "function") api.openNeedsYou(key);
    },
    async createCode() {
      const api = hooks();
      const draft = api.state.qrDraft || {};
      if (!draft.buildingId) { api.toast("Choose a building."); return; }
      const res = await call("POST", "/api/buildings/" + draft.buildingId + "/places", { name: draft.name || "", level: draft.level || "", kind: "other" });
      if (!res.ok) { api.toast(res.json.error || "The code was not created."); return; }
      api.state.qrDraft.name = "";
      api.state.qrDraft.level = "";
      await loadResident();
      api.toast("QR code created.");
      api.render();
    },
    async setCodeActive(id, active) {
      const api = hooks();
      const res = await call("POST", "/api/places/" + id + "/active", { active: active });
      if (!res.ok) { api.toast(res.json.error || "That code was not changed."); return; }
      await loadResident();
      api.render();
    },
    async replaceCode(id) {
      const api = hooks();
      const res = await call("POST", "/api/places/" + id + "/replace", {});
      if (!res.ok) { api.toast(res.json.error || "A new code was not made."); return; }
      await loadResident();
      api.toast("The old code is off. Use the new one.");
      api.render();
    },
    async openReport(id) {
      const api = hooks();
      const res = await call("GET", "/api/reports/" + id);
      if (!res.ok) { api.toast(res.json.error || "That report is not on your account."); return; }
      api.state.reportOpenId = id;
      api.state.reportDetail = res.json.report;
      api.render();
    },
    async convertReport(id) {
      const api = hooks();
      const res = await call("POST", "/api/reports/" + id + "/convert", {});
      if (!res.ok) { api.toast(res.json.error || "That report was not turned into a job."); return; }
      await loadJobs();
      await loadResident();
      api.toast("The report is now a job. Contractors can make an offer.");
      api.render();
    },
    async dismissReport(id) {
      const api = hooks();
      const res = await call("POST", "/api/reports/" + id + "/dismiss", {});
      if (!res.ok) { api.toast(res.json.error || "That report was not dismissed."); return; }
      await loadResident();
      api.toast("Report dismissed.");
      api.render();
    },
    async signOut() {
      await call("POST", "/api/logout", {});
      hooks().state.screen = "welcome";
      await this.refresh();
      hooks().toast("Signed out of this device.");
    },
    async signOutAll() {
      await call("POST", "/api/me/sessions/sign-out-all", {});
      hooks().state.screen = "welcome";
      await this.refresh();
      hooks().toast("Signed out of every device.");
    },
    schedulePrefs() {
      const self = this;
      clearTimeout(this.prefTimer);
      this.prefTimer = setTimeout(function () { self.savePrefs(); }, 300);
    },
    async savePrefs() {
      const state = hooks().state;
      if (!state.account || state.account.role === "contractor" || state.account.role === "platform_owner") return;
      const now = new Date();
      const noteCal = state.noteCal || { year: now.getFullYear(), month: now.getMonth() };
      const res = await call("PATCH", "/api/me/preferences", {
        buildingId: state.preferredBuildingId || "",
        calYear: state.cal && state.cal.year ? state.cal.year : now.getFullYear(),
        calMonth: state.cal && state.cal.month != null ? state.cal.month : now.getMonth(),
        noteYear: noteCal.year,
        noteMonth: noteCal.month,
        noteDay: state.noteDay && state.noteDay !== "all" ? state.noteDay : ""
      });
      if (!res.ok) hooks().toast(res.json.error || "Those preferences were not saved.");
    },
    async setRole(value) {
      const api = hooks();
      const role = ROLE[value];
      if (!role) return;
      const res = await call("PATCH", "/api/me", { role: role });
      if (!res.ok) { api.toast(res.json.error || "That role cannot be changed."); return; }
      api.state.account = Object.assign({}, api.state.account, res.json.user);
      api.state.account.banner = res.json.banner || api.state.account.banner;
      api.state.manager.role = res.json.user.managerRole;
      api.render({ keepScroll: true });
    },
    async saveProfile() {
      const api = hooks();
      if (!api.state.account || api.state.role !== "manager") return;
      const m = api.state.manager;
      const body = {
        name: m.name,
        mobile: m.phone,
        businessName: m.company,
        abn: m.abn,
        payment: m.payment,
        consent: !!m.consent
      };
      if (ROLE[m.role]) body.role = ROLE[m.role];
      const res = await call("PATCH", "/api/me", body);
      if (!res.ok) api.toast(res.json.error || "Could not save the profile.");
    },
    async changePassword() {
      const api = hooks();
      const auth = api.state.auth;
      const res = await call("POST", "/api/change-password", { current: auth.current, password: auth.password, confirm: auth.confirm });
      if (!res.ok) { api.toast(res.json.error || "The password was not changed."); return; }
      auth.current = "";
      auth.password = "";
      auth.confirm = "";
      api.toast(res.json.message);
      api.state.screen = "profile";
      api.state.title = "";
      api.render();
    },
    scheduleBuilding(id) {
      const self = this;
      clearTimeout(this.buildingTimer);
      this.buildingTimer = setTimeout(function () { self.saveBuildingFields(id); }, 500);
    },
    async saveBuildingFields(id) {
      const api = hooks();
      const building = api.state.buildings.find(item => item.id === id);
      if (!building) return;
      const body = {
        open: building.open,
        close: building.close,
        weekends: !!building.weekends,
        access: building.access,
        captureM: building.captureM,
        payer: building.payer || "accounts",
        paymentEmail: building.paymentEmail || "",
        paymentTermsDays: Number(building.paymentTermsDays == null ? 14 : building.paymentTermsDays)
      };
      if (api.state.manager.role === "property") body.quotesWanted = Number(building.quotesWanted || 1);
      else {
        const amounts = [building.tier1, building.tier2, building.tier3, building.q1, building.q2, building.q3];
        if (amounts.every(value => value !== "" && value != null && Number(value) > 0)) {
          body.tier1 = Number(building.tier1);
          body.tier2 = Number(building.tier2);
          body.tier3 = Number(building.tier3);
          body.q1 = Number(building.q1);
          body.q2 = Number(building.q2);
          body.q3 = Number(building.q3);
          body.keepTiers = true;
        }
        const mb = building.annualMaintenanceBudget;
        const bs = building.budgetYearStarts || "";
        if ((mb === "" || mb == null) && !bs) {
          body.annualMaintenanceBudget = "";
          body.budgetYearStarts = "";
        } else if (mb !== "" && mb != null && Number(mb) > 0 && bs) {
          body.annualMaintenanceBudget = Number(mb);
          body.budgetYearStarts = bs;
        }
      }
      const res = await call("PATCH", "/api/buildings/" + id, body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The building was not updated."); return; }
      if (res.json && res.json.building) {
        building.tiersConfirmed = !!res.json.building.tiersConfirmed;
        building.tier1 = res.json.building.tier1;
        building.q1 = res.json.building.q1;
        building.tier2 = res.json.building.tier2;
        building.q2 = res.json.building.q2;
        building.tier3 = res.json.building.tier3;
        building.q3 = res.json.building.q3;
        building.annualMaintenanceBudget = res.json.building.annualMaintenanceBudget;
        building.budgetYearStarts = res.json.building.budgetYearStarts || "";
        api.render({ keepScroll: true });
      }
    },
    async postDraft() {
      const api = hooks();
      const draft = api.state.draft;
      if (api.state.editingJobId) {
        const res = await call("PATCH", "/api/jobs/" + api.state.editingJobId, {
          title: draft.title,
          area: draft.area,
          tradeId: draft.tradeId,
          instructions: draft.instructions,
          urgency: draft.urgency,
          deadline: draft.date,
          date: draft.date,
          locationId: draft.locationId || "",
          assetId: draft.assetId || "",
          assetName: draft.assetName || ""
        });
        if (!res.ok) { api.toast((res.json && res.json.error) || "The request was not updated."); return; }
        api.state.editingJobId = "";
        api.state.draft = null;
        await loadJobs();
        api.state.history = [];
        api.state.screen = "job";
        api.state.ctx = { id: res.json.job.id };
        api.state.title = res.json.job.title;
        api.toast("Request updated.");
        api.render();
        return;
      }
      const res = await call("POST", "/api/jobs", {
        buildingId: draft.buildingId,
        title: draft.title,
        area: draft.area,
        tradeId: draft.tradeId,
        instructions: draft.instructions,
        urgency: draft.urgency,
        deadline: draft.date,
        safety: draft.safety,
        photoCount: (draft.photos || []).length,
        date: draft.date,
        insurance: Number(draft.insurance),
        ownerApproval: !!draft.ownerApproval,
        locationId: draft.locationId || "",
        assetId: draft.assetId || "",
        assetName: draft.assetName || "",
        notifyFavourites: !!draft.notifyFavourites
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The request was not sent."); return; }
      api.state.draft = null;
      await loadJobs();
      api.state.history = [];
      api.state.screen = "job";
      api.state.ctx = { id: res.json.job.id };
      api.state.title = res.json.job.title;
      api.toast("Request posted.");
      api.render();
    },
    async sendOffer(jobId) {
      const api = hooks();
      const offer = api.state.offer || {};
      const person = api.state.contractors.find(item => item.id === api.state.meId) || {};
      const trades = person.trades && person.trades.length ? person.trades : ["plumbing"];
      const postcode = person.basePostcode || api.state.basePostcode || "";
      if (!/^\d{4}$/.test(postcode)) { api.toast("Add the postcode you work from on your profile."); return; }
      await call("PATCH", "/api/me/work", { trades: trades, basePostcode: postcode, gst: person.gst !== false });
      const scope = String(offer.scope || "").split(/\n/).map(line => line.trim()).filter(Boolean);
      const res = await call("POST", "/api/jobs/" + jobId + "/quotes", {
        price: Number(offer.price),
        scope: scope,
        date: offer.date,
        time: offer.time || "09:00",
        duration: offer.duration || "2h",
        note: offer.note || "",
        depositType: offer.depositType || "none"
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The offer was not sent."); return; }
      await loadJobs();
      api.toast("Offer sent.");
      api.render();
    },
    placeOfJob(jobId) {
      const job = hooks().state.jobs.find(item => item.id === jobId);
      return job && job.place ? job.place : {};
    },
    async arrival(jobId, status, eta) {
      const api = hooks();
      const job = api.state.jobs.find(item => item.id === jobId) || {};
      const place = this.placeOfJob(jobId);
      const res = await call("POST", "/api/jobs/" + jobId + "/arrival", {
        status, eta: Number(eta) || job.eta || 0, lat: place.lat, lng: place.lng, far: !!job.farDemo
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The arrival was not saved."); return; }
      await loadJobs();
      await loadInAppNotifications();
      api.toast(status === "arrived" ? "Arrival saved. You were " + res.json.distanceM + " m from the building." : "The manager can see this update.");
      api.render();
    },
    async disputeArrival(jobId) {
      const api = hooks();
      const reason = String(api.state.arrivalDisputeReason || "").trim();
      if (!reason) { api.toast("Write a short reason."); return; }
      const res = await call("POST", "/api/jobs/" + jobId + "/dispute-arrival", { reason });
      if (!res.ok) { api.toast((res.json && res.json.error) || "That was not saved."); return; }
      api.state.arrivalDisputeReason = "";
      await loadJobs();
      await loadInAppNotifications();
      api.toast("Recorded. The deposit payout is paused.");
      api.render();
    },
    async letIn(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/let-in", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "That update was not saved."); return; }
      await loadJobs();
      api.toast("They can start the safety check.");
      api.render();
    },
    async answerSafety(index, value) {
      const api = hooks();
      const job = api.state.jobs.find(item => item.id === api.state.ctx.id);
      if (!job) return;
      job.safetyOnSite = job.safetyOnSite || [null, null, null, null, null];
      job.safetyOnSite[Number(index)] = value;
      const res = await call("POST", "/api/jobs/" + job.id + "/safety", { answers: job.safetyOnSite });
      if (!res.ok) api.toast((res.json && res.json.error) || "The safety answer was not saved.");
      else await loadJobs();
      api.render();
    },
    async startWork(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/start", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The work was not started."); return; }
      await loadJobs();
      api.toast("Work started. The safety answers are saved.");
      api.render();
    },
    async stopUnsafe(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/unsafe", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The job was not stopped."); return; }
      await loadJobs();
      api.toast("Work stopped. There is no penalty and no strike.");
      api.render();
    },
    async saveChallengePhoto(jobId, data) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/challenge-evidence", { data: data || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The photo was not saved."); return; }
      await loadJobs();
      api.toast("Challenge photo saved.");
      api.render();
    },
    async saveEvidence(jobId, stage, kind, data) {
      const api = hooks();
      const job = api.state.jobs.find(item => item.id === jobId) || {};
      const place = this.placeOfJob(jobId);
      const res = await call("POST", "/api/jobs/" + jobId + "/evidence", {
        stage, kind, lat: place.lat, lng: place.lng, far: !!job.farDemo, data: data || ""
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The evidence was not saved."); return; }
      await loadJobs();
      api.toast("Saved, " + res.json.distanceM + " m from the building.");
      api.render();
    },
    captureFile(input) {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => this.saveEvidence(input.dataset.id, input.dataset.stage, input.dataset.capture, reader.result);
      reader.readAsDataURL(file);
    },
    challengePhoto(input) {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => this.saveChallengePhoto(input.dataset.challenge, reader.result);
      reader.readAsDataURL(file);
    },
    async challengeWork(jobId) {
      const api = hooks();
      const job = api.state.jobs.find(item => item.id === jobId);
      const quote = (api.state.quotes || []).find(item => job && item.id === job.awardedQuoteId);
      const picks = [];
      ((quote && quote.scope) || []).forEach((item, index) => {
        if (api.state.challengePicks && api.state.challengePicks[index]) picks.push(item);
      });
      const res = await call("POST", "/api/jobs/" + jobId + "/challenge", { items: picks, note: api.state.challengeNote || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The challenge was not saved."); return; }
      api.state.challengePicks = {};
      api.state.challengeNote = "";
      await loadJobs();
      api.toast(res.json.stage === "fix2" ? "Final fix requested." : "Fix requested.");
      api.render();
    },
    async requestVariation(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/variations", { amount: Number(api.state.variationAmount), reason: api.state.variationReason || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The extra work was not requested."); return; }
      api.state.variationAmount = "";
      api.state.variationReason = "";
      await loadJobs();
      api.toast("Asked for " + res.json.number + ".");
      api.render();
    },
    async decideVariation(jobId, variationId, decision) {
      const api = hooks();
      const body = decision === "decline" ? { reason: api.state.variationDecline || "" } : {};
      const res = await call("POST", "/api/jobs/" + jobId + "/variations/" + variationId + "/" + decision, body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "That extra work was not updated."); return; }
      await loadJobs();
      api.toast(decision === "approve" ? "Extra work approved." : "Extra work declined.");
      api.render();
    },
    uploadInvoice(input) {
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      const api = hooks();
      reader.onload = async () => {
        const res = await call("POST", "/api/jobs/" + input.dataset.invoice + "/invoice-file", {
          number: api.state.invoiceNumber || "",
          amount: Number(api.state.invoiceAmount),
          fileName: file.name,
          data: reader.result
        });
        if (!res.ok) { api.toast((res.json && res.json.error) || "The invoice was not uploaded."); return; }
        await loadJobs();
        api.toast(res.json.held ? "Invoice uploaded. It is above the agreed price, so it is held." : "Invoice uploaded.");
        api.render();
      };
      reader.readAsDataURL(file);
    },
    async makeRequest(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/payment-requests", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The payment request was not prepared."); return; }
      await loadJobs();
      api.toast("Payment request " + res.json.number + " prepared.");
      api.render();
    },
    async sendRequest(jobId, requestId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/payment-requests/" + requestId + "/send", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The payment request was not sent."); return; }
      await loadJobs();
      api.toast(res.json.status === "sent" ? "Payment request sent." : "Payment request updated.");
      api.render();
    },
    async payRequest(jobId, requestId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/payment-requests/" + requestId + "/pay", {
        idempotencyKey: "pay-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
      });
      await loadJobs();
      if (res.status === 402 || (res.json && res.json.failed)) {
        api.toast("Payment failed. Nothing was taken. You can try again.");
        api.render();
        return;
      }
      if (!res.ok) { api.toast((res.json && res.json.error) || "The payment was not recorded."); return; }
      const paid = res.json.paid || (res.json.status === "succeeded");
      api.toast(res.json.repeated ? "That payment was already recorded." : (paid ? "Stripe has confirmed the payment." : "Stripe is holding this payment. It is not paid until Stripe confirms it."));
      api.render();
    },
    async closeJob(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/close", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The job was not closed."); return; }
      await loadJobs();
      api.toast("Job closed. The records stay.");
      api.render();
    },
    async openHelp() {
      const api = hooks();
      const res = await call("GET", "/api/help");
      if (res.ok) api.state.help = res.json;
      if (!api.state.supportDraft) api.state.supportDraft = { category: "general", description: "" };
      api.state.screen = "help";
      api.state.title = "Help and support";
      api.render();
    },
    async submitSupport() {
      const api = hooks();
      const draft = api.state.supportDraft || {};
      const input = document.querySelector("[data-support-attachment]");
      let body = { category: draft.category || "general", description: draft.description || "" };
      const file = input && input.files && input.files[0];
      if (file) {
        if (file.size > 2 * 1024 * 1024) { api.toast("Keep the attachment under 2 MB."); return; }
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error("read"));
          reader.readAsDataURL(file);
        });
        body.attachment = data;
        body.attachmentName = file.name;
      }
      const res = await call("POST", "/api/support-enquiries", body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The message was not saved."); return; }
      api.state.supportLastReference = res.json.reference;
      api.state.supportDraft = { category: "general", description: "" };
      api.toast(res.json.message || "Message saved.");
      api.render();
    },
    async officeResolveSupport(id) {
      const api = hooks();
      const res = await call("POST", "/api/owner/support-enquiries/" + id + "/resolve", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "Not updated."); return; }
      await this.officeSection("support");
    },
    async loadOwnerApprovals(buildingId) {
      const api = hooks();
      const res = await call("GET", "/api/buildings/" + buildingId + "/owner-approvals");
      if (!res.ok) return;
      api.state.ownerApprovals = api.state.ownerApprovals || {};
      api.state.ownerApprovals[buildingId] = res.json.approvals || [];
    },
    async saveStandingLimit(id) {
      const api = hooks();
      const building = api.state.buildings.find(b => b.id === id);
      const raw = building && (building.ownerStandingLimitDraft != null ? building.ownerStandingLimitDraft : (building.ownerStandingLimitCents != null ? building.ownerStandingLimitCents / 100 : ""));
      const body = raw === "" || raw == null ? { ownerStandingLimit: null } : { ownerStandingLimit: Number(raw) };
      const res = await call("PATCH", "/api/buildings/" + id + "/owner-standing-limit", body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "Limit not saved."); return; }
      if (building) building.ownerStandingLimitCents = res.json.ownerStandingLimitCents;
      api.toast("Standing limit saved.");
      api.render({ keepScroll: true });
    },
    async openOwnerApproval(buildingId) {
      const api = hooks();
      api.state.ownerApprovalDraft = { buildingId: buildingId, status: "received", approvedAmount: "", approvedOn: "", note: "", jobId: "" };
      api.state.screen = "owner-approval";
      api.state.title = "Record owner approval";
      api.render();
    },
    async openOwnerLinkSend(jobId, quoteId) {
      const api = hooks();
      const res = await call("GET", "/api/jobs/" + jobId + "/quotes/" + quoteId + "/owner-approval-preview");
      if (!res.ok) { api.toast((res.json && res.json.error) || "That preview is not available."); return; }
      api.state.ownerLinkPreview = res.json;
      api.state.ownerLinkDraft = {
        expiryDays: 7,
        ownerEmail: (res.json.preview && res.json.preview.ownerEmail) || ""
      };
      api.state.ownerLinkDevUrl = "";
      api.state.history.push({ screen: api.state.screen, ctx: Object.assign({}, api.state.ctx || {}), step: api.state.step, title: api.state.title });
      api.state.screen = "owner-approval-send";
      api.state.ctx = { jobId: jobId, quoteId: quoteId };
      api.state.title = "Ask owner to approve";
      api.render();
    },
    async sendOwnerLink(jobId, quoteId) {
      const api = hooks();
      const draft = api.state.ownerLinkDraft || {};
      const res = await call("POST", "/api/jobs/" + jobId + "/quotes/" + quoteId + "/owner-approval-link", {
        ownerEmail: draft.ownerEmail,
        expiryDays: Number(draft.expiryDays || 7)
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The link was not sent."); return; }
      api.state.ownerLinkDevUrl = res.json.devLink || "";
      api.toast(res.json.emailSent ? "Email sent to the owner." : "Request saved. Email is not connected in this environment.");
      await this.openOwnerLinkSend(jobId, quoteId);
    },
    async cancelOwnerLink(id) {
      const api = hooks();
      const res = await call("POST", "/api/owner-approval-link-requests/" + id + "/cancel", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "Not cancelled."); return; }
      const ctx = api.state.ctx || {};
      if (ctx.jobId && ctx.quoteId) await this.openOwnerLinkSend(ctx.jobId, ctx.quoteId);
      else api.render();
    },
    async resendOwnerLink(id) {
      const api = hooks();
      const res = await call("POST", "/api/owner-approval-link-requests/" + id + "/resend", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "Not resent."); return; }
      api.state.ownerLinkDevUrl = res.json.devLink || "";
      api.toast(res.json.emailSent ? "Email resent." : "Resend recorded without email delivery.");
      const ctx = api.state.ctx || {};
      if (ctx.jobId && ctx.quoteId) await this.openOwnerLinkSend(ctx.jobId, ctx.quoteId);
    },
    async saveOwnerApproval() {
      const api = hooks();
      const d = api.state.ownerApprovalDraft || {};
      const input = document.querySelector("[data-owner-approval-file]");
      let body = {
        status: d.status || "received",
        approvedAmount: d.approvedAmount,
        approvedOn: d.approvedOn,
        note: d.note || "",
        jobId: d.jobId || ""
      };
      const file = input && input.files && input.files[0];
      if (file) {
        const data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error("read"));
          reader.readAsDataURL(file);
        });
        body.evidenceData = data;
        body.evidenceName = file.name;
      }
      const res = await call("POST", "/api/buildings/" + d.buildingId + "/owner-approvals", body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "Approval not saved."); return; }
      await this.loadOwnerApprovals(d.buildingId);
      api.state.screen = "reports";
      api.state.title = "Reports";
      api.toast("Owner approval recorded.");
      api.render();
    },
    async openNotify() {
      const api = hooks();
      const res = await call("GET", "/api/me/notifications");
      if (res.ok) {
        api.state.notify = { channels: res.json.channels, events: res.json.events };
        api.state.notifyMeta = {
          scheduleApproved: !!res.json.scheduleApproved,
          quietDefaults: res.json.quietDefaults || null
        };
      }
      api.state.screen = "notify";
      api.state.title = "Notification settings";
      api.render();
    },
    async saveNotify() {
      const api = hooks();
      const prefs = api.state.notify || { channels: {}, events: {} };
      const res = await call("PATCH", "/api/me/notifications", { channels: prefs.channels, events: prefs.events });
      if (!res.ok) api.toast((res.json && res.json.error) || "Those notification settings were not saved.");
    },
    async enablePush() {
      const api = hooks();
      const key = await call("GET", "/api/push/vapid");
      if (key.ok && key.json.configured && navigator.serviceWorker && window.PushManager) {
        try {
          const reg = await navigator.serviceWorker.register("/sw.js");
          const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: vapidBytes(key.json.publicKey) });
          const json = sub.toJSON();
          const saved = await call("POST", "/api/me/push", { endpoint: json.endpoint, keys: json.keys });
          api.toast((saved.json && saved.json.message) || "Push is saved on this phone.");
          return;
        } catch (err) {
          api.toast("This phone did not turn push on.");
          return;
        }
      }
      const saved = await call("POST", "/api/me/push", { demo: true });
      api.toast((saved.json && saved.json.message) || "Push is saved on this account.");
    },
    async sendMessage(jobId, contractorId) {
      const api = hooks();
      const job = (api.state.jobs || []).find(item => item.id === jobId);
      const body = { text: api.state.messageDraft || "" };
      if (api.state.role !== "contractor") {
        if (!contractorId) {
          api.toast("Choose which contractor this message is for.");
          return;
        }
        body.contractorId = contractorId;
      }
      const res = await call("POST", "/api/jobs/" + jobId + "/messages", body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The message was not sent."); return; }
      api.state.messageDraft = "";
      await loadJobs();
      api.toast("Message sent.");
      api.render();
    },
    async saveGst(on) {
      const api = hooks();
      const res = await call("PATCH", "/api/owner/settings", { gstOnFee: !!on });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Only the owner can change GST on the fee."); return; }
      api.state.owner.gstOnFee = !!res.json.gstOnFee;
      api.toast(api.state.owner.gstOnFee ? "GST on the fee is on." : "GST on the fee is off.");
      api.render();
    },
    async returnInvoice(jobId, invoiceId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/invoices/" + invoiceId + "/return", { reason: api.state.invoiceNote || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The invoice was not sent back."); return; }
      await loadJobs();
      api.toast("Sent back to the contractor.");
      api.render();
    },
    async exportEvidence(jobId) {
      const api = hooks();
      const res = await fetch("/api/jobs/" + jobId + "/evidence.txt", { headers: { "x-requested-with": "StrataApp" } });
      if (!res.ok) { api.toast("The evidence record could not be exported."); return; }
      api.state.exportText = await res.text();
      api.render();
    },
    async submitWork(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/submit-work", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The work was not handed in."); return; }
      await loadJobs();
      api.toast(res.json.stage === "accepted" ? "Final fix submitted. The work counts as accepted." : "Work submitted. A reminder goes out when 24 hours are left.");
      api.render();
    },
    async acceptWork(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/accept", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The work was not accepted."); return; }
      await loadJobs();
      api.toast("Work accepted. The final invoice follows. Stripe has not released the money.");
      api.render();
    },
    async pay(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/payments", { idempotencyKey: "pay-" + jobId });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The payment was not started."); return; }
      api.toast(res.json.paid ? "Stripe has confirmed the payment." : "Stripe is holding this request. It is not paid until Stripe confirms it.");
      await loadJobs();
      api.render();
    },
    async declineQuote(quoteId) {
      const api = hooks();
      const quote = api.state.quotes.find(item => item.id === quoteId);
      if (!quote) return;
      const res = await call("POST", "/api/jobs/" + quote.jobId + "/quotes/" + quoteId + "/decline", { reason: (api.state.declineReason && api.state.declineReason[quoteId]) || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The quote was not declined."); return; }
      await loadJobs();
      api.toast("Quote declined.");
      api.render();
    },
    async undoDecline(quoteId) {
      const api = hooks();
      const quote = api.state.quotes.find(item => item.id === quoteId);
      if (!quote) return;
      const res = await call("POST", "/api/jobs/" + quote.jobId + "/quotes/" + quoteId + "/undo-decline", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The quote was not restored."); return; }
      await loadJobs();
      api.toast("Quote restored.");
      api.render();
    },
    async withdrawOffer(quoteId) {
      const api = hooks();
      const quote = api.state.quotes.find(item => item.id === quoteId);
      if (!quote) return;
      const res = await call("POST", "/api/jobs/" + quote.jobId + "/quotes/" + quoteId + "/withdraw", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The offer was not withdrawn."); return; }
      await loadJobs();
      api.toast("Offer withdrawn.");
      api.render();
    },
    async extendDeadline(jobId) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + jobId + "/extend-deadline", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The deadline was not extended."); return; }
      await loadJobs();
      api.toast("Quotes now wanted by " + res.json.quoteDeadline + ".");
      api.render();
    },
    async cancelJob(jobId) {
      const api = hooks();
      const reason = String(api.state.cancelReason || "").trim();
      const res = await call("POST", "/api/jobs/" + jobId + "/cancel", { reason: reason });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The job was not cancelled."); return; }
      api.state.cancelReason = "";
      await loadJobs();
      api.toast(res.json.strike ? "Cancelled. A strike was recorded." : "Cancelled. The job is open for quotes again.");
      api.render();
    },
    async doApprove(quoteId) {
      const api = hooks();
      const quote = api.state.quotes.find(item => item.id === quoteId);
      if (!quote) return;
      const body = { quoteId: quoteId };
      if (api.state.account && api.state.account.role === "property_manager") body.confirmOwnerAuthority = !!api.state.confirmOwnerAuthority;
      const res = await call("POST", "/api/jobs/" + quote.jobId + "/approve", body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The quote was not approved."); return; }
      await loadJobs();
      api.toast(res.json.stage === "approved" ? "Approved. The payment before the start is not paid yet." : "Approved. Nothing is paid before the work. Stripe has not been asked for money.");
      const booked = api.state.jobs.find(item => item.id === quote.jobId);
      api.state.history = [];
      api.state.screen = "job";
      api.state.ctx = { id: quote.jobId };
      api.state.title = booked ? booked.title : "Job";
      api.render();
    },
    async saveBuilding() {
      const api = hooks();
      const place = api.state.newBuilding || {};
      const res = await call("POST", "/api/buildings", {
        name: place.name,
        streetNumber: place.number,
        street: place.street,
        suburb: place.suburb,
        postcode: place.postcode,
        ocPlan: place.oc
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The building was not saved."); return; }
      api.toast(res.json.waiting ? res.json.message : (api.state.manager.role === "property" ? "Property saved." : "Building saved."));
      await loadBuildings();
      api.state.history = [];
      api.state.screen = "buildings";
      api.state.title = "";
      api.render();
    },
    async addNote() {
      const api = hooks();
      const text = String(api.state.noteDraft || "").trim();
      if (!text) { api.toast("Write a short note first."); return; }
      const res = await call("POST", "/api/notes", { text: text, date: api.state.noteDay || "" });
      if (!res.ok) { api.toast(res.json.error || "The note was not saved."); return; }
      api.state.noteDraft = "";
      api.state.noticeComposeExpanded = false;
      await loadNotes();
      api.toast("Notice added.");
      api.render();
    },
    async markInAppRead(noticeId) {
      const api = hooks();
      const id = String(noticeId || "").replace(/^ntf:/, "");
      if (!id) return;
      const res = await call("POST", "/api/notifications/" + encodeURIComponent(id) + "/read", {});
      const row = (api.state.inAppNotifications || []).find(item => item.id === id);
      if (row && res.ok) row.read_at = res.json.readAt || new Date().toISOString();
      try {
        const key = "strata-notice-reads";
        const map = JSON.parse(localStorage.getItem(key) || "{}");
        map["ntf:" + id] = Date.now();
        localStorage.setItem(key, JSON.stringify(map));
      } catch (err) { /* storage unavailable */ }
      api.render({ keepScroll: true });
    },
    async download() {
      const api = hooks();
      const res = await call("GET", "/api/me/export");
      if (!res.ok) { api.toast(res.json.error || "The file could not be prepared."); return; }
      const blob = new Blob([JSON.stringify(res.json, null, 2)], { type: "application/json" });
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = "strata-app-my-data.json";
      link.click();
      api.toast("Your data file has been downloaded.");
    },
    async loadReports() {
      const api = hooks();
      await loadReportState();
      if (api.state.account && api.state.account.role === "property_manager") {
        api.state.ownerApprovals = api.state.ownerApprovals || {};
        for (const building of (api.state.buildings || []).filter(b => b.world === "private")) {
          await this.loadOwnerApprovals(building.id);
        }
      }
      api.render();
    },
    async saveReportSchedule(schedule) {
      const api = hooks();
      const res = await call("PATCH", "/api/me/report-schedule", { schedule: schedule });
      api.toast(res.ok ? "Report schedule saved." : (res.json.error || "The schedule was not saved."));
      if (res.ok) api.state.reportSchedule = res.json.schedule;
      api.render();
    },
    async saveCommittee(id) {
      const api = hooks();
      const building = (api.state.buildings || []).find(item => item.id === id);
      if (!building) return;
      const res = await call("PATCH", "/api/buildings/" + id, { committeeEmails: building.committeeEmails || "" });
      api.toast(res.ok ? "Committee emails saved." : (res.json.error || "The emails were not saved."));
      if (res.ok) await loadBuildings();
      api.render();
    },
    async submitCommittee(id) {
      const api = hooks();
      const res = await call("POST", "/api/buildings/" + id + "/committee-report/submit", {});
      api.toast(res.ok ? "The Monthly Maintenance Report was sent. That copy stays as it was." : (res.json.error || "The report was not submitted."));
      if (res.ok) await this.loadReports();
    },
    async saveOwner(id) {
      const api = hooks();
      const building = (api.state.buildings || []).find(item => item.id === id);
      if (!building) return;
      const res = await call("PATCH", "/api/buildings/" + id, { ownerName: building.ownerName || "", ownerEmail: building.ownerEmail || "" });
      api.toast(res.ok ? "Owner details saved." : (res.json.error || "The owner details were not saved."));
      if (res.ok) await loadBuildings();
      api.render();
    },
    async sendStatement(id) {
      const api = hooks();
      const res = await call("POST", "/api/buildings/" + id + "/owner-statement/send", {});
      api.toast(res.ok ? "The owner statement was emailed." : (res.json.error || "The statement was not sent."));
      if (res.ok) await this.loadReports();
    },
    async loadLocations(buildingId) {
      const state = hooks().state;
      if (!buildingId) return;
      state.locationsByBuilding = state.locationsByBuilding || {};
      const res = await call("GET", "/api/buildings/" + buildingId + "/locations");
      if (res.ok) state.locationsByBuilding[buildingId] = res.json.locations || [];
    },
    async loadAssets(buildingId) {
      const state = hooks().state;
      if (!buildingId) return;
      state.assetsByBuilding = state.assetsByBuilding || {};
      const res = await call("GET", "/api/buildings/" + buildingId + "/assets");
      if (res.ok) state.assetsByBuilding[buildingId] = res.json.assets || [];
    },
    async openBuildingLocations(buildingId) {
      const api = hooks();
      await this.loadLocations(buildingId);
      api.state.history.push({ screen: api.state.screen, ctx: Object.assign({}, api.state.ctx || {}), step: api.state.step, title: api.state.title });
      api.state.ctx = { buildingId: buildingId };
      api.state.screen = "building-locations";
      api.state.title = "Locations";
      api.render();
    },
    async addLocation(buildingId) {
      const api = hooks();
      const draft = api.state.locationDraft || {};
      const res = await call("POST", "/api/buildings/" + buildingId + "/locations", { name: draft.name || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The location was not saved."); return; }
      api.state.locationDraft = { name: "" };
      await this.loadLocations(buildingId);
      api.toast("Location saved.");
      api.render();
    },
    async archiveLocation(id, buildingId) {
      const api = hooks();
      const res = await call("PATCH", "/api/buildings/" + buildingId + "/locations/" + id, { archived: true });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The location was not archived."); return; }
      await this.loadLocations(buildingId);
      api.toast("Location archived.");
      api.render();
    },
    async loadCalendar() {
      const api = hooks();
      const state = api.state;
      const res = await call("GET", "/api/me/calendar?year=" + state.cal.year + "&month=" + state.cal.month);
      if (res.ok) state.calendarFeed = res.json;
    },
    async openMaintenancePlans(buildingId) {
      const api = hooks();
      const id = buildingId || (api.state.ctx && api.state.ctx.buildingId) || (api.state.buildings[0] && api.state.buildings[0].id);
      if (id) {
        api.state.ctx = { buildingId: id };
        await this.loadMaintenancePlans(id);
      }
      api.state.screen = "maintenance-plans";
      api.state.title = "Planned maintenance";
      api.render();
    },
    async openBuildingMaintenance(buildingId) {
      const api = hooks();
      api.state.history.push({ screen: api.state.screen, ctx: Object.assign({}, api.state.ctx || {}), step: api.state.step, title: api.state.title });
      await this.openMaintenancePlans(buildingId);
    },
    async loadMaintenancePlans(buildingId) {
      const state = hooks().state;
      if (!buildingId) return;
      state.maintenancePlansByBuilding = state.maintenancePlansByBuilding || {};
      const res = await call("GET", "/api/buildings/" + buildingId + "/maintenance-plans");
      if (res.ok) state.maintenancePlansByBuilding[buildingId] = res.json.plans || [];
    },
    async addMaintenancePlan(buildingId) {
      const api = hooks();
      const draft = api.state.maintenancePlanDraft || {};
      const res = await call("POST", "/api/buildings/" + buildingId + "/maintenance-plans", {
        title: draft.title || "",
        tradeId: draft.tradeId || "other",
        intervalKind: draft.intervalKind || "yearly",
        intervalDays: Number(draft.intervalDays) || 30,
        firstDueOn: draft.firstDueOn || "",
        prepareDays: Number(draft.prepareDays ?? 14),
        notes: draft.notes || "",
        locationId: draft.locationId || "",
        assetId: draft.assetId || ""
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The plan was not saved."); return; }
      api.state.maintenancePlanDraft = { title: "", tradeId: "electrical", intervalKind: "yearly", intervalDays: 30, firstDueOn: "", prepareDays: 14, notes: "" };
      await this.loadMaintenancePlans(buildingId);
      api.toast("Plan saved.");
      api.render();
    },
    async patchMaintenancePlan(id, body) {
      const api = hooks();
      const res = await call("PATCH", "/api/maintenance-plans/" + id, body);
      if (!res.ok) { api.toast((res.json && res.json.error) || "The plan was not updated."); return; }
      const buildingId = res.json.plan && res.json.plan.buildingId;
      if (buildingId) await this.loadMaintenancePlans(buildingId);
      api.toast(body.status === "archived" ? "Plan archived." : body.status === "paused" ? "Plan paused." : "Plan updated.");
      api.render();
    },
    async publishJob(id) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + id + "/publish", {});
      if (!res.ok) { api.toast((res.json && res.json.error) || "The request was not posted."); return; }
      await loadJobs();
      api.toast("Quote request posted.");
      api.state.screen = "job";
      api.state.ctx = { id: id };
      api.render();
    },
    async openBuildingAssets(buildingId) {
      const api = hooks();
      await this.loadAssets(buildingId);
      api.state.history.push({ screen: api.state.screen, ctx: Object.assign({}, api.state.ctx || {}), step: api.state.step, title: api.state.title });
      api.state.ctx = { buildingId: buildingId };
      api.state.screen = "building-assets";
      api.state.title = "Equipment";
      api.render();
    },
    async addAsset(buildingId) {
      const api = hooks();
      const draft = api.state.assetDraft || {};
      const res = await call("POST", "/api/buildings/" + buildingId + "/assets", { name: draft.name || "", assetNumber: draft.assetNumber || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The equipment was not saved."); return; }
      api.state.assetDraft = { name: "", assetNumber: "" };
      await this.loadAssets(buildingId);
      api.toast("Equipment saved.");
      api.render();
    },
    async archiveAsset(id) {
      const api = hooks();
      const res = await call("PATCH", "/api/assets/" + id, { archived: true });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The equipment was not archived."); return; }
      api.toast("Equipment archived.");
      api.render();
    },
    async openAsset(id) {
      const api = hooks();
      const res = await call("GET", "/api/assets/" + id);
      if (!res.ok) { api.toast((res.json && res.json.error) || "That equipment is not available."); return; }
      const hist = await call("GET", "/api/assets/" + id + "/history");
      const a = res.json.asset;
      api.state.assetHistory = hist.ok ? (hist.json.history || []) : [];
      api.state.assetPhotos = res.json.photos || [];
      api.state.assetEdit = {
        make: a.make || "",
        model: a.model || "",
        serialNumber: a.serialNumber || "",
        warrantyExpiresOn: a.warrantyExpiresOn || ""
      };
      api.state.history.push({ screen: api.state.screen, ctx: Object.assign({}, api.state.ctx || {}), step: api.state.step, title: api.state.title });
      api.state.ctx = { id: id, asset: a };
      api.state.screen = "asset";
      api.state.title = a.name;
      api.render();
    },
    async saveAsset(id) {
      const api = hooks();
      const draft = api.state.assetEdit || {};
      const res = await call("PATCH", "/api/assets/" + id, {
        make: draft.make || "",
        model: draft.model || "",
        serialNumber: draft.serialNumber || "",
        warrantyExpiresOn: draft.warrantyExpiresOn || ""
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The details were not saved."); return; }
      if (api.state.ctx && api.state.ctx.id === id) api.state.ctx.asset = res.json.asset;
      api.toast("Equipment details saved.");
      api.render();
    },
    uploadAssetPhoto(input) {
      const file = input.files && input.files[0];
      input.value = "";
      if (!file) return;
      const assetId = input.dataset.assetPhoto;
      if (!assetId) return;
      const reader = new FileReader();
      const api = hooks();
      reader.onload = async () => {
        const res = await call("POST", "/api/assets/" + assetId + "/photos", { data: reader.result, filename: file.name });
        if (!res.ok) { api.toast((res.json && res.json.error) || "The photo was not saved."); return; }
        const view = await call("GET", "/api/assets/" + assetId);
        if (view.ok) {
          api.state.assetPhotos = view.json.photos || [];
          if (api.state.ctx && api.state.ctx.id === assetId) api.state.ctx.asset = view.json.asset;
        }
        api.toast("Photo saved.");
        api.render();
      };
      reader.readAsDataURL(file);
    },
    async loadBudgetCodes(buildingId) {
      const state = hooks().state;
      if (!buildingId) return;
      state.budgetCodesByBuilding = state.budgetCodesByBuilding || {};
      const res = await call("GET", "/api/buildings/" + buildingId + "/budget-codes");
      if (res.ok) state.budgetCodesByBuilding[buildingId] = res.json.codes || [];
    },
    async openBudgetCodes(buildingId) {
      const api = hooks();
      const state = api.state;
      await this.loadBudgetCodes(buildingId);
      state.history.push({ screen: state.screen, ctx: Object.assign({}, state.ctx || {}), step: state.step, title: state.title });
      state.ctx = { buildingId: buildingId };
      state.screen = "budget-codes";
      state.title = "Budget codes";
      api.render();
    },
    async addBudgetCode(buildingId) {
      const api = hooks();
      const draft = api.state.budgetCodeDraft || {};
      const res = await call("POST", "/api/buildings/" + buildingId + "/budget-codes", { name: draft.name || "", reference: draft.reference || "" });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The code was not saved."); return; }
      api.state.budgetCodeDraft = { name: "", reference: "" };
      await this.loadBudgetCodes(buildingId);
      api.toast("Budget code saved.");
      api.render();
    },
    async archiveBudgetCode(codeId, buildingId) {
      const api = hooks();
      const res = await call("PATCH", "/api/buildings/" + buildingId + "/budget-codes/" + codeId, { archived: true });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The code was not archived."); return; }
      await this.loadBudgetCodes(buildingId);
      api.toast("Code archived. History stays on reports.");
      api.render();
    },
    async saveJobBudgetCode(jobId) {
      const api = hooks();
      const pick = (api.state.jobBudgetCode && api.state.jobBudgetCode[jobId]) || "";
      const res = await call("PATCH", "/api/jobs/" + jobId + "/budget-code", { budgetCodeId: pick });
      if (!res.ok) { api.toast((res.json && res.json.error) || "The code was not saved."); return; }
      await loadJobs();
      api.toast("Budget code saved on the job.");
      api.render();
    },
    async sendJobReport(id) {
      const api = hooks();
      const res = await call("POST", "/api/jobs/" + id + "/job-report/send", {});
      api.toast(res.ok ? "The job report was emailed to the owner." : (res.json.error || "The job report was not sent."));
      if (res.ok) await this.loadReports();
    },
    loadContractorDirectory,
    async toggleFavourite(contractorUserId) {
      const api = hooks();
      const person = api.state.contractors.find(c => c.id === contractorUserId);
      if (!person) return;
      const noteField = api.state.favouriteNotes && api.state.favouriteNotes[contractorUserId];
      const note = noteField != null ? String(noteField) : (person.favouriteNote || "");
      const res = await call("PUT", "/api/me/contractor-favourites/" + contractorUserId, {
        favourite: !person.favourite,
        note: person.favourite ? "" : note
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Favourite not saved."); return; }
      await loadJobs();
      await loadContractorDirectory();
      api.toast(res.json.favourite ? "Added to favourites." : "Removed from favourites.");
      api.render();
    },
    async saveFavouriteNote(contractorUserId) {
      const api = hooks();
      const note = (api.state.favouriteNotes && api.state.favouriteNotes[contractorUserId]) != null
        ? String(api.state.favouriteNotes[contractorUserId])
        : "";
      const res = await call("PUT", "/api/me/contractor-favourites/" + contractorUserId, { favourite: true, note: note });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Note not saved."); return; }
      await loadJobs();
      await loadContractorDirectory();
      api.toast("Private note saved.");
      api.render();
    },
    async sendInvite() {
      const api = hooks();
      const d = api.state.inviteDraft || {};
      const res = await call("POST", "/api/me/contractor-invitations", {
        name: d.name,
        email: d.email,
        mobile: d.mobile || "",
        tradeId: d.tradeId || "plumbing",
        buildingId: d.buildingId || ""
      });
      if (!res.ok) { api.toast((res.json && res.json.error) || "Invitation not sent."); return; }
      const msg = res.json.emailSent ? "Invitation emailed." : (res.json.devLink ? "Email is off. Open the link shown in the server log or dev mailbox." : "Invitation saved.");
      if (res.json.devLink) console.log("Invite link:", res.json.devLink);
      api.toast(msg);
      api.state.history = [];
      api.state.screen = "contractors";
      api.state.title = "";
      await loadContractorDirectory();
      api.render();
    },
    async privacy(kind) {
      const api = hooks();
      const res = await call("POST", "/api/privacy-requests", { kind: kind || "copy", detail: "" });
      api.toast(res.ok ? res.json.message : (res.json.error || "The request was not saved."));
    },
    async uploadDocument(el) {
      const api = hooks();
      const state = api.state;
      const kind = el.dataset.docKind;
      const file = el.files && el.files[0];
      el.value = "";
      if (!file || !kind) return;
      if (!state.docDeclared) {
        api.toast("Tick the declaration before you upload.");
        return;
      }
      const dataBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || "").split(",")[1] || "");
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(file);
      });
      const payload = {
        kind,
        mime: file.type || "application/octet-stream",
        filename: file.name,
        dataBase64,
        declaration: true
      };
      if (kind === "insurance") payload.coverMillions = Number(state.docCoverMillions || 5);
      const res = await call("POST", "/api/documents", payload);
      if (!res.ok) {
        api.toast(res.json.error || "The document was not saved.");
        return;
      }
      api.toast(res.json.badge || "Document saved.");
      await loadContractorCompliance();
      await loadJobs();
      api.render();
    }
  };
})();
