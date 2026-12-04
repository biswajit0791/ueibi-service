import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma.js';
import { sendMail } from '../lib/mailer.js';
import { env } from '../config/env.js';
import { emitToTenant } from '../lib/socket.js';
import { AppraisalNotificationService } from '../services/appraisalNotification.service.js';
import { requestExReviewSchema, submitExReviewSchema } from '../validations/exReview.schema.js';
import { tokenParamSchema } from '../validations/publicToken.schema.js';

function hashOtp(otp) {
  return crypto.createHash('sha256').update(String(otp).trim()).digest('hex');
}

function maskEmail(email) {
  if (!email) return '';
  const [local, domain] = String(email).split('@');
  if (!domain) return email;
  const shown = local.slice(0, Math.min(2, local.length));
  return `${shown}${'*'.repeat(Math.max(2, local.length - shown.length))}@${domain}`;
}

function verifyGuestSessionHeader(req, wh) {
  const token = req.headers['x-guest-session'] || req.query?.guestSession;
  if (!token) return false;
  try {
    const decoded = jwt.verify(String(token), env.jwtSecret);
    return (
      decoded &&
      decoded.purpose === 'EX_HR_REFERENCE' &&
      decoded.workHistoryId === wh.id &&
      decoded.token === wh.verificationToken
    );
  } catch {
    return false;
  }
}

export async function requestExReview(req, res, next) {
  try {
    const parsed = requestExReviewSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { exCompany, exManagerName, exManagerEmail } = parsed.data;

    // Rate-limit: max 3 pending verification requests per employee
    const pendingCount = await prisma.exEmployerReview.count({
      where: {
        employeeId: req.user.id,
        status: 'PENDING',
      },
    });

    if (pendingCount >= 3) {
      return res.status(429).json({ error: 'Maximum 3 pending verification requests allowed at a time. Please wait for previous requests to complete.' });
    }

    const token = crypto.randomBytes(32).toString('hex');

    const review = await prisma.exEmployerReview.create({
      data: {
        employeeId: req.user.id,
        exCompany,
        exManagerName,
        exManagerEmail,
        token,
        status: 'PENDING',
      },
    });

    const baseFrontend = (env.frontendOrigin || 'http://localhost:5173').replace(/\/+$/, '');
    const verifyUrl = `${baseFrontend}/verify-conduct/${token}`;
    const subject = `UEIBI Verification Check - Feedback Request for ${req.user.name}`;
    const text = `Hello ${exManagerName},\n\n${req.user.name} has requested an employment verification and conduct review from you regarding their tenure at ${exCompany}.\n\nPlease fill in this short review form here: ${verifyUrl}`;
    const html = `
      <div style="font-family: sans-serif; padding: 20px; line-height: 1.6; color: #1e293b;">
        <h2 style="color: #4f46e5;">Employment Verification Request</h2>
        <p>Hello <strong>${exManagerName}</strong>,</p>
        <p><strong>${req.user.name}</strong> has submitted an employment verification request on the UEIBI Employee Registry regarding their previous role at <strong>${exCompany}</strong>.</p>
        <p>We kindly request you to complete this quick feedback and verification form regarding their conduct, skills, and tenure details:</p>
        <a href="${verifyUrl}" style="display: inline-block; background-color: #4f46e5; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; margin: 16px 0; font-weight: 600;">Verify & Provide Feedback</a>
        <p style="color: #64748b; font-size: 13px;">This secure link is unique to this request and expires once completed.</p>
      </div>
    `;

    await sendMail({
      to: exManagerEmail,
      subject,
      text,
      html,
      event: 'EX_EMPLOYER_VERIFICATION_REQUESTED',
    });

    res.status(201).json(review);
  } catch (err) {
    next(err);
  }
}

