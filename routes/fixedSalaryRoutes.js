const express = require('express');
const router = express.Router();
const {
  getFixedSalaries,
  createFixedSalary,
  updateFixedSalary,
  deleteFixedSalary,
} = require('../controllers/fixedSalaryController');

const { protect } = require('../middleware/authMiddleware');
const { requireFeature } = require('../middleware/planMiddleware');

router.use(protect); // All fixed salary routes require authentication
router.use(requireFeature('allowFinancialAnalytics', 'pro'));

router.route('/')
  .get(getFixedSalaries)
  .post(createFixedSalary);

router.route('/:id')
  .put(updateFixedSalary)
  .delete(deleteFixedSalary);

module.exports = router;
