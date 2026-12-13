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

const cloudinary = require('../config/cloudinary');
const Dentist = require('../models/Dentist');
const Clinic = require('../models/Clinic');
const Patient = require('../models/Patient');
const Session = require('../models/Session');
const Appointment = require('../models/Appointment');
const Task = require('../models/Task');
const Portfolio = require('../models/Portfolio');
const FixedSalary = require('../models/FixedSalary');
const Expense = require('../models/Expense');
const RefreshToken = require('../models/RefreshToken');
const { analyticsCache } = require('../utils/cache');
const errorHandler = require('../middleware/errorHandler');
const { protect } = require('../middleware/authMiddleware');
const { resolveEffectivePlan, FOUNDING_SHOWCASE_SLUGS } = require('../config/plans');

const subscriptionRoutes = require('../routes/subscriptionRoutes');
const adminRoutes = require('../routes/adminRoutes');
const portfolioRoutes = require('../routes/portfolioRoutes');
const patientRoutes = require('../routes/patientRoutes');
const clinicRoutes = require('../routes/clinicRoutes');
const appointmentRoutes = require('../routes/appointmentRoutes');
const taskRoutes = require('../routes/taskRoutes');
const analyticsRoutes = require('../routes/analyticsRoutes');
const expenseRoutes = require('../routes/expenseRoutes');
const fixedSalaryRoutes = require('../routes/fixedSalaryRoutes');
const { createSession } = require('../controllers/sessionController');
const {
  uploadCaseImages,
  uploadPortfolioCover,
  uploadPortfolioCv,
} = require('../controllers/portfolioController');

// ── Test IDs ─────────────────────────────────────────────────
const ADMIN_ID = new mongoose.Types.ObjectId();
const STARTER_ID = new mongoose.Types.ObjectId();
const CLINIC_ID_1 = new mongoose.Types.ObjectId();
const PATIENT_ID_1 = new mongoose.Types.ObjectId();
const FOUNDING_IDS = FOUNDING_SHOWCASE_SLUGS.map(() => new mongoose.Types.ObjectId());

const imgUrl = (dentistId, idx) =>
  `https://res.cloudinary.com/demo/image/upload/v1700000001/antigravity/portfolio/${dentistId}/case_${idx}.jpg`;

// ── In-memory Stores ─────────────────────────────────────────
let dentists = new Map();
let clinics = new Map();
let patients = new Map();
let sessions = [];
let appointments = [];
let tasks = [];
let portfolios = new Map();
let destroyedPublicIds = [];

function signToken(dentistId) {
  return jwt.sign({ id: String(dentistId) }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: '1h' });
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
  const doc = {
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
  return doc;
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
    coverPhoto: data.coverPhoto !== undefined ? data.coverPhoto : null,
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
  sessions = [];
  appointments = [];
  tasks = [];
  portfolios = new Map();
  destroyedPublicIds = [];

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
    String(STARTER_ID),
    makeDentistDoc({
      _id: STARTER_ID,
      name: 'Dr. Starter',
      email: 'starter@dentstory.test',
      role: 'dentist',
    })
  );

  clinics.set(String(CLINIC_ID_1), {
    _id: CLINIC_ID_1,
    dentist_id: STARTER_ID,
    name: 'Starter Clinic 1',
    address: 'Cairo',
    default_commission_percentage: 50,
    async save() { return this; },
  });

  patients.set(String(PATIENT_ID_1), {
    _id: PATIENT_ID_1,
    dentist_id: STARTER_ID,
    clinic_id: CLINIC_ID_1,
    name: 'Patient Seed 1',
    phone: '01010000001',
    commission_percentage: 50,
    status: 'Active',
    isDeleted: false,
    async save() { return this; },
  });

  portfolios.set(
    String(STARTER_ID),
    makePortfolioDoc({
      dentist_id: STARTER_ID,
      slug: 'dr-starter',
      isPublished: true,
      publishedCases: [],
    })
  );

  // Add the 4 featured showcase doctors without subscription yet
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

// Track originals for clean restore
const originals = {
  destroy: cloudinary.uploader.destroy,
  dentistFindById: Dentist.findById,
  dentistFindOne: Dentist.findOne,
  dentistFind: Dentist.find,
  dentistCount: Dentist.countDocuments,
  clinicFindById: Clinic.findById,
  clinicFindOne: Clinic.findOne,
  clinicFind: Clinic.find,
  clinicCreate: Clinic.create,
  clinicCount: Clinic.countDocuments,
  patientFindById: Patient.findById,
  patientFindOne: Patient.findOne,
  patientFindOneAndUpdate: Patient.findOneAndUpdate,
  patientCreate: Patient.create,
  patientInsertMany: Patient.insertMany,
  patientCount: Patient.countDocuments,
  patientAggregate: Patient.aggregate,
  sessionCreate: Session.create,
  sessionFind: Session.find,
  sessionCount: Session.countDocuments,
  sessionAggregate: Session.aggregate,
  aptFind: Appointment.find,
  aptCreate: Appointment.create,
  aptFindById: Appointment.findById,
  aptUpdateMany: Appointment.updateMany,
  aptCount: Appointment.countDocuments,
  taskCreate: Task.create,
  taskCount: Task.countDocuments,
  portfolioFindOne: Portfolio.findOne,
  portfolioFind: Portfolio.find,
  fixedSalaryFind: FixedSalary.find,
  expenseAggregate: Expense.aggregate,
  refreshFind: RefreshToken.find,
};

