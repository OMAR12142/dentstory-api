const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const crypto = require('crypto');
const Dentist = require('../models/Dentist');
const Patient = require('../models/Patient');
const Session = require('../models/Session');
const Clinic = require('../models/Clinic');
const Appointment = require('../models/Appointment');
const Task = require('../models/Task');
const Expense = require('../models/Expense');
const FixedSalary = require('../models/FixedSalary');
const Portfolio = require('../models/Portfolio');
const { PortfolioCase } = require('../models/PortfolioCase');
const RefreshToken = require('../models/RefreshToken');
const { analyticsCache } = require('../utils/cache');
const { extractCloudinaryPublicId, safeDestroyAsset } = require('../utils/cloudinaryMedia');
const jwt = require('jsonwebtoken');
const {
  FOUNDING_SHOWCASE_SLUGS,
  PLAN_LIMITS,
  CYCLE_DAYS,
  normalizeSubscription,
  buildPlanSummary,
} = require('../config/plans');
const { getDentistUsage } = require('../middleware/planMiddleware');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizePortfolioSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

function parseCustomEndDate(value) {
  if (!value) return null;
  const raw = String(value).trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(year, month - 1, day, 23, 59, 59, 999);
    if (
      parsed.getFullYear() !== year ||
      parsed.getMonth() !== month - 1 ||
      parsed.getDate() !== day
    ) {
      return null;
    }
    return parsed;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  parsed.setHours(23, 59, 59, 999);
  return parsed;
}

// ── Auth Helpers (Mirroring authController) ──────────
const generateAccessToken = (id, role) =>
  jwt.sign({ id, role }, process.env.ACCESS_TOKEN_SECRET, {
    expiresIn: process.env.ACCESS_TOKEN_EXPIRES_IN || '30d',
  });

const generateRefreshToken = (id, role) =>
  jwt.sign({ id, role }, process.env.REFRESH_TOKEN_SECRET, {
    expiresIn: process.env.REFRESH_TOKEN_EXPIRES_IN || '30d',
  });

const REFRESH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
};

