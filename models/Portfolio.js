const mongoose = require('mongoose');

/**
 * Portfolio — Public‑facing dentist showcase page.
 *
 * Each dentist has at most one portfolio (1:1 via unique dentist_id).
 * The slug is auto‑generated from the dentist's name and must be globally unique.
 * Published cases reference existing Sessions but expose NO patient PII publicly.
 */

const publishedCaseSchema = new mongoose.Schema(
  {
    session_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Session',
      required: true,
    },
    title: {
      type: String,
      required: [true, 'Case title is required'],
      trim: true,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    category: {
      type: String,
      trim: true,
      default: '',
    },
    treatmentType: {
      type: [String],
      default: ['General'],
    },
    // Which media_urls from the session to display (indexes or full URLs)
    selectedImages: {
      type: [String],
      default: [],
    },
    coverImage: {
      type: String,
      default: '',
    },
    beforeImage: {
      type: String,
      default: null,
    },
    afterImage: {
      type: String,
      default: null,
    },
    publishedAt: {
      type: Date,
      default: Date.now,
    },
    isFeatured: {
      type: Boolean,
      default: false,
    },
    order: {
      type: Number,
      default: 0,
    },
    cardStyle: {
      type: String,
      enum: ['inherit', 'classic', 'surgical-filmstrip', 'radiograph-split', 'clinical-signature'],
      default: 'inherit',
    },
    stepLabels: {
      type: [String],
      default: [],
    },
  },
  { _id: true }
);

const portfolioSchema = new mongoose.Schema(
  {
    dentist_id: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Dentist',
      required: true,
      unique: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },

    // ── Profile Section ──────────────────────────
    coverPhoto: {
      type: String,
      default: null,
    },
    coverTheme: {
      type: String,
      default: 'clinical-blue',
    },
    hideBranding: {
      type: Boolean,
      default: false,
    },
    showcaseStyle: {
      type: String,
      enum: ['classic', 'surgical-filmstrip', 'radiograph-split', 'clinical-signature'],
      default: 'classic',
    },
    fontStyle: {
      type: String,
      enum: ['modern', 'editorial', 'classic'],
      default: 'modern',
    },
    cvUrl: {
      type: String,
      default: '',
    },
    cvPublicId: {
      type: String,
      default: '',
    },
    cvFileName: {
      type: String,
      default: '',
    },
    featuredVideo: {
      url: { type: String, trim: true, default: '' },
      publicId: { type: String, trim: true, default: '' },
      posterUrl: { type: String, trim: true, default: '' },
      posterPublicId: { type: String, trim: true, default: '' },
      title: { type: String, trim: true, maxlength: 120, default: '' },
      duration: { type: Number, default: 0 },
      width: { type: Number, default: 0 },
      height: { type: Number, default: 0 },
      isVisible: { type: Boolean, default: true },
    },
    bio: {
      type: String,
      trim: true,
      default: '',
    },
    yearsOfExperience: {
      type: Number,
      default: 0,
      min: 0,
    },
    services: {
      type: [String],
      default: [],
    },

    // ── Contact Section ──────────────────────────
    contactEmail: {
      type: String,
      trim: true,
      default: '',
    },
    contactPhone: {
      type: String,
      trim: true,
      default: '',
    },
    clinicName: {
      type: String,
      trim: true,
      default: '',
    },
    clinicAddress: {
      type: String,
      trim: true,
      default: '',
    },
    showClinicInfo: {
      type: Boolean,
      default: true,
    },

    // ── Granular Field Visibility Controls ────────
    visibility: {
      clinicInfo: {
        type: Boolean,
        default: true,
      },
      yearsOfExperience: {
        type: Boolean,
        default: true,
      },
      casesCount: {
        type: Boolean,
        default: true,
      },
      bio: {
        type: Boolean,
        default: true,
      },
      specialties: {
        type: Boolean,
        default: true,
      },
      cv: {
        type: Boolean,
        default: true,
      },
      whatsapp: {
        type: Boolean,
        default: true,
      },
      phone: {
        type: Boolean,
        default: true,
      },
      email: {
        type: Boolean,
        default: true,
      },
      locationCard: {
        type: Boolean,
        default: true,
      },
      socialLinks: {
        type: Boolean,
        default: true,
      },
    },

    // ── Published Cases ──────────────────────────
    publishedCases: [publishedCaseSchema],

    // ── Master toggle ────────────────────────────
    isPublished: {
      type: Boolean,
      default: false,
    },
    // ── Admin toggle ──────────────────────────────
    isSuspended: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Portfolio', portfolioSchema);
