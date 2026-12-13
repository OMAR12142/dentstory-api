const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const cloudinary = require('../config/cloudinary');
const Portfolio = require('../models/Portfolio');
const Session = require('../models/Session');
const Dentist = require('../models/Dentist');
const Clinic = require('../models/Clinic');
const {
  resolveEffectivePlan,
  getPlanLimits,
  buildPlanSummary,
  CORE_VISIBILITY_KEYS,
} = require('../config/plans');
const { assertFeature, sendPlanError } = require('../middleware/planMiddleware');
const {
  destroyUnreferencedMediaUrls,
  isOwnedPortfolioUploadUrl,
  cleanupUploadedFiles,
  safeDestroyAsset,
  extractCloudinaryPublicId,
} = require('../utils/cloudinaryMedia');

const MAX_CASE_IMAGES = 8;
const MAX_FEATURED_VIDEO_DURATION_SEC = 120;
const MAX_FEATURED_VIDEO_TOLERANCE_SEC = 122;

function parseOptionalTrimSeconds(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return NaN;
  return parsed;
}

function normalizeFeaturedVideo(raw) {
  return {
    url: raw?.url || '',
    publicId: raw?.publicId || '',
    posterUrl: raw?.posterUrl || '',
    posterPublicId: raw?.posterPublicId || '',
    title: raw?.title || '',
    duration: Number(raw?.duration) || 0,
    width: Number(raw?.width) || 0,
    height: Number(raw?.height) || 0,
    isVisible: raw?.isVisible !== false,
  };
}

function buildDefaultVideoPosterUrl(publicId, startOffset = 'auto') {
  if (!publicId) return '';
  return cloudinary.url(publicId, {
    resource_type: 'video',
    format: 'jpg',
    transformation: [{ start_offset: startOffset, width: 1280, crop: 'limit', quality: 'auto' }],
    secure: true,
  });
}

function uploadVideoBufferToCloudinary(
  buffer,
  folder = 'dentstory/portfolio-videos',
  trimOptions = {}
) {
  const { trimStart = null, trimEnd = null } = trimOptions || {};
  const hasStart = typeof trimStart === 'number' && Number.isFinite(trimStart) && trimStart > 0;
  const hasEnd = typeof trimEnd === 'number' && Number.isFinite(trimEnd) && trimEnd > 0;

  const uploadOpts = {
    resource_type: 'video',
    folder,
  };

  if (hasStart || hasEnd) {
    const startVal = Number((trimStart || 0).toFixed(2));
    const trimTransform = { start_offset: startVal };
    if (hasEnd) {
      trimTransform.end_offset = Number(trimEnd.toFixed(2));
    }
    const posterOffset = hasEnd
      ? Math.max(0, Math.round(startVal + (trimEnd - startVal) / 2))
      : 'auto';
    uploadOpts.transformation = [trimTransform];
    uploadOpts.eager = [{ format: 'jpg', start_offset: posterOffset }];
  } else {
    uploadOpts.eager = [{ format: 'jpg', start_offset: 'auto' }];
  }

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      uploadOpts,
      (err, result) => {
        if (err) return reject(err);
        resolve(result);
      }
    );
    stream.end(buffer);
  });
}
const DEFAULT_COVER_THEME = 'clinical-blue';
const ALLOWED_COVER_THEMES = new Set([
  'clinical-blue',
  'emerald-care',
  'midnight-slate',
  'pearl-minimal',
]);
const ALLOWED_SHOWCASE_STYLES = new Set([
  'classic',
  'surgical-filmstrip',
  'radiograph-split',
  'clinical-signature',
]);
const ALLOWED_CARD_STYLES = new Set([
  'inherit',
  'classic',
  'surgical-filmstrip',
  'radiograph-split',
  'clinical-signature',
]);
const DEFAULT_SHOWCASE_STYLE = 'classic';
const ALLOWED_FONT_STYLES = new Set(['modern', 'editorial', 'classic']);
const DEFAULT_FONT_STYLE = 'modern';
const RESERVED_SLUGS = new Set([
  'me',
  'admin',
  'manage',
  'upload-images',
  'login',
  'register',
  'dashboard',
  'public',
]);

const DEFAULT_VISIBILITY = Object.freeze({
  clinicInfo: true,
  yearsOfExperience: true,
  casesCount: true,
  bio: true,
  specialties: true,
  cv: true,
  whatsapp: true,
  phone: true,
  email: true,
  locationCard: true,
  socialLinks: true,
});

/**
 * Merge raw visibility with defaults. If showClinicInfo is explicitly false,
 * default clinicInfo visibility to false.
 */
function normalizeVisibility(rawVisibility, showClinicInfoFallback = true) {
  const base = { ...DEFAULT_VISIBILITY };
  if (showClinicInfoFallback === false) {
    base.clinicInfo = false;
  }
  if (!rawVisibility || typeof rawVisibility !== 'object') {
    return base;
  }
  Object.keys(DEFAULT_VISIBILITY).forEach((key) => {
    if (typeof rawVisibility[key] === 'boolean') {
      base[key] = rawVisibility[key];
    }
  });
  return base;
}

/**
 * Sanitize an uploaded CV filename for safe storage and download.
 */
function sanitizeFileName(name) {
  if (typeof name !== 'string' || !name.trim()) return 'Doctor_CV.pdf';
  const base = name.replace(/^.*[\\/]/, '').trim();
  let sanitized = base.replace(/[^a-zA-Z0-9.\s_-]/g, '').trim();
  if (!sanitized) return 'Doctor_CV.pdf';
  if (!sanitized.toLowerCase().endsWith('.pdf')) {
    sanitized += '.pdf';
  }
  return sanitized;
}

// ── Helpers ──────────────────────────────────────

/**
 * Collect all image URLs already saved on a dentist's portfolio cases.
 */
function getPortfolioMediaUrls(portfolio) {
  const urls = [];
  for (const c of portfolio?.publishedCases || []) {
    if (c.coverImage) urls.push(c.coverImage);
    for (const u of c.selectedImages || []) {
      if (u) urls.push(u);
    }
  }
  return urls;
}

/**
 * Build the set of media URLs that belong to a dentist's active sessions,
 * plus any optional extra URLs (e.g. already-attached images on that dentist's portfolio cases).
 */
async function getAllowedMediaSet(dentistId, extraUrls = []) {
  const sessions = await Session.find({
    dentist_id: dentistId,
    isDeleted: { $ne: true },
    media_urls: { $exists: true, $ne: [] },
  })
    .select('media_urls')
    .lean();

  const allowed = new Set(extraUrls.filter((u) => typeof u === 'string' && u.trim()));
  for (const s of sessions) {
    for (const url of s.media_urls || []) {
      if (typeof url === 'string' && url.trim()) {
        allowed.add(url);
      }
    }
  }
  return allowed;
}

/**
 * Deduplicate, preserve order, verify count (1..8), verify ownership against
 * session/portfolio allowedUrls or dentist-scoped Cloudinary portfolio uploads,
 * and guarantee coverImage is a member of selectedImages.
 */
function normalizeAndValidateCaseImages(selectedImages, coverImage, allowedUrls, dentistId) {
  if (!Array.isArray(selectedImages) || selectedImages.length === 0) {
    const err = new Error('At least one image is required');
    err.statusCode = 400;
    throw err;
  }

  const seen = new Set();
  const normalized = [];
  for (const raw of selectedImages) {
    if (typeof raw !== 'string' || !raw.trim()) {
      const err = new Error('Selected images must be valid URLs');
      err.statusCode = 400;
      throw err;
    }
    const url = raw.trim();
    if (!seen.has(url)) {
      seen.add(url);
      normalized.push(url);
    }
  }

  if (normalized.length === 0) {
    const err = new Error('At least one image is required');
    err.statusCode = 400;
    throw err;
  }

  if (normalized.length > MAX_CASE_IMAGES) {
    const err = new Error(`Maximum of ${MAX_CASE_IMAGES} images allowed per case`);
    err.statusCode = 400;
    throw err;
  }

  for (const url of normalized) {
    if (!allowedUrls.has(url) && !isOwnedPortfolioUploadUrl(url, dentistId)) {
      const err = new Error('One or more selected images are invalid or do not belong to your media library');
      err.statusCode = 400;
      throw err;
    }
  }

  const resolvedCover =
    typeof coverImage === 'string' && normalized.includes(coverImage.trim())
      ? coverImage.trim()
      : normalized[0];

  return { selectedImages: normalized, coverImage: resolvedCover };
}

/**
 * Validate optional beforeImage / afterImage pair against the case's selectedImages.
 * - Both empty/nullish -> { beforeImage: null, afterImage: null }
 * - Only one provided -> 400
 * - Both provided -> requires >= 2 images, distinct URLs, and both in selectedImages
 */
function normalizeAndValidateBeforeAfter(beforeImage, afterImage, selectedImages) {
  const normBefore = typeof beforeImage === 'string' && beforeImage.trim() ? beforeImage.trim() : null;
  const normAfter = typeof afterImage === 'string' && afterImage.trim() ? afterImage.trim() : null;

  if (!normBefore && !normAfter) {
    return { beforeImage: null, afterImage: null };
  }

  if (!normBefore || !normAfter) {
    const err = new Error('Both Before and After images must be selected together.');
    err.statusCode = 400;
    throw err;
  }

  if (!Array.isArray(selectedImages) || selectedImages.length < 2) {
    const err = new Error('At least 2 images are required to set Before and After images.');
    err.statusCode = 400;
    throw err;
  }

  if (normBefore === normAfter) {
    const err = new Error('Before and After images must be two different images.');
    err.statusCode = 400;
    throw err;
  }

  if (!selectedImages.includes(normBefore) || !selectedImages.includes(normAfter)) {
    const err = new Error('Before and After images must belong to the selected case images.');
    err.statusCode = 400;
    throw err;
  }

  return { beforeImage: normBefore, afterImage: normAfter };
}