let server;
let baseUrl;

test.before(async () => {
  cloudinary.uploader.destroy = async (publicId) => {
    destroyedPublicIds.push(publicId);
    return { result: 'ok' };
  };

  Dentist.findById = (id) => makeQuery(() => dentists.get(String(id)) || null);
  Dentist.findOne = (query) =>
    makeQuery(() => {
      for (const d of dentists.values()) {
        if (query.email && d.email === query.email) return d;
      }
      return null;
    });
  Dentist.find = (query = {}) =>
    makeQuery(() => {
      let arr = Array.from(dentists.values());
      if (query.role) arr = arr.filter((d) => d.role === query.role);
      if (query['subscription.plan']) {
        const planFilter = query['subscription.plan'];
        if (Array.isArray(planFilter?.$in)) {
          arr = arr.filter((d) => planFilter.$in.includes(d.subscription?.plan || 'starter'));
        } else {
          arr = arr.filter((d) => (d.subscription?.plan || 'starter') === planFilter);
        }
      }
      if (query['subscription.status']) {
        arr = arr.filter((d) => (d.subscription?.status || 'active') === query['subscription.status']);
      }
      return arr;
    });
  Dentist.countDocuments = async (query = {}) => {
    const list = await Dentist.find(query);
    return list.length;
  };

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

  Patient.findById = (id) =>
    makeQuery(({ populateArgs }) => {
      const p = patients.get(String(id)) || null;
      if (!p) return null;
      if (populateArgs.some((a) => a === 'clinic_id' || a?.path === 'clinic_id')) {
        return { ...p, clinic_id: clinics.get(String(p.clinic_id)) || null };
      }
      return p;
    });
  Patient.findOne = (query = {}) =>
    makeQuery(() => {
      for (const p of patients.values()) {
        if (query._id && String(p._id) !== String(query._id)) continue;
        if (query.dentist_id && String(p.dentist_id) !== String(query.dentist_id)) continue;
        return p;
      }
      return null;
    });
  Patient.findOneAndUpdate = (query = {}, update = {}) =>
    makeQuery(() => {
      const target = Array.from(patients.values()).find(
        (p) =>
          (!query._id || String(p._id) === String(query._id)) &&
          (!query.dentist_id || String(p.dentist_id) === String(query.dentist_id)) &&
          !(query.isDeleted?.$ne === true && p.isDeleted === true)
      );
      if (!target) return null;
      if (update.$set) Object.assign(target, update.$set);
      return target;
    });
  Patient.countDocuments = async (query = {}) =>
    Array.from(patients.values()).filter((p) => {
      if (query.dentist_id && String(p.dentist_id) !== String(query.dentist_id)) return false;
      if (query.isDeleted?.$ne === true && p.isDeleted === true) return false;
      if (query.status && p.status !== query.status) return false;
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
  Patient.insertMany = async (arr) => {
    const docs = arr.map((item) => {
      const doc = { _id: new mongoose.Types.ObjectId(), isDeleted: false, ...item };
      patients.set(String(doc._id), doc);
      return doc;
    });
    return docs;
  };
  Patient.aggregate = async () => [];

  Session.countDocuments = async (query = {}) =>
    sessions.filter((s) => {
      if (query.dentist_id && String(s.dentist_id) !== String(query.dentist_id)) return false;
      if (query.isDeleted?.$ne === true && s.isDeleted === true) return false;
      return true;
    }).length;
  Session.find = (query = {}) =>
    makeQuery(() =>
      sessions.filter((s) => {
        if (query.dentist_id && String(s.dentist_id) !== String(query.dentist_id)) return false;
        if (query.isDeleted?.$ne === true && s.isDeleted === true) return false;
        return true;
      })
    );
  Session.create = async (payload) => {
    const doc = { _id: new mongoose.Types.ObjectId(), isDeleted: false, ...payload };
    sessions.push(doc);
    return doc;
  };
  Session.aggregate = async () => [
    { clinic_id: CLINIC_ID_1, clinicName: 'Starter Clinic 1', totalDentistCut: 5000, sessionCount: 2 },
  ];

  Appointment.find = (query = {}) =>
    makeQuery(() =>
      appointments.filter((a) => {
        if (query.dentist_id && String(a.dentist_id) !== String(query.dentist_id)) return false;
        if (query.status?.$nin && query.status.$nin.includes(a.status)) return false;
        if (query.date) {
          const dTime = new Date(a.date).getTime();
          if (query.date.$gte && dTime < new Date(query.date.$gte).getTime()) return false;
          if (query.date.$lte && dTime > new Date(query.date.$lte).getTime()) return false;
        }
        return true;
      })
    );
  Appointment.countDocuments = async (query = {}) =>
    appointments.filter((a) => {
      if (query.dentist_id && String(a.dentist_id) !== String(query.dentist_id)) return false;
      if (query.status?.$in && !query.status.$in.includes(a.status || 'scheduled')) return false;
      return true;
    }).length;
  Appointment.create = async (payload) => {
    const doc = { _id: new mongoose.Types.ObjectId(), status: 'scheduled', ...payload };
    appointments.push(doc);
    return doc;
  };
  Appointment.findById = (id) =>
    makeQuery(() => appointments.find((a) => String(a._id) === String(id)) || null);
  Appointment.updateMany = async () => ({ modifiedCount: 0 });

  Task.countDocuments = async (query = {}) =>
    tasks.filter((t) => {
      if (query.dentist_id && String(t.dentist_id) !== String(query.dentist_id)) return false;
      if (query.isDeleted?.$ne === true && t.isDeleted === true) return false;
      if (query.isCompleted !== undefined && t.isCompleted !== query.isCompleted) return false;
      return true;
    }).length;
  Task.create = async (payload) => {
    const doc = {
      _id: new mongoose.Types.ObjectId(),
      isDeleted: false,
      isCompleted: false,
      ...payload,
      async populate() { return this; },
    };
    tasks.push(doc);
    return doc;
  };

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

  FixedSalary.find = () =>
    makeQuery(() => [{ amount: 2000, salary_day: 1, createdAt: new Date(2025, 0, 1) }]);
  Expense.aggregate = async () => [{ totalExpenses: 800 }];
  RefreshToken.find = () => makeQuery(() => []);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(cookieParser());

  // Mock upload helper endpoints that inject req.files / req.file to test post-Multer guards & cleanup
  app.post(
    '/api/test-uploads/session',
    protect,
    (req, _res, next) => {
      const count = Number(req.query.count || 2);
      req.files = Array.from({ length: count }, (_, idx) => ({
        path: `https://res.cloudinary.com/demo/image/upload/v1/antigravity/sessions/s_${idx}.jpg`,
        filename: `antigravity/sessions/s_${idx}`,
      }));
      next();
    },
    createSession
  );
  app.post(
    '/api/test-uploads/portfolio-images',
    protect,
    (req, _res, next) => {
      const count = Number(req.query.count || 3);
      req.files = Array.from({ length: count }, (_, idx) => ({
        path: imgUrl(req.dentist._id, `up_${idx}`),
        filename: `antigravity/portfolio/${req.dentist._id}/up_${idx}`,
      }));
      next();
    },
    uploadCaseImages
  );
  app.post(
    '/api/test-uploads/portfolio-cover',
    protect,
    (req, _res, next) => {
      req.file = {
        path: imgUrl(req.dentist._id, 'cover_custom'),
        filename: `antigravity/portfolio/${req.dentist._id}/cover_custom`,
      };
      next();
    },
    uploadPortfolioCover
  );
  app.post(
    '/api/test-uploads/portfolio-cv',
    protect,
    (req, _res, next) => {
      req.file = {
        path: 'https://res.cloudinary.com/demo/raw/upload/v1/antigravity/cv/starter.pdf',
        filename: 'antigravity/cv/starter.pdf',
        originalname: 'doctor_cv.pdf',
      };
      next();
    },
    uploadPortfolioCv
  );

  app.use('/api/subscription', subscriptionRoutes);
  app.use('/api/admin', adminRoutes);
  app.use('/api/portfolio', portfolioRoutes);
  app.use('/api/patients', patientRoutes);
  app.use('/api/clinics', clinicRoutes);
  app.use('/api/appointments', appointmentRoutes);
  app.use('/api/tasks', taskRoutes);
  app.use('/api/analytics', analyticsRoutes);
  app.use('/api/expenses', expenseRoutes);
  app.use('/api/fixed-salaries', fixedSalaryRoutes);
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
  cloudinary.uploader.destroy = originals.destroy;
  Dentist.findById = originals.dentistFindById;
  Dentist.findOne = originals.dentistFindOne;
  Dentist.find = originals.dentistFind;
  Dentist.countDocuments = originals.dentistCount;
  Clinic.findById = originals.clinicFindById;
  Clinic.findOne = originals.clinicFindOne;
  Clinic.find = originals.clinicFind;
  Clinic.create = originals.clinicCreate;
  Clinic.countDocuments = originals.clinicCount;
  Patient.findById = originals.patientFindById;
  Patient.findOne = originals.patientFindOne;
  Patient.findOneAndUpdate = originals.patientFindOneAndUpdate;
  Patient.create = originals.patientCreate;
  Patient.insertMany = originals.patientInsertMany;
  Patient.countDocuments = originals.patientCount;
  Patient.aggregate = originals.patientAggregate;
  Session.create = originals.sessionCreate;
  Session.find = originals.sessionFind;
  Session.countDocuments = originals.sessionCount;
  Session.aggregate = originals.sessionAggregate;
  Appointment.find = originals.aptFind;
  Appointment.create = originals.aptCreate;
  Appointment.findById = originals.aptFindById;
  Appointment.updateMany = originals.aptUpdateMany;
  Appointment.countDocuments = originals.aptCount;
  Task.create = originals.taskCreate;
  Task.countDocuments = originals.taskCount;
  Portfolio.findOne = originals.portfolioFindOne;
  Portfolio.find = originals.portfolioFind;
  FixedSalary.find = originals.fixedSalaryFind;
  Expense.aggregate = originals.expenseAggregate;
  RefreshToken.find = originals.refreshFind;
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

test('1. Plan catalog prices & resolveEffectivePlan edge cases (admin, lifetime, expired, pending)', async () => {
  resetFixture();
  const catRes = await request('/api/subscription/plans');
  assert.equal(catRes.status, 200);
  assert.equal(catRes.data.plans.starter.prices.EGP.monthly, 0);
  assert.equal(catRes.data.plans.pro.prices.EGP.monthly, 100);
  assert.equal(catRes.data.plans.pro.prices.EGP.quarterly, 270);
  assert.equal(catRes.data.plans.pro.prices.EGP.semiannual, 500);
  assert.equal(catRes.data.plans.pro.prices.EGP.annual, 1000);
  assert.equal(catRes.data.plans.pro.prices.SAR.monthly, 25);
  assert.equal(catRes.data.plans.pro.prices.SAR.quarterly, 69);
  assert.equal(catRes.data.plans.pro.prices.SAR.semiannual, 125);
  assert.equal(catRes.data.plans.pro.prices.USD.monthly, 7);
  assert.equal(catRes.data.plans.pro.prices.USD.quarterly, 19);
  assert.equal(catRes.data.plans.pro.prices.USD.semiannual, 35);
  assert.equal(catRes.data.plans.elite.prices.EGP.monthly, 150);
  assert.equal(catRes.data.plans.elite.prices.EGP.quarterly, 400);
  assert.equal(catRes.data.plans.elite.prices.EGP.semiannual, 750);
  assert.equal(catRes.data.plans.elite.prices.EGP.annual, 1500);
  assert.equal(catRes.data.plans.elite.prices.SAR.quarterly, 105);
  assert.equal(catRes.data.plans.elite.prices.SAR.semiannual, 195);
  assert.equal(catRes.data.plans.elite.prices.USD.quarterly, 27);
  assert.equal(catRes.data.plans.elite.prices.USD.semiannual, 50);
  assert.equal(catRes.data.limits.starter.maxPatients, 10);
  assert.equal(catRes.data.limits.pro.maxClinics, 3);
  assert.equal(catRes.data.limits.elite.allowFinancialExports, true);

  const now = new Date('2026-06-15T12:00:00Z');
  assert.equal(resolveEffectivePlan(null, now), 'starter');
  assert.equal(resolveEffectivePlan({ role: 'admin' }, now), 'elite');
  assert.equal(resolveEffectivePlan({ role: 'dentist' }, now), 'starter');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'pro', status: 'active', currentPeriodEnd: '2026-07-01T00:00:00Z' } }, now), 'pro');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'pro', status: 'active', currentPeriodEnd: '2026-06-01T00:00:00Z' } }, now), 'starter');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'elite', status: 'expired', isLifetime: true } }, now), 'elite');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'pro', status: 'active', isLifetime: true } }, now), 'elite');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'starter', status: 'expired', isFoundingMember: true } }, now), 'elite');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'pro', status: 'active', isFoundingMember: true, currentPeriodEnd: '2026-06-01T00:00:00Z' } }, now), 'elite');
  assert.equal(resolveEffectivePlan({ subscription: { plan: 'pro', status: 'pending_verification' } }, now), 'starter');
});

