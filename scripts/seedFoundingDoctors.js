/**
 * Standalone idempotent script to grant Founding Lifetime Elite/Pro access
 * to the 4 featured Showcase Doctors on the Landing Page.
 *
 * Usage: node scripts/seedFoundingDoctors.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Portfolio = require('../models/Portfolio');
const Dentist = require('../models/Dentist');
const { FOUNDING_SHOWCASE_SLUGS } = require('../config/plans');

async function seedFoundingDoctors() {
  await connectDB();

  const portfolios = await Portfolio.find({
    slug: { $in: FOUNDING_SHOWCASE_SLUGS },
  }).select('slug dentist_id');

  const now = new Date();
  const updatedSlugs = [];

  for (const portfolio of portfolios) {
    await Dentist.findByIdAndUpdate(portfolio.dentist_id, {
      $set: {
        'subscription.plan': 'elite',
        'subscription.status': 'active',
        'subscription.billingCycle': 'lifetime',
        'subscription.requestedPlan': null,
        'subscription.requestedCycle': null,
        'subscription.isLifetime': true,
        'subscription.isFoundingMember': true,
        'subscription.currentPeriodStart': now,
        'subscription.currentPeriodEnd': null,
        'subscription.provider': 'admin_grant',
        'subscription.notes': 'Founding Showcase Doctor — Lifetime Access',
      },
    });
    updatedSlugs.push(portfolio.slug);
  }

  console.log(`Seeded ${updatedSlugs.length} founding doctors:`, updatedSlugs);
  await mongoose.disconnect();
}

if (require.main === module) {
  seedFoundingDoctors().catch((err) => {
    console.error('Failed to seed founding doctors:', err);
    process.exit(1);
  });
}

module.exports = seedFoundingDoctors;
