const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'test-refresh-secret';
process.env.CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'demo';
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || 'test-key';
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || 'test-secret';

const Dentist = require('../models/Dentist');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const Session = require('../models/Session');
const Portfolio = require('../models/Portfolio');
const FixedSalary = require('../models/FixedSalary');
const Expense = require('../models/Expense');
const { analyticsCache } = require('../utils/cache');
const errorHandler = require('../middleware/errorHandler');
const { resolveEffectivePlan, FOUNDING_SHOWCASE_SLUGS } = require('../config/plans');

const subscriptionRoutes = require('../routes/subscriptionRoutes');
const adminRoutes = require('../routes/adminRoutes');
const portfolioRoutes = require('../routes/portfolioRoutes');
const patientRoutes = require('../routes/patientRoutes');
const clinicRoutes = require('../routes/clinicRoutes');
const analyticsRoutes = require('../routes/analyticsRoutes');

const DAY_MS = 86400000;
const ADMIN_ID = new mongoose.Types.ObjectId();
const DOC_ID = new mongoose.Types.ObjectId();
const CLINIC_ID = new mongoose.Types.ObjectId();
const FOUNDING_IDS = FOUNDING_SHOWCASE_SLUGS.map(() => new mongoose.Types.ObjectId());

const imgUrl = (dentistId, idx) =>
  `https://res.cloudinary.com/demo/image/upload/v1700000001/antigravity/portfolio/${dentistId}/case_${idx}.jpg`;

let dentists = new Map();
let clinics = new Map();
let patients = new Map();
let portfolios = new Map();

function signLongToken(dentistId) {
  return jwt.sign({ id: String(dentistId) }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: '500d' });
}

function makeQuery(resolver) {
  let populateArgs = [];
  const q = {
    select() { return q; },
    sort() { return q; },
    skip() { return q; },
    limit() { return q; },
    lean() { return q; },
    populate(arg) {
      populateArgs.push(arg);
      return q;
    },
    then(onFulfilled, onRejected) {
      return Promise.resolve()
        .then(() => resolver({ populateArgs }))
        .then(onFulfilled, onRejected);
    },
  };
  return q;
}

function makeDentistDoc(data) {
  return {
    _id: data._id,
    name: data.name,
    email: data.email,
    phone: data.phone || '01000000000',
    role: data.role || 'dentist',
    status: data.status || 'active',
    profilePhoto: data.profilePhoto || { url: '', publicId: '' },
    hasCompletedOnboarding: true,
    createdAt: data.createdAt || new Date(),
    subscription: data.subscription ? { ...data.subscription } : undefined,
    toObject() {
      return { ...this };
    },
    async save() {
      dentists.set(String(this._id), this);
      return this;
    },
  };
}

function makePortfolioDoc(data) {
  const cases = (data.publishedCases || []).map((c) => ({
    _id: c._id || new mongoose.Types.ObjectId(),
    ...c,
  }));
  const origPush = cases.push.bind(cases);
  cases.push = function (...items) {
    return origPush(
      ...items.map((item) => ({
        _id: item._id || new mongoose.Types.ObjectId(),
        ...item,
      }))
    );
  };
  cases.id = function (id) {
    return this.find((c) => String(c._id) === String(id)) || null;
  };
  return {
    _id: data._id || new mongoose.Types.ObjectId(),
    dentist_id: data.dentist_id,
    slug: data.slug,
    isPublished: data.isPublished !== false,
    isSuspended: Boolean(data.isSuspended),
    showcaseStyle: data.showcaseStyle || 'classic',
    coverTheme: data.coverTheme || 'clinical-blue',
    coverPhoto: data.coverPhoto ?? null,
    hideBranding: Boolean(data.hideBranding),
    cvUrl: data.cvUrl || '',
    cvPublicId: data.cvPublicId || '',
    cvFileName: data.cvFileName || '',
    bio: data.bio || '',
    yearsOfExperience: data.yearsOfExperience || 0,
    services: data.services || [],
    contactEmail: data.contactEmail || '',
    contactPhone: data.contactPhone || '',
    clinicName: data.clinicName || '',
    clinicAddress: data.clinicAddress || '',
    showClinicInfo: data.showClinicInfo !== false,
    visibility: data.visibility,
    publishedCases: cases,
    markModified() {},
    async save() {
      portfolios.set(String(this.dentist_id), this);
      return this;
    },
  };
}