test('2. Starter quotas enforce 10 patients, 1 clinic, 15 appointments, 10 tasks, 15 sessions, 1 session image, and no commission override or bulk import', async () => {
  resetFixture();
  const tok = signToken(STARTER_ID);

  // Clinic limit = 1 (1 seeded)
  const clinic2 = await request('/api/clinics', {
    method: 'POST',
    token: tok,
    body: { name: 'Second Clinic', default_commission_percentage: 40 },
  });
  assert.equal(clinic2.status, 403);
  assert.equal(clinic2.data.code, 'PLAN_LIMIT_REACHED');
  assert.equal(clinic2.data.limit, 1);

  // Patient commission override blocked on Starter
  const overrideRes = await request('/api/patients', {
    method: 'POST',
    token: tok,
    body: { name: 'Override Patient', phone: '0101', clinic_id: CLINIC_ID_1, commission_percentage: 70 },
  });
  assert.equal(overrideRes.status, 403);
  assert.equal(overrideRes.data.code, 'PLAN_UPGRADE_REQUIRED');
  assert.equal(overrideRes.data.feature, 'allowPatientCommissionOverride');

  // Bulk import blocked on Starter
  const bulkRes = await request('/api/patients/bulk', {
    method: 'POST',
    token: tok,
    body: [{ name: 'Bulk A', phone: '0102' }],
  });
  assert.equal(bulkRes.status, 403);
  assert.equal(bulkRes.data.feature, 'allowBulkImport');

  // Create 9 more patients (10 total active), 11th fails
  for (let i = 2; i <= 10; i++) {
    const r = await request('/api/patients', {
      method: 'POST',
      token: tok,
      body: { name: `Patient ${i}`, phone: `010000000${i}`, clinic_id: CLINIC_ID_1 },
    });
    assert.equal(r.status, 201);
  }
  const patient11 = await request('/api/patients', {
    method: 'POST',
    token: tok,
    body: { name: 'Patient 11', phone: '0100000011', clinic_id: CLINIC_ID_1 },
  });
  assert.equal(patient11.status, 403);
  assert.equal(patient11.data.code, 'PLAN_LIMIT_REACHED');
  assert.equal(patient11.data.limit, 10);

  // Soft-deleting 1 patient frees a slot
  const delRes = await request(`/api/patients/${PATIENT_ID_1}`, { method: 'DELETE', token: tok });
  assert.equal(delRes.status, 200);
  const replacement = await request('/api/patients', {
    method: 'POST',
    token: tok,
    body: { name: 'Patient Slot Freed', phone: '0100000012', clinic_id: CLINIC_ID_1 },
  });
  assert.equal(replacement.status, 201);

  // Appointments quota = 15 active
  const nextPatientId = replacement.data._id;
  for (let i = 0; i < 15; i++) {
    const hour = String(8 + (i % 10)).padStart(2, '0');
    const day = String(1 + Math.floor(i / 10)).padStart(2, '0');
    const r = await request('/api/appointments', {
      method: 'POST',
      token: tok,
      body: {
        patient_id: nextPatientId,
        clinic_id: CLINIC_ID_1,
        date: `2026-08-${day}`,
        startTime: `${hour}:00`,
        endTime: `${hour}:30`,
      },
    });
    assert.equal(r.status, 201);
  }
  const apt16 = await request('/api/appointments', {
    method: 'POST',
    token: tok,
    body: {
      patient_id: nextPatientId,
      clinic_id: CLINIC_ID_1,
      date: '2026-08-10',
      startTime: '19:00',
      endTime: '19:30',
    },
  });
  assert.equal(apt16.status, 403);
  assert.equal(apt16.data.limit, 15);

  // Tasks quota = 10 active
  for (let i = 0; i < 10; i++) {
    const r = await request('/api/tasks', {
      method: 'POST',
      token: tok,
      body: { text: `Task ${i}` },
    });
    assert.equal(r.status, 201);
  }
  const task11 = await request('/api/tasks', {
    method: 'POST',
    token: tok,
    body: { text: 'Task 11' },
  });
  assert.equal(task11.status, 403);
  assert.equal(task11.data.limit, 10);

  // Sessions: > 1 photo per session rejected + uploaded files cleaned up; 16th session blocked
  destroyedPublicIds = [];
  const multiPhotoSession = await request('/api/test-uploads/session?count=2', {
    method: 'POST',
    token: tok,
    body: { patient_id: nextPatientId, treatment_category: ['Endo'], total_cost: 500, amount_paid: 500 },
  });
  assert.equal(multiPhotoSession.status, 403);
  assert.equal(multiPhotoSession.data.feature, 'maxSessionImages');
  assert.equal(multiPhotoSession.data.limit, 1);
  assert.equal(destroyedPublicIds.length, 2);

  for (let i = 0; i < 15; i++) {
    const r = await request('/api/test-uploads/session?count=1', {
      method: 'POST',
      token: tok,
      body: { patient_id: nextPatientId, treatment_category: ['Endo'], total_cost: 400, amount_paid: 400 },
    });
    assert.equal(r.status, 201);
  }
  destroyedPublicIds = [];
  const session16 = await request('/api/test-uploads/session?count=1', {
    method: 'POST',
    token: tok,
    body: { patient_id: nextPatientId, treatment_category: ['Endo'], total_cost: 400, amount_paid: 400 },
  });
  assert.equal(session16.status, 403);
  assert.equal(session16.data.limit, 15);
  assert.equal(destroyedPublicIds.length, 1);
});

