import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../../middleware/auth.js';
import { requireTenant } from '../../middleware/tenantScope.js';
import { checkModuleVisibility } from '../../middleware/moduleVisibility.js';
import { kconnectConfig } from './config.js';
import { ask, feedback, getSummary, insights, refresh, resetLearning, suggest } from './kconnect.controller.js';

const perUser = (limit) => rateLimit({
  windowMs: 60_000,
  limit,
  standardHeaders: true,
  legacyHeaders: false,
  // Authenticated routes: limit per account, not per IP (offices share one IP).
  keyGenerator: (req) => `kconnect:${req.user.id}`,
  skip: () => process.env.NODE_ENV === 'test',
  message: { error: "You're asking quickly! Please wait a few seconds and try again.", code: 'KCONNECT_RATE_LIMITED' },
});

const router = Router();

// Same guard chain as every tenant module. A company can hide K-Connect for a
// role from Role Hierarchy → sidebar visibility (module key `kconnect`).
router.use('/kconnect', requireAuth, requireTenant, checkModuleVisibility('kconnect'));

router.post('/kconnect/ask', perUser(kconnectConfig.askLimitPerMinute), ask);
router.get('/kconnect/summary', perUser(kconnectConfig.lookupLimitPerMinute), getSummary);
router.get('/kconnect/suggest', perUser(kconnectConfig.lookupLimitPerMinute), suggest);
router.post('/kconnect/feedback', perUser(kconnectConfig.lookupLimitPerMinute), feedback);
router.get('/kconnect/insights', perUser(30), insights);
router.post('/kconnect/refresh', perUser(kconnectConfig.lookupLimitPerMinute), refresh);
router.delete('/kconnect/learning', perUser(5), resetLearning);

export default router;