function populatePortfolio(doc, populateArgs) {
  if (!doc) return null;
  const needsDentist = populateArgs.some((a) => a === 'dentist_id' || a?.path === 'dentist_id');
  if (!needsDentist) return doc;
  const d = dentists.get(String(doc.dentist_id)) || null;
  return {
    ...doc,
    publishedCases: doc.publishedCases,
    dentist_id: d
      ? {
          _id: d._id,
          name: d.name,
          profilePhoto: d.profilePhoto,
          status: d.status,
          role: d.role,
          subscription: d.subscription,
        }
      : null,
  };
}

function resetFixture() {
  analyticsCache.clear();
  dentists = new Map();
  clinics = new Map();
  patients = new Map();
  portfolios = new Map();

  dentists.set(
    String(ADMIN_ID),
    makeDentistDoc({
      _id: ADMIN_ID,
      name: 'Platform Admin',
      email: 'admin@dentstory.test',
      role: 'admin',
    })
  );

  dentists.set(
    String(DOC_ID),
    makeDentistDoc({
      _id: DOC_ID,
      name: 'Dr. Duration Test',
      email: 'duration@dentstory.test',
      role: 'dentist',
    })
  );

  clinics.set(String(CLINIC_ID), {
    _id: CLINIC_ID,
    dentist_id: DOC_ID,
    name: 'Main Clinic',
    address: 'Cairo',
    default_commission_percentage: 50,
    async save() { return this; },
  });

  portfolios.set(
    String(DOC_ID),
    makePortfolioDoc({
      dentist_id: DOC_ID,
      slug: 'dr-duration',
      showcaseStyle: 'surgical-filmstrip',
      isPublished: true,
      publishedCases: [],
    })
  );

  FOUNDING_SHOWCASE_SLUGS.forEach((slug, i) => {
    const id = FOUNDING_IDS[i];
    dentists.set(
      String(id),
      makeDentistDoc({
        _id: id,
        name: `Showcase Doctor ${i + 1}`,
        email: `founding${i + 1}@dentstory.test`,
        role: 'dentist',
      })
    );
    portfolios.set(
      String(id),
      makePortfolioDoc({
        dentist_id: id,
        slug,
        showcaseStyle: 'clinical-signature',
        isPublished: true,
        publishedCases: [],
      })
    );
  });
}

const originals = {
  dentistFindById: Dentist.findById,
  dentistFind: Dentist.find,
  clinicFindById: Clinic.findById,
  clinicFindOne: Clinic.findOne,
  clinicFind: Clinic.find,
  clinicCreate: Clinic.create,
  clinicCount: Clinic.countDocuments,
  patientFindById: Patient.findById,
  patientFindOne: Patient.findOne,
  patientCreate: Patient.create,
  patientCount: Patient.countDocuments,
  sessionFind: Session.find,
  sessionAggregate: Session.aggregate,
  portfolioFindOne: Portfolio.findOne,
  portfolioFind: Portfolio.find,
  fixedSalaryFind: FixedSalary.find,
  expenseAggregate: Expense.aggregate,
};

let server;
let baseUrl;