test('3. Starter financial/career routes return 403 and dashboard-stats masks financial aggregates cleanly', async () => {
  resetFixture();
  const tok = signToken(STARTER_ID);

  for (const ep of [
    '/api/analytics/monthly-earnings',
    '/api/analytics/earnings-history',
    '/api/analytics/treatments',
    '/api/expenses',
    '/api/fixed-salaries',
  ]) {
    const r = await request(ep, { token: tok });
    assert.equal(r.status, 403, `Expected 403 on ${ep}`);
    assert.equal(r.data.code, 'PLAN_UPGRADE_REQUIRED');
    assert.equal(r.data.requiredPlan, 'pro');
  }

  const dashStarter = await request('/api/analytics/dashboard-stats?timeframe=monthly', { token: tok });
  assert.equal(dashStarter.status, 200);
  assert.equal(dashStarter.data.financialRestricted, true);
  assert.equal(dashStarter.data.stats.totalEarnings, 0);
  assert.equal(dashStarter.data.stats.monthly_fixed_salary, 0);
  assert.equal(dashStarter.data.stats.totalExpenses, 0);
  assert.deepEqual(dashStarter.data.earnings, []);
  assert.equal(dashStarter.data.stats.totalSessions, 2);
});

test('4. Starter portfolio gates: max 3 cases, max 2 photos/case, style/theme/visibility/pinning/cover/CV blocked', async () => {
  resetFixture();
  const tok = signToken(STARTER_ID);

  // Blocked style / cover theme / hideBranding / advanced visibility
  const styleErr = await request('/api/portfolio/me/style', {
    method: 'PATCH',
    token: tok,
    body: { showcaseStyle: 'surgical-filmstrip' },
  });
  assert.equal(styleErr.status, 403);
  assert.equal(styleErr.data.feature, 'allowedShowcaseStyles');

  const themeErr = await request('/api/portfolio/me/portfolio', {
    method: 'PUT',
    token: tok,
    body: { coverTheme: 'emerald-care' },
  });
  assert.equal(themeErr.status, 403);
  assert.equal(themeErr.data.feature, 'allowedCoverThemes');

  const hideErr = await request('/api/portfolio/me/portfolio', {
    method: 'PUT',
    token: tok,
    body: { hideBranding: true },
  });
  assert.equal(hideErr.status, 403);
  assert.equal(hideErr.data.feature, 'allowHideBranding');

  for (const lockedKey of ['casesCount', 'phone', 'email', 'locationCard']) {
    const visErr = await request('/api/portfolio/me/visibility', {
      method: 'PATCH',
      token: tok,
      body: { [lockedKey]: false },
    });
    assert.equal(visErr.status, 403);
    assert.equal(visErr.data.feature, 'allowAllVisibilityFlags');
  }

  // Only the Core 3 visibility keys (clinicInfo, bio, whatsapp) are allowed on Starter
  const visOk = await request('/api/portfolio/me/visibility', {
    method: 'PATCH',
    token: tok,
    body: { clinicInfo: true, bio: false, whatsapp: false },
  });
  assert.equal(visOk.status, 200);

  // Cover upload & CV upload blocked + cleanup called
  destroyedPublicIds = [];
  const coverUpErr = await request('/api/test-uploads/portfolio-cover', { method: 'POST', token: tok });
  assert.equal(coverUpErr.status, 403);
  assert.equal(coverUpErr.data.feature, 'allowCustomCover');
  assert.equal(destroyedPublicIds.length, 1);

  destroyedPublicIds = [];
  const cvUpErr = await request('/api/test-uploads/portfolio-cv', { method: 'POST', token: tok });
  assert.equal(cvUpErr.status, 403);
  assert.equal(cvUpErr.data.feature, 'allowCvUpload');
  assert.equal(destroyedPublicIds.length, 1);

  // Uploading 3 case photos blocked on Starter
  destroyedPublicIds = [];
  const up3Err = await request('/api/test-uploads/portfolio-images?count=3', { method: 'POST', token: tok });
  assert.equal(up3Err.status, 403);
  assert.equal(up3Err.data.limit, 2);
  assert.equal(destroyedPublicIds.length, 3);

  // Publish case with 3 images blocked; captions / cardStyle / isFeatured blocked
  const p3Err = await request('/api/portfolio/me/portfolio/cases', {
    method: 'POST',
    token: tok,
    body: {
      title: 'Too Many Photos',
      selectedImages: [imgUrl(STARTER_ID, 1), imgUrl(STARTER_ID, 2), imgUrl(STARTER_ID, 3)],
    },
  });
  assert.equal(p3Err.status, 403);
  assert.equal(p3Err.data.feature, 'maxCaseImages');

  const captionErr = await request('/api/portfolio/me/portfolio/cases', {
    method: 'POST',
    token: tok,
    body: {
      title: 'Captions Blocked',
      selectedImages: [imgUrl(STARTER_ID, 1), imgUrl(STARTER_ID, 2)],
      stepLabels: ['Pre-op', 'Final'],
    },
  });
  assert.equal(captionErr.status, 403);
  assert.equal(captionErr.data.feature, 'allowCaseCaptionsAndPinning');

  // Create 3 valid 2-image classic cases; 4th blocked
  let firstCaseId;
  for (let i = 1; i <= 3; i++) {
    const r = await request('/api/portfolio/me/portfolio/cases', {
      method: 'POST',
      token: tok,
      body: {
        title: `Case ${i}`,
        treatmentType: ['Endo'],
        selectedImages: [imgUrl(STARTER_ID, i * 2 - 1), imgUrl(STARTER_ID, i * 2)],
        beforeImage: imgUrl(STARTER_ID, i * 2 - 1),
        afterImage: imgUrl(STARTER_ID, i * 2),
      },
    });
    assert.equal(r.status, 201);
    if (i === 1) firstCaseId = r.data._id;
  }

  const case4Err = await request('/api/portfolio/me/portfolio/cases', {
    method: 'POST',
    token: tok,
    body: { title: 'Case 4', selectedImages: [imgUrl(STARTER_ID, 9)] },
  });
  assert.equal(case4Err.status, 403);
  assert.equal(case4Err.data.feature, 'maxPublishedCases');
  assert.equal(case4Err.data.limit, 3);

  const pinErr = await request(`/api/portfolio/me/cases/${firstCaseId}/featured`, {
    method: 'PATCH',
    token: tok,
  });
  assert.equal(pinErr.status, 403);
  assert.equal(pinErr.data.feature, 'allowCaseCaptionsAndPinning');
});