// ─────────────────────────────────────────────────────────────
// @desc    Get high-level platform statistics for the Super Admin
// @route   GET /api/admin/stats
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const getPlatformStats = asyncHandler(async (_req, res) => {
  const now = new Date();
  const activeWindowCond = [
    { 'subscription.isLifetime': true },
    {
      'subscription.status': 'active',
      $or: [
        { 'subscription.currentPeriodEnd': null },
        { 'subscription.currentPeriodEnd': { $exists: false } },
        { 'subscription.currentPeriodEnd': { $gt: now } },
      ],
    },
  ];

  const [
    totalDentists,
    totalPatients,
    totalSessions,
    insuranceDistribution,
    pendingSubscriptions,
    proCount,
    eliteCount,
    lifetimeCount,
    expiredCount,
    suspendedCount,
  ] = await Promise.all([
    Dentist.countDocuments({ role: 'dentist' }),
    Patient.countDocuments({ isDeleted: { $ne: true } }),
    Session.countDocuments({ isDeleted: { $ne: true } }),
    Patient.aggregate([
      { $match: { isDeleted: { $ne: true } } },
      { $group: { _id: '$insuranceCompany', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $project: { _id: 0, insuranceCompany: '$_id', patientCount: '$count' } },
    ]),
    Dentist.countDocuments({ role: 'dentist', 'subscription.status': 'pending_verification' }),
    Dentist.countDocuments({
      role: 'dentist',
      'subscription.plan': 'pro',
      $or: activeWindowCond,
    }),
    Dentist.countDocuments({
      role: 'dentist',
      'subscription.plan': 'elite',
      $or: activeWindowCond,
    }),
    Dentist.countDocuments({
      role: 'dentist',
      $or: [
        { 'subscription.isLifetime': true },
        { 'subscription.isFoundingMember': true },
      ],
    }),
    Dentist.countDocuments({
      role: 'dentist',
      'subscription.isLifetime': { $ne: true },
      'subscription.plan': { $in: ['pro', 'elite'] },
      $or: [
        { 'subscription.status': { $in: ['expired', 'past_due'] } },
        {
          'subscription.status': 'active',
          'subscription.currentPeriodEnd': { $lte: now },
        },
      ],
    }),
    Dentist.countDocuments({ role: 'dentist', status: 'suspended' }),
  ]);

  const paidSubscriptions = proCount + eliteCount;
  const starterCount = Math.max(0, totalDentists - paidSubscriptions);

  res.json({
    totalDentists,
    totalPatients,
    totalSessions,
    insuranceDistribution,
    pendingSubscriptions,
    paidSubscriptions,
    starterCount,
    proCount,
    eliteCount,
    lifetimeCount,
    expiredCount,
    suspendedCount,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    List all dentists with optional search + enriched counts
// @route   GET /api/admin/dentists?search=keyword&plan=pro&subscriptionStatus=pending_verification
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const getAllDentists = asyncHandler(async (req, res) => {
  const { search, plan, subscriptionStatus, filter, status } = req.query;
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
  const skip = (page - 1) * limit;
  const now = new Date();

  const andConditions = [{ role: 'dentist' }];

  if (search && String(search).trim()) {
    const regex = new RegExp(escapeRegex(String(search).trim()), 'i');
    andConditions.push({
      $or: [{ name: regex }, { email: regex }, { phone: regex }],
    });
  }

  if (status === 'active' || status === 'suspended') {
    andConditions.push({ status });
  }

  const effectiveFilter = filter || '';

  if (effectiveFilter === 'pending_verification' || subscriptionStatus === 'pending_verification') {
    andConditions.push({ 'subscription.status': 'pending_verification' });
  } else if (subscriptionStatus) {
    andConditions.push({ 'subscription.status': subscriptionStatus });
  }

  if (effectiveFilter === 'lifetime') {
    andConditions.push({
      $or: [
        { 'subscription.isLifetime': true },
        { 'subscription.isFoundingMember': true },
      ],
    });
  } else if (effectiveFilter === 'expired') {
    andConditions.push({
      'subscription.isLifetime': { $ne: true },
      'subscription.plan': { $in: ['pro', 'elite'] },
      $or: [
        { 'subscription.status': { $in: ['expired', 'past_due'] } },
        {
          'subscription.status': 'active',
          'subscription.currentPeriodEnd': { $lte: now },
        },
      ],
    });
  } else if (effectiveFilter === 'suspended') {
    andConditions.push({ status: 'suspended' });
  }

  const targetPlan = ['starter', 'pro', 'elite'].includes(effectiveFilter)
    ? effectiveFilter
    : plan;

  if (targetPlan && PLAN_LIMITS[targetPlan]) {
    if (targetPlan === 'starter') {
      andConditions.push({
        $or: [
          { 'subscription.plan': 'starter' },
          { 'subscription.plan': { $exists: false } },
          { subscription: { $exists: false } },
        ],
      });
    } else {
      andConditions.push({ 'subscription.plan': targetPlan });
    }
  }

  const matchStage = andConditions.length === 1 ? andConditions[0] : { $and: andConditions };

  // Count total matching for pagination metadata
  const totalDentists = await Dentist.countDocuments(matchStage);

  const rawDentists = await Dentist.aggregate([
    { $match: matchStage },
    { $project: { password: 0, refreshToken: 0, __v: 0 } },
    {
      $lookup: {
        from: 'patients',
        let: { dentistId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$dentist_id', '$$dentistId'] },
                  { $ne: ['$isDeleted', true] },
                ],
              },
            },
          },
          { $project: { _id: 1 } },
        ],
        as: '_patients',
      },
    },
    { $addFields: { patientCount: { $size: '$_patients' } } },
    {
      $lookup: {
        from: 'sessions',
        let: { dentistId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$dentist_id', '$$dentistId'] },
                  { $ne: ['$isDeleted', true] },
                ],
              },
            },
          },
          { $project: { _id: 1 } },
        ],
        as: '_sessions',
      },
    },
    { $addFields: { sessionCount: { $size: '$_sessions' } } },
    { $project: { _patients: 0, _sessions: 0 } },
    { $sort: { createdAt: -1 } },
    { $skip: skip },
    { $limit: limit },
  ]);

  const pageIds = rawDentists.map((d) => d._id);
  const portfolioCounts = pageIds.length
    ? await Portfolio.aggregate([
        { $match: { dentist_id: { $in: pageIds } } },
        {
          $project: {
            _id: 0,
            dentist_id: 1,
            caseCount: { $size: { $ifNull: ['$publishedCases', []] } },
          },
        },
      ])
    : [];
  const caseCountMap = new Map(
    portfolioCounts.map((row) => [String(row.dentist_id), Number(row.caseCount) || 0])
  );

  const dentists = rawDentists.map((d) => ({
    ...d,
    portfolioCaseCount: caseCountMap.get(String(d._id)) ?? 0,
    subscription: normalizeSubscription(d.subscription),
    planSummary: buildPlanSummary(d),
  }));

  res.json({
    totalDentists,
    totalPages: Math.max(1, Math.ceil(totalDentists / limit)),
    currentPage: page,
    limit,
    dentists,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Toggle a dentist's status between 'active' and 'suspended'
// @route   PATCH /api/admin/dentists/:id/status
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const toggleDentistStatus = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.params.id);

  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  if (dentist._id.toString() === req.dentist._id.toString()) {
    res.status(400);
    throw new Error('You cannot suspend your own account');
  }

  dentist.status = dentist.status === 'active' ? 'suspended' : 'active';

  await dentist.save({ validateModifiedOnly: true });

  if (dentist.status === 'suspended') {
    await RefreshToken.deleteMany({ dentistId: dentist._id });
  }

  // Immediately evict cached auth profile and analytics for this dentist
  analyticsCache.invalidateDentist(dentist._id);

  res.json({
    _id: dentist._id,
    name: dentist.name,
    email: dentist.email,
    status: dentist.status,
    message: `Dentist ${dentist.name} has been ${dentist.status}.`,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Platform Revenue Dashboard stats
// @route   GET /api/admin/revenue
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const getRevenueStats = asyncHandler(async (_req, res) => {
  // Get the start of 12 months ago
  const twelveMonthsAgo = new Date();
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 11);
  twelveMonthsAgo.setDate(1);
  twelveMonthsAgo.setHours(0, 0, 0, 0);

  const [totals, monthlyRevenue, topDentists] = await Promise.all([
    // 1️⃣  Global revenue totals
    Session.aggregate([
      {
        $group: {
          _id: null,
          totalRevenue: { $sum: '$total_cost' },
          totalPaid: { $sum: '$amount_paid' },
          totalDentistCuts: { $sum: '$dentist_cut' },
          totalOutstanding: { $sum: '$remaining_balance' },
        },
      },
    ]),

    // 2️⃣  Monthly revenue for last 12 months (for bar chart)
    Session.aggregate([
      { $match: { date: { $gte: twelveMonthsAgo } } },
      {
        $group: {
          _id: {
            year: { $year: '$date' },
            month: { $month: '$date' },
          },
          revenue: { $sum: '$total_cost' },
          dentistCuts: { $sum: '$dentist_cut' },
          sessionCount: { $sum: 1 },
        },
      },
      { $sort: { '_id.year': 1, '_id.month': 1 } },
      {
        $project: {
          _id: 0,
          year: '$_id.year',
          month: '$_id.month',
          revenue: 1,
          dentistCuts: 1,
          sessionCount: 1,
        },
      },
    ]),

    // 3️⃣  Top 5 earning dentists (leaderboard)
    Session.aggregate([
      {
        $group: {
          _id: '$dentist_id',
          totalRevenue: { $sum: '$total_cost' },
          totalDentistCut: { $sum: '$dentist_cut' },
          sessionCount: { $sum: 1 },
        },
      },
      { $sort: { totalRevenue: -1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: 'dentists',
          localField: '_id',
          foreignField: '_id',
          as: 'dentist',
        },
      },
      { $unwind: '$dentist' },
      {
        $project: {
          _id: 0,
          dentistId: '$dentist._id',
          name: '$dentist.name',
          email: '$dentist.email',
          totalRevenue: 1,
          totalDentistCut: 1,
          sessionCount: 1,
        },
      },
    ]),
  ]);

  const global = totals[0] || {
    totalRevenue: 0,
    totalPaid: 0,
    totalDentistCuts: 0,
    totalOutstanding: 0,
  };

  // Fill in missing months with zero values
  const months = [];
  for (let i = 0; i < 12; i++) {
    const d = new Date(twelveMonthsAgo);
    d.setMonth(d.getMonth() + i);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    const existing = monthlyRevenue.find(
      (m) => m.year === year && m.month === month
    );
    months.push({
      year,
      month,
      label: d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' }),
      revenue: existing?.revenue || 0,
      dentistCuts: existing?.dentistCuts || 0,
      sessionCount: existing?.sessionCount || 0,
    });
  }

  res.json({
    global,
    monthlyRevenue: months,
    topDentists,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Get detailed profile for a single dentist (admin drill-down)
// @route   GET /api/admin/dentists/:id
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const getDentistProfile = asyncHandler(async (req, res) => {
  const { id } = req.params;

  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400);
    throw new Error('Invalid dentist ID');
  }

  const dentist = await Dentist.findById(id).select('-password -refreshToken');
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  // Run optimized queries in parallel (Removing full Patients and Recent Sessions)
  const [patientCount, clinics, earningsByClinic, treatmentBreakdown, totals, portfolio, dentistUsage] =
    await Promise.all([
      // 1️⃣  Count of patients belonging to this dentist (Optimized)
      Patient.countDocuments({ dentist_id: id, isDeleted: { $ne: true } }),

      // 2️⃣  All clinics belonging to this dentist
      Clinic.find({ dentist_id: id })
        .select('name address default_commission_percentage')
        .sort({ name: 1 }),

      // 3️⃣  Earnings breakdown by clinic
      Session.aggregate([
        { $match: { dentist_id: new mongoose.Types.ObjectId(id) } },
        {
          $group: {
            _id: '$clinic_id',
            totalRevenue: { $sum: '$total_cost' },
            totalDentistCut: { $sum: '$dentist_cut' },
            sessionCount: { $sum: 1 },
          },
        },
        {
          $lookup: {
            from: 'clinics',
            localField: '_id',
            foreignField: '_id',
            as: 'clinic',
          },
        },
        { $unwind: { path: '$clinic', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            _id: 0,
            clinicName: { $ifNull: ['$clinic.name', 'Unknown Clinic'] },
            totalRevenue: 1,
            totalDentistCut: 1,
            sessionCount: 1,
          },
        },
        { $sort: { totalRevenue: -1 } },
      ]),

      // 4️⃣  Treatment category breakdown
      Session.aggregate([
        { $match: { dentist_id: new mongoose.Types.ObjectId(id) } },
        { $unwind: '$treatment_category' },
        {
          $group: {
            _id: '$treatment_category',
            count: { $sum: 1 },
            revenue: { $sum: '$total_cost' },
          },
        },
        { $sort: { count: -1 } },
        {
          $project: {
            _id: 0,
            category: '$_id',
            count: 1,
            revenue: 1,
          },
        },
      ]),

      // 5️⃣  Overall totals for this dentist
      Session.aggregate([
        { $match: { dentist_id: new mongoose.Types.ObjectId(id) } },
        {
          $group: {
            _id: null,
            totalRevenue: { $sum: '$total_cost' },
            totalPaid: { $sum: '$amount_paid' },
            totalDentistCut: { $sum: '$dentist_cut' },
            totalOutstanding: { $sum: '$remaining_balance' },
            sessionCount: { $sum: 1 },
          },
        },
      ]),

      // 6️⃣  Portfolio Status & Usage
      Portfolio.findOne({ dentist_id: id }).select('slug isPublished isSuspended showcaseStyle coverTheme'),
      getDentistUsage(id),
    ]);

  const plainDentist = typeof dentist.toObject === 'function' ? dentist.toObject() : dentist;
  const normalizedSub = normalizeSubscription(plainDentist.subscription);
  const portfolioCaseCount = Number(dentistUsage?.publishedCases) || 0;
  const plainPortfolio = portfolio
    ? {
        ...(typeof portfolio.toObject === 'function' ? portfolio.toObject() : portfolio),
        portfolioCaseCount,
      }
    : null;
  const baseStats = totals[0] || {
    totalRevenue: 0,
    totalPaid: 0,
    totalDentistCut: 0,
    totalOutstanding: 0,
    sessionCount: 0,
  };

  res.json({
    dentist: {
      ...plainDentist,
      subscription: normalizedSub,
    },
    planSummary: buildPlanSummary(plainDentist),
    usage: dentistUsage,
    portfolioCaseCount,
    stats: {
      ...baseStats,
      portfolioCaseCount,
    },
    patientCount,
    clinics,
    earningsByClinic,
    treatmentBreakdown,
    portfolio: plainPortfolio,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Force a password reset (generate temporary password)
// @route   POST /api/admin/dentists/:id/reset-password
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const resetDentistPassword = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.params.id);

  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  // Prevent an admin from resetting their own password this way (safety check)
  if (dentist._id.toString() === req.dentist._id.toString()) {
    res.status(400);
    throw new Error('You cannot reset your own password via admin panel');
  }

  // Generate a secure 12-character random string for the temporary password
  const newPassword = crypto.randomBytes(6).toString('hex');

  // Update password and clear sessions to force logout from all devices
  dentist.password = newPassword;

  // Atomic clear of all refresh tokens
  await RefreshToken.deleteMany({ dentistId: dentist._id });

  await dentist.save();

  res.json({
    _id: dentist._id,
    name: dentist.name,
    message: 'Password successfully reset.',
    temporaryPassword: newPassword, // Only returned this ONE time to the admin
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Impersonate a dentist (Shadow Access)
// @route   POST /api/admin/dentists/:id/impersonate
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const impersonateDentist = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.params.id);

  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  // Prevent admin from impersonating another admin for security
  if (dentist.role === 'admin') {
    res.status(403);
    throw new Error('Shadow access is only available for dentist accounts');
  }

  if (dentist.status === 'suspended') {
    res.status(403);
    throw new Error('Cannot impersonate a suspended dentist account');
  }

  const accessToken = generateAccessToken(dentist._id, dentist.role);
  const refreshToken = generateRefreshToken(dentist._id, dentist.role);

  // Manage active sessions (limit to 5 devices)
  const sessionCount = await RefreshToken.countDocuments({ dentistId: dentist._id });
  if (sessionCount >= 5) {
    const oldestTokens = await RefreshToken.find({ dentistId: dentist._id })
      .sort({ createdAt: 1 })
      .limit(sessionCount - 4);
    await RefreshToken.deleteMany({ _id: { $in: oldestTokens.map(t => t._id) } });
  }

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);

  await RefreshToken.create({
    dentistId: dentist._id,
    token: refreshToken,
    expiresAt,
    userAgent: req.headers['user-agent'] + ' (Shadow Access)',
    ip: req.ip || req.connection.remoteAddress,
  });

  res.cookie('refreshToken', refreshToken, REFRESH_COOKIE_OPTIONS);

  res.json({
    _id: dentist._id,
    name: dentist.name,
    email: dentist.email,
    role: dentist.role,
    profilePhoto: dentist.profilePhoto,
    subscription: normalizeSubscription(dentist.subscription),
    planSummary: buildPlanSummary(dentist),
    accessToken,
    isShadowMode: true,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Update a dentist's subscription (Admin manual InstaPay / Wallet / Grant activation)
// @route   PATCH /api/admin/dentists/:id/subscription
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const ALLOWED_ADMIN_STATUSES = new Set(['active', 'pending_verification', 'past_due', 'canceled', 'expired']);
const ALLOWED_ADMIN_PROVIDERS = new Set(['none', 'manual_instapay', 'manual_wallet', 'admin_grant']);

const updateDentistSubscription = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.params.id);
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  const {
    action,
    plan,
    billingCycle,
    status,
    durationDays,
    customEndDate,
    renewalMode = 'stack',
    isLifetime,
    isFoundingMember,
    provider,
    manualReference,
    notes,
  } = req.body || {};

  const currentSub = normalizeSubscription(dentist.subscription);
  const now = new Date();
  const nextNotes =
    notes !== undefined
      ? String(notes || '').trim().slice(0, 500)
      : currentSub.notes;

  // ── 1. Dedicated Reject Pending Request ──
  if (action === 'reject_request') {
    const hasActivePaidWindow =
      currentSub.isFoundingMember ||
      currentSub.isLifetime ||
      (['pro', 'elite'].includes(currentSub.plan) &&
        currentSub.currentPeriodEnd &&
        new Date(currentSub.currentPeriodEnd) > now);

    dentist.subscription = {
      ...currentSub,
      plan:
        currentSub.isFoundingMember || currentSub.isLifetime
          ? 'elite'
          : hasActivePaidWindow
            ? currentSub.plan
            : 'starter',
      status: 'active',
      billingCycle: hasActivePaidWindow ? currentSub.billingCycle : 'monthly',
      requestedPlan: null,
      requestedCycle: null,
      requestedCurrency: 'EGP',
      isLifetime: hasActivePaidWindow ? currentSub.isLifetime : false,
      isFoundingMember: hasActivePaidWindow ? currentSub.isFoundingMember : false,
      currentPeriodStart: hasActivePaidWindow ? currentSub.currentPeriodStart : null,
      currentPeriodEnd: hasActivePaidWindow ? currentSub.currentPeriodEnd : null,
      provider: hasActivePaidWindow ? currentSub.provider : 'none',
      manualReference: '',
      notes: nextNotes,
      updatedByAdmin: req.dentist._id,
    };

    await dentist.save({ validateModifiedOnly: true });
    analyticsCache.invalidateDentist(dentist._id);

    return res.json({
      _id: dentist._id,
      name: dentist.name,
      email: dentist.email,
      subscription: normalizeSubscription(dentist.subscription),
      planSummary: buildPlanSummary(dentist),
      message: 'Pending upgrade request rejected.',
    });
  }

  // ── 2. Clean Revoke / Downgrade to Starter ──
  if (action === 'revoke' || plan === 'starter') {
    dentist.subscription = {
      ...currentSub,
      plan: 'starter',
      status: 'active',
      billingCycle: 'monthly',
      requestedPlan: null,
      requestedCycle: null,
      requestedCurrency: 'EGP',
      isLifetime: false,
      isFoundingMember: false,
      currentPeriodStart: null,
      currentPeriodEnd: null,
      provider: 'none',
      manualReference:
        manualReference !== undefined ? String(manualReference || '').trim().slice(0, 120) : '',
      notes: nextNotes,
      updatedByAdmin: req.dentist._id,
    };

    await dentist.save({ validateModifiedOnly: true });
    analyticsCache.invalidateDentist(dentist._id);

    return res.json({
      _id: dentist._id,
      name: dentist.name,
      email: dentist.email,
      subscription: normalizeSubscription(dentist.subscription),
      planSummary: buildPlanSummary(dentist),
      message: 'Subscription revoked to starter.',
    });
  }

  if (!plan || !PLAN_LIMITS[plan]) {
    res.status(400);
    throw new Error('Valid plan ("starter", "pro", or "elite") is required');
  }

  if (status !== undefined && !ALLOWED_ADMIN_STATUSES.has(status)) {
    res.status(400);
    throw new Error('Invalid subscription status');
  }

  if (!['stack', 'reset'].includes(renewalMode)) {
    res.status(400);
    throw new Error('Invalid renewalMode ("stack" or "reset")');
  }

  const nextStatus = status || 'active';
  const nextProvider =
    provider !== undefined && ALLOWED_ADMIN_PROVIDERS.has(provider)
      ? provider
      : currentSub.provider !== 'none'
        ? currentSub.provider
        : 'admin_grant';

  let nextBillingCycle = billingCycle || currentSub.billingCycle || 'monthly';
  const nextIsLifetime =
    typeof isLifetime === 'boolean' ? isLifetime : nextBillingCycle === 'lifetime';
  let nextFounding = currentSub.isFoundingMember;
  let nextStart = currentSub.currentPeriodStart;
  let nextEnd = currentSub.currentPeriodEnd;
  let nextReqPlan = currentSub.requestedPlan;
  let nextReqCycle = currentSub.requestedCycle;
  let nextReqCurrency = currentSub.requestedCurrency;

  if (nextIsLifetime) {
    nextBillingCycle = 'lifetime';
    nextStart = currentSub.currentPeriodStart || now;
    nextEnd = null;
    nextFounding = typeof isFoundingMember === 'boolean' ? isFoundingMember : true;
    nextReqPlan = null;
    nextReqCycle = null;
    nextReqCurrency = 'EGP';
  } else {
    nextFounding = Boolean(isFoundingMember);
    nextBillingCycle = Object.prototype.hasOwnProperty.call(CYCLE_DAYS, nextBillingCycle)
      ? nextBillingCycle
      : 'monthly';

    if (nextStatus === 'active') {
      const canStackRemainingWindow =
        renewalMode === 'stack' &&
        !currentSub.isLifetime &&
        currentSub.plan === plan &&
        ['active', 'pending_verification'].includes(currentSub.status) &&
        currentSub.currentPeriodEnd &&
        new Date(currentSub.currentPeriodEnd) > now;

      if (customEndDate) {
        const parsedCustomEnd = parseCustomEndDate(customEndDate);
        if (!parsedCustomEnd || parsedCustomEnd.getTime() <= now.getTime()) {
          res.status(400);
          throw new Error('Custom end date must be a valid future date (YYYY-MM-DD)');
        }
        nextStart =
          canStackRemainingWindow && currentSub.currentPeriodStart
            ? new Date(currentSub.currentPeriodStart)
            : now;
        nextEnd = parsedCustomEnd;
      } else {
        const hasCustomDays =
          durationDays !== undefined && durationDays !== null && durationDays !== '';
        const parsedDays = Number(durationDays);
        if (hasCustomDays && (!Number.isFinite(parsedDays) || parsedDays <= 0)) {
          res.status(400);
          throw new Error('durationDays must be a positive number');
        }
        const days = hasCustomDays ? parsedDays : CYCLE_DAYS[nextBillingCycle] || 30;
        const periodBase = canStackRemainingWindow ? new Date(currentSub.currentPeriodEnd) : now;
        nextStart =
          canStackRemainingWindow && currentSub.currentPeriodStart
            ? new Date(currentSub.currentPeriodStart)
            : now;
        nextEnd = new Date(periodBase.getTime() + days * 86400000);
      }
      nextReqPlan = null;
      nextReqCycle = null;
      nextReqCurrency = 'EGP';
    } else if (nextStatus === 'expired' || nextStatus === 'canceled') {
      nextReqPlan = null;
      nextReqCycle = null;
      nextReqCurrency = 'EGP';
    }
  }

  const nextPlan = nextIsLifetime || nextFounding ? 'elite' : plan;

  dentist.subscription = {
    ...currentSub,
    plan: nextPlan,
    status: nextIsLifetime ? 'active' : nextStatus,
    billingCycle: nextBillingCycle,
    requestedPlan: nextReqPlan,
    requestedCycle: nextReqCycle,
    requestedCurrency: nextReqCurrency,
    isLifetime: nextIsLifetime,
    isFoundingMember: nextFounding,
    currentPeriodStart: nextStart,
    currentPeriodEnd: nextEnd,
    provider: nextProvider,
    manualReference:
      manualReference !== undefined
        ? String(manualReference || '').trim().slice(0, 120)
        : currentSub.manualReference,
    notes: nextNotes,
    updatedByAdmin: req.dentist._id,
  };

  await dentist.save({ validateModifiedOnly: true });
  analyticsCache.invalidateDentist(dentist._id);

  res.json({
    _id: dentist._id,
    name: dentist.name,
    email: dentist.email,
    subscription: normalizeSubscription(dentist.subscription),
    planSummary: buildPlanSummary(dentist),
    message: `Subscription updated to ${plan} (${dentist.subscription.status}).`,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Admin edits a dentist's profile fields & portfolio slug
// @route   PATCH /api/admin/dentists/:id
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const updateDentistByAdmin = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400);
    throw new Error('Invalid dentist ID');
  }

  const dentist = await Dentist.findById(id).select('-password -refreshToken');
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  const body = req.body || {};
  const { name, email, phone, specialty } = body;
  const rawSlug = body.portfolioSlug ?? body.slug ?? body.portfolio?.slug;

  if (name !== undefined) {
    const trimmedName = String(name).trim();
    if (!trimmedName) {
      res.status(400);
      throw new Error('Name cannot be empty');
    }
    dentist.name = trimmedName;
  }

  if (email !== undefined) {
    const normalizedEmail = String(email).trim().toLowerCase();
    if (!normalizedEmail || !normalizedEmail.includes('@')) {
      res.status(400);
      throw new Error('Valid email address is required');
    }
    if (normalizedEmail !== dentist.email) {
      const existingEmail = await Dentist.findOne({
        email: normalizedEmail,
        _id: { $ne: dentist._id },
      }).select('_id');
      if (existingEmail) {
        res.status(409);
        throw new Error('Email is already registered to another account');
      }
      dentist.email = normalizedEmail;
    }
  }

  if (phone !== undefined) {
    dentist.phone = String(phone).trim();
  }

  if (specialty !== undefined) {
    dentist.specialty = String(specialty).trim();
  }

  let updatedPortfolio = await Portfolio.findOne({ dentist_id: dentist._id }).select(
    'slug isPublished isSuspended showcaseStyle coverTheme'
  );

  if (rawSlug !== undefined && String(rawSlug).trim() !== '') {
    const cleanSlug = sanitizePortfolioSlug(rawSlug);
    if (!cleanSlug || cleanSlug.length < 2) {
      res.status(400);
      throw new Error('Portfolio slug must contain at least 2 valid characters (letters, numbers, hyphens)');
    }
    const existingSlug = await Portfolio.findOne({
      slug: cleanSlug,
      dentist_id: { $ne: dentist._id },
    }).select('_id');
    if (existingSlug) {
      res.status(409);
      throw new Error('Portfolio slug is already taken by another dentist');
    }
    if (updatedPortfolio) {
      updatedPortfolio.slug = cleanSlug;
      await updatedPortfolio.save();
    }
  }

  await dentist.save({ validateModifiedOnly: true });
  analyticsCache.invalidateDentist(dentist._id);

  const plainDentist = typeof dentist.toObject === 'function' ? dentist.toObject() : dentist;
  res.json({
    dentist: {
      ...plainDentist,
      subscription: normalizeSubscription(plainDentist.subscription),
    },
    portfolio: updatedPortfolio,
    message: 'Dentist profile updated successfully.',
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Permanently delete a dentist and cascade-delete all data + Cloudinary assets
// @route   DELETE /api/admin/dentists/:id
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const deleteDentistCascade = asyncHandler(async (req, res) => {
  const { id } = req.params;
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400);
    throw new Error('Invalid dentist ID');
  }

  const dentist = await Dentist.findById(id);
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  if (dentist._id.toString() === req.dentist._id.toString()) {
    res.status(400);
    throw new Error('You cannot delete your own admin account');
  }

  if (dentist.role === 'admin') {
    res.status(403);
    throw new Error('Admin accounts cannot be permanently deleted here');
  }

  const [sessions, portfolio, standaloneCases] = await Promise.all([
    Session.find({ dentist_id: dentist._id }).select('media_urls').lean(),
    Portfolio.findOne({ dentist_id: dentist._id }).lean(),
    PortfolioCase.find({ dentist_id: dentist._id }).lean(),
  ]);

  const assetDestroyTasks = [];
  const seenPublicIds = new Set();

  const queueUrl = (url, resourceType) => {
    const publicId = extractCloudinaryPublicId(url);
    if (publicId && !seenPublicIds.has(publicId)) {
      seenPublicIds.add(publicId);
      assetDestroyTasks.push(safeDestroyAsset(publicId, resourceType ? { resource_type: resourceType } : {}));
    }
  };

  const queuePublicId = (publicId, resourceType) => {
    if (publicId && !seenPublicIds.has(publicId)) {
      seenPublicIds.add(publicId);
      assetDestroyTasks.push(safeDestroyAsset(publicId, resourceType ? { resource_type: resourceType } : {}));
    }
  };

  if (dentist.profilePhoto?.publicId) {
    queuePublicId(dentist.profilePhoto.publicId);
  }
  if (dentist.profilePhoto?.url) {
    queueUrl(dentist.profilePhoto.url);
  }

  for (const s of sessions || []) {
    for (const url of s.media_urls || []) {
      queueUrl(url);
    }
  }

  if (portfolio) {
    if (portfolio.cvPublicId) queuePublicId(portfolio.cvPublicId, 'raw');
    if (portfolio.cvUrl) queueUrl(portfolio.cvUrl, 'raw');
    if (portfolio.coverPhoto) queueUrl(portfolio.coverPhoto);
    if (portfolio.featuredVideo?.publicId) {
      queuePublicId(portfolio.featuredVideo.publicId, 'video');
    }
    if (portfolio.featuredVideo?.posterPublicId) {
      queuePublicId(portfolio.featuredVideo.posterPublicId, 'image');
    }
    for (const c of portfolio.publishedCases || []) {
      if (c.coverImage) queueUrl(c.coverImage);
      if (c.beforeImage) queueUrl(c.beforeImage);
      if (c.afterImage) queueUrl(c.afterImage);
      for (const url of c.selectedImages || []) {
        queueUrl(url);
      }
    }
  }

  for (const sc of standaloneCases || []) {
    if (sc.coverImage) queueUrl(sc.coverImage);
    if (sc.beforeImage) queueUrl(sc.beforeImage);
    if (sc.afterImage) queueUrl(sc.afterImage);
    for (const url of sc.selectedImages || []) {
      queueUrl(url);
    }
  }

  await Promise.allSettled(assetDestroyTasks);

  await Promise.all([
    Clinic.deleteMany({ dentist_id: dentist._id }),
    Patient.deleteMany({ dentist_id: dentist._id }),
    Session.deleteMany({ dentist_id: dentist._id }),
    Appointment.deleteMany({ dentist_id: dentist._id }),
    Task.deleteMany({ dentist_id: dentist._id }),
    Expense.deleteMany({ dentist_id: dentist._id }),
    FixedSalary.deleteMany({ dentist_id: dentist._id }),
    Portfolio.deleteMany({ dentist_id: dentist._id }),
    PortfolioCase.deleteMany({ dentist_id: dentist._id }),
    RefreshToken.deleteMany({ dentistId: dentist._id }),
    Dentist.deleteOne({ _id: dentist._id }),
  ]);

  analyticsCache.invalidateDentist(dentist._id);

  res.json({
    _id: dentist._id,
    deleted: true,
    destroyedMediaCount: seenPublicIds.size,
    message: `Dentist ${dentist.name} and all associated records were permanently deleted.`,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Flag the 4 featured showcase doctors as Founding / Lifetime Elite
// @route   POST /api/admin/seed-founding-doctors
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const seedFoundingDoctors = asyncHandler(async (req, res) => {
  const portfolios = await Portfolio.find({
    slug: { $in: FOUNDING_SHOWCASE_SLUGS },
  }).select('slug dentist_id');

  const now = new Date();
  const updatedSlugs = [];

  for (const portfolio of portfolios) {
    const dentist = await Dentist.findById(portfolio.dentist_id);
    if (!dentist) continue;

    const currentSub = normalizeSubscription(dentist.subscription);
    dentist.subscription = {
      ...currentSub,
      plan: 'elite',
      status: 'active',
      billingCycle: 'lifetime',
      requestedPlan: null,
      requestedCycle: null,
      isLifetime: true,
      isFoundingMember: true,
      currentPeriodStart: currentSub.currentPeriodStart || now,
      currentPeriodEnd: null,
      provider: 'admin_grant',
      notes: currentSub.notes || 'Founding Showcase Doctor — Lifetime Access',
      updatedByAdmin: req.dentist._id,
    };

    await dentist.save({ validateModifiedOnly: true });
    analyticsCache.invalidateDentist(dentist._id);
    updatedSlugs.push(portfolio.slug);
  }

  res.json({
    updatedCount: updatedSlugs.length,
    slugs: updatedSlugs,
  });
});

// ─────────────────────────────────────────────────────────────
// @desc    Toggle a portfolio's suspension status
// @route   PATCH /api/admin/dentists/:id/portfolio-status
// @access  Private / Admin
// ─────────────────────────────────────────────────────────────
const togglePortfolioSuspension = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.params.id });

  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found for this dentist');
  }

  portfolio.isSuspended = !portfolio.isSuspended;
  await portfolio.save();

  res.json({
    _id: portfolio._id,
    dentist_id: portfolio.dentist_id,
    isSuspended: portfolio.isSuspended,
    message: `Portfolio has been ${portfolio.isSuspended ? 'suspended' : 'unsuspended'}.`,
  });
});

module.exports = {
  getPlatformStats,
  getAllDentists,
  toggleDentistStatus,
  getRevenueStats,
  getDentistProfile,
  updateDentistByAdmin,
  deleteDentistCascade,
  resetDentistPassword,
  impersonateDentist,
  togglePortfolioSuspension,
  updateDentistSubscription,
  seedFoundingDoctors,
};
