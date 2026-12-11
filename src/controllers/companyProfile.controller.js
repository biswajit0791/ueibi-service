/**
 * @file companyProfile.controller.js
 * @description REST handlers for viewing and updating the tenant Company Profile.
 */
import { getCompanyProfile, updateCompanyProfile } from '../services/companyProfile.service.js';
import { updateCompanyProfileSchema } from '../validations/companyProfile.schema.js';

export async function getProfile(req, res, next) {
  try {
    const profile = await getCompanyProfile(req.tenantId, req.user?.role);
    return res.json({ profile });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}

export async function patchProfile(req, res, next) {
  try {
    const parsed = updateCompanyProfileSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Validation failed',
        details: parsed.error.issues,
      });
    }

    const profile = await updateCompanyProfile(req.tenantId, parsed.data, req.user);
    return res.json({
      message: 'Company profile updated successfully.',
      profile,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    return next(err);
  }
}
