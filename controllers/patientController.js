const mongoose = require('mongoose');
const asyncHandler = require('express-async-handler');
const Patient = require('../models/Patient');
const Clinic = require('../models/Clinic');
const Session = require('../models/Session');
const Appointment = require('../models/Appointment');
const { analyticsCache } = require('../utils/cache');
const { resolveEffectivePlan, getPlanLimits } = require('../config/plans');
const { checkResourceQuota, assertFeature, sendPlanError } = require('../middleware/planMiddleware');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseDateBoundary(dateStr, isEndOfDay = false) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim());
  if (match) {
    const [, y, m, d] = match;
    const year = Number(y);
    const month = Number(m) - 1;
    const day = Number(d);
    return isEndOfDay
      ? new Date(year, month, day, 23, 59, 59, 999)
      : new Date(year, month, day, 0, 0, 0, 0);
  }
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return null;
  if (isEndOfDay) parsed.setHours(23, 59, 59, 999);
  else parsed.setHours(0, 0, 0, 0);
  return parsed;
}

// ── Create Patient ────────────────────────────
// POST /api/patients
const createPatient = asyncHandler(async (req, res) => {
  const { clinic_id, commission_percentage, ...rest } = req.body;

  if (!rest.name || !rest.name.trim()) {
    res.status(400);
    throw new Error('Patient name is required');
  }

  if (!clinic_id) {
    res.status(400);
    throw new Error('Clinic is required when creating a patient');
  }

  // Verify clinic belongs to this dentist
  const clinic = await Clinic.findOne({ _id: clinic_id, dentist_id: req.dentist._id });
  if (!clinic) {
    res.status(403);
    throw new Error('Clinic not found or access denied');
  }

  const quota = await checkResourceQuota(req.dentist, res, 'patients');
  if (!quota.allowed) return;

  const hasCustomCommission =
    commission_percentage !== undefined &&
    commission_percentage !== '' &&
    commission_percentage !== null &&
    parseFloat(commission_percentage) !== clinic.default_commission_percentage;

  if (hasCustomCommission && !quota.limits.allowPatientCommissionOverride) {
    return sendPlanError(res, {
      code: 'PLAN_UPGRADE_REQUIRED',
      feature: 'allowPatientCommissionOverride',
      requiredPlan: 'pro',
      message: 'Custom per-patient commission overrides require Dentist Pro or higher.',
    });
  }

  // Use body value if provided (dentist override), otherwise copy from clinic default
  const resolvedCommission =
    commission_percentage !== undefined && commission_percentage !== ''
      ? parseFloat(commission_percentage)
      : clinic.default_commission_percentage;

  const patient = await Patient.create({
    ...rest,
    dentist_id: req.dentist._id,
    clinic_id: clinic._id,
    commission_percentage: resolvedCommission,
  });

  // Clear analytics cache since patients count might have changed
  analyticsCache.clear();

  res.status(201).json(patient);
});


// ── Get All Patients (paginated) ──────────────
// GET /api/patients?page=1&limit=10&search=&status=&clinic_id=&sortBy=
const getPatients = asyncHandler(async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
  const skip = (page - 1) * limit;

  const { search, status, clinic_id, sortBy, dateFrom, dateTo } = req.query;

  // ── Build Filter ──────────────────────────────
  const filter = { dentist_id: req.dentist._id, isDeleted: { $ne: true } };

  if (clinic_id) {
    filter.clinic_id = clinic_id;
  }

  if (status && status !== 'All Patients') {
    filter.status = status;
  }

  if (dateFrom || dateTo) {
    const createdAtFilter = {};
    if (dateFrom && dateTo) {
      const from = parseDateBoundary(dateFrom, false);
      const to = parseDateBoundary(dateTo, true);
      if (from) createdAtFilter.$gte = from;
      if (to) createdAtFilter.$lte = to;
    } else if (dateFrom) {
      const from = parseDateBoundary(dateFrom, false);
      const to = parseDateBoundary(dateFrom, true);
      if (from) createdAtFilter.$gte = from;
      if (to) createdAtFilter.$lte = to;
    } else if (dateTo) {
      const to = parseDateBoundary(dateTo, true);
      if (to) createdAtFilter.$lte = to;
    }
    if (Object.keys(createdAtFilter).length > 0) {
      filter.createdAt = createdAtFilter;
    }
  }

  if (search && String(search).trim()) {
    const searchRegex = new RegExp(escapeRegex(String(search).trim()), 'i');
    filter.$or = [
      { name: searchRegex },
      { phone: searchRegex },
      { phone2: searchRegex },
      { address: searchRegex },
      { job: searchRegex },
      { insuranceCompany: searchRegex },
      { medical_history: { $elemMatch: { $regex: searchRegex } } }
    ];
  }

  // ── Build Sort ──────────────────────────────
  let sort = { createdAt: -1 }; // Default
  if (sortBy === 'name') sort = { name: 1 };
  else if (sortBy === 'age_low') sort = { age: 1, dateOfBirth: -1 };
  else if (sortBy === 'age_high') sort = { age: -1, dateOfBirth: 1 };

  const [patients, total] = await Promise.all([
    Patient.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate('clinic_id', 'name default_commission_percentage')
      .lean(),
    Patient.countDocuments(filter),
  ]);

  const summaryByPatient = new Map();
  if (patients.length > 0) {
    const patientIds = patients.map((p) => p._id);
    const sessionStats = await Session.aggregate([
      {
        $match: {
          dentist_id: req.dentist._id,
          patient_id: { $in: patientIds },
          isDeleted: { $ne: true },
        },
      },
      {
        $group: {
          _id: '$patient_id',
          sessionsCount: { $sum: 1 },
          totalCost: { $sum: '$total_cost' },
          totalPaid: { $sum: '$amount_paid' },
        },
      },
    ]);
    for (const stat of sessionStats) {
      const totalCost = stat.totalCost || 0;
      const totalPaid = stat.totalPaid || 0;
      summaryByPatient.set(stat._id.toString(), {
        sessionsCount: stat.sessionsCount || 0,
        totalCost,
        totalPaid,
        remainingBalance: Math.max(0, totalCost - totalPaid),
      });
    }
  }

  const enrichedPatients = patients.map((p) => {
    const summary = summaryByPatient.get(p._id.toString()) || {
      sessionsCount: 0,
      totalCost: 0,
      totalPaid: 0,
      remainingBalance: 0,
    };
    return { ...p, ...summary };
  });

  res.json({
    patients: enrichedPatients,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    totalPatients: total,
  });
});