test.before(async () => {
  Dentist.findById = (id) => makeQuery(() => dentists.get(String(id)) || null);
  Dentist.find = (query = {}) =>
    makeQuery(() => {
      let arr = Array.from(dentists.values());
      if (query.role) arr = arr.filter((d) => d.role === query.role);
      return arr;
    });

  Clinic.findById = (id) => makeQuery(() => clinics.get(String(id)) || null);
  Clinic.findOne = (query = {}) =>
    makeQuery(() => {
      for (const c of clinics.values()) {
        if (query._id && String(c._id) !== String(query._id)) continue;
        if (query.dentist_id && String(c.dentist_id) !== String(query.dentist_id)) continue;
        return c;
      }
      return null;
    });
  Clinic.find = (query = {}) =>
    makeQuery(() =>
      Array.from(clinics.values()).filter(
        (c) => !query.dentist_id || String(c.dentist_id) === String(query.dentist_id)
      )
    );
  Clinic.countDocuments = async (query = {}) =>
    Array.from(clinics.values()).filter(
      (c) => !query.dentist_id || String(c.dentist_id) === String(query.dentist_id)
    ).length;
  Clinic.create = async (payload) => {
    const doc = { _id: new mongoose.Types.ObjectId(), ...payload, createdAt: new Date() };
    clinics.set(String(doc._id), doc);
    return doc;
  };

  Patient.findById = (id) => makeQuery(() => patients.get(String(id)) || null);
  Patient.findOne = (query = {}) =>
    makeQuery(() => {
      for (const p of patients.values()) {
        if (query._id && String(p._id) !== String(query._id)) continue;
        if (query.dentist_id && String(p.dentist_id) !== String(query.dentist_id)) continue;
        return p;
      }
      return null;
    });
  Patient.countDocuments = async (query = {}) =>
    Array.from(patients.values()).filter((p) => {
      if (query.dentist_id && String(p.dentist_id) !== String(query.dentist_id)) return false;
      if (query.isDeleted?.$ne === true && p.isDeleted === true) return false;
      return true;
    }).length;
  Patient.create = async (payload) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      isDeleted: false,
      status: 'Active',
      createdAt: new Date(),
      ...payload,
    };
    patients.set(String(doc._id), doc);
    return doc;
  };

  Session.find = () => makeQuery(() => []);
  Session.aggregate = async () => [];
  FixedSalary.find = () => makeQuery(() => []);
  Expense.aggregate = async () => [];

  Portfolio.findOne = (query = {}) =>
    makeQuery(({ populateArgs }) => {
      let found = null;
      for (const p of portfolios.values()) {
        if (query.slug && p.slug === query.slug) { found = p; break; }
        if (query.dentist_id && String(p.dentist_id) === String(query.dentist_id)) { found = p; break; }
      }
      return populatePortfolio(found, populateArgs);
    });
  Portfolio.find = (query = {}) =>
    makeQuery(() => {
      const slugs = query.slug?.$in;
      const results = Array.from(portfolios.values());
      if (Array.isArray(slugs)) {
        return results.filter((p) => slugs.includes(p.slug));
      }
      return results;
    });

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());
  app.use('/api/subscription', subscriptionRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/portfolio', portfolioRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/clinics', clinicRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use(errorHandler);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  Dentist.findById = originals.dentistFindById;
  Dentist.find = originals.dentistFind;
  Clinic.findById = originals.clinicFindById;
  Clinic.findOne = originals.clinicFindOne;
  Clinic.find = originals.clinicFind;
  Clinic.create = originals.clinicCreate;
  Clinic.countDocuments = originals.clinicCount;
  Patient.findById = originals.patientFindById;
  Patient.findOne = originals.patientFindOne;
  Patient.create = originals.patientCreate;
  Patient.countDocuments = originals.patientCount;
  Session.find = originals.sessionFind;
  Session.aggregate = originals.sessionAggregate;
  Portfolio.findOne = originals.portfolioFindOne;
  Portfolio.find = originals.portfolioFind;
  FixedSalary.find = originals.fixedSalaryFind;
  Expense.aggregate = originals.expenseAggregate;
});

