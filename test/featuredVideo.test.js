const test = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret';
process.env.CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'demo';
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || 'test-key';
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || 'test-secret';

const cloudinary = require('../config/cloudinary');
const Dentist = require('../models/Dentist');
const Portfolio = require('../models/Portfolio');
const { analyticsCache } = require('../utils/cache');
const errorHandler = require('../middleware/errorHandler');
const portfolioRoutes = require('../routes/portfolioRoutes');

const STARTER_ID = new mongoose.Types.ObjectId();
const PRO_ID = new mongoose.Types.ObjectId();

let dentists = new Map();
let portfolios = new Map();
let nextUploadResult = null;
let destroyedAssets = [];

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
    coverTheme: 'clinical-blue',
    coverPhoto: null,
    hideBranding: false,
    featuredVideo: data.featuredVideo || {
      url: '',
      publicId: '',
      posterUrl: '',
      posterPublicId: '',
      title: '',
      duration: 0,
      width: 0,
      height: 0,
      isVisible: true,
    },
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
  destroyedAssets = [];
  dentists = new Map();
  portfolios = new Map();

  dentists.set(String(STARTER_ID), {
    _id: STARTER_ID,
    name: 'Dr. Starter',
    email: 'starter-video@test.dev',
    role: 'dentist',
    status: 'active',
    profilePhoto: { url: '', publicId: '' },
    subscription: { plan: 'starter', status: 'active' },
    toObject() { return { ...this }; },
  });

  dentists.set(String(PRO_ID), {
    _id: PRO_ID,
    name: 'Dr. Pro Video',
    email: 'pro-video@test.dev',
    role: 'dentist',
    status: 'active',
    profilePhoto: { url: '', publicId: '' },
    subscription: {
      plan: 'pro',
      status: 'active',
      currentPeriodStart: new Date(Date.now() - 86400000),
      currentPeriodEnd: new Date(Date.now() + 29 * 86400000),
    },
    toObject() { return { ...this }; },
  });

  portfolios.set(String(STARTER_ID), makePortfolioDoc({ dentist_id: STARTER_ID, slug: 'dr-starter-v' }));
  portfolios.set(String(PRO_ID), makePortfolioDoc({ dentist_id: PRO_ID, slug: 'dr-pro-v' }));
}

const originals = {
  dentistFindById: Dentist.findById,
  portfolioFindOne: Portfolio.findOne,
  uploadStream: cloudinary.uploader.upload_stream,
  destroyAsset: cloudinary.uploader.destroy,
};

let server;
let baseUrl;

let lastUploadOpts = null;

test.before(async () => {
  Dentist.findById = (id) => makeQuery(() => dentists.get(String(id)) || null);
  Portfolio.findOne = (query = {}) =>
    makeQuery(({ populateArgs }) => {
      let doc = null;
      if (query.dentist_id) doc = portfolios.get(String(query.dentist_id)) || null;
      else if (query.slug) {
        doc = Array.from(portfolios.values()).find((p) => p.slug === query.slug) || null;
      }
      if (!doc) return null;
      if (populateArgs.some((a) => a === 'dentist_id' || a?.path === 'dentist_id')) {
        return {
          ...doc,
          dentist_id: dentists.get(String(doc.dentist_id)) || null,
        };
      }
      return doc;
    });

  cloudinary.uploader.upload_stream = (opts, cb) => {
    lastUploadOpts = opts;
    const chunks = [];
    return new Writable({
      write(chunk, _enc, done) {
        chunks.push(chunk);
        done();
      },
      final(done) {
        cb(null, nextUploadResult);
        done();
      },
    });
  };

  cloudinary.uploader.destroy = async (publicId, options = {}) => {
    destroyedAssets.push({ publicId, resourceType: options?.resource_type || 'image' });
    return { result: 'ok' };
  };

  const app = express();
  app.use(express.json());
  app.use('/api/portfolio', portfolioRoutes);
  app.use(errorHandler);

  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  Dentist.findById = originals.dentistFindById;
  Portfolio.findOne = originals.portfolioFindOne;
  cloudinary.uploader.upload_stream = originals.uploadStream;
  cloudinary.uploader.destroy = originals.destroyAsset;
  if (server) await new Promise((r) => server.close(r));
});