export async function getExReviewByToken(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid parameters', details: parsedParams.error.issues });
    }
    const { token } = parsedParams.data;

    // 1. Check new WorkHistory Ex-HR Employment Reference tokens first
    const wh = await prisma.workHistory.findUnique({
      where: { verificationToken: token },
      include: {
        user: { select: { id: true, name: true, email: true, employeeId: true, tenantId: true } },
      },
    });

    if (wh) {
      if (wh.verifiedStatus === 'VERIFIED') {
        return res.status(410).json({
          error: 'This employment reference has already been submitted and verified.',
          code: 'ALREADY_COMPLETED',
        });
      }
      if (wh.verificationLinkExpiresAt && new Date(wh.verificationLinkExpiresAt) < new Date()) {
        if (wh.verifiedStatus !== 'EXPIRED') {
          await prisma.workHistory.update({
            where: { id: wh.id },
            data: { verifiedStatus: 'EXPIRED' },
          });
        }
        return res.status(410).json({
          error: 'This verification link has expired. Please request the employee or HR to send a fresh link.',
          code: 'LINK_EXPIRED',
        });
      }

      const guestAuthorized = verifyGuestSessionHeader(req, wh);

      return res.json({
        mode: 'WORK_HISTORY',
        id: wh.id,
        requiresOtp: true,
        guestAuthorized,
        employeeName: wh.user?.name || 'Employee',
        exCompany: wh.companyName,
        companyWebsite: wh.companyWebsite || '',
        designation: wh.designation,
        department: wh.department || '',
        startDate: wh.startDate,
        endDate: wh.endDate,
        reasonForExit: wh.reasonForExit || 'Resigned',
        exHrName: wh.exHrName || 'HR Manager',
        exHrDesignation: wh.exHrDesignation || 'HR Manager',
        exHrEmail: wh.exHrEmail || '',
        exHrEmailMasked: maskEmail(wh.exHrEmail || ''),
        status: wh.verifiedStatus,
      });
    }

    // 2. Fallback to legacy ExEmployerReview token
    const review = await prisma.exEmployerReview.findUnique({
      where: { token },
      include: {
        employee: { select: { name: true } },
      },
    });

    if (!review) {
      return res.status(404).json({ error: 'Verification request not found or invalid token' });
    }

    if (review.status === 'COMPLETED') {
      return res.status(410).json({ error: 'This verification request has already been completed' });
    }

    res.json({
      mode: 'LEGACY',
      id: review.id,
      requiresOtp: false,
      guestAuthorized: true,
      exCompany: review.exCompany,
      exManagerName: review.exManagerName,
      status: review.status,
      employeeName: review.employee.name,
      createdAt: review.createdAt,
    });
  } catch (err) {
    next(err);
  }
}

export async function sendExReviewGuestOtp(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid link token' });
    }
    const { token } = parsedParams.data;

    const wh = await prisma.workHistory.findUnique({
      where: { verificationToken: token },
      include: { user: { select: { name: true } } },
    });

    if (!wh) {
      return res.status(404).json({ error: 'Verification link not found.' });
    }
    if (wh.verifiedStatus === 'VERIFIED') {
      return res.status(410).json({ error: 'This verification link has already been completed.', code: 'ALREADY_COMPLETED' });
    }
    if (wh.verificationLinkExpiresAt && new Date(wh.verificationLinkExpiresAt) < new Date()) {
      await prisma.workHistory.update({ where: { id: wh.id }, data: { verifiedStatus: 'EXPIRED' } });
      return res.status(410).json({ error: 'Verification link has expired.', code: 'LINK_EXPIRED' });
    }
    if (!wh.exHrEmail) {
      return res.status(400).json({ error: 'No HR email address configured on this verification link.' });
    }

    const otp = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await prisma.workHistory.update({
      where: { id: wh.id },
      data: {
        otpHash: hashOtp(otp),
        otpExpiresAt: expiresAt,
        otpAttempts: 0,
      },
    });

    await sendMail({
      to: wh.exHrEmail,
      subject: `Karyam Guest Verification OTP (${otp}) — ${wh.companyName}`,
      text: `Hello ${wh.exHrName || 'HR Manager'},\n\nYour 6-digit guest verification OTP to submit the Employment Reference for ${wh.user?.name || 'the employee'} (${wh.companyName}) is:\n\n${otp}\n\nThis code is valid for 10 minutes.`,
      html: `
        <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 24px; color: #1e1b4b; background: #f5f4fb;">
          <div style="max-width: 480px; margin: 0 auto; background: #fff; border: 1px solid #e5e2f7; border-radius: 14px; padding: 24px;">
            <h3 style="margin: 0 0 8px; color: #5b21b6;">Karyam Guest OTP Verification</h3>
            <p style="font-size: 13.5px; color: #475569;">Use the OTP below to verify your email <strong>${wh.exHrEmail}</strong> and open the Employment Reference form for <strong>${wh.user?.name || 'Employee'}</strong>.</p>
            <div style="margin: 18px 0; padding: 14px; background: #f3f0ff; border: 1px solid #ddd6fe; border-radius: 10px; font-size: 28px; font-weight: 800; letter-spacing: 6px; text-align: center; color: #4f46e5;">
              ${otp}
            </div>
            <p style="font-size: 12px; color: #64748b;">Valid for 10 minutes. Do not share this code.</p>
          </div>
        </div>
      `,
      event: 'EX_HR_GUEST_OTP',
    });

    res.json({
      message: `A 6-digit verification OTP has been dispatched to ${maskEmail(wh.exHrEmail)}.`,
      exHrEmailMasked: maskEmail(wh.exHrEmail),
      expiresInMinutes: 10,
    });
  } catch (err) {
    next(err);
  }
}