async function request(path, { method = 'GET', token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

test('1. 30-Day Monthly Lifecycle + Real-Time Cache Freshness (day 29 23:59:59 -> day 30 00:00:01) & Non-Destructive Retention', async (t) => {
  resetFixture();
  const t0 = new Date('2026-06-01T00:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);
    const docTok = signLongToken(DOC_ID);

    const actRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', billingCycle: 'monthly', status: 'active', provider: 'manual_instapay' },
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.data.planSummary.effectivePlan, 'pro');

    const expectedEnd = t0 + 30 * DAY_MS;
    const actualEnd = new Date(actRes.data.subscription.currentPeriodEnd).getTime();
    assert.equal(actualEnd, expectedEnd, 'currentPeriodEnd should be exactly +30 days from activation');

    // Create 12 patients (> 10 Starter limit) and 4 portfolio cases (> 3 Starter limit) while Pro
    for (let i = 1; i <= 12; i++) {
      const pRes = await request('/api/patients', {
        method: 'POST',
        token: docTok,
        body: { name: `Pro Patient ${i}`, phone: `01000000${String(i).padStart(2, '0')}`, clinic_id: CLINIC_ID },
      });
      assert.equal(pRes.status, 201);
    }
    for (let i = 1; i <= 4; i++) {
      const cRes = await request('/api/portfolio/me/portfolio/cases', {
        method: 'POST',
        token: docTok,
        body: {
          title: `Pro Case ${i}`,
          selectedImages: [imgUrl(DOC_ID, i * 2 - 1), imgUrl(DOC_ID, i * 2)],
        },
      });
      assert.equal(cRes.status, 201);
    }

    // Jump to Day 29, 23:59:59 (1 second before expiration)
    t.mock.timers.setTime(expectedEnd - 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'pro');

    const p13 = await request('/api/patients', {
      method: 'POST',
      token: docTok,
      body: { name: 'Pro Patient 13', phone: '0100000013', clinic_id: CLINIC_ID },
    });
    assert.equal(p13.status, 201);

    // Warm protect() profile cache (`prof_${DOC_ID}`, 120s TTL) & dashboard stats cache
    const analyticsBefore = await request('/api/analytics/earnings-history', { token: docTok });
    assert.equal(analyticsBefore.status, 200);
    const dashBefore = await request('/api/analytics/dashboard-stats?timeframe=monthly', { token: docTok });
    assert.equal(dashBefore.status, 200);
    assert.equal(dashBefore.data.financialRestricted, false);

    // Confirm prof_${DOC_ID} is cached in analyticsCache right now
    assert.ok(analyticsCache.get(`prof_${DOC_ID}`), 'Profile should be cached in analyticsCache');

    // Advance only +2 seconds to Day 30, 00:00:01 (prof_${DOC_ID} 120s cache is STILL warm!)
    t.mock.timers.setTime(expectedEnd + 1000);
    assert.ok(analyticsCache.get(`prof_${DOC_ID}`), 'prof_ cache TTL (120s) has not elapsed yet');
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'starter');

    // Even with stale prof_${id} cached, Starter limits and analytics locks kick in immediately
    const analyticsAfter = await request('/api/analytics/earnings-history', { token: docTok });
    assert.equal(analyticsAfter.status, 403);
    assert.equal(analyticsAfter.data.code, 'PLAN_UPGRADE_REQUIRED');

    const dashAfter = await request('/api/analytics/dashboard-stats?timeframe=monthly', { token: docTok });
    assert.equal(dashAfter.status, 200);
    assert.equal(dashAfter.data.financialRestricted, true);

    const p14Blocked = await request('/api/patients', {
      method: 'POST',
      token: docTok,
      body: { name: 'Blocked Patient 14', phone: '0100000014', clinic_id: CLINIC_ID },
    });
    assert.equal(p14Blocked.status, 403);
    assert.equal(p14Blocked.data.code, 'PLAN_LIMIT_REACHED');
    assert.equal(p14Blocked.data.limit, 10);

    // Existing 13 patients and 4 published cases remain completely intact
    assert.equal(await Patient.countDocuments({ dentist_id: DOC_ID, isDeleted: { $ne: true } }), 13);
    const myPort = await request('/api/portfolio/me/portfolio', { token: docTok });
    assert.equal(myPort.status, 200);
    assert.equal(myPort.data.totalCases, 4);
    assert.equal(myPort.data.planSummary.effectivePlan, 'starter');
    assert.equal(myPort.data.planSummary.periodExpired, true);

    const pubPort = await request('/api/portfolio/public/dr-duration');
    assert.equal(pubPort.status, 200);
    assert.equal(pubPort.data.pagination.totalItems, 4);
    assert.equal(pubPort.data.showcaseStyle, 'classic');
  } finally {
    t.mock.timers.reset();
  }
});

test('2. 365-Day Annual Lifecycle (Elite active on day 364 23:59:59 -> Starter on day 365 00:00:01)', async (t) => {
  resetFixture();
  const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);
    const docTok = signLongToken(DOC_ID);

    const actRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'elite', billingCycle: 'annual', status: 'active', provider: 'manual_wallet' },
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.data.planSummary.effectivePlan, 'elite');

    const expectedEnd = t0 + 365 * DAY_MS;
    assert.equal(new Date(actRes.data.subscription.currentPeriodEnd).getTime(), expectedEnd);

    // Jump to Day 364, 23:59:59
    t.mock.timers.setTime(expectedEnd - 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'elite');

    // Elite allows unlimited clinics (> 3) and financial analytics
    for (let i = 2; i <= 4; i++) {
      const cRes = await request('/api/clinics', {
        method: 'POST',
        token: docTok,
        body: { name: `Elite Clinic ${i}`, default_commission_percentage: 50 },
      });
      assert.equal(cRes.status, 201);
    }
    const treatOk = await request('/api/analytics/treatments', { token: docTok });
    assert.equal(treatOk.status, 200);
    assert.ok(analyticsCache.get(`prof_${DOC_ID}`), 'Profile cache should be warm before expiry');

    // Jump +2 seconds past 365 days -> immediately falls back to Starter even with warm prof_ cache
    t.mock.timers.setTime(expectedEnd + 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'starter');

    const clinic5Blocked = await request('/api/clinics', {
      method: 'POST',
      token: docTok,
      body: { name: 'Blocked Clinic 5', default_commission_percentage: 50 },
    });
    assert.equal(clinic5Blocked.status, 403);
    assert.equal(clinic5Blocked.data.code, 'PLAN_LIMIT_REACHED');
    assert.equal(clinic5Blocked.data.limit, 1);

    const treatBlocked = await request('/api/analytics/treatments', { token: docTok });
    assert.equal(treatBlocked.status, 403);
    assert.equal(treatBlocked.data.code, 'PLAN_UPGRADE_REQUIRED');
  } finally {
    t.mock.timers.reset();
  }
});