// ── Get Patient by ID ─────────────────────────
// GET /api/patients/:id
const getPatientById = asyncHandler(async (req, res) => {
  const patient = await Patient.findOne({
    _id: req.params.id,
    dentist_id: req.dentist._id,
    isDeleted: { $ne: true },
  }).populate('clinic_id', 'name default_commission_percentage');

  if (!patient) {
    res.status(404);
    throw new Error('Patient not found or access denied');
  }

  res.json(patient);
});

// ── Update Patient ────────────────────────────
// PUT /api/patients/:id
const updatePatient = asyncHandler(async (req, res) => {
  const { clinic_id, commission_percentage, ...rest } = req.body;

  const effectivePlan = resolveEffectivePlan(req.dentist);
  const limits = getPlanLimits(effectivePlan);
  const updatePayload = { ...rest };

  if (clinic_id !== undefined) {
    if (clinic_id === null || clinic_id === '') {
      // Allow clearing the clinic
      updatePayload.clinic_id = null;
      updatePayload.commission_percentage = null;
    } else {
      // Verify clinic belongs to this dentist
      const clinic = await Clinic.findOne({ _id: clinic_id, dentist_id: req.dentist._id });
      if (!clinic) {
        res.status(403);
        throw new Error('Clinic not found or access denied');
      }
      const hasCustomCommission =
        commission_percentage !== undefined &&
        commission_percentage !== '' &&
        commission_percentage !== null &&
        parseFloat(commission_percentage) !== clinic.default_commission_percentage;
      if (hasCustomCommission && !limits.allowPatientCommissionOverride) {
        return sendPlanError(res, {
          code: 'PLAN_UPGRADE_REQUIRED',
          feature: 'allowPatientCommissionOverride',
          requiredPlan: 'pro',
          message: 'Custom per-patient commission overrides require Dentist Pro or higher.',
        });
      }
      updatePayload.clinic_id = clinic._id;
      // Use the body value if provided, otherwise copy from clinic default
      updatePayload.commission_percentage =
        commission_percentage !== undefined && commission_percentage !== ''
          ? parseFloat(commission_percentage)
          : clinic.default_commission_percentage;
    }
  } else if (commission_percentage !== undefined && commission_percentage !== '') {
    if (!limits.allowPatientCommissionOverride) {
      const existingPatient = await Patient.findOne({
        _id: req.params.id,
        dentist_id: req.dentist._id,
      }).populate('clinic_id', 'default_commission_percentage');
      const clinicDefault = existingPatient?.clinic_id?.default_commission_percentage;
      if (clinicDefault === undefined || parseFloat(commission_percentage) !== clinicDefault) {
        return sendPlanError(res, {
          code: 'PLAN_UPGRADE_REQUIRED',
          feature: 'allowPatientCommissionOverride',
          requiredPlan: 'pro',
          message: 'Custom per-patient commission overrides require Dentist Pro or higher.',
        });
      }
    }
    // Allow updating commission independently (without changing clinic)
    updatePayload.commission_percentage = parseFloat(commission_percentage);
  }

  // ── Special handling for treatment_plan & notes arrays ──
  // Mongoose subdocument arrays with auto _id need explicit $set to properly replace/shrink
  let treatmentPlanOverride = null;
  let notesOverride = null;

  if (updatePayload.treatment_plan !== undefined) {
    treatmentPlanOverride = updatePayload.treatment_plan;
    delete updatePayload.treatment_plan;
  }
  if (updatePayload.notes !== undefined) {
    notesOverride = updatePayload.notes;
    delete updatePayload.notes;
  }

  // Build the final update operation
  const updateOp = { ...updatePayload };
  if (treatmentPlanOverride !== null) {
    updateOp.treatment_plan = treatmentPlanOverride;
  }
  if (notesOverride !== null) {
    updateOp.notes = notesOverride;
  }

  const patient = await Patient.findOneAndUpdate(
    { _id: req.params.id, dentist_id: req.dentist._id },
    { $set: updateOp },
    { new: true, runValidators: true }
  ).populate('clinic_id', 'name default_commission_percentage');

  if (!patient) {
    res.status(404);
    throw new Error('Patient not found or access denied');
  }

  // Clear analytics cache
  analyticsCache.clear();

  res.json(patient);
});