/**
 * Generate a URL-safe slug from a dentist name.
 * "Omar El-Shamy" → "dr-omar-el-shamy"
 * Non-Latin / Arabic names (e.g. "د. أحمد") cleanly fall back to "dr-dentist".
 * Appends a numeric suffix if a collision is found.
 */
async function generateUniqueSlug(name, excludePortfolioId = null) {
  const cleaned = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  const withoutLeadingDr = cleaned.replace(/^dr-+/, '').replace(/^-+|-+$/g, '');
  const base = withoutLeadingDr ? `dr-${withoutLeadingDr}` : 'dr-dentist';

  let slug = base;
  let counter = 1;

  while (true) {
    const existing = await Portfolio.findOne({ slug });
    if (!existing || (excludePortfolioId && String(existing._id) === String(excludePortfolioId))) {
      break;
    }
    counter++;
    slug = `${base}-${counter}`;
  }

  return slug;
}

/**
 * Normalize and validate a dentist-chosen custom slug.
 * Enforces [a-z0-9-], length 3..60, rejects reserved words, and checks global uniqueness.
 */
async function normalizeAndValidateCustomSlug(rawSlug, currentPortfolioId) {
  const normalized = String(rawSlug || '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (RESERVED_SLUGS.has(normalized)) {
    const err = new Error('This portfolio URL is reserved. Please choose a different one.');
    err.statusCode = 400;
    throw err;
  }

  if (normalized.length < 3 || normalized.length > 60) {
    const err = new Error('Portfolio URL must be between 3 and 60 characters using letters, numbers, and hyphens.');
    err.statusCode = 400;
    throw err;
  }

  const existing = await Portfolio.findOne({ slug: normalized });
  if (existing && String(existing._id) !== String(currentPortfolioId)) {
    const err = new Error('This portfolio URL is already taken.');
    err.statusCode = 400;
    throw err;
  }

  return normalized;
}

/**
 * Determine whether the request belongs to the active owning dentist of the portfolio.
 */
function isActivePortfolioOwner(req, portfolio) {
  if (!req.dentist || req.dentist.status === 'suspended' || !portfolio?.dentist_id) {
    return false;
  }
  const ownerId = portfolio.dentist_id._id || portfolio.dentist_id;
  return String(req.dentist._id) === String(ownerId);
}

// ════════════════════════════════════════════════
// PUBLIC ENDPOINTS (No Auth)
// ════════════════════════════════════════════════

/**
 * Unified deterministic sorting for portfolio cases:
 * 1. Pinned / Featured cases first (isFeatured: true ahead of false)
 * 2. Explicit numeric order ascending (order: 0, 1, 2, ...)
 * 3. Fallback: newer publishedAt first
 */
function sortPortfolioCases(cases = []) {
  return [...cases].sort((a, b) => {
    const aFeatured = Boolean(a.isFeatured);
    const bFeatured = Boolean(b.isFeatured);
    if (aFeatured !== bFeatured) {
      return aFeatured ? -1 : 1;
    }
    const aOrder = typeof a.order === 'number' ? a.order : 0;
    const bOrder = typeof b.order === 'number' ? b.order : 0;
    if (aOrder !== bOrder) {
      return aOrder - bOrder;
    }
    const aDate = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
    const bDate = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
    return bDate - aDate;
  });
}

const ARABIC_CHAR_REGEX = /[\u0600-\u06FF]/;

/**
 * Formats a clinical category label to clean Title Case while preserving Arabic labels intact.
 */
function formatCategoryDisplayLabel(raw = '') {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return '';
  if (ARABIC_CHAR_REGEX.test(cleaned)) {
    return cleaned;
  }
  return cleaned
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Extract all unique categories and treatment types for a portfolio case.
 */
function getCaseCategories(caseItem) {
  const cats = new Set();
  const rawTypes = Array.isArray(caseItem.treatmentType)
    ? caseItem.treatmentType
    : (caseItem.treatmentType ? [caseItem.treatmentType] : []);
  for (const t of rawTypes) {
    if (typeof t === 'string' && t.trim()) {
      cats.add(t.trim());
    }
  }
  if (typeof caseItem.category === 'string' && caseItem.category.trim()) {
    cats.add(caseItem.category.trim());
  }
  if (cats.size === 0) {
    cats.add('General');
  }
  return Array.from(cats);
}

/**
 * GET /api/portfolio/:slug
 * Fetch a published portfolio + case summaries.
 * Returns dentist profile photo, name, and portfolio data.
 * NEVER returns patient PII.
 */
const getPublicPortfolio = asyncHandler(async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 12));
  const treatmentTypeFilter = req.query.treatmentType || req.query.category;
  const beforeAfterOnly = req.query.beforeAfter === 'true' || req.query.beforeAfter === '1';
  const skip = (page - 1) * limit;

  const portfolio = await Portfolio.findOne({
    slug: req.params.slug,
  }).populate({
    path: 'dentist_id',
    select: 'name profilePhoto status role subscription',
  });

  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  // Security: Always block suspended portfolios or suspended dentist accounts (even for owner)
  if (portfolio.isSuspended || !portfolio.dentist_id || portfolio.dentist_id.status === 'suspended') {
    res.status(403);
    throw new Error('This clinical portfolio has been temporarily suspended by the platform administrator.');
  }

  // Allow owner draft preview for the active owning dentist; block everyone else while draft
  const isOwnerPreview = !portfolio.isPublished && isActivePortfolioOwner(req, portfolio);
  if (!portfolio.isPublished && !isOwnerPreview) {
    res.status(403);
    throw new Error('This portfolio is currently in draft mode and not visible to the public.');
  }

  // Sort strictly published cases belonging to this portfolio deterministically
  let allCases = sortPortfolioCases(
    (portfolio.publishedCases || []).filter((c) => c && c.isPublished !== false),
  );

  // Whether at least one published case in the full portfolio has Before & After photos
  const hasBeforeAfter = allCases.some(
    (c) =>
      Boolean(c.beforeImage) &&
      Boolean(c.afterImage) &&
      String(c.beforeImage).trim() !== String(c.afterImage).trim(),
  );

  // Derive distinct categories strictly from the portfolio's actual published cases (case-insensitive dedupe)
  const categoryStats = new Map();
  allCases.forEach((c) => {
    const cats = getCaseCategories(c);
    const seenInCase = new Set();
    cats.forEach((rawCat) => {
      const displayLabel = formatCategoryDisplayLabel(rawCat);
      if (!displayLabel) return;
      const lowerKey = displayLabel.toLowerCase();
      if (seenInCase.has(lowerKey)) return;
      seenInCase.add(lowerKey);
      const existing = categoryStats.get(lowerKey);
      categoryStats.set(lowerKey, {
        label: existing ? existing.label : displayLabel,
        count: (existing ? existing.count : 0) + 1,
      });
    });
  });

  const availableTreatmentTypes = Array.from(categoryStats.values())
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .map((entry) => entry.label);

  // Apply filtering before pagination
  if (treatmentTypeFilter && treatmentTypeFilter !== 'All') {
    const targetLower = treatmentTypeFilter.toLowerCase();
    allCases = allCases.filter(c => {
      const cats = getCaseCategories(c);
      return cats.some(cat => cat.toLowerCase() === targetLower);
    });
  }

  if (beforeAfterOnly) {
    allCases = allCases.filter(
      (c) =>
        Boolean(c.beforeImage) &&
        Boolean(c.afterImage) &&
        String(c.beforeImage).trim() !== String(c.afterImage).trim(),
    );
  }

  const totalItems = allCases.length;
  const totalPages = Math.ceil(totalItems / limit) || 1;
  
  const ownerPlan = resolveEffectivePlan(portfolio.dentist_id);
  const ownerLimits = getPlanLimits(ownerPlan);
  const allowPerCaseCardStyle = Boolean(ownerLimits.allowPerCaseCardStyle);
  const allowCaptionsAndPinning = Boolean(ownerLimits.allowCaseCaptionsAndPinning);
  const effectiveShowcaseStyle = (ownerLimits.allowedShowcaseStyles || []).includes(portfolio.showcaseStyle)
    ? portfolio.showcaseStyle
    : DEFAULT_SHOWCASE_STYLE;
  const effectiveCoverTheme = (ownerLimits.allowedCoverThemes || []).includes(portfolio.coverTheme)
    ? portfolio.coverTheme
    : DEFAULT_COVER_THEME;
  const effectiveFontStyle =
    ownerLimits.allowCustomFont && ALLOWED_FONT_STYLES.has(portfolio.fontStyle)
      ? portfolio.fontStyle
      : DEFAULT_FONT_STYLE;
  const effectiveCoverPhoto = ownerLimits.allowCustomCover ? (portfolio.coverPhoto || null) : null;
  const effectiveHideBranding = ownerLimits.allowHideBranding ? Boolean(portfolio.hideBranding) : false;

  const paginatedCases = allCases.slice(skip, skip + limit).map((c) => ({
    _id: c._id,
    title: c.title,
    description: c.description,
    category: c.category,
    treatmentType: Array.isArray(c.treatmentType) ? c.treatmentType : (c.treatmentType ? [c.treatmentType] : ['General']),
    coverImage: c.coverImage,
    beforeImage: c.beforeImage || null,
    afterImage: c.afterImage || null,
    selectedImages: c.selectedImages,
    publishedAt: c.publishedAt,
    order: c.order,
    isFeatured: allowCaptionsAndPinning ? Boolean(c.isFeatured) : false,
    cardStyle: allowPerCaseCardStyle ? (c.cardStyle || 'inherit') : 'inherit',
    stepLabels: allowCaptionsAndPinning && Array.isArray(c.stepLabels) ? c.stepLabels : [],
  }));

  const rawVisibility = normalizeVisibility(portfolio.visibility, portfolio.showClinicInfo);
  const coreVisSet = new Set(CORE_VISIBILITY_KEYS);
  const visibility = ownerLimits.allowAllVisibilityFlags
    ? rawVisibility
    : Object.keys(rawVisibility).reduce((acc, key) => {
        acc[key] = coreVisSet.has(key) ? rawVisibility[key] : true;
        return acc;
      }, {});
  const showClinicInfo = visibility.clinicInfo !== false;
  const canExposeCv = Boolean(ownerLimits.allowCvUpload) && Boolean(visibility.cv);
  const canExposeVideo =
    Boolean(ownerLimits.allowPortfolioVideo) &&
    Boolean(portfolio.featuredVideo?.url) &&
    portfolio.featuredVideo?.isVisible !== false;

  res.json({
    dentist: {
      name: portfolio.dentist_id?.name || '',
      profilePhoto: portfolio.dentist_id?.profilePhoto || {},
    },
    slug: portfolio.slug,
    showcaseStyle: effectiveShowcaseStyle,
    fontStyle: effectiveFontStyle,
    allowFlipbook: Boolean(ownerLimits.allowFlipbook),
    coverPhoto: effectiveCoverPhoto,
    coverTheme: effectiveCoverTheme,
    hideBranding: effectiveHideBranding,
    isPriorityVerified: Boolean(ownerLimits.isPriorityVerified),
    cvUrl: canExposeCv ? (portfolio.cvUrl || '') : '',
    cvFileName: canExposeCv ? (portfolio.cvFileName || '') : '',
    featuredVideo: canExposeVideo
      ? {
          url: portfolio.featuredVideo.url,
          posterUrl:
            portfolio.featuredVideo.posterUrl ||
            buildDefaultVideoPosterUrl(portfolio.featuredVideo.publicId),
          title: portfolio.featuredVideo.title || '',
          duration: Number(portfolio.featuredVideo.duration) || 0,
          width: Number(portfolio.featuredVideo.width) || 0,
          height: Number(portfolio.featuredVideo.height) || 0,
          isVisible: true,
        }
      : null,
    bio: visibility.bio ? (portfolio.bio || '') : '',
    yearsOfExperience: visibility.yearsOfExperience ? (portfolio.yearsOfExperience || 0) : 0,
    services: visibility.specialties ? (portfolio.services || []) : [],
    contactEmail: visibility.email ? (portfolio.contactEmail || '') : '',
    contactPhone: visibility.phone ? (portfolio.contactPhone || '') : '',
    whatsappPhone: visibility.whatsapp ? (portfolio.contactPhone || '') : '',
    clinicName: showClinicInfo ? (portfolio.clinicName || '') : '',
    clinicAddress: (showClinicInfo && visibility.locationCard) ? (portfolio.clinicAddress || '') : '',
    showClinicInfo,
    visibility,
    isPublished: portfolio.isPublished,
    isDraftPreview: isOwnerPreview,
    availableTreatmentTypes,
    hasBeforeAfter,
    cases: paginatedCases,
    pagination: {
      totalItems,
      totalPages,
      currentPage: page,
      limit,
    },
  });
});