test('3. Early Renewal Stacking preserves remaining 10 days (+30 days added on top of currentPeriodEnd)', async (t) => {
  resetFixture();
  const t0 = new Date('2026-03-01T00:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);
    const docTok = signLongToken(DOC_ID);

    // Initial 30-day Pro monthly activation
    const firstAct = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', billingCycle: 'monthly', status: 'active' },
    });
    assert.equal(firstAct.status, 200);
    const firstEnd = new Date(firstAct.data.subscription.currentPeriodEnd).getTime();
    assert.equal(firstEnd, t0 + 30 * DAY_MS);

    // Advance 20 days (10 days remaining), submit renewal request, and admin approves Pro monthly
    t.mock.timers.setTime(t0 + 20 * DAY_MS);
    const reqRes = await request('/api/subscription/request', {
      method: 'POST',
      token: docTok,
      body: {
        requestedPlan: 'pro',
        requestedCycle: 'monthly',
        provider: 'manual_instapay',
        manualReference: 'RENEW-DAY20',
      },
    });
    assert.equal(reqRes.status, 200);
    // Remaining active window is still honored while pending renewal verification
    assert.equal(reqRes.data.planSummary.effectivePlan, 'pro');

    const renewRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', billingCycle: 'monthly', status: 'active', provider: 'manual_instapay' },
    });
    assert.equal(renewRes.status, 200);
    const stackedEnd = new Date(renewRes.data.subscription.currentPeriodEnd).getTime();
    assert.equal(
      stackedEnd,
      firstEnd + 30 * DAY_MS,
      'Renewal with 10 days remaining should extend +30 days from existing currentPeriodEnd (~40 days from day 20)'
    );

    // At day 35 (which would have been expired without stacking), still Pro
    t.mock.timers.setTime(t0 + 35 * DAY_MS);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'pro');
    const dashDay35 = await request('/api/analytics/dashboard-stats?timeframe=monthly', { token: docTok });
    assert.equal(dashDay35.status, 200);
    assert.equal(dashDay35.data.financialRestricted, false);

    // Past the full 60-day stacked window -> falls back to Starter
    t.mock.timers.setTime(stackedEnd + 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'starter');
  } finally {
    t.mock.timers.reset();
  }
});

test('4. Lifetime Founding Doctors stay Elite indefinitely with currentPeriodEnd: null', async (t) => {
  resetFixture();
  const t0 = new Date('2026-01-01T00:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);

    const seedRes = await request('/api/admin/seed-founding-doctors', {
      method: 'POST',
      token: adminTok,
    });
    assert.equal(seedRes.status, 200);
    assert.equal(seedRes.data.updatedCount, FOUNDING_SHOWCASE_SLUGS.length);

    for (const id of FOUNDING_IDS) {
      const doc = dentists.get(String(id));
      assert.equal(doc.subscription.isLifetime, true);
      assert.equal(doc.subscription.isFoundingMember, true);
      assert.equal(doc.subscription.currentPeriodEnd, null);
      assert.equal(resolveEffectivePlan(doc), 'elite');
    }

    // Jump 10 years forward (+3650 days)
    t.mock.timers.setTime(t0 + 3650 * DAY_MS);

    const foundingTok = signLongToken(FOUNDING_IDS[0]);
    assert.equal(resolveEffectivePlan(dentists.get(String(FOUNDING_IDS[0]))), 'elite');

    const analyticsRes = await request('/api/analytics/earnings-history', { token: foundingTok });
    assert.equal(analyticsRes.status, 200);

    const pubRes = await request(`/api/portfolio/public/${FOUNDING_SHOWCASE_SLUGS[0]}`);
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.data.showcaseStyle, 'clinical-signature');
    assert.equal(pubRes.data.isPriorityVerified, true);
  } finally {
    t.mock.timers.reset();
  }
});

