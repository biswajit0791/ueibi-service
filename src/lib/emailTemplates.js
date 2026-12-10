import { env } from '../config/env.js';
import { getCachedPlatformBranding } from '../services/platformBranding.service.js';

/**
 * Base email wrapper with dynamic Karyam platform branding, clean card design, and responsive layout.
 */
export function renderEmailWrapper({ title, preheader, contentHtml }) {
  const b = getCachedPlatformBranding();
  const brandName = b.platformName || 'Karyam';
  const rawLogo = b.logoDarkUrl || b.logoUrl || b.iconUrl;
  const baseUrl = String(env.appBaseUrl || '').replace(/\/+$/, '');
  const absLogoUrl = rawLogo ? (rawLogo.startsWith('http') ? rawLogo : `${baseUrl}${rawLogo.startsWith('/') ? '' : '/'}${rawLogo}`) : null;
  const primaryColor = b.primaryColor || '#054CAE';

  const brandBadgeHtml = absLogoUrl
    ? `<img src="${absLogoUrl}" alt="${brandName}" style="max-height: 44px; max-width: 200px; object-fit: contain; display: inline-block;" />`
    : `<div style="display: inline-block; background-color: rgba(255, 255, 255, 0.12); border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 12px; padding: 10px 20px;">
         <span style="font-size: 24px; font-weight: 800; letter-spacing: 1.5px; color: #ffffff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">${brandName}</span>
         <span style="display: inline-block; width: 8px; height: 8px; background-color: #05AE87; border-radius: 50%; margin-left: 6px;"></span>
       </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
  <!--[if mso]>
  <style type="text/css">
    table {border-collapse: collapse;}
    .fallback-font {font-family: Arial, sans-serif;}
  </style>
  <![endif]-->
</head>
<body style="margin: 0; padding: 0; background-color: #F6F8FC; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased; color: #05143F;">
  ${preheader ? `<div style="display: none; max-height: 0px; overflow: hidden; font-size: 1px; line-height: 1px; color: #fff; opacity: 0;">${preheader}</div>` : ''}
  
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #F6F8FC; padding: 32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width: 580px; width: 100%;">
          
          <!-- Header Banner -->
          <tr>
            <td style="background: linear-gradient(135deg, #05143F 0%, ${primaryColor} 100%); padding: 28px 40px; border-top-left-radius: 16px; border-top-right-radius: 16px; text-align: center;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td align="center">
                    ${brandBadgeHtml}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Card Body -->
          <tr>
            <td style="background-color: #ffffff; padding: 36px 40px; border-bottom-left-radius: 16px; border-bottom-right-radius: 16px; box-shadow: 0 10px 15px -3px rgba(5, 20, 63, 0.05), 0 4px 6px -2px rgba(5, 20, 63, 0.02); border: 1px solid #DDE4F0; border-top: none;">
              ${contentHtml}
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding: 24px 20px; text-align: center; font-size: 13px; color: #5A6B8C;">
              <p style="margin: 0 0 6px 0; font-weight: 600; color: #05143F;">${brandName} — ${b.tagline || 'People • Progress • Results'}</p>
              <p style="margin: 0; font-size: 12px; color: #617397;">${b.copyrightText || 'Karyam HRMS. All rights reserved.'}</p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

/**
 * OTP Email Template
 */
export function renderOtpEmail({ code, expiresMinutes }) {
  const contentHtml = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="display: inline-block; width: 48px; height: 48px; background-color: #e0e7ff; border-radius: 50%; margin-bottom: 16px; line-height: 48px; text-align: center;">
        <span style="font-size: 24px; color: #4f46e5;">🔒</span>
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #0f172a;">Verify Your Email Address</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.5;">
        Thank you for initiating your signup with UEIBI. Enter the code below to complete your email verification.
      </p>
    </div>

    <!-- OTP Code Display Box -->
    <div style="background-color: #f8fafc; border: 2px dashed #cbd5e1; border-radius: 12px; padding: 24px; text-align: center; margin: 24px 0;">
      <span style="display: block; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #64748b; margin-bottom: 8px;">Your Verification Code</span>
      <span style="font-family: 'SF Mono', Consolas, Monaco, monospace; font-size: 38px; font-weight: 800; letter-spacing: 10px; color: #4f46e5; margin-left: 10px;">${code}</span>
    </div>

    <div style="background-color: #fffbe0; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 4px; margin-bottom: 24px;">
      <p style="margin: 0; font-size: 13px; color: #854d0e; line-height: 1.4;">
        ⏱️ This code will expire in <strong>${expiresMinutes} minutes</strong>. Do not share this code with anyone.
      </p>
    </div>

    <p style="margin: 0; font-size: 13px; color: #94a3b8; text-align: center; line-height: 1.5;">
      If you did not request this verification code, no further action is required.
    </p>
  `;

  return renderEmailWrapper({
    title: 'Your UEIBI Verification Code',
    preheader: `Your verification code is ${code}. Valid for ${expiresMinutes} minutes.`,
    contentHtml,
  });
}