/**
 * GET /api/portfolio/:slug/case/:caseId
 * Fetch a single published case with all images.
 * NEVER returns patient PII.
 */
const getPublicCase = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({
    slug: req.params.slug,
  }).populate({
    path: 'dentist_id',
    select: 'name profilePhoto status role subscription',
  });

  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  // Security: Always block suspended portfolios or suspended dentist accounts (even for owner)
  if (portfolio.isSuspended || !portfolio.dentist_id || portfolio.dentist_id.status === 'suspended') {
    res.status(403);
    throw new Error('This case study is part of a portfolio that has been temporarily suspended.');
  }

  const isOwnerPreview = !portfolio.isPublished && isActivePortfolioOwner(req, portfolio);
  if (!portfolio.isPublished && !isOwnerPreview) {
    res.status(403);
    throw new Error('This portfolio is currently in draft mode.');
  }

  const caseItem = portfolio.publishedCases.id(req.params.caseId);
  if (!caseItem) {
    res.status(404);
    throw new Error('Case not found');
  }

  const ownerLimits = getPlanLimits(resolveEffectivePlan(portfolio.dentist_id));
  const allowPerCaseCardStyle = Boolean(ownerLimits.allowPerCaseCardStyle);
  const allowCaptionsAndPinning = Boolean(ownerLimits.allowCaseCaptionsAndPinning);
  const effectiveShowcaseStyle = (ownerLimits.allowedShowcaseStyles || []).includes(portfolio.showcaseStyle)
    ? portfolio.showcaseStyle
    : DEFAULT_SHOWCASE_STYLE;
  const effectiveHideBranding = ownerLimits.allowHideBranding ? Boolean(portfolio.hideBranding) : false;

  res.json({
    dentist: {
      name: portfolio.dentist_id?.name || '',
      profilePhoto: portfolio.dentist_id?.profilePhoto || {},
    },
    slug: portfolio.slug,
    isDraftPreview: isOwnerPreview,
    showcaseStyle: effectiveShowcaseStyle,
    hideBranding: effectiveHideBranding,
    case: {
      _id: caseItem._id,
      title: caseItem.title,
      description: caseItem.description,
      category: caseItem.category,
      treatmentType: Array.isArray(caseItem.treatmentType) ? caseItem.treatmentType : (caseItem.treatmentType ? [caseItem.treatmentType] : ['General']),
      coverImage: caseItem.coverImage,
      beforeImage: caseItem.beforeImage || null,
      afterImage: caseItem.afterImage || null,
      selectedImages: caseItem.selectedImages,
      publishedAt: caseItem.publishedAt,
      order: caseItem.order,
      isFeatured: allowCaptionsAndPinning ? Boolean(caseItem.isFeatured) : false,
      cardStyle: allowPerCaseCardStyle ? (caseItem.cardStyle || 'inherit') : 'inherit',
      stepLabels: allowCaptionsAndPinning && Array.isArray(caseItem.stepLabels) ? caseItem.stepLabels : [],
    },
  });
});

// ════════════════════════════════════════════════
// PROTECTED ENDPOINTS (Auth Required)
// ════════════════════════════════════════════════

/**
 * GET /api/portfolio/me
 * Get the current dentist's portfolio (or null).
 * Supports optional ?category= or ?treatmentType= filtering and returns categories breakdown.
 */
const getMyPortfolio = asyncHandler(async (req, res) => {
  const rawLimit = parseInt(req.query.limit, 10);
  const limit = Math.min(50, Math.max(1, !isNaN(rawLimit) ? rawLimit : 12));
  const categoryParam = req.query.category || req.query.treatmentType;
  const trimmedCategory = typeof categoryParam === 'string' ? categoryParam.trim() : '';
  const isFiltered = Boolean(trimmedCategory) && trimmedCategory.toLowerCase() !== 'all';

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id }).lean();
  
  if (!portfolio) {
    return res.json(null);
  }

  const rawCases = sortPortfolioCases(portfolio.publishedCases || []);
  const totalAllCases = rawCases.length;

  // Extract all categories & counts across ALL cases of the portfolio (before filtering)
  const categoryCounts = new Map();
  const categoryDisplayNames = new Map();

  rawCases.forEach((c) => {
    const cats = getCaseCategories(c);
    cats.forEach((catName) => {
      const lower = catName.toLowerCase();
      if (!categoryDisplayNames.has(lower)) {
        categoryDisplayNames.set(lower, catName);
      }
      const canonicalName = categoryDisplayNames.get(lower);
      categoryCounts.set(canonicalName, (categoryCounts.get(canonicalName) || 0) + 1);
    });
  });

  const categories = Array.from(categoryCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  // Filter cases if a specific category is requested
  let filteredCases = rawCases;
  if (isFiltered) {
    const targetLower = trimmedCategory.toLowerCase();
    filteredCases = rawCases.filter((c) => {
      const cats = getCaseCategories(c);
      return cats.some((cat) => cat.toLowerCase() === targetLower);
    });
  }

  const totalCases = filteredCases.length;
  const totalItems = totalCases;
  const totalPages = Math.max(1, Math.ceil(totalCases / limit));
  const rawPage = parseInt(req.query.page, 10);
  let page = Math.max(1, !isNaN(rawPage) ? rawPage : 1);
  if (page > totalPages) {
    page = totalPages;
  }
  const skip = (page - 1) * limit;
  const paginatedCases = filteredCases.slice(skip, skip + limit).map((c) => ({
    ...c,
    beforeImage: c.beforeImage || null,
    afterImage: c.afterImage || null,
    isFeatured: Boolean(c.isFeatured),
    cardStyle: c.cardStyle || 'inherit',
    stepLabels: Array.isArray(c.stepLabels) ? c.stepLabels : [],
    globalRank: rawCases.findIndex((rc) => String(rc._id) === String(c._id)) + 1,
  }));

  const visibility = normalizeVisibility(portfolio.visibility, portfolio.showClinicInfo);

  res.json({
    ...portfolio,
    coverPhoto: portfolio.coverPhoto || null,
    coverTheme: portfolio.coverTheme || DEFAULT_COVER_THEME,
    showcaseStyle: portfolio.showcaseStyle || DEFAULT_SHOWCASE_STYLE,
    fontStyle: ALLOWED_FONT_STYLES.has(portfolio.fontStyle) ? portfolio.fontStyle : DEFAULT_FONT_STYLE,
    hideBranding: Boolean(portfolio.hideBranding),
    planSummary: buildPlanSummary(req.dentist),
    cvUrl: portfolio.cvUrl || '',
    cvFileName: portfolio.cvFileName || '',
    cvPublicId: portfolio.cvPublicId || '',
    featuredVideo: normalizeFeaturedVideo(portfolio.featuredVideo),
    showClinicInfo: visibility.clinicInfo !== false,
    visibility,
    publishedCases: paginatedCases,
    cases: paginatedCases,
    page,
    limit,
    totalCases,
    totalPages,
    categories,
    totalAllCases,
    selectedCategory: isFiltered ? trimmedCategory : '',
    pagination: {
      totalItems,
      totalCases,
      totalPages,
      currentPage: page,
      page,
      limit,
    },
  });
});