test('5. Quarterly (90d) & Semiannual (180d) Lifecycles + Early Renewal Stacking across 3-month/6-month cycles', async (t) => {
  resetFixture();
  const t0 = new Date('2026-04-01T00:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);
    const docTok = signLongToken(DOC_ID);

    // 1. Activate Pro Quarterly (90 days)
    const qAct = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', billingCycle: 'quarterly', status: 'active', provider: 'manual_instapay' },
    });
    assert.equal(qAct.status, 200);
    assert.equal(qAct.data.planSummary.effectivePlan, 'pro');
    assert.equal(qAct.data.subscription.billingCycle, 'quarterly');
    const qEnd = t0 + 90 * DAY_MS;
    assert.equal(new Date(qAct.data.subscription.currentPeriodEnd).getTime(), qEnd);

    // Day 89, 23:59:59 -> still Pro
    t.mock.timers.setTime(qEnd - 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'pro');

    // Day 90, 00:00:01 -> immediately Starter
    t.mock.timers.setTime(qEnd + 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'starter');

    // 2. Activate Elite Semiannual (180 days) fresh from Day 90
    const semiStart = t0 + 90 * DAY_MS + 1000;
    const semiAct = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'elite', billingCycle: 'semiannual', status: 'active', provider: 'manual_wallet' },
    });
    assert.equal(semiAct.status, 200);
    assert.equal(semiAct.data.planSummary.effectivePlan, 'elite');
    assert.equal(semiAct.data.subscription.billingCycle, 'semiannual');
    const semiEnd = semiStart + 180 * DAY_MS;
    assert.equal(new Date(semiAct.data.subscription.currentPeriodEnd).getTime(), semiEnd);

    // Day 179 of Semiannual -> still Elite
    t.mock.timers.setTime(semiEnd - 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'elite');

    // Early renewal stacking: with 10 days left on Elite Semiannual, renew with Elite Quarterly (+90d stacked)
    t.mock.timers.setTime(semiEnd - 10 * DAY_MS);
    const reqRenew = await request('/api/subscription/request', {
      method: 'POST',
      token: docTok,
      body: {
        requestedPlan: 'elite',
        requestedCycle: 'quarterly',
        requestedCurrency: 'EGP',
        provider: 'manual_instapay',
        manualReference: 'RENEW-Q90',
      },
    });
    assert.equal(reqRenew.status, 200);
    assert.equal(reqRenew.data.subscription.requestedCycle, 'quarterly');

    const stackedQ = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'elite', billingCycle: 'quarterly', status: 'active', provider: 'manual_instapay' },
    });
    assert.equal(stackedQ.status, 200);
    const expectedStackedEnd = semiEnd + 90 * DAY_MS;
    assert.equal(
      new Date(stackedQ.data.subscription.currentPeriodEnd).getTime(),
      expectedStackedEnd,
      'Renewing with quarterly while 10 days remain should stack +90d on top of existing currentPeriodEnd'
    );

    // 20 days later (past old semiEnd, inside stacked quarterly window) -> still Elite
    t.mock.timers.setTime(semiEnd + 20 * DAY_MS);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'elite');

    // Past stacked end -> Starter
    t.mock.timers.setTime(expectedStackedEnd + 1000);
    assert.equal(resolveEffectivePlan(dentists.get(String(DOC_ID))), 'starter');
  } finally {
    t.mock.timers.reset();
  }
});