/**
 * Login Two-Factor Authentication (2FA) Email Template
 */
export function renderLogin2FAEmail({ code, expiresMinutes = 10, userName = null, ipAddress = null, userAgent = null }) {
  const greeting = userName ? `Hello ${userName},` : 'Hello,';
  const contentHtml = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="display: inline-block; width: 52px; height: 52px; background-color: #ede9fe; border-radius: 50%; margin-bottom: 16px; line-height: 52px; text-align: center;">
        <span style="font-size: 26px; color: #6366f1;">🔐</span>
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #0f172a;">Verify Your Identity</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.5;">
        ${greeting} A sign-in attempt was made for your Karyam account. Please use the verification code below to complete your login.
      </p>
    </div>

    <!-- OTP Code Display Box -->
    <div style="background-color: #f8fafc; border: 2px dashed #818cf8; border-radius: 12px; padding: 24px; text-align: center; margin: 24px 0;">
      <span style="display: block; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #64748b; margin-bottom: 8px;">Login Verification Code</span>
      <span style="font-family: 'SF Mono', Consolas, Monaco, monospace; font-size: 38px; font-weight: 800; letter-spacing: 10px; color: #4f46e5; margin-left: 10px;">${code}</span>
    </div>

    <div style="background-color: #fffbe0; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 4px; margin-bottom: 20px;">
      <p style="margin: 0; font-size: 13px; color: #854d0e; line-height: 1.5;">
        ⏱️ This code will expire in <strong>${expiresMinutes} minutes</strong>. <strong>Never share this code</strong> with anyone, including Karyam support personnel.
      </p>
    </div>

    ${ipAddress || userAgent ? `
    <div style="background-color: #f1f5f9; border-radius: 8px; padding: 12px 16px; margin-bottom: 20px; font-size: 12px; color: #64748b; text-align: left;">
      <div style="font-weight: 600; margin-bottom: 4px; color: #334155;">Login Request Details:</div>
      ${ipAddress ? `<div><strong>IP Address:</strong> ${ipAddress}</div>` : ''}
      ${userAgent ? `<div><strong>Device / Browser:</strong> ${userAgent}</div>` : ''}
    </div>
    ` : ''}

    <p style="margin: 0; font-size: 13px; color: #94a3b8; text-align: center; line-height: 1.5;">
      If you did not initiate this login request, your password may have been compromised. We strongly recommend resetting your password immediately.
    </p>
  `;

  return renderEmailWrapper({
    title: 'Your Karyam Login Verification Code',
    preheader: `Your login code is ${code}. Valid for ${expiresMinutes} minutes.`,
    contentHtml,
  });
}

/**
 * Two-Factor Authentication (2FA) Setup Email Template
 */
export function render2FASetupEmail({ code, expiresMinutes = 10, userName = null }) {
  const greeting = userName ? `Hello ${userName},` : 'Hello,';
  const contentHtml = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="display: inline-block; width: 52px; height: 52px; background-color: #ede9fe; border-radius: 50%; margin-bottom: 16px; line-height: 52px; text-align: center;">
        <span style="font-size: 26px; color: #6366f1;">🛡️</span>
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #0f172a;">Enable Two-Factor Authentication</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.5;">
        ${greeting} You requested to enable Two-Factor Authentication on your Karyam account. Please use the verification code below to confirm and activate this security feature.
      </p>
    </div>

    <div style="background-color: #f8fafc; border: 2px dashed #818cf8; border-radius: 12px; padding: 24px; text-align: center; margin: 24px 0;">
      <span style="display: block; font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 1px; color: #64748b; margin-bottom: 8px;">2FA Activation Code</span>
      <span style="font-family: 'SF Mono', Consolas, Monaco, monospace; font-size: 38px; font-weight: 800; letter-spacing: 10px; color: #4f46e5; margin-left: 10px;">${code}</span>
    </div>

    <div style="background-color: #fffbe0; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 4px; margin-bottom: 20px;">
      <p style="margin: 0; font-size: 13px; color: #854d0e; line-height: 1.5;">
        ⏱️ This code will expire in <strong>${expiresMinutes} minutes</strong>. If you did not initiate this request, simply ignore this email.
      </p>
    </div>
  `;

  return renderEmailWrapper({
    title: 'Confirm Two-Factor Authentication Setup',
    preheader: `Your 2FA setup code is ${code}. Valid for ${expiresMinutes} minutes.`,
    contentHtml,
  });
}

