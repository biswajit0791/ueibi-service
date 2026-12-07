import { Router } from 'express';
import {
  getProfileDossier,
  updateSelfProfile,
  updateHrHeaderProfile,
  hrApproveProfilePage,
  addNominee,
  deleteNominee,
  addEducation,
  updateEducation,
  deleteEducation,
  approveEducation,
  addCertification,
  updateCertification,
  deleteCertification,
  approveCertification,
  addWorkHistory,
  sendWorkHistoryVerificationLink,
  verifyOrUpdateWorkHistory,
  deleteWorkHistory,
  changeMyPassword,
  updateModuleAccess,
  addSkill,
  deleteSkill,
  requestRecommendation,
  submitRecommendation,
  addAppreciation,
  approveAppreciation,
  approveGoalOrProject,
  addEscalation,
} from '../controllers/profile.controller.js';
import {
  submitProfileChangeRequest,
  listProfileChangeRequests,
  approveProfileChangeRequest,
  rejectProfileChangeRequest,
  approveProfileSection,
  rejectProfileSection,
} from '../controllers/profileChangeRequest.controller.js';
import { requireAuth } from '../middleware/auth.js';
import { requireTenant } from '../middleware/tenantScope.js';
import { authorize } from '../middleware/rbac.js';

const router = Router();

// All routes require authentication and tenant isolation
router.use('/profile', requireAuth, requireTenant);

// Self-service password change
router.post('/profile/change-password', changeMyPassword);

// HR Profile Change-Request Approval Workflow (must register before /profile/:id)
router.get('/profile/change-requests', listProfileChangeRequests);
router.post('/profile/change-requests/:requestId/approve', authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), approveProfileChangeRequest);
router.post('/profile/change-requests/:requestId/reject', authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), rejectProfileChangeRequest);
router.post('/profile/:id/change-requests', submitProfileChangeRequest);
router.post('/profile/:id/sections/:sectionKey/approve', authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), approveProfileSection);
router.post('/profile/:id/sections/:sectionKey/reject', authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), rejectProfileSection);

// Full dossier read (supports /profile and /profile/:id)
router.get('/profile', getProfileDossier);
router.get('/profile/:id', getProfileDossier);

// Profile edits
router.patch('/profile/:id/self', updateSelfProfile);
router.patch('/profile/:id/hr-header', authorize('SUPER_ADMIN', 'ADMIN', 'HR'), updateHrHeaderProfile);
router.post('/profile/:id/hr-approve-page', authorize('SUPER_ADMIN', 'ADMIN', 'CMD', 'HR'), hrApproveProfilePage);

// Nominees
router.post('/profile/:id/nominees', addNominee);
router.delete('/profile/:id/nominees/:nomineeId', deleteNominee);

// Education & Certification
router.post('/profile/:id/educations', addEducation);
router.patch('/profile/:id/educations/:eduId', updateEducation);
router.delete('/profile/:id/educations/:eduId', deleteEducation);
router.patch('/profile/:id/educations/:eduId/approve', authorize('SUPER_ADMIN', 'ADMIN', 'HR'), approveEducation);

router.post('/profile/:id/certifications', addCertification);
router.patch('/profile/:id/certifications/:certId', updateCertification);
router.delete('/profile/:id/certifications/:certId', deleteCertification);
router.patch('/profile/:id/certifications/:certId/approve', authorize('SUPER_ADMIN', 'ADMIN', 'HR'), approveCertification);

// Employment history & Ex-HR verification / document upload
router.post('/profile/:id/work-history', addWorkHistory);
router.post('/profile/:id/work-history/:whId/send-link', sendWorkHistoryVerificationLink);
router.patch('/profile/:id/work-history/:whId', verifyOrUpdateWorkHistory);
router.delete('/profile/:id/work-history/:whId', deleteWorkHistory);

// Access & module permissions (enforces no self-escalation & Super Admin reserved controls)
router.patch('/profile/:id/module-access', updateModuleAccess);

// Company Progress actions
router.post('/profile/:id/skills', addSkill);
router.delete('/profile/:id/skills/:skillId', deleteSkill);
router.post('/profile/:id/request-recommendation', requestRecommendation);
router.post('/profile/:id/submit-recommendation', submitRecommendation);
router.post('/profile/:id/appreciations', addAppreciation);
router.patch('/profile/:id/appreciations/:appId/approve', approveAppreciation);
router.post('/profile/:id/escalations', addEscalation);
router.patch('/profile/:id/projects/:projId/approve', approveGoalOrProject);

export default router;