test('5. Manual InstaPay request -> Admin activation to Pro/Elite -> Founding Doctor seeding -> Safe Non-Destructive Downgrade & Renewal', async () => {
  resetFixture();
  const docTok = signToken(STARTER_ID);
  const adminTok = signToken(ADMIN_ID);

  // 1. Dentist submits InstaPay request (supports quarterly & semiannual too)
  const invalidCycleRes = await request('/api/subscription/request', {
    method: 'POST',
    token: docTok,
    body: {
      requestedPlan: 'pro',
      requestedCycle: 'weekly',
      provider: 'manual_instapay',
      manualReference: 'INVALID-1',
    },
  });
  assert.equal(invalidCycleRes.status, 400);

  const reqQRes = await request('/api/subscription/request', {
    method: 'POST',
    token: docTok,
    body: {
      requestedPlan: 'pro',
      requestedCycle: 'quarterly',
      requestedCurrency: 'EGP',
      provider: 'manual_instapay',
      manualReference: 'INSTA-Q3',
    },
  });
  assert.equal(reqQRes.status, 200);
  assert.equal(reqQRes.data.subscription.requestedCycle, 'quarterly');

  const reqRes = await request('/api/subscription/request', {
    method: 'POST',
    token: docTok,
    body: {
      requestedPlan: 'pro',
      requestedCycle: 'semiannual',
      requestedCurrency: 'EGP',
      provider: 'manual_instapay',
      manualReference: 'INSTA-778899',
      notes: 'Transferred 500 EGP',
    },
  });
  assert.equal(reqRes.status, 200);
  assert.equal(reqRes.data.subscription.status, 'pending_verification');
  assert.equal(reqRes.data.subscription.requestedCycle, 'semiannual');
  assert.equal(reqRes.data.planSummary.effectivePlan, 'starter');

  // Admin stats & filter see pending subscription
  const statsRes = await request('/api/admin/stats', { token: adminTok });
  assert.equal(statsRes.status, 200);
  assert.equal(statsRes.data.pendingSubscriptions, 1);

  // Cancel request works cleanly
  const cancelRes = await request('/api/subscription/cancel-request', { method: 'POST', token: docTok });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.subscription.requestedPlan, null);
  assert.equal(cancelRes.data.subscription.manualReference, '');

  // Re-submit & Admin approves Pro
  await request('/api/subscription/request', {
    method: 'POST',
    token: docTok,
    body: {
      requestedPlan: 'pro',
      requestedCycle: 'annual',
      requestedCurrency: 'EGP',
      provider: 'manual_instapay',
      manualReference: 'INSTA-991122',
    },
  });

  const approvePro = await request(`/api/admin/dentists/${STARTER_ID}/subscription`, {
    method: 'PATCH',
    token: adminTok,
    body: { plan: 'pro', billingCycle: 'annual', status: 'active', provider: 'manual_instapay' },
  });
  assert.equal(approvePro.status, 200);
  assert.equal(approvePro.data.planSummary.effectivePlan, 'pro');

  // Pro unlocks financial stats (cache invalidated cleanly), 3 clinics (4th blocked for Elite), bulk import <= 200, and editorial portfolio features
  const dashPro = await request('/api/analytics/dashboard-stats?timeframe=monthly', { token: docTok });
  assert.equal(dashPro.status, 200);
  assert.equal(dashPro.data.financialRestricted, false);
  assert.equal(dashPro.data.stats.totalEarnings, 5000);
  assert.equal(dashPro.data.stats.monthly_fixed_salary, 2000);
  assert.equal(dashPro.data.stats.totalExpenses, 800);

  const c2 = await request('/api/clinics', { method: 'POST', token: docTok, body: { name: 'C2', default_commission_percentage: 50 } });
  const c3 = await request('/api/clinics', { method: 'POST', token: docTok, body: { name: 'C3', default_commission_percentage: 50 } });
  assert.equal(c2.status, 201);
  assert.equal(c3.status, 201);
  const c4Err = await request('/api/clinics', { method: 'POST', token: docTok, body: { name: 'C4', default_commission_percentage: 50 } });
  assert.equal(c4Err.status, 403);
  assert.equal(c4Err.data.requiredPlan, 'elite');
  assert.equal(c4Err.data.limit, 3);

  const bulk201Err = await request('/api/patients/bulk', {
    method: 'POST',
    token: docTok,
    body: Array.from({ length: 201 }, (_, i) => ({ name: `B${i}`, phone: '010' })),
  });
  assert.equal(bulk201Err.status, 403);
  assert.equal(bulk201Err.data.requiredPlan, 'elite');
  assert.equal(bulk201Err.data.limit, 200);

  // Set Pro portfolio customizations & 5 cases
  await request('/api/portfolio/me/portfolio', {
    method: 'PUT',
    token: docTok,
    body: {
      showcaseStyle: 'surgical-filmstrip',
      coverTheme: 'midnight-slate',
      hideBranding: true,
      visibility: { casesCount: false },
    },
  });
  await request('/api/test-uploads/portfolio-cover', { method: 'POST', token: docTok });
  await request('/api/test-uploads/portfolio-cv', { method: 'POST', token: docTok });

  let proCaseIds = [];
  for (let i = 1; i <= 5; i++) {
    const r = await request('/api/portfolio/me/portfolio/cases', {
      method: 'POST',
      token: docTok,
      body: {
        title: `Pro Case ${i}`,
        cardStyle: 'radiograph-split',
        isFeatured: i === 1,
        stepLabels: ['Pre-op', 'Step 2', 'Final'],
        selectedImages: [imgUrl(STARTER_ID, i * 3), imgUrl(STARTER_ID, i * 3 + 1), imgUrl(STARTER_ID, i * 3 + 2)],
      },
    });
    assert.equal(r.status, 201);
    proCaseIds.push(r.data._id);
  }

  // Upgrade to Elite -> 4th clinic and 8 case photos work
  const approveElite = await request(`/api/admin/dentists/${STARTER_ID}/subscription`, {
    method: 'PATCH',
    token: adminTok,
    body: { plan: 'elite', billingCycle: 'annual', status: 'active' },
  });
  assert.equal(approveElite.status, 200);
  const c4Ok = await request('/api/clinics', { method: 'POST', token: docTok, body: { name: 'C4', default_commission_percentage: 50 } });
  assert.equal(c4Ok.status, 201);
  const up8Ok = await request('/api/test-uploads/portfolio-images?count=8', { method: 'POST', token: docTok });
  assert.equal(up8Ok.status, 201);

  // ── Non-Destructive Safe Downgrade (Admin expires subscription) ──
  const expireRes = await request(`/api/admin/dentists/${STARTER_ID}/subscription`, {
    method: 'PATCH',
    token: adminTok,
    body: { plan: 'pro', status: 'expired' },
  });
  assert.equal(expireRes.status, 200);
  assert.equal(expireRes.data.planSummary.effectivePlan, 'starter');
  assert.equal(expireRes.data.planSummary.isDowngraded, true);

  // Editor retains ALL 5 cases & stored Pro config; nothing deleted
  const myPortAfterExpire = await request('/api/portfolio/me/portfolio', { token: docTok });
  assert.equal(myPortAfterExpire.status, 200);
  assert.equal(myPortAfterExpire.data.totalCases, 5);
  assert.equal(myPortAfterExpire.data.showcaseStyle, 'surgical-filmstrip');
  assert.equal(myPortAfterExpire.data.planSummary.isDowngraded, true);

  // Public portfolio falls back safely to Starter aesthetics without mutating DB
  const pubAfterExpire = await request('/api/portfolio/public/dr-starter');
  assert.equal(pubAfterExpire.status, 200);
  assert.equal(pubAfterExpire.data.pagination.totalItems, 5);
  assert.equal(pubAfterExpire.data.showcaseStyle, 'classic');
  assert.equal(pubAfterExpire.data.coverTheme, 'clinical-blue');
  assert.equal(pubAfterExpire.data.coverPhoto, null);
  assert.equal(pubAfterExpire.data.hideBranding, false);
  assert.equal(pubAfterExpire.data.cvUrl, '');
  assert.equal(pubAfterExpire.data.cases[0].cardStyle, 'inherit');
  assert.equal(pubAfterExpire.data.cases[0].isFeatured, false);
  assert.deepEqual(pubAfterExpire.data.cases[0].stepLabels, []);

  // Public case detail & public CV stream also enforce safe downgrade
  const pubCaseAfterExpire = await request(`/api/portfolio/dr-starter/case/${proCaseIds[0]}`);
  assert.equal(pubCaseAfterExpire.status, 200);
  assert.equal(pubCaseAfterExpire.data.showcaseStyle, 'classic');
  assert.equal(pubCaseAfterExpire.data.case.cardStyle, 'inherit');

  const pubCvBlocked = await request('/api/portfolio/public/dr-starter/cv');
  assert.equal(pubCvBlocked.status, 403);
  assert.equal(pubCvBlocked.data.feature, 'allowCvUpload');

  // Renewing restores all previously configured Pro features seamlessly
  await request(`/api/admin/dentists/${STARTER_ID}/subscription`, {
    method: 'PATCH',
    token: adminTok,
    body: { plan: 'pro', status: 'active' },
  });
  const pubRestored = await request('/api/portfolio/public/dr-starter');
  assert.equal(pubRestored.status, 200);
  assert.equal(pubRestored.data.showcaseStyle, 'surgical-filmstrip');
  assert.equal(pubRestored.data.coverTheme, 'midnight-slate');
  assert.equal(pubRestored.data.hideBranding, true);
  assert.ok(pubRestored.data.cvUrl);
  assert.equal(pubRestored.data.cases[0].cardStyle, 'radiograph-split');
  assert.equal(pubRestored.data.cases[0].isFeatured, true);

  // Founding Showcase Doctors seeding unlocks all 4 showcase doctors as Lifetime Elite
  const seedRes = await request('/api/admin/seed-founding-doctors', {
    method: 'POST',
    token: adminTok,
  });
  assert.equal(seedRes.status, 200);
  assert.equal(seedRes.data.updatedCount, FOUNDING_SHOWCASE_SLUGS.length);
  for (const slug of FOUNDING_SHOWCASE_SLUGS) {
    const fp = await request(`/api/portfolio/public/${slug}`);
    assert.equal(fp.status, 200);
    assert.equal(fp.data.showcaseStyle, 'clinical-signature');
    assert.equal(fp.data.isPriorityVerified, true);
    assert.equal(fp.data.allowFlipbook, true);
  }

  // Granting Lifetime / Founding status upgrades stored plan to elite and unlocks all export/video gates
  const grantLifetimeFromPro = await request(`/api/admin/dentists/${STARTER_ID}/subscription`, {
    method: 'PATCH',
    token: adminTok,
    body: { plan: 'pro', billingCycle: 'lifetime', isLifetime: true, isFoundingMember: true },
  });
  assert.equal(grantLifetimeFromPro.status, 200);
  assert.equal(grantLifetimeFromPro.data.subscription.plan, 'elite');
  assert.equal(grantLifetimeFromPro.data.planSummary.effectivePlan, 'elite');
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowPptxExport, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowFlipbook, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowJpegExport, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowLookbookPdf, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowCustomFont, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.allowPortfolioVideo, true);
  assert.equal(grantLifetimeFromPro.data.planSummary.limits.maxCaseImages, 8);
});
