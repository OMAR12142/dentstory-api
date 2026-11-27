const mongoose = require('mongoose');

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

module.exports = {
  publishedCaseSchema,
  PortfolioCase: mongoose.models.PortfolioCase || mongoose.model('PortfolioCase', publishedCaseSchema),
};
