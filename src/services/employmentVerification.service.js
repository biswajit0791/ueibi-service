import crypto from 'node:crypto';
import { prisma } from '../lib/prisma.js';
import { env } from '../config/env.js';
import { sendMail } from '../lib/mailer.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Creates/replaces the guest Ex-HR token and sends the existing verification
 * email. The raw token is never returned to an authenticated caller.
 */
export async function dispatchEmploymentVerification({ workHistoryId, tenantId, employeeName, actorName = 'Karyam HR' }) {
  const workHistory = await prisma.workHistory.findFirst({
    where: { id: workHistoryId, user: { tenantId } },
    include: { user: { select: { name: true } } },
  });
  if (!workHistory) return { status: 'NOT_FOUND', error: 'Employment history record not found.' };

  const hrEmail = String(workHistory.exHrEmail || '').trim().toLowerCase();
  if (!workHistory.exHrName || !EMAIL_RE.test(hrEmail)) {
    return { status: 'INVALID_RECIPIENT', error: 'Previous HR name and a valid HR email are required.' };
  }
  if (workHistory.verifiedStatus === 'VERIFIED') {
    return { status: 'ALREADY_VERIFIED', error: 'This previous employment record has already been verified by Ex-HR.' };
  }

  const token = crypto.randomBytes(32).toString('hex');
  const sentAt = new Date();
  const expiresAt = new Date(sentAt.getTime() + 7 * 24 * 60 * 60 * 1000);
  await prisma.workHistory.update({
    where: { id: workHistory.id },
    data: {
      verificationToken: token,
      verificationLinkSentAt: sentAt,
      verificationLinkExpiresAt: expiresAt,
      verifiedStatus: 'LINK_SENT',
      otpHash: null,
      otpExpiresAt: null,
      otpVerifiedAt: null,
      otpAttempts: 0,
    },
  });

  const baseFrontend = (env.frontendOrigin || 'http://localhost:5173').replace(/\/+$/, '');
  const verificationUrl = `${baseFrontend}/verify-conduct/${token}`;
  const name = employeeName || workHistory.user?.name || 'the employee';
  const endDate = workHistory.endDate ? new Date(workHistory.endDate).toLocaleDateString() : 'Present';
  const subject = 'Previous Employment Verification Request – Karyam';
  const text = `Hello ${workHistory.exHrName},\n\n${name} has requested verification of their previous employment at ${workHistory.companyName}.\n\nDesignation: ${workHistory.designation}\nEmployment period: ${new Date(workHistory.startDate).toLocaleDateString()} to ${endDate}\n\nOpen the secure verification link and complete email OTP verification:\n${verificationUrl}\n\nThis link expires in 7 days and is invalidated after submission.`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;padding:24px;color:#172554"><h2 style="color:#4f46e5">Karyam | Previous Employment Verification</h2><p>Hello <strong>${workHistory.exHrName}</strong>,</p><p><strong>${name}</strong> has requested verification of their previous employment at <strong>${workHistory.companyName}</strong>.</p><p><strong>Designation:</strong> ${workHistory.designation}<br/><strong>Employment period:</strong> ${new Date(workHistory.startDate).toLocaleDateString()} to ${endDate}</p><a href="${verificationUrl}" style="display:inline-block;padding:12px 20px;background:#4f46e5;color:#fff;text-decoration:none;border-radius:8px;font-weight:700">Open Verification Form</a><p style="font-size:12px;color:#64748b">You must verify with the OTP sent to ${hrEmail}. This link expires in 7 days.</p></div>`;

  let mailRes;
  try {
    console.info(`[employment-verification] dispatch initiated request=${workHistory.id} recipient=${hrEmail} actor=${actorName}`);
    mailRes = await sendMail({ to: hrEmail, subject, text, html, event: 'EX_EMPLOYER_VERIFICATION_REQUESTED' });
  } catch (error) {
    mailRes = { status: 'FAILED', error: error?.message || String(error) };
  }
  if (mailRes?.status !== 'SENT') {
    await prisma.workHistory.update({
      where: { id: workHistory.id },
      data: { verifiedStatus: 'EMAIL_FAILED', verificationToken: null, verificationLinkSentAt: null, verificationLinkExpiresAt: null, otpHash: null, otpExpiresAt: null, otpVerifiedAt: null, otpAttempts: 0 },
    });
    const failure = mailRes?.error || 'Email provider rejected the message.';
    console.error(`[MailDelivery] Previous company HR FAILED request=${workHistory.id} recipient=${hrEmail}: ${failure}`);
    return { status: 'FAILED', recipient: hrEmail, error: failure };
  }
  console.info(`[MailDelivery] Previous company HR SUCCESS request=${workHistory.id} recipient=${hrEmail} providerMessageId=${mailRes.providerMessageId || 'n/a'}`);
  return { status: 'SENT', recipient: hrEmail, sentAt, expiresAt, providerMessageId: mailRes.providerMessageId || null };
}
