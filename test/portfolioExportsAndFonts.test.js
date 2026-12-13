const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';

const Dentist = require('../models/Dentist');
const Portfolio = require('../models/Portfolio');
const { PLAN_LIMITS } = require('../config/plans');
const { analyticsCache } = require('../utils/cache');
const errorHandler = require('../middleware/errorHandler');
const portfolioRoutes = require('../routes/portfolioRoutes');

const STARTER_ID = new mongoose.Types.ObjectId();
const PRO_ID = new mongoose.Types.ObjectId();
const ELITE_ID = new mongoose.Types.ObjectId();

let dentists = new Map();
let portfolios = new Map();

function signToken(id) {
  return jwt.sign({ id: String(id) }, process.env.ACCESS_TOKEN_SECRET, { expiresIn: '1h' });
}

function makeQuery(resolver) {
  let populateArgs = [];
  const q = {
    select() { return q; },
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

function makePortfolioDoc(data) {
  return {
    _id: data._id || new mongoose.Types.ObjectId(),
    dentist_id: data.dentist_id,
    slug: data.slug,
    isPublished: true,
    isSuspended: false,
    showcaseStyle: 'classic',
    fontStyle: data.fontStyle || 'modern',
    coverTheme: 'clinical-blue',
    coverPhoto: null,
    hideBranding: false,
    visibility: { clinicInfo: true, bio: true, specialties: true, cv: true },
    publishedCases: [],
    async save() {
      portfolios.set(String(this.dentist_id), this);
      return this;
    },
  };
}

function resetFixture() {
  analyticsCache.clear();
  dentists = new Map();
  portfolios = new Map();

  dentists.set(String(STARTER_ID), {
    _id: STARTER_ID,
    name: 'Dr. Starter',
    email: 'starter-fonts@test.dev',
    role: 'dentist',
    isSuspended: false,
    subscription: { plan: 'starter', status: 'active' },
  });

  dentists.set(String(PRO_ID), {
    _id: PRO_ID,
    name: 'Dr. Pro',
    email: 'pro-fonts@test.dev',
    role: 'dentist',
    isSuspended: false,
    subscription: {
      plan: 'pro',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
    },
  });

  dentists.set(String(ELITE_ID), {
    _id: ELITE_ID,
    name: 'Dr. Elite',
    email: 'elite-fonts@test.dev',
    role: 'dentist',
    isSuspended: false,
    subscription: {
      plan: 'elite',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 30 * 86400000),
    },
  });

  portfolios.set(
    String(STARTER_ID),
    makePortfolioDoc({ dentist_id: STARTER_ID, slug: 'dr-starter-fonts', fontStyle: 'editorial' }),
  );
  portfolios.set(
    String(PRO_ID),
    makePortfolioDoc({ dentist_id: PRO_ID, slug: 'dr-pro-fonts', fontStyle: 'editorial' }),
  );
  portfolios.set(
    String(ELITE_ID),
    makePortfolioDoc({ dentist_id: ELITE_ID, slug: 'dr-elite-fonts', fontStyle: 'editorial' }),
  );
}

test('portfolio exports & fontStyle plan gates and safe downgrade work end-to-end', async () => {
  assert.equal(PLAN_LIMITS.starter.allowJpegExport, false);
  assert.equal(PLAN_LIMITS.starter.allowPptxExport, false);
  assert.equal(PLAN_LIMITS.starter.allowFlipbook, false);
  assert.equal(PLAN_LIMITS.starter.allowCustomFont, false);

  assert.equal(PLAN_LIMITS.pro.allowJpegExport, true);
  assert.equal(PLAN_LIMITS.pro.allowPptxExport, false);
  assert.equal(PLAN_LIMITS.pro.allowFlipbook, false);
  assert.equal(PLAN_LIMITS.pro.allowCustomFont, true);

  assert.equal(PLAN_LIMITS.elite.allowJpegExport, true);
  assert.equal(PLAN_LIMITS.elite.allowPptxExport, true);
  assert.equal(PLAN_LIMITS.elite.allowFlipbook, true);
  assert.equal(PLAN_LIMITS.elite.allowCustomFont, true);

  const origDentistFindById = Dentist.findById;
  const origPortfolioFindOne = Portfolio.findOne;

  Dentist.findById = (id) => makeQuery(async () => dentists.get(String(id)) || null);
  Portfolio.findOne = (filter = {}) =>
    makeQuery(async ({ populateArgs }) => {
      let found = null;
      for (const doc of portfolios.values()) {
        if (filter.slug && doc.slug === filter.slug) found = doc;
        else if (filter.dentist_id && String(doc.dentist_id) === String(filter.dentist_id)) found = doc;
      }
      if (!found) return null;
      if (populateArgs.some((p) => (typeof p === 'string' ? p === 'dentist_id' : p?.path === 'dentist_id'))) {
        const owner = dentists.get(String(found.dentist_id));
        return { ...found, dentist_id: owner || null };
      }
      return found;
    });

  const app = express();
  app.use(express.json());
  app.use('/api/portfolio', portfolioRoutes);
  app.use(errorHandler);

  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    resetFixture();

    // 1. Starter blocked from switching to custom fontStyle
    const starterFail = await fetch(`${baseUrl}/api/portfolio/me/portfolio`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signToken(STARTER_ID)}`,
      },
      body: JSON.stringify({ fontStyle: 'editorial' }),
    });
    assert.equal(starterFail.status, 403);
    const starterBody = await starterFail.json();
    assert.equal(starterBody.code, 'PLAN_UPGRADE_REQUIRED');

    // 2. Pro can update to valid fontStyle, rejected on invalid fontStyle
    const proOk = await fetch(`${baseUrl}/api/portfolio/me/portfolio`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signToken(PRO_ID)}`,
      },
      body: JSON.stringify({ fontStyle: 'classic' }),
    });
    assert.equal(proOk.status, 200);
    assert.equal(portfolios.get(String(PRO_ID)).fontStyle, 'classic');

    const proInvalid = await fetch(`${baseUrl}/api/portfolio/me/portfolio`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${signToken(PRO_ID)}`,
      },
      body: JSON.stringify({ fontStyle: 'unsupported-font' }),
    });
    assert.equal(proInvalid.status, 400);

    // 3. Public portfolio safe downgrade on Starter / Pro vs Elite
    const starterPublicRes = await fetch(`${baseUrl}/api/portfolio/public/dr-starter-fonts`);
    assert.equal(starterPublicRes.status, 200);
    const starterPublic = await starterPublicRes.json();
    assert.equal(starterPublic.fontStyle, 'modern');
    assert.equal(starterPublic.allowFlipbook, false);

    const proPublicRes = await fetch(`${baseUrl}/api/portfolio/public/dr-pro-fonts`);
    assert.equal(proPublicRes.status, 200);
    const proPublic = await proPublicRes.json();
    assert.equal(proPublic.fontStyle, 'classic');
    assert.equal(proPublic.allowFlipbook, false);

    const elitePublicRes = await fetch(`${baseUrl}/api/portfolio/public/dr-elite-fonts`);
    assert.equal(elitePublicRes.status, 200);
    const elitePublic = await elitePublicRes.json();
    assert.equal(elitePublic.fontStyle, 'editorial');
    assert.equal(elitePublic.allowFlipbook, true);
  } finally {
    Dentist.findById = origDentistFindById;
    Portfolio.findOne = origPortfolioFindOne;
    await new Promise((r) => server.close(r));
  }
});