/**
 * Level 1 Signup Submitted Email Template
 */
export function renderLevel1SubmittedEmail({ registration, actionUrl = null, isActionRecipient = false }) {
  const isFinance = isActionRecipient;

  const contentHtml = `
    <div style="margin-bottom: 24px;">
      <div style="display: inline-block; background-color: #dbeafe; color: #1e40af; font-size: 12px; font-weight: 700; padding: 4px 12px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">
        Level 1 — Registration Submitted
      </div>
      <h1 style="margin: 0 0 12px 0; font-size: 22px; font-weight: 700; color: #0f172a;">
        ${isFinance ? 'New Company Signup Pending Finance Approval' : 'Registration Submitted Successfully'}
      </h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.6;">
        ${
          isFinance
            ? `<strong>${registration.fullName}</strong> (${registration.designation}) has submitted a registration request for <strong>${registration.companyName}</strong>. Please review the details and configure pricing & license allocation.`
            : `Your company registration for <strong>${registration.companyName}</strong> has been submitted. Our Finance team has been notified to review your request.`
        }
      </p>
    </div>

    <!-- Registration Details Card -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 14px; text-transform: uppercase; tracking: 0.5px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Registration Summary</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size: 14px; line-height: 1.8;">
        <tr>
          <td style="color: #64748b; width: 40%; font-weight: 500;">Company Name:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.companyName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Company Type:</td>
          <td style="color: #0f172a;">${registration.companyType}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Domain:</td>
          <td style="color: #0f172a;">${registration.domainName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Primary Contact:</td>
          <td style="color: #0f172a;">${registration.fullName} (${registration.designation})</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Contact Email:</td>
          <td style="color: #0f172a;">${registration.email}</td>
        </tr>
      </table>
    </div>

    ${
      isFinance && actionUrl
        ? `
    <div style="text-align: center; margin: 32px 0;">
      <a href="${actionUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4f46e5 0%, #3b82f6 100%); color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);">
        Review Registration & Pricing &rarr;
      </a>
      <p style="margin: 12px 0 0 0; font-size: 12px; color: #94a3b8;">This action link is secure and valid for Finance authorization.</p>
    </div>
    `
        : ''
    }
  `;

  return renderEmailWrapper({
    title: `Registration Submitted: ${registration.companyName}`,
    preheader: `Registration request for ${registration.companyName} has been submitted.`,
    contentHtml,
  });
}

/**
 * Finance Approved Email Template (Level 2)
 */