test('Featured Portfolio Video: plan gates, duration guard, replace/patch/delete cleanup & safe downgrade', async () => {
  resetFixture();

  const starterTok = signToken(STARTER_ID);
  const proTok = signToken(PRO_ID);

  // 1. Starter user blocked on POST /featured-video before Multer upload -> 403 PLAN_UPGRADE_REQUIRED
  const formStarter = new FormData();
  formStarter.append('video', new Blob(['fake-mp4-bytes'], { type: 'video/mp4' }), 'clip.mp4');
  const starterRes = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${starterTok}` },
    body: formStarter,
  });
  assert.equal(starterRes.status, 403);
  const starterJson = await starterRes.json();
  assert.equal(starterJson.code, 'PLAN_UPGRADE_REQUIRED');
  assert.equal(starterJson.feature, 'allowPortfolioVideo');

  // 2. Pro user uploads untrimmed > 122s video -> rejected 400 and Cloudinary video destroyed
  nextUploadResult = {
    public_id: 'dentstory/portfolio-videos/too_long',
    secure_url: 'https://res.cloudinary.com/demo/video/upload/too_long.mp4',
    duration: 150,
    width: 1920,
    height: 1080,
  };
  const formTooLong = new FormData();
  formTooLong.append('video', new Blob(['fake-mp4-bytes'], { type: 'video/mp4' }), 'long.mp4');
  const tooLongRes = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proTok}` },
    body: formTooLong,
  });
  assert.equal(tooLongRes.status, 400);
  assert.ok(
    destroyedAssets.some((a) => a.publicId === 'dentstory/portfolio-videos/too_long' && a.resourceType === 'video')
  );

  // 2b. Trimmed range > 122s -> rejected 400 before Cloudinary upload
  const formBadTrim = new FormData();
  formBadTrim.append('video', new Blob(['fake-mp4-bytes'], { type: 'video/mp4' }), 'bad-trim.mp4');
  formBadTrim.append('trimStart', '0');
  formBadTrim.append('trimEnd', '135');
  const badTrimRes = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proTok}` },
    body: formBadTrim,
  });
  assert.equal(badTrimRes.status, 400);

  // 2c. Long raw video (185s) with valid <= 120s trim window succeeds & configures Cloudinary offsets
  nextUploadResult = {
    public_id: 'dentstory/portfolio-videos/trimmed_1',
    secure_url: 'https://res.cloudinary.com/demo/video/upload/trimmed_1.mp4',
    duration: 185,
    width: 1920,
    height: 1080,
    eager: [{ secure_url: 'https://res.cloudinary.com/demo/video/upload/so_75/trimmed_1.jpg' }],
  };
  const formTrimmed = new FormData();
  formTrimmed.append('video', new Blob(['trimmed-mp4-bytes'], { type: 'video/mp4' }), 'long-trimmed.mp4');
  formTrimmed.append('trimStart', '15');
  formTrimmed.append('trimEnd', '135');
  formTrimmed.append('title', 'Implant Workflow 2 Min');
  const trimmedRes = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proTok}` },
    body: formTrimmed,
  });
  assert.equal(trimmedRes.status, 200);
  const trimmedJson = await trimmedRes.json();
  assert.equal(trimmedJson.featuredVideo.duration, 120);
  assert.equal(lastUploadOpts?.transformation?.[0]?.start_offset, 15);
  assert.equal(lastUploadOpts?.transformation?.[0]?.end_offset, 135);
  assert.equal(lastUploadOpts?.eager?.[0]?.start_offset, 75);

  // 3. Pro user uploads valid MP4 (<= 60s) -> saved cleanly with poster
  nextUploadResult = {
    public_id: 'dentstory/portfolio-videos/video_1',
    secure_url: 'https://res.cloudinary.com/demo/video/upload/video_1.mp4',
    duration: 42.3,
    width: 1080,
    height: 1920,
    eager: [{ secure_url: 'https://res.cloudinary.com/demo/video/upload/so_auto/video_1.jpg' }],
  };
  const formValid1 = new FormData();
  formValid1.append('video', new Blob(['valid-mp4-bytes'], { type: 'video/mp4' }), 'reel.mp4');
  formValid1.append('title', 'Smile Design Intro');
  const up1 = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proTok}` },
    body: formValid1,
  });
  assert.equal(up1.status, 200);
  const up1Json = await up1.json();
  assert.equal(up1Json.featuredVideo.url, nextUploadResult.secure_url);
  assert.equal(up1Json.featuredVideo.posterUrl, nextUploadResult.eager[0].secure_url);
  assert.equal(up1Json.featuredVideo.title, 'Smile Design Intro');
  assert.equal(up1Json.featuredVideo.duration, 42.3);
  assert.equal(up1Json.featuredVideo.width, 1080);
  assert.equal(up1Json.featuredVideo.height, 1920);

  // 4. Replacing video destroys previous Cloudinary video_1 asset
  nextUploadResult = {
    public_id: 'dentstory/portfolio-videos/video_2',
    secure_url: 'https://res.cloudinary.com/demo/video/upload/video_2.mp4',
    duration: 28,
    width: 1920,
    height: 1080,
    eager: [{ secure_url: 'https://res.cloudinary.com/demo/video/upload/so_auto/video_2.jpg' }],
  };
  const formValid2 = new FormData();
  formValid2.append('video', new Blob(['valid-mp4-bytes-2'], { type: 'video/mp4' }), 'intro.mp4');
  const up2 = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${proTok}` },
    body: formValid2,
  });
  assert.equal(up2.status, 200);
  assert.ok(
    destroyedAssets.some((a) => a.publicId === 'dentstory/portfolio-videos/video_1' && a.resourceType === 'video')
  );

  // 5. Public portfolio exposes featuredVideo on Pro; hides when isVisible=false
  const pubLive1 = await (await fetch(`${baseUrl}/api/portfolio/public/dr-pro-v`)).json();
  assert.equal(pubLive1.featuredVideo.url, nextUploadResult.secure_url);
  assert.equal(pubLive1.featuredVideo.publicId, undefined, 'Public payload must not leak internal publicId');

  const patchHide = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${proTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ isVisible: false, title: 'Updated Clinic Reel' }),
  });
  assert.equal(patchHide.status, 200);
  const pubHidden = await (await fetch(`${baseUrl}/api/portfolio/public/dr-pro-v`)).json();
  assert.equal(pubHidden.featuredVideo, null);

  await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${proTok}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ isVisible: true }),
  });

  // 6. Safe downgrade sanitization: owner downgraded to Starter omits public featuredVideo WITHOUT deleting DB record
  dentists.get(String(PRO_ID)).subscription.status = 'expired';
  analyticsCache.clear();
  const pubDowngraded = await (await fetch(`${baseUrl}/api/portfolio/public/dr-pro-v`)).json();
  assert.equal(pubDowngraded.featuredVideo, null);
  assert.equal(
    portfolios.get(String(PRO_ID)).featuredVideo.url,
    nextUploadResult.secure_url,
    'DB featuredVideo must stay intact across downgrade'
  );

  // Renew restores public video automatically
  dentists.get(String(PRO_ID)).subscription.status = 'active';
  analyticsCache.clear();
  const pubRestored = await (await fetch(`${baseUrl}/api/portfolio/public/dr-pro-v`)).json();
  assert.equal(pubRestored.featuredVideo.url, nextUploadResult.secure_url);

  // 7. DELETE destroys video asset and clears DB field
  const delRes = await fetch(`${baseUrl}/api/portfolio/featured-video`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${proTok}` },
  });
  assert.equal(delRes.status, 200);
  const delJson = await delRes.json();
  assert.equal(delJson.featuredVideo.url, '');
  assert.ok(
    destroyedAssets.some((a) => a.publicId === 'dentstory/portfolio-videos/video_2' && a.resourceType === 'video')
  );
});