export async function verifyExReviewGuestOtp(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid link token' });
    }
    const { token } = parsedParams.data;
    const otpInput = String(req.body?.otp || '').trim();
    if (!/^\d{6}$/.test(otpInput)) {
      return res.status(400).json({ error: 'Please enter the 6-digit OTP sent to your email.' });
    }

    const wh = await prisma.workHistory.findUnique({ where: { verificationToken: token } });
    if (!wh) return res.status(404).json({ error: 'Verification link not found.' });
    if (wh.verifiedStatus === 'VERIFIED') {
      return res.status(410).json({ error: 'This employment reference has already been submitted.', code: 'ALREADY_COMPLETED' });
    }
    if (!wh.otpHash || !wh.otpExpiresAt || new Date(wh.otpExpiresAt) < new Date()) {
      return res.status(400).json({ error: 'OTP has expired or was not requested yet. Please click Resend OTP.' });
    }
    if (wh.otpAttempts >= 5) {
      return res.status(429).json({ error: 'Too many incorrect OTP attempts. Please request a fresh OTP.' });
    }

    if (hashOtp(otpInput) !== wh.otpHash) {
      await prisma.workHistory.update({
        where: { id: wh.id },
        data: { otpAttempts: { increment: 1 } },
      });
      return res.status(400).json({ error: 'Incorrect OTP. Please double-check and try again.' });
    }

    const now = new Date();
    await prisma.workHistory.update({
      where: { id: wh.id },
      data: { otpHash: null, otpVerifiedAt: now, otpAttempts: 0 },
    });

    const guestSessionToken = jwt.sign(
      { purpose: 'EX_HR_REFERENCE', workHistoryId: wh.id, token: wh.verificationToken },
      env.jwtSecret,
      { expiresIn: '2h' }
    );

    res.json({ verified: true, guestSessionToken });
  } catch (err) {
    next(err);
  }
}

export async function validateExReviewGuestUpload(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid token' });
    }
    const wh = await prisma.workHistory.findUnique({
      where: { verificationToken: parsedParams.data.token },
    });
    if (!wh || wh.verifiedStatus === 'VERIFIED') {
      return res.status(403).json({ error: 'Invalid or completed verification session.' });
    }
    if (!verifyGuestSessionHeader(req, wh)) {
      return res.status(401).json({ error: 'Please complete OTP verification before uploading documents.' });
    }
    req.verifiedWorkHistory = wh;
    next();
  } catch (err) {
    next(err);
  }
}