test('6. Super-Admin customEndDate, renewalMode (reset vs stack), lifetime/founding clear, reject_request & revoke', async (t) => {
  resetFixture();
  const t0 = new Date('2026-05-01T10:00:00.000Z').getTime();
  t.mock.timers.enable({ apis: ['Date'], now: t0 });

  try {
    const adminTok = signLongToken(ADMIN_ID);
    const docTok = signLongToken(DOC_ID);

    // A. Reject past customEndDate -> 400
    const badEnd = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', customEndDate: '2026-04-01' },
    });
    assert.equal(badEnd.status, 400);

    // B. Exact customEndDate (YYYY-MM-DD -> local 23:59:59.999)
    const customRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: {
        plan: 'pro',
        customEndDate: '2026-06-15',
        provider: 'manual_instapay',
        notes: 'Exact target end date',
      },
    });
    assert.equal(customRes.status, 200);
    const expectedCustomEnd = new Date(2026, 5, 15, 23, 59, 59, 999).getTime();
    assert.equal(new Date(customRes.data.subscription.currentPeriodEnd).getTime(), expectedCustomEnd);
    assert.equal(customRes.data.subscription.notes, 'Exact target end date');

    // C. renewalMode: 'reset' computes fresh window from now (instead of stacking onto June 15)
    const resetRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: {
        plan: 'pro',
        durationDays: 10,
        renewalMode: 'reset',
        provider: 'admin_grant',
      },
    });
    assert.equal(resetRes.status, 200);
    assert.equal(new Date(resetRes.data.subscription.currentPeriodEnd).getTime(), t0 + 10 * DAY_MS);

    // D. renewalMode: 'stack' extends existing window (+15 days on top of +10 days = +25 days)
    const stackRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: {
        plan: 'pro',
        durationDays: 15,
        renewalMode: 'stack',
        provider: 'admin_grant',
      },
    });
    assert.equal(stackRes.status, 200);
    assert.equal(new Date(stackRes.data.subscription.currentPeriodEnd).getTime(), t0 + 25 * DAY_MS);

    // E. Pending upgrade request -> reject_request preserves existing active Pro window & clears request
    const reqUp = await request('/api/subscription/request', {
      method: 'POST',
      token: docTok,
      body: {
        requestedPlan: 'elite',
        requestedCycle: 'annual',
        requestedCurrency: 'EGP',
        provider: 'manual_wallet',
        manualReference: 'FAKE-999',
      },
    });
    assert.equal(reqUp.status, 200);
    assert.equal(reqUp.data.subscription.status, 'pending_verification');

    const rejectRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { action: 'reject_request', notes: 'Receipt mismatch' },
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.data.subscription.plan, 'pro');
    assert.equal(rejectRes.data.subscription.status, 'active');
    assert.equal(rejectRes.data.subscription.requestedPlan, null);
    assert.equal(rejectRes.data.subscription.requestedCycle, null);
    assert.equal(rejectRes.data.subscription.notes, 'Receipt mismatch');

    // F. Enable Founding Lifetime -> then downgrade to non-lifetime resets isLifetime & isFoundingMember
    const lifeRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'elite', billingCycle: 'lifetime', isLifetime: true },
    });
    assert.equal(lifeRes.status, 200);
    assert.equal(lifeRes.data.subscription.isLifetime, true);
    assert.equal(lifeRes.data.subscription.isFoundingMember, true);
    assert.equal(lifeRes.data.subscription.currentPeriodEnd, null);

    const timedRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { plan: 'pro', billingCycle: 'monthly', isLifetime: false },
    });
    assert.equal(timedRes.status, 200);
    assert.equal(timedRes.data.subscription.isLifetime, false);
    assert.equal(timedRes.data.subscription.isFoundingMember, false);

    // G. action: 'revoke' cleanly resets to Starter
    const revokeRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { action: 'revoke', notes: 'Refunded' },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.data.subscription.plan, 'starter');
    assert.equal(revokeRes.data.subscription.status, 'active');
    assert.equal(revokeRes.data.subscription.currentPeriodEnd, null);
    assert.equal(revokeRes.data.subscription.isFoundingMember, false);

    // H. reject_request when doctor has NO active paid period -> resets to starter
    await request('/api/subscription/request', {
      method: 'POST',
      token: docTok,
      body: {
        requestedPlan: 'pro',
        requestedCycle: 'monthly',
        requestedCurrency: 'EGP',
        provider: 'manual_instapay',
        manualReference: 'TEST-001',
      },
    });
    const rejectFreeRes = await request(`/api/admin/dentists/${DOC_ID}/subscription`, {
      method: 'PATCH',
      token: adminTok,
      body: { action: 'reject_request', notes: 'Unverified' },
    });
    assert.equal(rejectFreeRes.status, 200);
    assert.equal(rejectFreeRes.data.subscription.plan, 'starter');
    assert.equal(rejectFreeRes.data.subscription.status, 'active');
    assert.equal(rejectFreeRes.data.subscription.requestedPlan, null);
  } finally {
    t.mock.timers.reset();
  }
});
