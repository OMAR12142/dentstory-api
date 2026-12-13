/**
 * Central SaaS subscription tier catalog, quotas, feature gates, and safe plan resolution.
 */

const FOUNDING_SHOWCASE_SLUGS = Object.freeze([
  'dr-mohamed-sahaly',
  'dr-aya-ibrahim-ebaid',
  'dr-mohamed-farid',
  'dr-ahmed-waleed',
]);

const PLAN_ORDER = Object.freeze({
  starter: 0,
  pro: 1,
  elite: 2,
});

const BILLING_CYCLES = Object.freeze(['monthly', 'quarterly', 'semiannual', 'annual']);

const CYCLE_DAYS = Object.freeze({
  monthly: 30,
  quarterly: 90,
  semiannual: 180,
  annual: 365,
});

const PLAN_CATALOG = Object.freeze({
  starter: {
    id: 'starter',
    name: 'Starter',
    prices: {
      EGP: { monthly: 0, quarterly: 0, semiannual: 0, annual: 0 },
      SAR: { monthly: 0, quarterly: 0, semiannual: 0, annual: 0 },
      USD: { monthly: 0, quarterly: 0, semiannual: 0, annual: 0 },
    },
  },
  pro: {
    id: 'pro',
    name: 'Dentist Pro',
    prices: {
      EGP: { monthly: 100, quarterly: 270, semiannual: 500, annual: 1000 },
      SAR: { monthly: 25, quarterly: 69, semiannual: 125, annual: 250 },
      USD: { monthly: 7, quarterly: 19, semiannual: 35, annual: 70 },
    },
  },
  elite: {
    id: 'elite',
    name: 'Elite',
    prices: {
      EGP: { monthly: 150, quarterly: 400, semiannual: 750, annual: 1500 },
      SAR: { monthly: 39, quarterly: 105, semiannual: 195, annual: 390 },
      USD: { monthly: 10, quarterly: 27, semiannual: 50, annual: 100 },
    },
  },
});

const CORE_VISIBILITY_KEYS = new Set([
  'clinicInfo',
  'bio',
  'whatsapp',
]);

const PLAN_LIMITS = Object.freeze({
  starter: {
    maxPatients: 10,
    maxSessions: 15,
    maxSessionImages: 1,
    maxClinics: 1,
    allowPatientCommissionOverride: false,
    maxActiveAppointments: 15,
    maxActiveTasks: 10,
    maxPublishedCases: 3,
    maxCaseImages: 2,
    maxBulkImportRows: 0,
    allowedShowcaseStyles: ['classic'],
    allowedCoverThemes: ['clinical-blue'],
    allowPerCaseCardStyle: false,
    allowCustomCover: false,
    allowHideBranding: false,
    allowPosterDownload: false,
    allowLookbookPdf: false,
    allowJpegExport: false,
    allowPptxExport: false,
    allowFlipbook: false,
    allowCustomFont: false,
    allowCvUpload: false,
    allowAllVisibilityFlags: false,
    allowCaseCaptionsAndPinning: false,
    allowBulkImport: false,
    allowFinancialAnalytics: false,
    allowCareerAnalytics: false,
    allowFinancialExports: false,
    allowPortfolioVideo: false,
    isPriorityVerified: false,
  },
  pro: {
    maxPatients: null,
    maxSessions: null,
    maxSessionImages: 5,
    maxClinics: 3,
    allowPatientCommissionOverride: true,
    maxActiveAppointments: null,
    maxActiveTasks: null,
    maxPublishedCases: null,
    maxCaseImages: 6,
    maxBulkImportRows: 200,
    allowedShowcaseStyles: ['classic', 'surgical-filmstrip', 'radiograph-split', 'clinical-signature'],
    allowedCoverThemes: ['clinical-blue', 'emerald-care', 'midnight-slate', 'pearl-minimal'],
    allowPerCaseCardStyle: true,
    allowCustomCover: true,
    allowHideBranding: true,
    allowPosterDownload: true,
    allowLookbookPdf: true,
    allowJpegExport: true,
    allowPptxExport: false,
    allowFlipbook: false,
    allowCustomFont: true,
    allowCvUpload: true,
    allowAllVisibilityFlags: true,
    allowCaseCaptionsAndPinning: true,
    allowBulkImport: true,
    allowFinancialAnalytics: true,
    allowCareerAnalytics: true,
    allowFinancialExports: false,
    allowPortfolioVideo: true,
    isPriorityVerified: false,
  },
  elite: {
    maxPatients: null,
    maxSessions: null,
    maxSessionImages: 5,
    maxClinics: null,
    allowPatientCommissionOverride: true,
    maxActiveAppointments: null,
    maxActiveTasks: null,
    maxPublishedCases: null,
    maxCaseImages: 8,
    maxBulkImportRows: null,
    allowedShowcaseStyles: ['classic', 'surgical-filmstrip', 'radiograph-split', 'clinical-signature'],
    allowedCoverThemes: ['clinical-blue', 'emerald-care', 'midnight-slate', 'pearl-minimal'],
    allowPerCaseCardStyle: true,
    allowCustomCover: true,
    allowHideBranding: true,
    allowPosterDownload: true,
    allowLookbookPdf: true,
    allowJpegExport: true,
    allowPptxExport: true,
    allowFlipbook: true,
    allowCustomFont: true,
    allowCvUpload: true,
    allowAllVisibilityFlags: true,
    allowCaseCaptionsAndPinning: true,
    allowBulkImport: true,
    allowFinancialAnalytics: true,
    allowCareerAnalytics: true,
    allowFinancialExports: true,
    allowPortfolioVideo: true,
    isPriorityVerified: true,
  },
});

