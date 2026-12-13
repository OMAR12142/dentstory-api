const multer = require('multer');
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const cloudinary = require('../config/cloudinary');
const { ALLOWED_IMAGE_MIMES } = require('../utils/cloudinaryMedia');

const imageFileFilter = (_req, file, cb) => {
  if (ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
    cb(null, true);
  } else {
    const err = new Error('Only JPG, PNG, and WebP images are allowed');
    err.statusCode = 400;
    cb(err, false);
  }
};

const storage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'antigravity/sessions',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1200, crop: 'limit', quality: 'auto' }],
  },
});

const upload = multer({
  storage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB per file
});

/**
 * Accept up to 5 images on the "images" field.
 * Uploaded files are available at `req.files`.
 */
const uploadImages = upload.array('images', 5);

const MAX_PORTFOLIO_CASE_IMAGES = 8;

const portfolioStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req) => ({
    folder: `antigravity/portfolio/${req.dentist._id}`,
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1200, crop: 'limit', quality: 'auto' }],
  }),
});

const portfolioUpload = multer({
  storage: portfolioStorage,
  fileFilter: imageFileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB per file
    files: MAX_PORTFOLIO_CASE_IMAGES,
  },
});

/**
 * Accept up to 8 images on the "images" field for direct portfolio uploads.
 * Must be placed AFTER `protect` middleware so `req.dentist._id` is populated.
 */
const uploadPortfolioImages = portfolioUpload.array('images', MAX_PORTFOLIO_CASE_IMAGES);

// ── Portfolio Cover Photo Upload (Single Banner) ─
const portfolioCoverStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req) => ({
    folder: `antigravity/portfolio/${req.dentist._id}`,
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1600, crop: 'limit', quality: 'auto' }],
  }),
});

const portfolioCoverUpload = multer({
  storage: portfolioCoverStorage,
  fileFilter: imageFileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
});

const uploadPortfolioCover = portfolioCoverUpload.single('cover');

// ── Avatar Upload (Profile Photo) ──────────────
const avatarStorage = new CloudinaryStorage({
  cloudinary,
  params: {
    folder: 'dentstory/avatars',
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 400, height: 400, crop: 'fill', gravity: 'face', quality: 'auto' }],
  },
});

const avatarUpload = multer({
  storage: avatarStorage,
  fileFilter: imageFileFilter,
  limits: { fileSize: 2 * 1024 * 1024 }, // 2 MB
});

const uploadAvatar = avatarUpload.single('avatar');

// ── Portfolio CV (PDF) Upload ─────────────────
const pdfFileFilter = (_req, file, cb) => {
  if (file.mimetype === 'application/pdf') {
    cb(null, true);
  } else {
    const err = new Error('Only PDF files are allowed for CV upload');
    err.statusCode = 400;
    cb(err, false);
  }
};

const portfolioCvStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req) => ({
    folder: `dentstory/portfolios/cv/${req.dentist._id}`,
    resource_type: 'raw',
  }),
});

const portfolioCvUpload = multer({
  storage: portfolioCvStorage,
  fileFilter: pdfFileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5 MB
    files: 1,
  },
});

const uploadPortfolioCv = portfolioCvUpload.single('cv');

// ── Portfolio Featured Video Upload (Single, up to 100 MB raw for browser trimming) ─
const ALLOWED_VIDEO_MIMES = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
const MAX_PORTFOLIO_VIDEO_BYTES = 100 * 1024 * 1024;

const videoFileFilter = (_req, file, cb) => {
  if (ALLOWED_VIDEO_MIMES.has(file.mimetype)) {
    cb(null, true);
  } else {
    const err = new Error('Only MP4, MOV, and WebM videos are allowed');
    err.statusCode = 400;
    cb(err, false);
  }
};

const uploadPortfolioVideo = multer({
  storage: multer.memoryStorage(),
  fileFilter: videoFileFilter,
  limits: {
    fileSize: MAX_PORTFOLIO_VIDEO_BYTES,
    files: 1,
  },
}).single('video');

const videoPosterStorage = new CloudinaryStorage({
  cloudinary,
  params: async (req) => ({
    folder: `dentstory/portfolio-videos/${req.dentist._id}/posters`,
    allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
    transformation: [{ width: 1280, crop: 'limit', quality: 'auto' }],
  }),
});

const uploadVideoPoster = multer({
  storage: videoPosterStorage,
  fileFilter: imageFileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1,
  },
}).single('poster');

module.exports = {
  uploadImages,
  uploadPortfolioImages,
  uploadPortfolioCover,
  uploadPortfolioCv,
  uploadPortfolioVideo,
  uploadVideoPoster,
  uploadAvatar,
  imageFileFilter,
  pdfFileFilter,
  videoFileFilter,
  MAX_PORTFOLIO_CASE_IMAGES,
  MAX_PORTFOLIO_VIDEO_BYTES,
};