/**
 * POST /api/portfolio
 * Create a new portfolio (auto-generates slug and pre-fills contact + primary clinic info).
 * Only one portfolio per dentist.
 */
const createPortfolio = asyncHandler(async (req, res) => {
  const existing = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (existing) {
    res.status(400);
    throw new Error('You already have a portfolio');
  }

  const slug = await generateUniqueSlug(req.dentist.name);

  // Pre-fill clinicName and clinicAddress from the dentist's primary Clinic if present
  let primaryClinic = null;
  try {
    const clinicQuery = Clinic.findOne({ dentist_id: req.dentist._id });
    if (clinicQuery && typeof clinicQuery.sort === 'function') {
      primaryClinic = await clinicQuery.sort({ createdAt: 1 }).lean();
    } else {
      primaryClinic = await clinicQuery;
    }
  } catch {
    primaryClinic = null;
  }

  const portfolio = await Portfolio.create({
    dentist_id: req.dentist._id,
    slug,
    bio: req.body.bio || '',
    yearsOfExperience: req.body.yearsOfExperience || 0,
    services: req.body.services || [],
    contactEmail: req.body.contactEmail || req.dentist.email,
    contactPhone: req.body.contactPhone || req.dentist.phone || '',
    clinicName: req.body.clinicName !== undefined ? req.body.clinicName : (primaryClinic?.name || ''),
    clinicAddress: req.body.clinicAddress !== undefined ? req.body.clinicAddress : (primaryClinic?.address || ''),
    showClinicInfo: req.body.showClinicInfo !== undefined ? Boolean(req.body.showClinicInfo) : true,
  });

  res.status(201).json(portfolio);
});

/**
 * PUT /api/portfolio
 * Update portfolio bio, services, contact info, clinic visibility, cover theme/photo, and custom slug.
 */
const updatePortfolio = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const effectivePlan = resolveEffectivePlan(req.dentist);
  const limits = getPlanLimits(effectivePlan);
  const coreVisSet = new Set(CORE_VISIBILITY_KEYS);

  const allowed = [
    'bio', 'yearsOfExperience', 'services',
    'contactEmail', 'contactPhone', 'clinicName', 'clinicAddress',
  ];

  allowed.forEach((field) => {
    if (req.body[field] !== undefined) {
      portfolio[field] = req.body[field];
    }
  });

  if (req.body.visibility && typeof req.body.visibility === 'object') {
    const currentVis = normalizeVisibility(portfolio.visibility, portfolio.showClinicInfo);
    if (!limits.allowAllVisibilityFlags) {
      const triesAdvancedChange = Object.keys(DEFAULT_VISIBILITY).some(
        (key) =>
          !coreVisSet.has(key) &&
          typeof req.body.visibility[key] === 'boolean' &&
          req.body.visibility[key] !== currentVis[key]
      );
      if (triesAdvancedChange) {
        return sendPlanError(res, {
          message: 'Granular visibility controls require an active Dentist Pro plan.',
          feature: 'allowAllVisibilityFlags',
          requiredPlan: 'pro',
        });
      }
    }
    const updatedVis = { ...currentVis };
    Object.keys(DEFAULT_VISIBILITY).forEach((key) => {
      if (typeof req.body.visibility[key] === 'boolean') {
        updatedVis[key] = req.body.visibility[key];
      }
    });
    portfolio.visibility = updatedVis;
    if (typeof req.body.visibility.clinicInfo === 'boolean') {
      portfolio.showClinicInfo = req.body.visibility.clinicInfo;
    }
    portfolio.markModified('visibility');
  }

  if (req.body.showClinicInfo !== undefined) {
    portfolio.showClinicInfo = Boolean(req.body.showClinicInfo);
    if (!portfolio.visibility) {
      portfolio.visibility = normalizeVisibility(null, portfolio.showClinicInfo);
    }
    portfolio.visibility.clinicInfo = portfolio.showClinicInfo;
    portfolio.markModified('visibility');
  }

  if (req.body.slug !== undefined) {
    portfolio.slug = await normalizeAndValidateCustomSlug(req.body.slug, portfolio._id);
  }

  if (req.body.coverTheme !== undefined) {
    const theme = typeof req.body.coverTheme === 'string' ? req.body.coverTheme.trim() : '';
    if (!ALLOWED_COVER_THEMES.has(theme)) {
      res.status(400);
      throw new Error('Invalid cover theme preset.');
    }
    if (!(limits.allowedCoverThemes || []).includes(theme)) {
      return sendPlanError(res, {
        message: 'Additional cover themes require an active Dentist Pro plan.',
        feature: 'allowedCoverThemes',
        requiredPlan: 'pro',
      });
    }
    portfolio.coverTheme = theme;
  }

  if (req.body.showcaseStyle !== undefined) {
    const style = typeof req.body.showcaseStyle === 'string' ? req.body.showcaseStyle.trim() : '';
    if (!ALLOWED_SHOWCASE_STYLES.has(style)) {
      res.status(400);
      throw new Error('Invalid showcase style preset.');
    }
    if (!(limits.allowedShowcaseStyles || []).includes(style)) {
      return sendPlanError(res, {
        message: 'Editorial showcase styles require an active Dentist Pro plan.',
        feature: 'allowedShowcaseStyles',
        requiredPlan: 'pro',
      });
    }
    portfolio.showcaseStyle = style;
  }

  if (req.body.fontStyle !== undefined) {
    const font = typeof req.body.fontStyle === 'string' ? req.body.fontStyle.trim() : '';
    if (!ALLOWED_FONT_STYLES.has(font)) {
      res.status(400);
      throw new Error('Invalid font style preset.');
    }
    if (!limits.allowCustomFont && font !== DEFAULT_FONT_STYLE) {
      return sendPlanError(res, {
        message: 'Custom portfolio typography requires an active Dentist Pro plan.',
        feature: 'allowCustomFont',
        requiredPlan: 'pro',
      });
    }
    portfolio.fontStyle = font;
  }

  if (req.body.hideBranding !== undefined) {
    const nextHide = Boolean(req.body.hideBranding);
    if (nextHide && !limits.allowHideBranding) {
      return sendPlanError(res, {
        message: 'Hiding DentStory branding requires an active Dentist Pro plan.',
        feature: 'allowHideBranding',
        requiredPlan: 'pro',
      });
    }
    portfolio.hideBranding = nextHide;
  }

  const previousCoverPhoto = portfolio.coverPhoto || null;
  if (req.body.coverPhoto !== undefined) {
    if (req.body.coverPhoto === null || req.body.coverPhoto === '') {
      portfolio.coverPhoto = null;
    } else {
      res.status(400);
      throw new Error('Use the cover upload endpoint to set a custom cover photo.');
    }
  }

  await portfolio.save();

  if (previousCoverPhoto && portfolio.coverPhoto !== previousCoverPhoto) {
    await destroyUnreferencedMediaUrls(req.dentist._id, [previousCoverPhoto]);
  }

  res.json(portfolio);
});

/**
 * PATCH /api/portfolio/me/visibility
 * Update granular per-field public visibility flags.
 */
const updateVisibility = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const incoming = req.body.visibility && typeof req.body.visibility === 'object'
    ? req.body.visibility
    : req.body;

  if (!incoming || typeof incoming !== 'object') {
    res.status(400);
    throw new Error('Visibility object is required.');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  const coreVisSet = new Set(CORE_VISIBILITY_KEYS);
  const currentVis = normalizeVisibility(portfolio.visibility, portfolio.showClinicInfo);
  if (!limits.allowAllVisibilityFlags) {
    const triesAdvancedChange = Object.keys(DEFAULT_VISIBILITY).some(
      (key) =>
        !coreVisSet.has(key) &&
        typeof incoming[key] === 'boolean' &&
        incoming[key] !== currentVis[key]
    );
    if (triesAdvancedChange) {
      return sendPlanError(res, {
        message: 'Granular visibility controls require an active Dentist Pro plan.',
        feature: 'allowAllVisibilityFlags',
        requiredPlan: 'pro',
      });
    }
  }

  const updatedVis = { ...currentVis };

  Object.keys(DEFAULT_VISIBILITY).forEach((key) => {
    if (typeof incoming[key] === 'boolean') {
      updatedVis[key] = incoming[key];
    }
  });

  portfolio.visibility = updatedVis;
  if (typeof updatedVis.clinicInfo === 'boolean') {
    portfolio.showClinicInfo = updatedVis.clinicInfo;
  }
  portfolio.markModified('visibility');
  await portfolio.save();

  res.json({
    visibility: updatedVis,
    showClinicInfo: portfolio.showClinicInfo,
  });
});

/**
 * PATCH /api/portfolio/me/style
 * Update portfolio showcase style (classic, surgical-filmstrip, radiograph-split, clinical-signature).
 */
const updateShowcaseStyle = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const { showcaseStyle } = req.body;
  const style = typeof showcaseStyle === 'string' ? showcaseStyle.trim() : '';
  if (!ALLOWED_SHOWCASE_STYLES.has(style)) {
    res.status(400);
    throw new Error('Invalid showcase style preset.');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  if (!(limits.allowedShowcaseStyles || []).includes(style)) {
    return sendPlanError(res, {
      message: 'Editorial showcase styles require an active Dentist Pro plan.',
      feature: 'allowedShowcaseStyles',
      requiredPlan: 'pro',
    });
  }

  portfolio.showcaseStyle = style;
  await portfolio.save();

  res.json({
    showcaseStyle: portfolio.showcaseStyle,
  });
});

