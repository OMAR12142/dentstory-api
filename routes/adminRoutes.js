const express = require('express');
const router = express.Router();
const { protect, isAdmin } = require('../middleware/authMiddleware');
const {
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
} = require('../controllers/adminController');
const {
  createAnnouncement,
  getAllAnnouncements,
  toggleAnnouncement,
  deleteAnnouncement,
} = require('../controllers/announcementController');

// ── Apply auth + admin guard to every route in this file ──
router.use(protect);
router.use(isAdmin);

// ── Admin endpoints ───────────────────────────────────────
// Announcements
router.get('/announcements', getAllAnnouncements);
router.post('/announcements', createAnnouncement);
router.patch('/announcements/:id/toggle', toggleAnnouncement);
router.delete('/announcements/:id', deleteAnnouncement);

// Stats & Users
router.get('/stats', getPlatformStats);

// GET /api/admin/revenue   → revenue dashboard data
router.get('/revenue', getRevenueStats);

// GET /api/admin/dentists  → all dentists (with search & counts)
router.get('/dentists', getAllDentists);

// GET /api/admin/dentists/:id → single dentist detail (drill-down)
router.get('/dentists/:id', getDentistProfile);

// PATCH /api/admin/dentists/:id → update dentist profile & portfolio slug
router.patch('/dentists/:id', updateDentistByAdmin);

// DELETE /api/admin/dentists/:id → permanently delete dentist + cascade data/media
router.delete('/dentists/:id', deleteDentistCascade);

// PATCH /api/admin/dentists/:id/status → toggle active/suspended
router.patch('/dentists/:id/status', toggleDentistStatus);

// POST /api/admin/dentists/:id/reset-password → force password reset
router.post('/dentists/:id/reset-password', resetDentistPassword);

// POST /api/admin/dentists/:id/impersonate → shadow access
router.post('/dentists/:id/impersonate', impersonateDentist);

// PATCH /api/admin/dentists/:id/portfolio-status → toggle portfolio suspension
router.patch('/dentists/:id/portfolio-status', togglePortfolioSuspension);

// PATCH /api/admin/dentists/:id/subscription → manual InstaPay/wallet/admin plan activation
router.patch('/dentists/:id/subscription', updateDentistSubscription);

// POST /api/admin/seed-founding-doctors → mark featured showcase doctors as lifetime founding members
router.post('/seed-founding-doctors', seedFoundingDoctors);

module.exports = router;