export function renderFinanceApprovedEmail({ registration, actionUrl = null, isActionRecipient = false, paymentType = 'ONLINE' }) {
  const isHr = isActionRecipient;
  const isCheque = paymentType === 'CHEQUE';

  const contentHtml = `
    <div style="margin-bottom: 24px;">
      <div style="display: inline-block; background-color: #dcfce7; color: #15803d; font-size: 12px; font-weight: 700; padding: 4px 12px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px;">
        Level 2 — Finance Approved
      </div>
      <h1 style="margin: 0 0 12px 0; font-size: 22px; font-weight: 700; color: #0f172a;">
        ${isHr ? 'Pending HR Activation' : `Finance & Payment Confirmed (${isCheque ? 'Cheque' : 'Online'})`}
      </h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.6;">
        ${
          isHr
            ? `Finance has approved pricing and verified payment for <strong>${registration.companyName}</strong>. Please proceed to activate the tenant account.`
            : `Finance approval for <strong>${registration.companyName}</strong> has been completed. The registration has progressed to HR Activation stage.`
        }
      </p>
    </div>

    <!-- Billing Summary Box -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 14px; text-transform: uppercase; tracking: 0.5px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Approved License & Billing</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size: 14px; line-height: 1.8;">
        <tr>
          <td style="color: #64748b; width: 40%; font-weight: 500;">Company:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.companyName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">License Quantity:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.licenseQuantity || 1} licenses</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Payment Method:</td>
          <td style="color: #0f172a;">${registration.paymentMethod || paymentType}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Payment Reference:</td>
          <td style="color: #0f172a; font-family: monospace;">${registration.paymentReference || 'N/A'}</td>
        </tr>
        ${
          registration.totalAmount
            ? `
        <tr>
          <td style="color: #64748b; font-weight: 500;">Total Amount:</td>
          <td style="color: #16a34a; font-weight: 700; font-size: 16px;">₹${registration.totalAmount.toLocaleString('en-IN')}</td>
        </tr>
        `
            : ''
        }
      </table>
    </div>

    ${
      isHr && actionUrl
        ? `
    <div style="text-align: center; margin: 32px 0;">
      <a href="${actionUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #16a34a 0%, #059669 100%); color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 8px; box-shadow: 0 4px 12px rgba(22, 163, 74, 0.25);">
        Activate Tenant Account &rarr;
      </a>
      <p style="margin: 12px 0 0 0; font-size: 12px; color: #94a3b8;">Click above to perform final HR activation and issue tenant access.</p>
    </div>
    `
        : ''
    }
  `;

  return renderEmailWrapper({
    title: `Finance Approved: ${registration.companyName}`,
    preheader: `Payment approved for ${registration.companyName}. Pending HR activation.`,
    contentHtml,
  });
}

/**
 * HR Activated Email Template (Level 3 - Final)
 */
export function renderHrActivatedEmail({ registration }) {
  const loginUrl = `${env.frontendOrigin}/login`;

  const contentHtml = `
    <div style="text-align: center; margin-bottom: 28px;">
      <div style="display: inline-block; width: 56px; height: 56px; background-color: #dcfce7; border-radius: 50%; margin-bottom: 16px; line-height: 56px; text-align: center;">
        <span style="font-size: 28px;">🎉</span>
      </div>
      <div style="display: inline-block; background-color: #dcfce7; color: #15803d; font-size: 12px; font-weight: 700; padding: 4px 12px; border-radius: 20px; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 12px; display: block; width: max-content; margin-left: auto; margin-right: auto;">
        Level 3 — Account Active
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 24px; font-weight: 800; color: #0f172a;">Welcome to UEIBI!</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.6;">
        Great news! Account setup for <strong>${registration.companyName}</strong> is complete and your workspace is fully activated.
      </p>
    </div>

    <!-- Active Account Details Card -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 16px 0; font-size: 14px; text-transform: uppercase; tracking: 0.5px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Workspace Overview</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size: 14px; line-height: 1.8;">
        <tr>
          <td style="color: #64748b; width: 40%; font-weight: 500;">Company Name:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.companyName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Domain:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.domainName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Tenant Code:</td>
          <td style="color: #4f46e5; font-family: monospace; font-weight: 700;">${registration.tenantCode || 'ACTIVE'}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Active Licenses:</td>
          <td style="color: #0f172a; font-weight: 600;">${registration.licenseQuantity || 1} licenses</td>
        </tr>
      </table>
    </div>

    <!-- Login CTA -->
    <div style="text-align: center; margin: 32px 0;">
      <a href="${loginUrl}" target="_blank" style="display: inline-block; background: linear-gradient(135deg, #4f46e5 0%, #3b82f6 100%); color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 36px; border-radius: 8px; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);">
        Log In to UEIBI Portal &rarr;
      </a>
    </div>

    <p style="margin: 0; font-size: 13px; color: #64748b; text-align: center; line-height: 1.5;">
      You can log in using your registered administrator email: <strong>${registration.email}</strong>.
    </p>
  `;

  return renderEmailWrapper({
    title: `Account Activated: Welcome to UEIBI (${registration.companyName})`,
    preheader: `Your account for ${registration.companyName} is now active!`,
    contentHtml,
  });
}

/**
 * Password Reset Email Template
 */
