const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { requireFeature } = require('../middleware/planMiddleware');
const { getDashboardStats, getMonthlyEarnings, getTreatmentDistribution, getEarningsHistory } = require('../controllers/analyticsController');

const router = express.Router();

router.use(protect);
router.get('/dashboard-stats', getDashboardStats);
router.get('/monthly-earnings', requireFeature('allowFinancialAnalytics', 'pro'), getMonthlyEarnings);
router.get('/treatments', requireFeature('allowCareerAnalytics', 'pro'), getTreatmentDistribution);
router.get('/earnings-history', requireFeature('allowFinancialAnalytics', 'pro'), getEarningsHistory);

module.exports = router;