const DEFAULT_SUBSCRIPTION = Object.freeze({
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
  manualReference: '',
  notes: '',
  updatedByAdmin: null,
});

function normalizeSubscription(rawSub) {
  if (!rawSub || typeof rawSub !== 'object') {
    return { ...DEFAULT_SUBSCRIPTION };
  }
  const plain = typeof rawSub.toObject === 'function' ? rawSub.toObject() : rawSub;
  return {
    plan: PLAN_LIMITS[plain.plan] ? plain.plan : 'starter',
    status: plain.status || 'active',
    billingCycle: plain.billingCycle || 'monthly',
    requestedPlan: plain.requestedPlan || null,
    requestedCycle: plain.requestedCycle || null,
    requestedCurrency: plain.requestedCurrency || 'EGP',
    isLifetime: Boolean(plain.isLifetime),
    isFoundingMember: Boolean(plain.isFoundingMember),
    currentPeriodStart: plain.currentPeriodStart || null,
    currentPeriodEnd: plain.currentPeriodEnd || null,
    provider: plain.provider || 'none',
    manualReference: plain.manualReference || '',
    notes: plain.notes || '',
    updatedByAdmin: plain.updatedByAdmin || null,
  };
}

/**
 * Determine the effective runtime plan for a dentist document.
 * Handles admin bypass, lifetime founding doctors, period expiration, and pending verification.
 */
function resolveEffectivePlan(dentist, now = new Date()) {
  if (!dentist) return 'starter';
  if (dentist.role === 'admin') return 'elite';

  const sub = normalizeSubscription(dentist.subscription);

  if (sub.isFoundingMember || sub.isLifetime) {
    return 'elite';
  }

  if (sub.plan === 'starter') {
    return 'starter';
  }

  if (sub.status === 'canceled' || sub.status === 'expired' || sub.status === 'past_due') {
    return 'starter';
  }

  // If awaiting verification with an active paid window remaining, honor that window;
  // otherwise keep on starter until admin activates the paid period.
  if (sub.status === 'pending_verification') {
    if (sub.currentPeriodEnd && new Date(sub.currentPeriodEnd) > now) {
      return sub.plan;
    }
    return 'starter';
  }

  if (sub.status === 'active') {
    if (sub.currentPeriodEnd && new Date(sub.currentPeriodEnd) <= now) {
      return 'starter';
    }
    return sub.plan;
  }

  return 'starter';
}

function getPlanLimits(plan = 'starter') {
  return PLAN_LIMITS[plan] || PLAN_LIMITS.starter;
}

function buildPlanSummary(dentist, now = new Date()) {
  const subscription = normalizeSubscription(dentist?.subscription);
  const effectivePlan = resolveEffectivePlan(dentist, now);
  const limits = getPlanLimits(effectivePlan);
  const isPaidPlan = subscription.plan === 'pro' || subscription.plan === 'elite';
  const periodExpired = Boolean(
    isPaidPlan &&
      !subscription.isFoundingMember &&
      !subscription.isLifetime &&
      subscription.currentPeriodEnd &&
      new Date(subscription.currentPeriodEnd) <= now
  );
  const isDowngraded =
    isPaidPlan &&
    !subscription.isFoundingMember &&
    !subscription.isLifetime &&
    effectivePlan === 'starter' &&
    (periodExpired || ['expired', 'canceled', 'past_due'].includes(subscription.status));

  return {
    effectivePlan,
    rawPlan: subscription.plan,
    status: periodExpired && subscription.status === 'active' ? 'expired' : subscription.status,
    billingCycle: subscription.billingCycle,
    isLifetime: subscription.isLifetime,
    isFoundingMember: subscription.isFoundingMember,
    isDowngraded,
    periodExpired,
    currentPeriodStart: subscription.currentPeriodStart,
    currentPeriodEnd: subscription.currentPeriodEnd,
    requestedPlan: subscription.requestedPlan,
    requestedCycle: subscription.requestedCycle,
    requestedCurrency: subscription.requestedCurrency,
    provider: subscription.provider,
    limits,
    prices: PLAN_CATALOG[effectivePlan].prices,
  };
}

module.exports = {
  FOUNDING_SHOWCASE_SLUGS,
  PLAN_ORDER,
  BILLING_CYCLES,
  CYCLE_DAYS,
  PLAN_CATALOG,
  PLAN_LIMITS,
  CORE_VISIBILITY_KEYS,
  DEFAULT_SUBSCRIPTION,
  normalizeSubscription,
  resolveEffectivePlan,
  getPlanLimits,
  buildPlanSummary,
};