export function renderPasswordResetEmail({ resetUrl, expiresMinutes = 30, name = '' }) {
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const contentHtml = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="display: inline-block; width: 52px; height: 52px; background-color: #e0e7ff; border-radius: 50%; margin-bottom: 16px; line-height: 52px; text-align: center;">
        <span style="font-size: 24px;">🔑</span>
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #0f172a;">Reset Your UEIBI Password</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.5;">
        ${greeting} We received a request to reset your UEIBI password.
      </p>
    </div>

    <!-- CTA Button -->
    <div style="text-align: center; margin: 32px 0;">
      <a href="${resetUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: linear-gradient(135deg, #4f46e5 0%, #3b82f6 100%); color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 36px; border-radius: 8px; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);">
        Reset Password &rarr;
      </a>
    </div>

    <div style="background-color: #fffbe0; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 4px; margin-bottom: 24px;">
      <p style="margin: 0; font-size: 13px; color: #854d0e; line-height: 1.5;">
        ⏱️ This password reset link will expire in <strong>${expiresMinutes} minutes</strong> and can only be used once.
      </p>
    </div>

    <p style="margin: 0 0 16px 0; font-size: 13px; color: #64748b; line-height: 1.5;">
      If you did not request this password reset, you can safely ignore this email. Your password will not change until you access the link above and create a new one.
    </p>

    <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 24px;">
      <p style="margin: 0; font-size: 12px; color: #94a3b8; word-break: break-all;">
        If the button above does not work, copy and paste this URL into your browser:<br/>
        <a href="${resetUrl}" target="_blank" rel="noopener noreferrer" style="color: #6366f1; text-decoration: underline;">${resetUrl}</a>
      </p>
    </div>
  `;

  const html = renderEmailWrapper({
    title: 'Reset your UEIBI password',
    preheader: 'Secure password reset request for your UEIBI account.',
    contentHtml,
  });

  const text = `${greeting}\n\n` +
    `We received a request to reset your UEIBI password.\n\n` +
    `Please use the following link to reset your password:\n${resetUrl}\n\n` +
    `The link will expire after ${expiresMinutes} minutes and can only be used once.\n\n` +
    `If you did not request this password reset, you can safely ignore this email.\n\n` +
    `UEIBI Platform`;

  return { html, text };
}

/**
 * Employee Invitation Email Template — secure password-setup link variant.
 * Sends a branded invitation with a one-time "Set Your Password" link instead
 * of a plaintext temporary password.
 *
 * @param {{ setupUrl: string, expiresHours: number, name: string, companyName: string, email: string }} opts
 * @returns {{ html: string, text: string }}
 */
export function renderInvitationEmail({ setupUrl, expiresHours = 72, name, companyName, email }) {
  const greeting = name ? `Hello ${name},` : 'Hello,';
  const contentHtml = `
    <div style="text-align: center; margin-bottom: 24px;">
      <div style="display: inline-block; width: 52px; height: 52px; background-color: #e0e7ff; border-radius: 50%; margin-bottom: 16px; line-height: 52px; text-align: center;">
        <span style="font-size: 24px;">🎉</span>
      </div>
      <h1 style="margin: 0 0 8px 0; font-size: 22px; font-weight: 700; color: #0f172a;">Welcome to ${companyName}!</h1>
      <p style="margin: 0; font-size: 15px; color: #475569; line-height: 1.5;">
        ${greeting} You have been invited to join the <strong>${companyName}</strong> workspace on UEIBI.
      </p>
    </div>

    <!-- Account Details -->
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 20px; margin-bottom: 24px;">
      <h3 style="margin: 0 0 12px 0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">Your Account</h3>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size: 14px; line-height: 1.8;">
        <tr>
          <td style="color: #64748b; width: 40%; font-weight: 500;">Login Email:</td>
          <td style="color: #0f172a; font-weight: 600; font-family: monospace;">${email}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 500;">Organization:</td>
          <td style="color: #0f172a; font-weight: 600;">${companyName}</td>
        </tr>
      </table>
    </div>

    <!-- CTA Button -->
    <div style="text-align: center; margin: 32px 0;">
      <a href="${setupUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: linear-gradient(135deg, #4f46e5 0%, #3b82f6 100%); color: #ffffff; font-size: 15px; font-weight: 600; text-decoration: none; padding: 14px 36px; border-radius: 8px; box-shadow: 0 4px 12px rgba(79, 70, 229, 0.25);">
        Set Your Password &amp; Get Started &rarr;
      </a>
    </div>

    <div style="background-color: #fffbe0; border-left: 4px solid #eab308; padding: 12px 16px; border-radius: 4px; margin-bottom: 24px;">
      <p style="margin: 0; font-size: 13px; color: #854d0e; line-height: 1.5;">
        ⏱️ This invitation link will expire in <strong>${expiresHours} hours</strong> and can only be used once. After setting your password you can log in at any time.
      </p>
    </div>

    <p style="margin: 0 0 16px 0; font-size: 13px; color: #64748b; line-height: 1.5;">
      If you did not expect this invitation, you can safely ignore this email.
    </p>

    <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 24px;">
      <p style="margin: 0; font-size: 12px; color: #94a3b8; word-break: break-all;">
        If the button above does not work, copy and paste this URL into your browser:<br/>
        <a href="${setupUrl}" target="_blank" rel="noopener noreferrer" style="color: #6366f1; text-decoration: underline;">${setupUrl}</a>
      </p>
    </div>
  `;

  const html = renderEmailWrapper({
    title: `You're invited to join ${companyName} on UEIBI`,
    preheader: `${name}, set your password to get started with ${companyName}.`,
    contentHtml,
  });

  const text = `${greeting}\n\n` +
    `You have been invited to join ${companyName} on the UEIBI platform.\n\n` +
    `Login Email: ${email}\n\n` +
    `Please set your password using the link below:\n${setupUrl}\n\n` +
    `This link will expire in ${expiresHours} hours and can only be used once.\n\n` +
    `After setting your password you can log in at any time at ${env.frontendOrigin}/login\n\n` +
    `UEIBI Platform`;

  return { html, text };
}