/**
 * POST /api/portfolio/me/portfolio/cover
 * Upload and save a custom profile cover photo (JPG, PNG, WebP, max 5MB).
 * Saves DB reference first, then cleans up the previous unreferenced cover asset.
 */
const uploadPortfolioCover = asyncHandler(async (req, res) => {
  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  if (!limits.allowCustomCover) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    return sendPlanError(res, {
      message: 'Custom cover photo uploads require an active Dentist Pro plan.',
      feature: 'allowCustomCover',
      requiredPlan: 'pro',
    });
  }

  if (!req.file?.path) {
    res.status(400);
    throw new Error('Cover image file is required');
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    await cleanupUploadedFiles([req.file]);
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const previousCoverPhoto = portfolio.coverPhoto || null;
  portfolio.coverPhoto = req.file.path;

  try {
    await portfolio.save();
  } catch (saveErr) {
    await cleanupUploadedFiles([req.file]);
    throw saveErr;
  }

  if (previousCoverPhoto && previousCoverPhoto !== portfolio.coverPhoto) {
    await destroyUnreferencedMediaUrls(req.dentist._id, [previousCoverPhoto]);
  }

  res.json({
    coverPhoto: portfolio.coverPhoto,
    coverTheme: portfolio.coverTheme || DEFAULT_COVER_THEME,
  });
});

/**
 * PUT /api/portfolio/toggle
 * Toggle the master isPublished flag.
 */
const togglePortfolio = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found');
  }

  portfolio.isPublished = !portfolio.isPublished;
  await portfolio.save();

  res.json({ isPublished: portfolio.isPublished });
});

/**
 * POST /api/portfolio/cases
 * Publish a new case to the portfolio.
 * Body: { title, description, category, selectedImages, coverImage }
 *
 * selectedImages = array of Cloudinary URLs the doctor picked from their sessions.
 */
const publishCase = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  const publishedCount = (portfolio.publishedCases || []).filter(
    (c) => c && c.isPublished !== false
  ).length;
  if (limits.maxPublishedCases !== null && publishedCount >= limits.maxPublishedCases) {
    return sendPlanError(res, {
      code: 'PLAN_LIMIT_REACHED',
      message: `Your current plan allows up to ${limits.maxPublishedCases} published portfolio cases.`,
      feature: 'maxPublishedCases',
      requiredPlan: 'pro',
      current: publishedCount,
      limit: limits.maxPublishedCases,
    });
  }

  const {
    title,
    description,
    category,
    treatmentType,
    selectedImages,
    coverImage,
    beforeImage,
    afterImage,
  } = req.body;
  const trimmedTitle = typeof title === 'string' ? title.trim() : '';

  if (!trimmedTitle) {
    res.status(400);
    throw new Error('Case title is required');
  }

  const allowedUrls = await getAllowedMediaSet(
    req.dentist._id,
    getPortfolioMediaUrls(portfolio)
  );
  const { selectedImages: validatedImages, coverImage: validatedCover } =
    normalizeAndValidateCaseImages(selectedImages, coverImage, allowedUrls, req.dentist._id);

  if (validatedImages.length > limits.maxCaseImages) {
    return sendPlanError(res, {
      code: 'PLAN_LIMIT_REACHED',
      message: `Your current plan allows up to ${limits.maxCaseImages} images per portfolio case.`,
      feature: 'maxCaseImages',
      requiredPlan: limits.maxCaseImages < 6 ? 'pro' : 'elite',
      current: validatedImages.length,
      limit: limits.maxCaseImages,
    });
  }

  const { beforeImage: validatedBefore, afterImage: validatedAfter } =
    normalizeAndValidateBeforeAfter(beforeImage, afterImage, validatedImages);

  // Normalize treatmentType: accept string or array, always store as array
  let normalizedType = ['General'];
  if (Array.isArray(treatmentType) && treatmentType.length > 0) {
    normalizedType = treatmentType;
  } else if (typeof treatmentType === 'string' && treatmentType.trim()) {
    normalizedType = [treatmentType.trim()];
  }

  const nextOrder =
    portfolio.publishedCases.length > 0
      ? Math.max(
          ...portfolio.publishedCases.map((c, idx) =>
            typeof c.order === 'number' ? c.order : idx
          )
        ) + 1
      : 0;

  const rawCardStyle = typeof req.body.cardStyle === 'string' ? req.body.cardStyle.trim() : 'inherit';
  const validatedCardStyle = ALLOWED_CARD_STYLES.has(rawCardStyle) ? rawCardStyle : 'inherit';
  if (validatedCardStyle !== 'inherit' && !limits.allowPerCaseCardStyle) {
    return sendPlanError(res, {
      message: 'Per-case layout style overrides require an active Dentist Pro plan.',
      feature: 'allowPerCaseCardStyle',
      requiredPlan: 'pro',
    });
  }

  const mappedStepLabels = Array.isArray(req.body.stepLabels)
    ? req.body.stepLabels
        .slice(0, 8)
        .map((lbl) => (typeof lbl === 'string' ? lbl.trim().slice(0, 50) : ''))
    : [];
  const validatedStepLabels = mappedStepLabels.some(Boolean) ? mappedStepLabels : [];
  const requestedFeatured = Boolean(req.body.isFeatured);
  if ((validatedStepLabels.length > 0 || requestedFeatured) && !limits.allowCaseCaptionsAndPinning) {
    return sendPlanError(res, {
      message: 'Per-photo captions and case pinning require an active Dentist Pro plan.',
      feature: 'allowCaseCaptionsAndPinning',
      requiredPlan: 'pro',
    });
  }

  const newCase = {
    session_id: req.body.session_id || new mongoose.Types.ObjectId(),
    title: trimmedTitle,
    description: description || '',
    category: category || '',
    treatmentType: normalizedType,
    selectedImages: validatedImages,
    coverImage: validatedCover,
    beforeImage: validatedBefore,
    afterImage: validatedAfter,
    order: nextOrder,
    isFeatured: requestedFeatured,
    cardStyle: validatedCardStyle,
    stepLabels: validatedStepLabels,
    publishedAt: new Date(),
  };

  portfolio.publishedCases.push(newCase);
  await portfolio.save();

  const saved = portfolio.publishedCases[portfolio.publishedCases.length - 1];
  res.status(201).json(saved);
});

/**
 * PUT /api/portfolio/cases/:caseId
 * Edit a published case's title, description, category, treatmentType, images, and cover.
 */
const editCase = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found');
  }

  const caseItem = portfolio.publishedCases.id(req.params.caseId);
  if (!caseItem) {
    res.status(404);
    throw new Error('Case not found');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));

  if (req.body.cardStyle !== undefined) {
    const rawCardStyle = typeof req.body.cardStyle === 'string' ? req.body.cardStyle.trim() : 'inherit';
    const nextCardStyle = ALLOWED_CARD_STYLES.has(rawCardStyle) ? rawCardStyle : 'inherit';
    if (nextCardStyle !== 'inherit' && !limits.allowPerCaseCardStyle) {
      return sendPlanError(res, {
        message: 'Per-case layout style overrides require an active Dentist Pro plan.',
        feature: 'allowPerCaseCardStyle',
        requiredPlan: 'pro',
      });
    }
  }

  if (req.body.stepLabels !== undefined) {
    const mappedStepLabels = Array.isArray(req.body.stepLabels)
      ? req.body.stepLabels
          .slice(0, 8)
          .map((lbl) => (typeof lbl === 'string' ? lbl.trim().slice(0, 50) : ''))
      : [];
    if (mappedStepLabels.some(Boolean) && !limits.allowCaseCaptionsAndPinning) {
      return sendPlanError(res, {
        message: 'Per-photo captions require an active Dentist Pro plan.',
        feature: 'allowCaseCaptionsAndPinning',
        requiredPlan: 'pro',
      });
    }
  }

  if (req.body.title !== undefined) {
    const trimmedTitle = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    if (!trimmedTitle) {
      res.status(400);
      throw new Error('Case title is required');
    }
    caseItem.title = trimmedTitle;
  }

  if (req.body.description !== undefined) caseItem.description = req.body.description;
  if (req.body.category !== undefined) caseItem.category = req.body.category;
  if (req.body.treatmentType !== undefined) {
    const tt = req.body.treatmentType;
    if (Array.isArray(tt)) {
      const cleaned = tt.filter((t) => typeof t === 'string' && t.trim());
      caseItem.treatmentType = cleaned.length > 0 ? cleaned : ['General'];
    } else if (typeof tt === 'string' && tt.trim()) {
      caseItem.treatmentType = [tt.trim()];
    } else {
      caseItem.treatmentType = ['General'];
    }
  }

  if (req.body.cardStyle !== undefined) {
    const rawCardStyle = typeof req.body.cardStyle === 'string' ? req.body.cardStyle.trim() : 'inherit';
    caseItem.cardStyle = ALLOWED_CARD_STYLES.has(rawCardStyle) ? rawCardStyle : 'inherit';
  }

  if (req.body.stepLabels !== undefined) {
    const mappedStepLabels = Array.isArray(req.body.stepLabels)
      ? req.body.stepLabels
          .slice(0, 8)
          .map((lbl) => (typeof lbl === 'string' ? lbl.trim().slice(0, 50) : ''))
      : [];
    caseItem.stepLabels = mappedStepLabels.some(Boolean) ? mappedStepLabels : [];
  }

  const previousImages = [
    ...(caseItem.selectedImages || []),
    ...(caseItem.coverImage ? [caseItem.coverImage] : []),
  ];

  if (req.body.selectedImages !== undefined) {
    const allowedUrls = await getAllowedMediaSet(req.dentist._id, [
      ...getPortfolioMediaUrls(portfolio),
      ...previousImages,
    ]);
    const candidateCover =
      req.body.coverImage !== undefined ? req.body.coverImage : caseItem.coverImage;
    const { selectedImages: validatedImages, coverImage: validatedCover } =
      normalizeAndValidateCaseImages(
        req.body.selectedImages,
        candidateCover,
        allowedUrls,
        req.dentist._id
      );
    if (validatedImages.length > limits.maxCaseImages) {
      return sendPlanError(res, {
        code: 'PLAN_LIMIT_REACHED',
        message: `Your current plan allows up to ${limits.maxCaseImages} images per portfolio case.`,
        feature: 'maxCaseImages',
        requiredPlan: limits.maxCaseImages < 6 ? 'pro' : 'elite',
        current: validatedImages.length,
        limit: limits.maxCaseImages,
      });
    }
    caseItem.selectedImages = validatedImages;
    caseItem.coverImage = validatedCover;
  } else if (req.body.coverImage !== undefined) {
    const candidateCover = typeof req.body.coverImage === 'string' ? req.body.coverImage.trim() : '';
    if (!candidateCover || !(caseItem.selectedImages || []).includes(candidateCover)) {
      res.status(400);
      throw new Error('Cover image must be one of the selected case images');
    }
    caseItem.coverImage = candidateCover;
  }

  // Validate or auto-reconcile Before / After selections against final selectedImages
  const hasBeforeInBody = req.body.beforeImage !== undefined;
  const hasAfterInBody = req.body.afterImage !== undefined;
  if (hasBeforeInBody || hasAfterInBody) {
    const { beforeImage: validatedBefore, afterImage: validatedAfter } =
      normalizeAndValidateBeforeAfter(
        req.body.beforeImage,
        req.body.afterImage,
        caseItem.selectedImages
      );
    caseItem.beforeImage = validatedBefore;
    caseItem.afterImage = validatedAfter;
  } else if (req.body.selectedImages !== undefined) {
    const currentImages = caseItem.selectedImages || [];
    const existingBefore = caseItem.beforeImage || null;
    const existingAfter = caseItem.afterImage || null;
    const stillValid =
      currentImages.length >= 2 &&
      Boolean(existingBefore) &&
      Boolean(existingAfter) &&
      existingBefore !== existingAfter &&
      currentImages.includes(existingBefore) &&
      currentImages.includes(existingAfter);
    if (!stillValid) {
      caseItem.beforeImage = null;
      caseItem.afterImage = null;
    }
  }

  await portfolio.save();

  // Best-effort cleanup of any images removed from this case that are no longer referenced anywhere
  const currentSet = new Set([
    ...(caseItem.selectedImages || []),
    ...(caseItem.coverImage ? [caseItem.coverImage] : []),
  ]);
  const removedUrls = previousImages.filter((url) => !currentSet.has(url));
  if (removedUrls.length > 0) {
    await destroyUnreferencedMediaUrls(req.dentist._id, removedUrls);
  }

  res.json(caseItem);
});