// ── Delete Patient ────────────────────────────
// DELETE /api/patients/:id
const deletePatient = asyncHandler(async (req, res) => {
  const patient = await Patient.findOneAndUpdate(
    {
      _id: req.params.id,
      dentist_id: req.dentist._id,
      isDeleted: { $ne: true },
    },
    {
      $set: { isDeleted: true, deletedAt: new Date() },
    },
    { new: true }
  );

  if (!patient) {
    res.status(404);
    throw new Error('Patient not found or access denied');
  }

  // Cancel future appointments for this patient
  const todayDateStr = new Date().toISOString().split('T')[0];
  await Appointment.updateMany(
    {
      patient_id: patient._id,
      dentist_id: req.dentist._id,
      date: { $gte: new Date(todayDateStr) },
      status: { $nin: ['completed', 'cancelled'] },
    },
    {
      $set: {
        status: 'cancelled',
        notes: 'Patient profile was deleted',
      },
    }
  );

  // Clear analytics cache
  analyticsCache.clear();

  res.json({ message: 'Patient removed and future appointments cancelled successfully' });
});

// ── Bulk Import Patients ──────────────────────
// POST /api/patients/bulk
const bulkImportPatients = asyncHandler(async (req, res) => {
  if (!assertFeature(req.dentist, res, 'allowBulkImport', 'pro', 'Bulk Excel patient import requires Dentist Pro or higher.')) {
    return;
  }

  const patientsData = Array.isArray(req.body) ? req.body : req.body?.patients;
  const defaultClinicId = (!Array.isArray(req.body) ? req.body?.defaultClinicId : null) || req.query?.defaultClinicId || null;

  if (!Array.isArray(patientsData) || patientsData.length === 0) {
    res.status(400);
    throw new Error('No patients provided for import');
  }

  const limits = getPlanLimits(resolveEffectivePlan(req.dentist));
  if (limits.maxBulkImportRows !== null && patientsData.length > limits.maxBulkImportRows) {
    return sendPlanError(res, {
      code: 'PLAN_LIMIT_REACHED',
      feature: 'maxBulkImportRows',
      requiredPlan: 'elite',
      current: patientsData.length,
      limit: limits.maxBulkImportRows,
      message: `Your plan allows importing up to ${limits.maxBulkImportRows} patients per batch. Upgrade to Elite for unlimited bulk imports.`,
    });
  }

  let validatedDefaultClinic = null;
  if (defaultClinicId) {
    if (!mongoose.Types.ObjectId.isValid(defaultClinicId)) {
      res.status(400);
      throw new Error('Invalid default clinic ID provided');
    }
    validatedDefaultClinic = await Clinic.findOne({ _id: defaultClinicId, dentist_id: req.dentist._id });
    if (!validatedDefaultClinic) {
      res.status(403);
      throw new Error('Default clinic not found or access denied');
    }
  }

  const patientsToInsert = patientsData.map((patient) => {
    const nextPatient = {
      ...patient,
      dentist_id: req.dentist._id,
    };
    if (!nextPatient.clinic_id && validatedDefaultClinic) {
      nextPatient.clinic_id = validatedDefaultClinic._id;
      if (nextPatient.commission_percentage === undefined || nextPatient.commission_percentage === null) {
        nextPatient.commission_percentage = validatedDefaultClinic.default_commission_percentage;
      }
    }
    return nextPatient;
  });

  try {
    const insertedPatients = await Patient.insertMany(patientsToInsert, { ordered: false });
    analyticsCache.clear();
    
    res.status(201).json({
      message: `Successfully imported ${insertedPatients.length} patients`,
      count: insertedPatients.length,
    });
  } catch (error) {
    // If unordered insert partially fails, error.insertedDocs has the successes
    const insertedCount = error.insertedDocs ? error.insertedDocs.length : 0;
    if (insertedCount > 0) {
      analyticsCache.clear();
      res.status(201).json({
        message: `Partially imported ${insertedCount} patients. Some failed.`,
        count: insertedCount,
        errors: error.writeErrors,
      });
    } else {
      res.status(400);
      throw new Error(`Failed to import patients: ${error.message}`);
    }
  }
});

module.exports = {
  createPatient,
  getPatients,
  getPatientById,
  updatePatient,
  deletePatient,
  bulkImportPatients,
};
