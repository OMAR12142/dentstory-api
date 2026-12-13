const asyncHandler = require('express-async-handler');
const Dentist = require('../models/Dentist');
const {
  PLAN_CATALOG,
  PLAN_LIMITS,
  CYCLE_DAYS,
  normalizeSubscription,
  buildPlanSummary,
} = require('../config/plans');
const { getDentistUsage } = require('../middleware/planMiddleware');
const { analyticsCache } = require('../utils/cache');

const ALLOWED_REQUEST_PLANS = new Set(['pro', 'elite']);
const ALLOWED_CYCLES = new Set(Object.keys(CYCLE_DAYS));
const ALLOWED_CURRENCIES = new Set(['EGP', 'SAR', 'USD']);
const ALLOWED_MANUAL_PROVIDERS = new Set(['manual_instapay', 'manual_wallet']);

/**
 * GET /api/subscription/plans
 * Public pricing catalog & feature limits.
 */
const getPlanCatalog = asyncHandler(async (_req, res) => {
  res.json({
    plans: PLAN_CATALOG,
    limits: PLAN_LIMITS,
  });
});

/**
 * GET /api/subscription/me
 * Current dentist subscription, effective plan summary, and live resource usage.
 */
const getMySubscription = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.dentist._id).select('-password');
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  const usage = await getDentistUsage(dentist._id);
  res.json({
    catalog: PLAN_CATALOG,
    subscription: normalizeSubscription(dentist.subscription),
    planSummary: buildPlanSummary(dentist),
    usage,
  });
});

/**
 * POST /api/subscription/request
 * Submit a manual InstaPay / Vodafone Cash activation request for Admin approval.
 */
const requestManualActivation = asyncHandler(async (req, res) => {
  const {
    requestedPlan,
    requestedCycle = 'monthly',
    requestedCurrency = 'EGP',
    provider = 'manual_instapay',
    manualReference = '',
    notes = '',
  } = req.body || {};

  if (!ALLOWED_REQUEST_PLANS.has(requestedPlan)) {
    res.status(400);
    throw new Error('Invalid requested plan. Must be "pro" or "elite".');
  }

  if (!ALLOWED_CYCLES.has(requestedCycle)) {
    res.status(400);
    throw new Error('Invalid billing cycle. Must be "monthly", "quarterly", "semiannual", or "annual".');
  }

  const cleanCurrency = ALLOWED_CURRENCIES.has(requestedCurrency) ? requestedCurrency : 'EGP';
  const cleanProvider = ALLOWED_MANUAL_PROVIDERS.has(provider) ? provider : 'manual_instapay';
  const cleanReference = typeof manualReference === 'string' ? manualReference.trim().slice(0, 120) : '';
  const cleanNotes = typeof notes === 'string' ? notes.trim().slice(0, 500) : '';

  if (!cleanReference) {
    res.status(400);
    throw new Error('Please provide your InstaPay or wallet transaction reference.');
  }

  const dentist = await Dentist.findById(req.dentist._id);
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  const currentSub = normalizeSubscription(dentist.subscription);
  dentist.subscription = {
    ...currentSub,
    status: 'pending_verification',
    requestedPlan,
    requestedCycle,
    requestedCurrency: cleanCurrency,
    provider: cleanProvider,
    manualReference: cleanReference,
    notes: cleanNotes || currentSub.notes,
  };

  await dentist.save({ validateModifiedOnly: true });
  analyticsCache.del(`prof_${dentist._id}`);

  res.json({
    message: 'Activation request submitted. An administrator will verify your transfer shortly.',
    subscription: normalizeSubscription(dentist.subscription),
    planSummary: buildPlanSummary(dentist),
  });
});

/**
 * POST /api/subscription/cancel-request
 * Cancel an unverified manual activation request.
 */
const cancelActivationRequest = asyncHandler(async (req, res) => {
  const dentist = await Dentist.findById(req.dentist._id);
  if (!dentist) {
    res.status(404);
    throw new Error('Dentist not found');
  }

  const currentSub = normalizeSubscription(dentist.subscription);
  const now = new Date();
  const isPaidExpired =
    (currentSub.plan === 'pro' || currentSub.plan === 'elite') &&
    !currentSub.isLifetime &&
    currentSub.currentPeriodEnd &&
    new Date(currentSub.currentPeriodEnd) <= now;

  dentist.subscription = {
    ...currentSub,
    status: isPaidExpired ? 'expired' : 'active',
    requestedPlan: null,
    requestedCycle: null,
    manualReference: '',
  };

  await dentist.save({ validateModifiedOnly: true });
  analyticsCache.del(`prof_${dentist._id}`);

  res.json({
    message: 'Activation request cancelled.',
    subscription: normalizeSubscription(dentist.subscription),
    planSummary: buildPlanSummary(dentist),
  });
});

module.exports = {
  getPlanCatalog,
  getMySubscription,
  requestManualActivation,
  cancelActivationRequest,
};