/**
 * DELETE /api/portfolio/cases/:caseId
 * Unpublish (remove) a case from the portfolio.
 */
const deleteCase = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found');
  }

  const caseIndex = portfolio.publishedCases.findIndex(
    (c) => c._id.toString() === req.params.caseId
  );

  if (caseIndex === -1) {
    res.status(404);
    throw new Error('Case not found');
  }

  const removedCase = portfolio.publishedCases[caseIndex];
  const removedUrls = [
    ...(removedCase.selectedImages || []),
    ...(removedCase.coverImage ? [removedCase.coverImage] : []),
  ];

  portfolio.publishedCases.splice(caseIndex, 1);

  // Re-index remaining cases contiguously by their existing order
  portfolio.publishedCases.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  portfolio.publishedCases.forEach((c, i) => {
    c.order = i;
  });
  portfolio.markModified('publishedCases');

  await portfolio.save();

  // Best-effort cleanup of images only if no active session or other portfolio case references them
  if (removedUrls.length > 0) {
    await destroyUnreferencedMediaUrls(req.dentist._id, removedUrls);
  }

  res.json({ message: 'Case removed from portfolio' });
});

/**
 * GET /api/portfolio/media-library
 * Return all Cloudinary image URLs from the dentist's active sessions (excluding soft-deleted patients).
 * This powers the "image picker" in the editor.
 */
const getMediaLibrary = asyncHandler(async (req, res) => {
  const sessions = await Session.find({
    dentist_id: req.dentist._id,
    isDeleted: { $ne: true },
    media_urls: { $exists: true, $ne: [] },
  })
    .select('media_urls treatment_category date patient_id')
    .populate('patient_id', 'name isDeleted')
    .sort({ date: -1 })
    .lean();

  // Exclude sessions belonging to soft-deleted patients
  const activeSessions = sessions.filter((s) => s.patient_id?.isDeleted !== true);

  // Group images by session with minimal context
  const library = activeSessions.map((s) => ({
    sessionId: s._id,
    date: s.date,
    patientName: s.patient_id?.name || 'Unknown',
    category: s.treatment_category || [],
    images: s.media_urls,
  }));

  res.json(library);
});

/**
 * PUT /api/portfolio/me/portfolio/cases/:caseId/reorder
 * direction: 'up' | 'down'
 */
const reorderCase = asyncHandler(async (req, res) => {
  const { direction } = req.body;
  if (direction !== 'up' && direction !== 'down') {
    res.status(400);
    throw new Error('Invalid reorder direction. Must be "up" or "down".');
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });

  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  if (
    !assertFeature(
      req.dentist,
      res,
      'allowCaseCaptionsAndPinning',
      'pro',
      'Custom case ordering requires an active Dentist Pro plan.'
    )
  ) {
    return;
  }

  // Ensure array order matches deterministic display order before swapping
  const cases = sortPortfolioCases(portfolio.publishedCases);

  const index = cases.findIndex((c) => c._id.toString() === req.params.caseId);

  if (index === -1) {
    res.status(404);
    throw new Error('Case not found');
  }

  // Swap logic
  if (direction === 'up' && index > 0) {
    if (cases[index].isFeatured !== cases[index - 1].isFeatured) {
      const tempFeatured = cases[index].isFeatured;
      cases[index].isFeatured = cases[index - 1].isFeatured;
      cases[index - 1].isFeatured = tempFeatured;
    }
    [cases[index], cases[index - 1]] = [cases[index - 1], cases[index]];
  } else if (direction === 'down' && index < cases.length - 1) {
    if (cases[index].isFeatured !== cases[index + 1].isFeatured) {
      const tempFeatured = cases[index].isFeatured;
      cases[index].isFeatured = cases[index + 1].isFeatured;
      cases[index + 1].isFeatured = tempFeatured;
    }
    [cases[index], cases[index + 1]] = [cases[index + 1], cases[index]];
  }

  // Re-sync contiguous order numbers
  cases.forEach((c, i) => {
    c.order = i;
  });
  portfolio.publishedCases.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  portfolio.markModified('publishedCases');

  await portfolio.save();
  res.json(portfolio.publishedCases);
});

/**
 * PATCH /api/portfolio/me/cases/:caseId/featured
 * Toggle or set a case's featured/pin status.
 * Body: { isFeatured: true } (optional; toggles if omitted)
 */
