const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const {
  getPlanCatalog,
  getMySubscription,
  requestManualActivation,
  cancelActivationRequest,
} = require('../controllers/subscriptionController');

const router = express.Router();

router.get('/plans', getPlanCatalog);
router.get('/me', protect, getMySubscription);
router.post('/request', protect, requestManualActivation);
router.post('/cancel-request', protect, cancelActivationRequest);

module.exports = router;
