import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'node:path';
import fs from 'node:fs';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { getPlatformBranding } from './services/platformBranding.service.js';

// Warm platform branding cache on startup (non-blocking)
getPlatformBranding().catch(() => {});
import healthRoutes from './routes/health.routes.js';
import registrationRoutes from './routes/registration.routes.js';
import financeRoutes from './routes/finance.routes.js';
import hrRoutes from './routes/hr.routes.js';
import adminRoutes from './routes/admin.routes.js';
import devRoutes from './routes/dev.routes.js';
import authRoutes from './routes/auth.routes.js';
import employeeRoutes from './routes/employee.routes.js';
import profileRoutes from './routes/profile.routes.js';
import goalRoutes from './routes/goal.routes.js';
import taskRoutes from './routes/task.routes.js';
import leaveRoutes from './routes/leave.routes.js';
import appraisalRoutes from './routes/appraisal.routes.js';
import exReviewRoutes from './routes/exReview.routes.js';
import reportsRoutes from './routes/reports.routes.js';
import uploadRoutes from './routes/upload.routes.js';
import activityRoutes from './routes/activity.routes.js';
import policyRoutes from './routes/policy.routes.js';
import hubRoutes from './routes/hub.routes.js';
import galleryRoutes from './routes/gallery.routes.js';
import departmentRoutes from './routes/department.routes.js';
import bloodGroupRoutes from './routes/bloodGroup.routes.js';
import goalOptionRoutes from './routes/goalOption.routes.js';
import subLoginRoutes from './routes/subLogin.routes.js';
import mediaRoutes from './routes/media.routes.js';
import messageRoutes from './routes/message.routes.js';
import cxoRoutes from './routes/cxo.routes.js';
import teamRoutes from './routes/team.routes.js';
import disputeRoutes from './routes/dispute.routes.js';
import platformRoutes from './routes/platform.routes.js';
import organizationStructureRoutes from './routes/organizationStructure.routes.js';
import designationRoutes from './routes/designation.routes.js';
import registrationConfigRoutes from './routes/registrationConfig.routes.js';
import billingRoutes from './routes/billing.routes.js';
import webhookRoutes from './routes/webhook.routes.js';
import legalRoutes from './routes/legal.routes.js';
import dashboardSummaryRoutes from './routes/dashboardSummary.routes.js';
import exitRoutes from './routes/exit.routes.js';
import onboardingRoutes from './routes/onboarding.routes.js';
import companySettingsRoutes from './routes/companySettings.routes.js';
import documentTemplateRoutes from './routes/documentTemplate.routes.js';
import roleHierarchyRoutes from './routes/roleHierarchy.routes.js';
import followerRoutes from './routes/follower.routes.js';
import masterDataRoutes from './routes/masterData.routes.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';

import { swaggerUiServe, swaggerUiSetup, swaggerSpec } from './config/swagger.js';

const app = express();

app.set('trust proxy', true);

app.use(helmet({
  crossOriginResourcePolicy: { policy: "cross-origin" }
}));
const defaultOrigins = [
  'http://localhost:5173',
  'http://localhost:5174',
  'https://ueibi.defigo.in',
  'https://ekaryam.io',
  'https://www.ekaryam.io',
];
const allowedOrigins = Array.from(new Set([
  ...defaultOrigins,
  env.corsOrigin,
  env.frontendOrigin,
].filter(Boolean)));

const isAllowedOrigin = (origin) => {
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  if (/^https?:\/\/([a-z0-9-]+\.)*defigo\.in(:\d+)?$/i.test(origin)) return true;
  if (/^https?:\/\/([a-z0-9-]+\.)*ekaryam\.io(:\d+)?$/i.test(origin)) return true;
  return false;
};

app.use(cors({
  origin: (origin, callback) => {
    callback(null, isAllowedOrigin(origin));
  },
  credentials: true,
}));
app.use(express.json());
app.use(morgan(env.nodeEnv === 'development' ? 'dev' : 'combined'));

// Ensure persistent uploads and corporate-gallery directories exist
const uploadsDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}
const corporateGalleryDir = path.join(uploadsDir, 'corporate-gallery');
if (!fs.existsSync(corporateGalleryDir)) {
  fs.mkdirSync(corporateGalleryDir, { recursive: true });
}