const toggleFeaturedCase = asyncHandler(async (req, res) => {
  if (
    !assertFeature(
      req.dentist,
      res,
      'allowCaseCaptionsAndPinning',
      'pro',
      'Pinning featured cases requires an active Dentist Pro plan.'
    )
  ) {
    return;
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  const caseItem = portfolio.publishedCases.id(req.params.caseId);
  if (!caseItem) {
    res.status(404);
    throw new Error('Case not found');
  }

  if (typeof req.body.isFeatured === 'boolean') {
    caseItem.isFeatured = req.body.isFeatured;
  } else {
    caseItem.isFeatured = !caseItem.isFeatured;
  }

  // Re-sort with unified deterministic ordering and normalize order numbers
  const sorted = sortPortfolioCases(portfolio.publishedCases);
  sorted.forEach((c, idx) => {
    c.order = idx;
  });
  portfolio.publishedCases.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  portfolio.markModified('publishedCases');
  await portfolio.save();

  res.json(caseItem);
});

/**
 * PATCH /api/portfolio/me/cases/:caseId/position
 * Move a case to a specific 1-based global position.
 * Body: { position: 1 }
 */
const moveCasePosition = asyncHandler(async (req, res) => {
  if (
    !assertFeature(
      req.dentist,
      res,
      'allowCaseCaptionsAndPinning',
      'pro',
      'Custom case positioning requires an active Dentist Pro plan.'
    )
  ) {
    return;
  }

  const { position } = req.body;
  const targetPos = parseInt(position, 10);
  if (isNaN(targetPos)) {
    res.status(400);
    throw new Error('Position must be an integer');
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  const caseItem = portfolio.publishedCases.id(req.params.caseId);
  if (!caseItem) {
    res.status(404);
    throw new Error('Case not found');
  }

  // Sort existing cases deterministically
  const sorted = sortPortfolioCases(portfolio.publishedCases);
  const totalCases = sorted.length;
  if (totalCases <= 1) {
    return res.json({ success: true, case: caseItem, cases: portfolio.publishedCases, newPosition: 1 });
  }

  const currentIndex = sorted.findIndex((c) => String(c._id) === String(req.params.caseId));
  if (currentIndex === -1) {
    res.status(404);
    throw new Error('Case not found in sorted list');
  }

  // Target 0-based index clamped between 0 and totalCases - 1
  const clampedPos = Math.max(1, Math.min(targetPos, totalCases));
  let targetIndex = clampedPos - 1;

  // Number of featured cases
  const numFeatured = sorted.filter((c) => Boolean(c.isFeatured)).length;

  // If unpinned case is moved to position <= numFeatured: place at top of unpinned cases
  if (!caseItem.isFeatured && targetIndex < numFeatured) {
    targetIndex = numFeatured;
  } else if (caseItem.isFeatured && targetIndex >= numFeatured) {
    targetIndex = Math.max(0, numFeatured - 1);
  }

  // Splice target case into targetIndex
  const [removed] = sorted.splice(currentIndex, 1);
  sorted.splice(targetIndex, 0, removed);

  // Normalize contiguous order numbers (0, 1, 2, ...)
  sorted.forEach((c, idx) => {
    c.order = idx;
  });
  portfolio.publishedCases.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  portfolio.markModified('publishedCases');
  await portfolio.save();

  res.json({
    success: true,
    case: caseItem,
    cases: portfolio.publishedCases,
    newPosition: targetIndex + 1,
  });
});

/**
 * POST /api/portfolio/upload-images
 * Upload up to 8 images directly from the dentist's device to a dentist-scoped
 * Cloudinary portfolio folder (`antigravity/portfolio/<dentistId>`).
 */
const uploadCaseImages = asyncHandler(async (req, res) => {
  if (!Array.isArray(req.files) || req.files.length === 0) {
    res.status(400);
    throw new Error('At least one image file is required');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  const maxAllowed = Math.min(MAX_CASE_IMAGES, limits.maxCaseImages || MAX_CASE_IMAGES);

  if (req.files.length > maxAllowed) {
    await cleanupUploadedFiles(req.files);
    if (maxAllowed < MAX_CASE_IMAGES) {
      return sendPlanError(res, {
        code: 'PLAN_LIMIT_REACHED',
        message: `Your current plan allows up to ${maxAllowed} images per portfolio case.`,
        feature: 'maxCaseImages',
        requiredPlan: maxAllowed < 6 ? 'pro' : 'elite',
        current: req.files.length,
        limit: maxAllowed,
      });
    }
    res.status(400);
    throw new Error(`Maximum of ${MAX_CASE_IMAGES} images allowed per upload`);
  }

  const urls = req.files
    .map((file) => file?.path)
    .filter((url) => typeof url === 'string' && url.trim());

  if (urls.length === 0) {
    await cleanupUploadedFiles(req.files);
    res.status(400);
    throw new Error('Failed to process uploaded images');
  }

  res.status(201).json({
    urls,
    count: urls.length,
  });
});

/**
 * POST /api/portfolio/me/cv
 * Upload and save a doctor CV PDF (application/pdf, max 5 MB).
 * Saves DB reference first, then cleans up previous CV asset on Cloudinary.
 */
const uploadPortfolioCv = asyncHandler(async (req, res) => {
  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  if (!limits.allowCvUpload) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    return sendPlanError(res, {
      message: 'CV PDF upload requires an active Dentist Pro plan.',
      feature: 'allowCvUpload',
      requiredPlan: 'pro',
    });
  }

  if (!req.file?.path) {
    res.status(400);
    throw new Error('CV PDF file is required');
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    await cleanupUploadedFiles([req.file]);
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const previousCvPublicId = portfolio.cvPublicId || null;
  const newPublicId = req.file.filename || extractCloudinaryPublicId(req.file.path) || '';
  const newFileName = sanitizeFileName(req.file.originalname);

  portfolio.cvUrl = req.file.path;
  portfolio.cvPublicId = newPublicId;
  portfolio.cvFileName = newFileName;

  try {
    await portfolio.save();
  } catch (saveErr) {
    await cleanupUploadedFiles([req.file]);
    throw saveErr;
  }

  if (previousCvPublicId && previousCvPublicId !== newPublicId) {
    await safeDestroyAsset(previousCvPublicId);
  }

  res.json({
    cvUrl: portfolio.cvUrl,
    cvFileName: portfolio.cvFileName,
    cvPublicId: portfolio.cvPublicId,
  });
});

/**
 * DELETE /api/portfolio/me/cv
 * Remove doctor CV PDF from portfolio and destroy asset from Cloudinary.
 */
const deletePortfolioCv = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found');
  }

  const previousCvPublicId = portfolio.cvPublicId || null;

  portfolio.cvUrl = '';
  portfolio.cvPublicId = '';
  portfolio.cvFileName = '';

  await portfolio.save();

  if (previousCvPublicId) {
    await safeDestroyAsset(previousCvPublicId);
  }

  res.json({
    message: 'CV removed successfully',
    cvUrl: '',
    cvFileName: '',
  });
});

/**
 * Stream a portfolio CV (PDF) from storage to the client response using signed Cloudinary
 * URLs (supporting both 'raw' and legacy 'image' resource types) and robust fallback.
 */
async function streamCvPdf(req, res, portfolio) {
  if (!portfolio?.cvUrl) {
    res.status(404);
    throw new Error('No CV document found');
  }

  const cvUrl = portfolio.cvUrl;
  let resourceType = 'raw';
  let deliveryType = 'upload';
  let extractedPublicId = '';

  const cloudMatch = (cvUrl || '').match(/\/([a-z0-9_-]+)\/(upload|authenticated|private)\/(?:s--[^/]+--\/)?(?:v\d+\/)?(.+?)$/i);
  if (cloudMatch) {
    resourceType = cloudMatch[1].toLowerCase();
    deliveryType = cloudMatch[2].toLowerCase();
    extractedPublicId = cloudMatch[3];
  } else if ((cvUrl || '').includes('/image/')) {
    resourceType = 'image';
  }

  const rawPublicId = portfolio.cvPublicId || extractedPublicId || '';
  const baseId = rawPublicId.replace(/\.pdf$/i, '');
  const candidateUrls = [];

  const add = (fn) => {
    try {
      const u = fn();
      if (u && !candidateUrls.includes(u)) candidateUrls.push(u);
    } catch {
      // ignore signing error
    }
  };

  const hasCloudinaryAuth = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY);

  if (resourceType === 'image') {
    if (hasCloudinaryAuth && baseId) {
      add(() => cloudinary.utils.private_download_url(baseId, 'pdf', { resource_type: 'image', type: deliveryType }));
      add(() => cloudinary.url(baseId, { resource_type: 'image', type: deliveryType, format: 'pdf', sign_url: true, secure: true }));
    }
    if (cvUrl) add(() => cvUrl);
    if (hasCloudinaryAuth && rawPublicId) {
      add(() => cloudinary.url(rawPublicId, { resource_type: 'raw', type: deliveryType, sign_url: true, secure: true }));
      add(() => cloudinary.utils.private_download_url(rawPublicId, '', { resource_type: 'raw', type: deliveryType }));
    }
  } else {
    if (cvUrl) add(() => cvUrl);
    if (hasCloudinaryAuth && rawPublicId) {
      add(() => cloudinary.url(rawPublicId, { resource_type: 'raw', type: deliveryType, sign_url: true, secure: true }));
      add(() => cloudinary.utils.private_download_url(rawPublicId, '', { resource_type: 'raw', type: deliveryType }));
    }
    if (hasCloudinaryAuth && baseId) {
      add(() => cloudinary.utils.private_download_url(baseId, 'pdf', { resource_type: 'image', type: deliveryType }));
      add(() => cloudinary.url(baseId, { resource_type: 'image', type: deliveryType, format: 'pdf', sign_url: true, secure: true }));
    }
  }

  let upstreamResponse = null;
  for (const url of candidateUrls) {
    try {
      const resp = await fetch(url);
      if (resp.ok && resp.body) {
        const cType = (resp.headers.get('content-type') || '').toLowerCase();
        if (cType.includes('text/html') || cType.includes('application/xhtml')) {
          continue;
        }
        upstreamResponse = resp;
        break;
      }
    } catch {
      // Continue to next candidate
    }
  }

  if (!upstreamResponse || !upstreamResponse.body) {
    res.status(404);
    throw new Error('CV PDF document could not be retrieved from storage');
  }

  const isDownload = req.query.download === '1';
  const rawFileName = portfolio.cvFileName || 'Doctor_CV.pdf';
  let safeFileName = sanitizeFileName(rawFileName);
  if (!/\.pdf$/i.test(safeFileName)) {
    safeFileName = `${safeFileName}.pdf`;
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.setHeader(
    'Content-Disposition',
    `${isDownload ? 'attachment' : 'inline'}; filename="${safeFileName}"`
  );

  const { Readable } = require('stream');
  Readable.fromWeb(upstreamResponse.body).pipe(res);
}

/**
 * Public streaming endpoint: GET /api/portfolio/public/:slug/cv (and /:slug/cv, /cv.pdf)
 */
const streamPublicCv = asyncHandler(async (req, res) => {
  const rawSlug = req.params.slug || '';
  const cleanSlug = rawSlug.replace(/\.pdf$/i, '').trim().toLowerCase();
  const portfolio = await Portfolio.findOne({ slug: cleanSlug }).populate({
    path: 'dentist_id',
    select: 'status role subscription',
  });

  if (!portfolio) {
    res.status(404);
    throw new Error('Portfolio not found');
  }

  if (portfolio.isSuspended || portfolio.dentist_id?.status === 'suspended') {
    res.status(404);
    throw new Error('This portfolio is currently suspended');
  }

  const ownerId = portfolio.dentist_id?._id || portfolio.dentist_id;
  const isOwner = req.dentist && String(ownerId) === String(req.dentist._id);
  if (!portfolio.isPublished && !isOwner) {
    res.status(404);
    throw new Error('Portfolio is not published');
  }

  const ownerLimits = getPlanLimits(resolveEffectivePlan(portfolio.dentist_id));
  if (!ownerLimits.allowCvUpload && !isOwner) {
    return sendPlanError(res, {
      message: 'Public CV access requires an active Dentist Pro plan.',
      feature: 'allowCvUpload',
      requiredPlan: 'pro',
    });
  }

  const visibility = normalizeVisibility(portfolio.visibility, portfolio.showClinicInfo);
  if (visibility.cv === false && !isOwner) {
    res.status(404);
    throw new Error('CV document is not publicly visible');
  }

  if (!portfolio.cvUrl) {
    res.status(404);
    throw new Error('No CV document uploaded');
  }

  await streamCvPdf(req, res, portfolio);
});

