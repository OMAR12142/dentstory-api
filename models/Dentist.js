const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const dentistSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
    },
    password: {
      type: String,
      required: function () {
        return this.authProvider === 'local';
      },
      minlength: 6,
      select: false,
    },
    authProvider: {
      type: String,
      enum: ['local', 'google'],
      default: 'local',
    },
    phone: {
      type: String,
      default: '',
      trim: true,
    },
    specialty: {
      type: String,
      default: '',
      trim: true,
    },
    // ── Role-Based Access Control ────────────────
    role: {
      type: String,
      enum: ['dentist', 'admin'],
      default: 'dentist',
    },
    // ── Saved Insurance Providers ────────────────
    insuranceProviders: {
      type: [String],
      default: ['Private'],
    },
    // ── Profile Photo (Cloudinary) ──────────────
    profilePhoto: {
      url: { type: String, default: '' },
      publicId: { type: String, default: '' },
    },
    // ── Account Status (Kill Switch) ────────────
    status: {
      type: String,
      enum: ['active', 'suspended'],
      default: 'active',
    },
    // ── Onboarding ──────────────────────────────
    hasCompletedOnboarding: {
      type: Boolean,
      default: false,
    },
    // ── SaaS Subscription & Manual Activation ───
    subscription: {
      plan: {
        type: String,
        enum: ['starter', 'pro', 'elite'],
        default: 'starter',
      },
      status: {
        type: String,
        enum: ['active', 'pending_verification', 'past_due', 'canceled', 'expired'],
        default: 'active',
      },
      billingCycle: {
        type: String,
        enum: ['monthly', 'quarterly', 'semiannual', 'annual', 'lifetime'],
        default: 'monthly',
      },
      requestedPlan: {
        type: String,
        enum: ['pro', 'elite', null],
        default: null,
      },
      requestedCycle: {
        type: String,
        enum: ['monthly', 'quarterly', 'semiannual', 'annual', null],
        default: null,
      },
      requestedCurrency: {
        type: String,
        enum: ['EGP', 'SAR', 'USD'],
        default: 'EGP',
      },
      isLifetime: {
        type: Boolean,
        default: false,
      },
      isFoundingMember: {
        type: Boolean,
        default: false,
      },
      currentPeriodStart: {
        type: Date,
        default: null,
      },
      currentPeriodEnd: {
        type: Date,
        default: null,
      },
      provider: {
        type: String,
        enum: ['none', 'manual_instapay', 'manual_wallet', 'admin_grant'],
        default: 'none',
      },
      manualReference: {
        type: String,
        default: '',
        trim: true,
        maxlength: 120,
      },
      notes: {
        type: String,
        default: '',
        trim: true,
        maxlength: 500,
      },
      updatedByAdmin: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Dentist',
        default: null,
      },
    },
  },
  { timestamps: true }
);

// ── Hash password before saving ───────────────
dentistSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
  next();
});

// ── Compare plain-text against hashed password ─
dentistSchema.methods.matchPassword = async function (enteredPassword) {
  return bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('Dentist', dentistSchema);