const serveUploads = async (req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }

  // Enforce tenant isolation & authentication on tenant-scoped private document paths (/tenants/:tenantId/...)
  const tenantMatch = String(req.path || '').match(/^\/?tenants\/([^/]+)\//);
  if (tenantMatch) {
    const pathTenantId = tenantMatch[1];
    try {
      const { verifyToken } = await import('./lib/jwt.js');
      const { parseCookies } = await import('./lib/cookies.js');
      let token = null;
      const authHeader = req.headers.authorization;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.slice(7);
      } else if (req.headers.cookie) {
        const cookies = parseCookies(req.headers.cookie);
        token = cookies['ueibi_session'] || null;
      }
      const decoded = token ? verifyToken(token) : null;
      if (!decoded || !decoded.userId) {
        return res.status(401).json({ error: 'Authentication required to access private employee documents' });
      }
      if (decoded.tenantId !== pathTenantId && decoded.role !== 'PLATFORM_OWNER') {
        return res.status(403).json({ error: 'Access denied: cross-tenant document access is forbidden' });
      }
      const currentUser = await prisma.tenantUser.findUnique({
        where: { id: decoded.userId },
        select: { isDeleted: true, isBlocked: true, status: true, tenantId: true, tenant: { select: { status: true } } },
      });
      if (!currentUser || currentUser.isDeleted || currentUser.isBlocked || currentUser.status === 'EXITED' || currentUser.tenantId !== decoded.tenantId || currentUser.tenant?.status !== 'ACTIVE') {
        return res.status(403).json({ error: 'Current account is not authorized to access this document' });
      }
      if (decoded.sessionId) {
        const session = await prisma.userSession.findUnique({ where: { id: decoded.sessionId }, select: { status: true, expiresAt: true } });
        if (!session || ['TERMINATED', 'LOGGED_OUT', 'EXPIRED'].includes(session.status) || new Date(session.expiresAt).getTime() < Date.now()) {
          return res.status(401).json({ error: 'Session expired or revoked' });
        }
      }
    } catch {
      return res.status(401).json({ error: 'Invalid authentication token' });
    }
  }

  if (req.query.download === '1' || req.query.download === 'true') {
    const rawName = req.query.filename || path.basename(req.path);
    const safeName = String(rawName).replace(/["\r\n]/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeName)}"`);
  }
  next();
};

// Serve uploads static directory with cross-origin access on /uploads and /api/uploads
app.use('/uploads', serveUploads, express.static(uploadsDir));
app.use('/api/uploads', serveUploads, express.static(uploadsDir));

// Root
app.get('/', (req, res) => res.json({ message: 'UEIBI server running on port 4000' }));

// Swagger API Docs
app.use('/api-docs', swaggerUiServe, swaggerUiSetup);
app.get('/api-docs.json', (req, res) => res.json(swaggerSpec));

// NOTE: the former unauthenticated `GET /api/backfill-hr` one-off utility was
// removed — it created HR/FINANCE users across every ACTIVE tenant with no auth.
// If a backfill is ever needed again, run it as a guarded admin script, not a
// public route.

const apiRouter = express.Router();
apiRouter.use(healthRoutes);
apiRouter.use(registrationRoutes);
apiRouter.use(financeRoutes);
apiRouter.use(hrRoutes);
apiRouter.use(adminRoutes);
apiRouter.use(authRoutes);
apiRouter.use(employeeRoutes);
apiRouter.use(profileRoutes);
apiRouter.use(goalRoutes);
apiRouter.use(taskRoutes);
apiRouter.use(leaveRoutes);
apiRouter.use(appraisalRoutes);
apiRouter.use(exReviewRoutes);
apiRouter.use(reportsRoutes);
apiRouter.use(uploadRoutes);
apiRouter.use(activityRoutes);
apiRouter.use(policyRoutes);
apiRouter.use(hubRoutes);
apiRouter.use(galleryRoutes);
apiRouter.use(departmentRoutes);
apiRouter.use(bloodGroupRoutes);
apiRouter.use(goalOptionRoutes);
apiRouter.use(subLoginRoutes);
apiRouter.use(mediaRoutes);
apiRouter.use(messageRoutes);
apiRouter.use(cxoRoutes);
apiRouter.use(teamRoutes);
apiRouter.use(disputeRoutes);
apiRouter.use(platformRoutes);
apiRouter.use(organizationStructureRoutes);
apiRouter.use(designationRoutes);
apiRouter.use(registrationConfigRoutes);
apiRouter.use(billingRoutes);
apiRouter.use(webhookRoutes);
apiRouter.use(legalRoutes);
apiRouter.use(dashboardSummaryRoutes);
apiRouter.use(exitRoutes);
apiRouter.use(onboardingRoutes);
apiRouter.use(companySettingsRoutes);
apiRouter.use(documentTemplateRoutes);
apiRouter.use(roleHierarchyRoutes);
apiRouter.use(followerRoutes);
apiRouter.use('/platform/master-data', masterDataRoutes);
apiRouter.use('/admin/master-data', masterDataRoutes);
if (env.nodeEnv !== 'production') {
  apiRouter.use(devRoutes);
}

// Mount on /api for local dev and standard setups
app.use('/api', apiRouter);
// Mount on / for reverse proxies (like Nginx) that strip the /api prefix
app.use('/', apiRouter);

app.use(notFound);
app.use(errorHandler);

export default app;