export async function submitExReview(req, res, next) {
  try {
    const parsedParams = tokenParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid parameters', details: parsedParams.error.issues });
    }
    const { token } = parsedParams.data;

    // 1. Check WorkHistory guest verification submission
    const wh = await prisma.workHistory.findUnique({
      where: { verificationToken: token },
      include: {
        user: { select: { id: true, tenantId: true, name: true } },
      },
    });

    if (wh) {
      if (wh.verifiedStatus === 'VERIFIED') {
        return res.status(410).json({ error: 'This employment reference has already been submitted.' });
      }
      if (wh.verificationLinkExpiresAt && new Date(wh.verificationLinkExpiresAt) < new Date()) {
        await prisma.workHistory.update({ where: { id: wh.id }, data: { verifiedStatus: 'EXPIRED' } });
        return res.status(410).json({ error: 'Verification link has expired.' });
      }
      if (!verifyGuestSessionHeader(req, wh)) {
        return res.status(401).json({ error: 'Guest OTP verification is required before submitting the reference form.' });
      }

      const body = req.body || {};
      const ratings = body.referenceRatings && typeof body.referenceRatings === 'object' ? body.referenceRatings : {};
      const scoreValues = Object.values(ratings)
        .map((v) => Number(v))
        .filter((n) => Number.isFinite(n) && n >= 1 && n <= 5);
      const avgRating = scoreValues.length > 0 ? Number((scoreValues.reduce((a, b) => a + b, 0) / scoreValues.length).toFixed(2)) : null;

      if (!body.confirmedOfficialCapacity) {
        return res.status(400).json({ error: 'You must confirm official capacity declaration before submitting.' });
      }
      if (!body.overallConduct || !['Positive', 'Neutral', 'Negative'].includes(body.overallConduct)) {
        return res.status(400).json({ error: 'Please select Overall Conduct (Positive, Neutral, or Negative).' });
      }

      const now = new Date();
      const submittedHrName = String(body.submittedByHrName || wh.exHrName || 'Ex-HR').trim();
      const submittedHrDesig = String(body.submittedByHrDesignation || wh.exHrDesignation || 'HR Manager').trim();
      const positiveTags = Array.isArray(body.positiveConductTags) ? body.positiveConductTags.map(String) : [];
      const negativeTags = Array.isArray(body.negativeConductTags) ? body.negativeConductTags.map(String) : [];

      const summaryFeedback =
        String(body.hrFeedback || '').trim() ||
        [
          `Conduct: ${body.overallConduct}`,
          avgRating ? `Avg Rating: ${avgRating}/5` : '',
          body.rehireEligibility ? `Rehire: ${body.rehireEligibility}` : '',
        ]
          .filter(Boolean)
          .join(' · ');

      const updated = await prisma.$transaction(async (tx) => {
        const saved = await tx.workHistory.update({
          where: { id: wh.id },
          data: {
            verifiedStatus: 'VERIFIED',
            verifiedByExHrName: submittedHrName,
            verifiedAt: now,
            hrFeedback: summaryFeedback,
            referenceRatings: ratings,
            overallRating: avgRating,
            overallConduct: body.overallConduct,
            positiveConductTags: positiveTags,
            negativeConductTags: negativeTags,
            handoverCompleted: body.handoverCompleted || null,
            rehireEligibility: body.rehireEligibility || null,
            referencePdfUrl: body.referencePdfUrl || null,
            referencePdfName: body.referencePdfName || null,
            submittedByHrName: submittedHrName,
            submittedByHrDesignation: submittedHrDesig,
            confirmedOfficialCapacity: true,
            otpHash: null,
          },
        });

        await tx.notification.create({
          data: {
            tenantId: wh.user.tenantId,
            recipientId: wh.user.id,
            type: 'EX_HR_VERIFICATION_COMPLETED',
            title: 'Previous Employment Verified by Ex-HR',
            body: `${submittedHrName} (${wh.companyName}) completed your Employment Reference check.`,
            entityType: 'PROFILE',
            entityId: wh.user.id,
          },
        });

        return saved;
      });

      try {
        emitToTenant(wh.user.tenantId, 'employee_status_updated', {
          id: wh.user.id,
          workHistoryId: wh.id,
          verifiedStatus: 'VERIFIED',
        });
      } catch {
        // Ignore socket error
      }

      const { otpHash: _h, verificationToken: _t, ...safeUpdated } = updated;
      return res.json({
        success: true,
        message: 'Employment Reference submitted successfully.',
        workHistory: safeUpdated,
      });
    }

    // 2. Legacy ExEmployerReview submission
    const parsed = submitExReviewSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { rating, feedback } = parsed.data;

    const review = await prisma.exEmployerReview.findUnique({
      where: { token },
      include: {
        employee: { select: { id: true, tenantId: true, name: true } },
      },
    });

    if (!review) {
      return res.status(404).json({ error: 'Verification request not found or invalid token' });
    }

    if (review.status === 'COMPLETED') {
      return res.status(400).json({ error: 'This verification request has already been completed' });
    }

    const updated = await prisma.exEmployerReview.update({
      where: { token },
      data: {
        rating: parseFloat(rating),
        feedback,
        status: 'COMPLETED',
        completedAt: new Date(),
      },
    });

    await AppraisalNotificationService.notifyExEmployerVerificationCompleted({
      tenantId: review.employee.tenantId,
      employeeId: review.employee.id,
      exCompany: review.exCompany,
      reviewId: review.id,
    });

    res.json(updated);
  } catch (err) {
    next(err);
  }
}