function escHtml(val) {
  if (val == null) return '';
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Payment & Workspace Activation Email Template (Scenario A Finance Handoff & Scenario B Direct CMD Link)
 */
export function renderPaymentActivationEmail({
  registration,
  actionUrl,
  expiresDays = 14,
  recipientRole = 'FINANCE',
}) {
  const isFinance = recipientRole === 'FINANCE';
  const recipientName = isFinance
    ? registration.financeName || 'Finance Team'
    : registration.fullName || 'Authorized Representative';
  const totalPayable = Number(registration.totalAmount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const subtotalAmount = Number(registration.subtotalAmount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const discountAmount = Number(registration.discountAmount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const gstAmount = Number(registration.gstAmount || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const seats = Number(registration.licenseQuantity || 10);
  const totalMonths = Number(registration.totalDurationMonths || (registration.subscriptionYears || 1) * 12);
  const workspaceHost = registration.subdomain ? `${registration.subdomain}.karyam.app` : registration.domainName;

  const badgeText = isFinance
    ? 'Finance Review & Payment Required'
    : 'Complete Payment & Activate Workspace';
  const heading = isFinance
    ? `Approve Billing & Complete Payment for ${escHtml(registration.companyName)}`
    : `Complete Your Karyam Workspace Payment`;
  const intro = isFinance
    ? `<strong>${escHtml(registration.fullName)}</strong> (${escHtml(registration.designation || 'CMD')}) has completed organization registration for <strong>${escHtml(registration.companyName)}</strong> and assigned payment &amp; billing activation to your Finance team.`
    : `Your organization setup for <strong>${escHtml(registration.companyName)}</strong> is saved and verified. Use the secure link below to complete payment and activate your Karyam workspace immediately.`;

  const contentHtml = `
    <div style="margin-bottom: 24px;">
      <span style="display: inline-block; background-color: #f3e8ff; color: #6b21a8; font-size: 12px; font-weight: 700; padding: 5px 12px; border-radius: 999px; letter-spacing: 0.3px;">
        ${badgeText}
      </span>
      <h1 style="margin: 14px 0 8px 0; font-size: 22px; font-weight: 800; color: #0f172a; line-height: 1.3;">
        ${heading}
      </h1>
      <p style="margin: 0; font-size: 14px; color: #475569; line-height: 1.6;">
        Hello ${escHtml(recipientName)},<br/><br/>${intro}
      </p>
    </div>

    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b; width: 42%;">Organization</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 700; color: #0f172a; text-align: right;">${escHtml(registration.companyName)}</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Official Domain</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">${escHtml(registration.domainName)}</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Workspace Address</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #4f46e5; text-align: right;">${escHtml(workspaceHost)}</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Authorized Contact</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">${escHtml(registration.fullName)} (${escHtml(registration.email)})</td>
      </tr>
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Plan &amp; Licenses</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">${seats} Licenses &middot; ${totalMonths} Months</td>
      </tr>
      ${registration.promoCode ? `
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Applied Offer Code</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 700; color: #15803d; text-align: right;">${escHtml(registration.promoCode)}</td>
      </tr>` : ''}
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">Taxable Subtotal</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">&#8377; ${subtotalAmount}</td>
      </tr>
      ${Number(registration.discountAmount || 0) > 0 ? `
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #15803d;">Discount Applied</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #15803d; text-align: right;">- &#8377; ${discountAmount}</td>
      </tr>` : ''}
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">GST</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">${registration.gstEnabled === false ? 'Excluded (&#8377; 0)' : `&#8377; ${gstAmount}`}</td>
      </tr>
      ${registration.gstin ? `
      <tr>
        <td style="padding: 6px 0; font-size: 13px; color: #64748b;">GSTIN</td>
        <td style="padding: 6px 0; font-size: 13px; font-weight: 600; color: #0f172a; text-align: right;">${escHtml(registration.gstin)}</td>
      </tr>` : ''}
      <tr>
        <td style="padding: 12px 0 4px 0; font-size: 15px; font-weight: 800; color: #0f172a; border-top: 1px solid #cbd5e1;">Total Payable</td>
        <td style="padding: 12px 0 4px 0; font-size: 18px; font-weight: 900; color: #6417ff; text-align: right; border-top: 1px solid #cbd5e1;">&#8377; ${totalPayable}</td>
      </tr>
    </table>

    <div style="text-align: center; margin: 28px 0;">
      <a href="${actionUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: linear-gradient(135deg, #6417ff 0%, #4f46e5 100%); color: #ffffff; font-size: 15px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 10px; box-shadow: 0 6px 16px rgba(100, 23, 255, 0.25);">
        Complete Payment &amp; Activate Workspace &rarr;
      </a>
    </div>

    <div style="background-color: #fffbeb; border-left: 4px solid #f59e0b; padding: 12px 16px; border-radius: 6px; margin-bottom: 20px;">
      <p style="margin: 0; font-size: 13px; color: #92400e; line-height: 1.5;">
        &#9201;&#65039; This secure payment &amp; activation link is valid for <strong>${expiresDays} days</strong>. Once payment is verified, your workspace activates automatically and this link cannot be reused for duplicate charges.
      </p>
    </div>

    <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 20px;">
      <p style="margin: 0; font-size: 12px; color: #64748b; word-break: break-all;">
        If the button above does not work, copy and paste this link into your browser:<br/>
        <a href="${actionUrl}" target="_blank" rel="noopener noreferrer" style="color: #6417ff; text-decoration: underline;">${actionUrl}</a>
      </p>
    </div>
  `;

  const html = renderEmailWrapper({
    title: `${badgeText} — ${escHtml(registration.companyName)}`,
    preheader: `Complete payment (${seats} licenses, INR ${totalPayable}) to activate ${registration.companyName} on Karyam.`,
    contentHtml,
  });

  const text =
    `Hello ${recipientName},\n\n` +
    `${isFinance ? `${registration.fullName} has assigned payment & billing activation for ${registration.companyName} to Finance.` : `Your organization setup for ${registration.companyName} is ready for payment & workspace activation.`}\n\n` +
    `Organization: ${registration.companyName}\n` +
    `Domain: ${registration.domainName}\n` +
    `Plan: ${seats} Licenses / ${totalMonths} Months\n` +
    `Total Payable: INR ${totalPayable}\n\n` +
    `Complete payment & activate workspace:\n${actionUrl}\n\n` +
    `This secure link expires in ${expiresDays} days.\n`;

  return { html, text };
}

/**
 * Department Head Account Activation & Set Password Email (HR, Finance, or Dual HR & Finance).
 */
export function renderDepartmentSetupEmail({
  setupUrl,
  expiresHours = 24,
  name,
  email,
  companyName,
  roleLabel = 'Department Head',
  isFinance = false,
  isDualRole = false,
  licenseCount = null,
  paymentAmountText = null,
}) {
  const safeName = escHtml(name || roleLabel);
  const safeCompany = escHtml(companyName || 'your organization');
  const safeEmail = escHtml(email);
  const safeRole = escHtml(roleLabel);

  const badgeText = isDualRole
    ? 'HR & Finance Account Activation'
    : isFinance
      ? 'Finance Account Activation'
      : 'HR Account Activation';

  const summaryRows = [
    `<tr><td style="color: #64748b; padding: 5px 0; width: 42%;">Organization</td><td style="color: #0f172a; font-weight: 700; text-align: right; padding: 5px 0;">${safeCompany}</td></tr>`,
    `<tr><td style="color: #64748b; padding: 5px 0;">Assigned Role(s)</td><td style="color: #6417ff; font-weight: 700; text-align: right; padding: 5px 0;">${safeRole}</td></tr>`,
    `<tr><td style="color: #64748b; padding: 5px 0;">Login Email</td><td style="color: #0f172a; font-weight: 600; font-family: monospace; text-align: right; padding: 5px 0;">${safeEmail}</td></tr>`,
  ];
  if (licenseCount) {
    summaryRows.push(`<tr><td style="color: #64748b; padding: 5px 0;">Workspace Licenses</td><td style="color: #0f172a; font-weight: 600; text-align: right; padding: 5px 0;">${Number(licenseCount)} Seats</td></tr>`);
  }
  if (isFinance && paymentAmountText) {
    summaryRows.push(`<tr><td style="color: #64748b; padding: 5px 0;">Verified Payment</td><td style="color: #15803d; font-weight: 700; text-align: right; padding: 5px 0;">${escHtml(paymentAmountText)}</td></tr>`);
  }

  const contentHtml = `
    <div style="margin-bottom: 22px;">
      <span style="display: inline-block; background-color: #f3e8ff; color: #6b21a8; font-size: 12px; font-weight: 700; padding: 5px 12px; border-radius: 999px;">
        ${badgeText}
      </span>
      <h1 style="margin: 14px 0 8px 0; font-size: 22px; font-weight: 800; color: #0f172a;">
        Set Your Password &amp; Activate Your Account
      </h1>
      <p style="margin: 0; font-size: 14px; color: #475569; line-height: 1.6;">
        Hello ${safeName},<br/><br/>
        <strong>${safeCompany}</strong> has completed registration and workspace payment on Karyam. Your <strong>${safeRole}</strong> account has been provisioned and is awaiting activation.
      </p>
    </div>

    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="font-size: 13.5px;">
        ${summaryRows.join('')}
      </table>
    </div>

    <div style="text-align: center; margin: 28px 0;">
      <a href="${setupUrl}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: linear-gradient(135deg, #6417ff 0%, #4f46e5 100%); color: #ffffff; font-size: 15px; font-weight: 700; text-decoration: none; padding: 14px 32px; border-radius: 10px; box-shadow: 0 6px 16px rgba(100, 23, 255, 0.25);">
        Set Password &amp; Activate Account &rarr;
      </a>
    </div>

    <div style="background-color: #fffbeb; border-left: 4px solid #f59e0b; padding: 12px 16px; border-radius: 6px; margin-bottom: 20px;">
      <p style="margin: 0; font-size: 13px; color: #92400e; line-height: 1.5;">
        &#9201;&#65039; This secure setup link expires in <strong>${expiresHours} hours</strong> and is single-use. Your account becomes active only after you create your password.
      </p>
    </div>

    <div style="border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 20px;">
      <p style="margin: 0; font-size: 12px; color: #64748b; word-break: break-all;">
        If the button above does not work, copy and paste this URL into your browser:<br/>
        <a href="${setupUrl}" target="_blank" rel="noopener noreferrer" style="color: #6417ff; text-decoration: underline;">${setupUrl}</a>
      </p>
    </div>
  `;

  const html = renderEmailWrapper({
    title: `Activate Your ${safeRole} Account — ${safeCompany}`,
    preheader: `Set your password to activate your ${roleLabel} account for ${companyName}.`,
    contentHtml,
  });

  const text =
    `Hello ${name || roleLabel},\n\n` +
    `${companyName} has completed registration and payment on Karyam. Your ${roleLabel} account is ready for activation.\n\n` +
    `Login Email: ${email}\n` +
    `Assigned Role(s): ${roleLabel}\n\n` +
    `Set your password and activate your account (valid for ${expiresHours} hours, single-use):\n${setupUrl}\n\n` +
    `Once your password is set, sign in at ${env.frontendOrigin}/login\n`;

  return { html, text };
}

