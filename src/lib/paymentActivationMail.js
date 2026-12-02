import { prisma } from './prisma.js';
import { env } from '../config/env.js';
import { generateRawToken, hashToken } from './tokens.js';
import { sendMail } from './mailer.js';
import { renderPaymentActivationEmail } from './emailTemplates.js';
import { getRegistrationConfig } from '../services/registrationConfig.service.js';

export function resolvePaymentRecipient(registration) {
  const isFinanceRecipient = !registration.financeNotRequired && Boolean(registration.financeEmail);
  return {
    recipientEmail: isFinanceRecipient ? registration.financeEmail : registration.email,
    recipientRole: isFinanceRecipient ? 'FINANCE' : 'CMD_DIRECTOR',
    isFinanceRecipient,
  };
}

export function maskEmailAddress(email) {
  if (!email || !email.includes('@')) return email || '';
  const [local, domain] = email.split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export async function sendRegistrationPaymentEmail({ registration, rawToken, ttlDays = 14 }) {
  const { recipientEmail, recipientRole, isFinanceRecipient } = resolvePaymentRecipient(registration);
  const actionUrl = `${env.frontendOrigin}/finance/registrations/${rawToken}`;
  const mailContent = renderPaymentActivationEmail({
    registration,
    actionUrl,
    expiresDays: ttlDays,
    recipientRole,
  });

  const mail = await sendMail({
    to: recipientEmail,
    subject: isFinanceRecipient
      ? `Action Required: Payment & Workspace Activation for ${registration.companyName}`
      : `Complete Payment & Activate Your ${registration.companyName} Workspace`,
    html: mailContent.html,
    text: mailContent.text,
    event: 'LEVEL1_SUBMITTED',
    registrationId: registration.id,
  });

  return {
    mail,
    recipientEmail,
    recipientMasked: maskEmailAddress(recipientEmail),
    recipientRole,
    actionUrl,
  };
}

export async function reissueAndSendPaymentLink(registration) {
  const rawToken = generateRawToken();
  const ttlDays = await getRegistrationConfig('ACTION_TOKEN_TTL_DAYS', env.actionTokenTtlDays || 14);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    await tx.registrationActionToken.updateMany({
      where: { registrationId: registration.id, role: 'FINANCE', expiresAt: { gt: new Date() } },
      data: { expiresAt: new Date() },
    });
    await tx.registrationActionToken.create({
      data: {
        registrationId: registration.id,
        role: 'FINANCE',
        tokenHash: hashToken(rawToken),
        expiresAt,
      },
    });
  });

  const dispatch = await sendRegistrationPaymentEmail({
    registration,
    rawToken,
    ttlDays,
  });

  return {
    ...dispatch,
    rawToken,
    expiresAt,
  };
}
