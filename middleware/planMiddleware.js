const asyncHandler = require('express-async-handler');
const Patient = require('../models/Patient');
const Session = require('../models/Session');
const Clinic = require('../models/Clinic');
const Appointment = require('../models/Appointment');
const Task = require('../models/Task');
const Portfolio = require('../models/Portfolio');
const { resolveEffectivePlan, getPlanLimits } = require('../config/plans');

function sendPlanError(res, { statusCode = 403, code = 'PLAN_UPGRADE_REQUIRED', message, feature, requiredPlan = 'pro', current, limit }) {
  const payload = {
    message,
    code,
    requiredPlan,
  };
  if (feature) payload.feature = feature;
  if (current !== undefined) payload.current = current;
  if (limit !== undefined) payload.limit = limit;
  res.status(statusCode).json(payload);
  return false;
}

/**
 * Synchronous guard usable inside any controller handler.
 * Returns `true` if allowed, or writes 403 JSON and returns `false`.
 */
function assertFeature(dentist, res, featureKey, requiredPlan = 'pro', message) {
  const effectivePlan = resolveEffectivePlan(dentist);
  const limits = getPlanLimits(effectivePlan);
  if (limits[featureKey]) {
    return true;
  }
  return sendPlanError(res, {
    code: 'PLAN_UPGRADE_REQUIRED',
    feature: featureKey,
    requiredPlan,
    message:
      message ||
      `This feature requires the ${requiredPlan === 'elite' ? 'Elite' : 'Dentist Pro'} plan.`,
  });
}

/**
 * Express middleware gating an entire route on a boolean feature flag in PLAN_LIMITS.
 */
function requireFeature(featureKey, requiredPlan = 'pro', message) {
  return (req, res, next) => {
    if (!assertFeature(req.dentist, res, featureKey, requiredPlan, message)) {
      return;
    }
    next();
  };
}

/**
 * Compute live usage counts for the authenticated dentist.
 */
async function getDentistUsage(dentistId) {
  const [
    activePatients,
    totalSessions,
    clinics,
    activeAppointments,
    activeTasks,
    portfolio,
  ] = await Promise.all([
    Patient.countDocuments({ dentist_id: dentistId, isDeleted: { $ne: true } }),
    Session.countDocuments({ dentist_id: dentistId, isDeleted: { $ne: true } }),
    Clinic.countDocuments({ dentist_id: dentistId }),
    Appointment.countDocuments({
      dentist_id: dentistId,
      status: { $in: ['scheduled', 'confirmed'] },
    }),
    Task.countDocuments({
      dentist_id: dentistId,
      isDeleted: { $ne: true },
      isCompleted: false,
    }),
    Portfolio.findOne({ dentist_id: dentistId }).select('publishedCases').lean(),
  ]);

  return {
    activePatients,
    totalSessions,
    clinics,
    activeAppointments,
    activeTasks,
    publishedCases: Array.isArray(portfolio?.publishedCases) ? portfolio.publishedCases.length : 0,
  };
}

/**
 * Enforce numeric quota for a specific resource before creation.
 * Returns `{ allowed: true, limits, effectivePlan }` or sends 403 and returns `{ allowed: false }`.
 */
async function checkResourceQuota(dentist, res, resourceKey, quantity = 1) {
  const effectivePlan = resolveEffectivePlan(dentist);
  const limits = getPlanLimits(effectivePlan);

  const QUOTA_CONFIG = {
    patients: {
      limitKey: 'maxPatients',
      countFn: () => Patient.countDocuments({ dentist_id: dentist._id, isDeleted: { $ne: true } }),
      requiredPlan: 'pro',
      label: 'active patients',
    },
    sessions: {
      limitKey: 'maxSessions',
      countFn: () => Session.countDocuments({ dentist_id: dentist._id, isDeleted: { $ne: true } }),
      requiredPlan: 'pro',
      label: 'clinical sessions',
    },
    clinics: {
      limitKey: 'maxClinics',
      countFn: () => Clinic.countDocuments({ dentist_id: dentist._id }),
      requiredPlan: effectivePlan === 'starter' ? 'pro' : 'elite',
      label: 'clinics',
    },
    appointments: {
      limitKey: 'maxActiveAppointments',
      countFn: () =>
        Appointment.countDocuments({
          dentist_id: dentist._id,
          status: { $in: ['scheduled', 'confirmed'] },
        }),
      requiredPlan: 'pro',
      label: 'active appointments',
    },
    tasks: {
      limitKey: 'maxActiveTasks',
      countFn: () =>
        Task.countDocuments({
          dentist_id: dentist._id,
          isDeleted: { $ne: true },
          isCompleted: false,
        }),
      requiredPlan: 'pro',
      label: 'active tasks',
    },
  };

  const cfg = QUOTA_CONFIG[resourceKey];
  if (!cfg) return { allowed: true, limits, effectivePlan };

  const maxLimit = limits[cfg.limitKey];
  if (maxLimit === null || maxLimit === undefined) {
    return { allowed: true, limits, effectivePlan };
  }

  const current = await cfg.countFn();
  if (current + quantity > maxLimit) {
    sendPlanError(res, {
      code: 'PLAN_LIMIT_REACHED',
      feature: cfg.limitKey,
      requiredPlan: cfg.requiredPlan,
      current,
      limit: maxLimit,
      message: `Plan limit reached: your current plan allows up to ${maxLimit} ${cfg.label}. Upgrade to continue.`,
    });
    return { allowed: false, limits, effectivePlan, current, limit: maxLimit };
  }

  return { allowed: true, limits, effectivePlan, current, limit: maxLimit };
}

/**
 * Express middleware wrapper around `checkResourceQuota`.
 */
function enforceQuota(resourceKey) {
  return asyncHandler(async (req, res, next) => {
    const result = await checkResourceQuota(req.dentist, res, resourceKey);
    if (!result.allowed) return;
    req.planLimits = result.limits;
    req.effectivePlan = result.effectivePlan;
    next();
  });
}

module.exports = {
  sendPlanError,
  assertFeature,
  requireFeature,
  getDentistUsage,
  checkResourceQuota,
  enforceQuota,
};