/**
 * Authenticated owner preview endpoint: GET /api/portfolio/me/cv/preview
 */
const streamOwnerCv = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });

  if (!portfolio || !portfolio.cvUrl) {
    res.status(404);
    throw new Error('No CV document uploaded yet');
  }

  await streamCvPdf(req, res, portfolio);
});

/**
 * POST /api/portfolio/featured-video
 * Upload (or replace) a single featured clinical/intro video (MP4/MOV/WebM, max 100 MB raw, trimmed <= 120s).
 */
const uploadFeaturedVideo = asyncHandler(async (req, res) => {
  if (
    !assertFeature(
      req.dentist,
      res,
      'allowPortfolioVideo',
      'pro',
      'Featured video uploads require an active Dentist Pro plan.'
    )
  ) {
    return;
  }

  if (!req.file?.buffer) {
    res.status(400);
    throw new Error('Video file is required');
  }

  const parsedStart = parseOptionalTrimSeconds(req.body?.trimStart);
  const parsedEnd = parseOptionalTrimSeconds(req.body?.trimEnd);
  if (Number.isNaN(parsedStart) || Number.isNaN(parsedEnd)) {
    res.status(400);
    throw new Error('Invalid trim start or end time.');
  }
  if (parsedEnd !== null) {
    const preCheckStart = parsedStart ?? 0;
    if (parsedEnd <= preCheckStart) {
      res.status(400);
      throw new Error('Trim end time must be greater than start time.');
    }
    if (parsedEnd - preCheckStart > MAX_FEATURED_VIDEO_TOLERANCE_SEC) {
      res.status(400);
      throw new Error('Trimmed video duration must be 2 minutes (120 seconds) or less.');
    }
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  const uploadResult = await uploadVideoBufferToCloudinary(
    req.file.buffer,
    'dentstory/portfolio-videos',
    { trimStart: parsedStart, trimEnd: parsedEnd }
  );

  const rawDuration = Number(uploadResult?.duration) || 0;
  const effectiveStart = parsedStart !== null
    ? (rawDuration > 0 ? Math.min(parsedStart, rawDuration) : parsedStart)
    : 0;
  const effectiveEnd = parsedEnd !== null
    ? (rawDuration > 0 ? Math.min(parsedEnd, rawDuration) : parsedEnd)
    : rawDuration;
  const trimmedDuration = effectiveEnd > effectiveStart
    ? effectiveEnd - effectiveStart
    : rawDuration;

  if (
    (parsedEnd !== null && effectiveEnd <= effectiveStart) ||
    trimmedDuration > MAX_FEATURED_VIDEO_TOLERANCE_SEC
  ) {
    if (uploadResult?.public_id) {
      await safeDestroyAsset(uploadResult.public_id, { resource_type: 'video' });
    }
    res.status(400);
    throw new Error('Video duration must be 2 minutes (120 seconds) or less.');
  }

  const isTrimApplied =
    effectiveStart > 0 ||
    (parsedEnd !== null && (rawDuration === 0 || parsedEnd < rawDuration));

  const previousPublicId = portfolio.featuredVideo?.publicId || '';
  const previousPosterPublicId = portfolio.featuredVideo?.posterPublicId || '';
  const newPublicId = uploadResult?.public_id || '';
  const posterOffset = isTrimApplied
    ? Math.max(0, Math.round(effectiveStart + trimmedDuration / 2))
    : 'auto';
  const derivedPosterUrl =
    uploadResult?.eager?.[0]?.secure_url ||
    uploadResult?.eager?.[0]?.url ||
    buildDefaultVideoPosterUrl(newPublicId, posterOffset);

  const savedDuration = isTrimApplied
    ? Math.min(MAX_FEATURED_VIDEO_DURATION_SEC, Math.max(1, Math.round(trimmedDuration)))
    : Math.round(rawDuration * 10) / 10;

  const rawTitle = req.body?.title;
  const cleanTitle =
    typeof rawTitle === 'string'
      ? rawTitle.trim().slice(0, 120)
      : portfolio.featuredVideo?.title || '';

  const isVisible =
    req.body?.isVisible !== undefined
      ? req.body.isVisible === true || req.body.isVisible === 'true'
      : portfolio.featuredVideo?.isVisible !== false;

  portfolio.featuredVideo = {
    url: uploadResult?.secure_url || uploadResult?.url || '',
    publicId: newPublicId,
    posterUrl: derivedPosterUrl,
    posterPublicId: '',
    title: cleanTitle,
    duration: savedDuration,
    width: Number(uploadResult?.width) || 0,
    height: Number(uploadResult?.height) || 0,
    isVisible,
  };

  try {
    await portfolio.save();
  } catch (saveErr) {
    if (newPublicId) {
      await safeDestroyAsset(newPublicId, { resource_type: 'video' });
    }
    throw saveErr;
  }

  if (previousPublicId && previousPublicId !== newPublicId) {
    await safeDestroyAsset(previousPublicId, { resource_type: 'video' });
  }
  if (previousPosterPublicId) {
    await safeDestroyAsset(previousPosterPublicId, { resource_type: 'image' });
  }

  res.json({
    featuredVideo: normalizeFeaturedVideo(portfolio.featuredVideo),
  });
});

/**
 * PATCH /api/portfolio/featured-video
 * Update featured video title, visibility, or custom cover poster image.
 */
const updateFeaturedVideo = asyncHandler(async (req, res) => {
  if (
    !assertFeature(
      req.dentist,
      res,
      'allowPortfolioVideo',
      'pro',
      'Featured video management requires an active Dentist Pro plan.'
    )
  ) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    return;
  }

  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    res.status(404);
    throw new Error('No portfolio found. Create one first.');
  }

  if (!portfolio.featuredVideo?.url) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    res.status(400);
    throw new Error('No featured video uploaded yet.');
  }

  const currentVideo = normalizeFeaturedVideo(portfolio.featuredVideo);
  const previousPosterPublicId = currentVideo.posterPublicId || '';
  let nextPosterUrl = currentVideo.posterUrl;
  let nextPosterPublicId = currentVideo.posterPublicId;
  let shouldDestroyOldPoster = false;

  if (req.file?.path) {
    nextPosterUrl = req.file.path;
    nextPosterPublicId = req.file.filename || extractCloudinaryPublicId(req.file.path) || '';
    if (previousPosterPublicId && previousPosterPublicId !== nextPosterPublicId) {
      shouldDestroyOldPoster = true;
    }
  } else if (req.body?.resetPoster === true || req.body?.resetPoster === 'true') {
    nextPosterUrl = buildDefaultVideoPosterUrl(currentVideo.publicId);
    nextPosterPublicId = '';
    if (previousPosterPublicId) {
      shouldDestroyOldPoster = true;
    }
  } else if (typeof req.body?.posterUrl === 'string' && req.body.posterUrl.trim()) {
    nextPosterUrl = req.body.posterUrl.trim();
  }

  const nextTitle =
    req.body?.title !== undefined
      ? String(req.body.title || '').trim().slice(0, 120)
      : currentVideo.title;

  const nextIsVisible =
    req.body?.isVisible !== undefined
      ? req.body.isVisible === true || req.body.isVisible === 'true'
      : currentVideo.isVisible;

  portfolio.featuredVideo = {
    ...currentVideo,
    title: nextTitle,
    isVisible: nextIsVisible,
    posterUrl: nextPosterUrl,
    posterPublicId: nextPosterPublicId,
  };

  try {
    await portfolio.save();
  } catch (saveErr) {
    if (req.file) {
      await cleanupUploadedFiles([req.file]);
    }
    throw saveErr;
  }

  if (shouldDestroyOldPoster && previousPosterPublicId) {
    await safeDestroyAsset(previousPosterPublicId, { resource_type: 'image' });
  }

  res.json({
    featuredVideo: normalizeFeaturedVideo(portfolio.featuredVideo),
  });
});

/**
 * DELETE /api/portfolio/featured-video
 * Remove featured video (and custom cover poster) from portfolio and Cloudinary.
 */
const deleteFeaturedVideo = asyncHandler(async (req, res) => {
  const portfolio = await Portfolio.findOne({ dentist_id: req.dentist._id });
  if (!portfolio) {
    res.status(404);
    throw new Error('No portfolio found');
  }

  const previousPublicId = portfolio.featuredVideo?.publicId || '';
  const previousPosterPublicId = portfolio.featuredVideo?.posterPublicId || '';

  portfolio.featuredVideo = normalizeFeaturedVideo(null);
  await portfolio.save();

  if (previousPublicId) {
    await safeDestroyAsset(previousPublicId, { resource_type: 'video' });
  }
  if (previousPosterPublicId) {
    await safeDestroyAsset(previousPosterPublicId, { resource_type: 'image' });
  }

  res.json({
    message: 'Featured video removed successfully',
    featuredVideo: normalizeFeaturedVideo(null),
  });
});

module.exports = {
  getPublicPortfolio,
  getPublicCase,
  getMyPortfolio,
  createPortfolio,
  updatePortfolio,
  updateVisibility,
  updateShowcaseStyle,
  ALLOWED_SHOWCASE_STYLES,
  ALLOWED_CARD_STYLES,
  DEFAULT_SHOWCASE_STYLE,
  DEFAULT_VISIBILITY,
  normalizeVisibility,
  normalizeFeaturedVideo,
  uploadPortfolioCover,
  uploadPortfolioCv,
  deletePortfolioCv,
  uploadFeaturedVideo,
  updateFeaturedVideo,
  deleteFeaturedVideo,
  streamPublicCv,
  streamOwnerCv,
  streamCvPdf,
  togglePortfolio,
  publishCase,
  editCase,
  deleteCase,
  reorderCase,
  toggleFeaturedCase,
  moveCasePosition,
  getMediaLibrary,
  uploadCaseImages,
  sanitizeFileName,
};
