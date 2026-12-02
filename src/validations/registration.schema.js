import { z } from 'zod';
import { DESIGNATIONS } from '../lib/constants.js';
import {
  domainMatchesEmail,
  validateCompanyName,
  validateFullName,
  validateDomainSyntax,
  validateSubdomainSyntax,
  validateOfficialEmailMatch,
  validatePassword,
  validateGstin,
} from '../lib/mouValidation.js';

export const validateDomainSchema = z.object({
  domainName: z.string().trim().min(1, 'Domain name is required'),
  companyName: z.string().trim().optional(),
  draftToken: z.string().trim().optional().nullable(),
});

export const validateSubdomainSchema = z.object({
  subdomain: z.string().trim().optional().nullable().or(z.literal('')),
  draftToken: z.string().trim().optional().nullable(),
});

export const validateOfficialEmailSchema = z.object({
  email: z.string().trim().min(1, 'Email is required'),
  domainName: z.string().trim().min(1, 'Company domain is required'),
  draftToken: z.string().trim().optional().nullable(),
});

export const publicPricingPreviewSchema = z.object({
  draftToken: z.string().trim().optional().nullable(),
  companyName: z.string().trim().optional().nullable(),
  cmdEmail: z.string().trim().optional().nullable(),
  hrEmail: z.string().trim().optional().nullable(),
  hrNotRequired: z.coerce.boolean().optional().default(false),
  financeEmail: z.string().trim().optional().nullable(),
  financeNotRequired: z.coerce.boolean().optional().default(false),
  additionalLicenses: z.coerce.number().int().min(0).optional(),
  licenseQuantity: z.coerce.number().int().min(1, 'License quantity must be at least 1').optional().default(10),
  subscriptionYears: z.coerce.number().int().min(1).max(10).optional().default(1),
  gstEnabled: z.coerce.boolean().optional().default(true),
  autoPopulateFromCoupon: z.coerce.boolean().optional().default(false),
  couponCode: z.string().trim().optional().nullable(),
  promoCode: z.string().trim().optional().nullable(),
});

export const validateCouponSchema = z.object({
  draftToken: z.string().trim().optional().nullable(),
  couponCode: z.string().trim().min(1, 'Coupon code is required'),
  companyName: z.string().trim().optional().nullable(),
  domainName: z.string().trim().optional().nullable(),
  cmdEmail: z.string().trim().optional().nullable(),
  hrEmail: z.string().trim().optional().nullable(),
  hrNotRequired: z.coerce.boolean().optional().default(false),
  financeEmail: z.string().trim().optional().nullable(),
  financeNotRequired: z.coerce.boolean().optional().default(false),
  additionalLicenses: z.coerce.number().int().min(0).optional(),
  licenseQuantity: z.coerce.number().int().min(1).optional().default(10),
  subscriptionYears: z.coerce.number().int().min(1).max(10).optional().default(1),
  gstEnabled: z.coerce.boolean().optional().default(true),
  autoPopulateFromCoupon: z.coerce.boolean().optional().default(true),
  promoCode: z.string().trim().optional().nullable(),
});

export const saveDraftSchema = z.object({
  draftToken: z.string().trim().optional().nullable(),
  currentStep: z.coerce.number().int().min(1).max(3).optional().default(1),
  companyName: z.string().trim().min(2, 'Company name must be at least 2 characters').max(120),
  companyType: z.string().trim().optional().nullable(),
  organizationStructureId: z.string().trim().optional().nullable(),
  domainName: z.string().trim().min(1, 'Domain name is required'),
  subdomain: z.string().trim().optional().nullable().or(z.literal('')),
  logoUrl: z.string().trim().max(1000).optional().nullable().or(z.literal('')),
  fullName: z.string().trim().optional().nullable(),
  designationId: z.string().trim().optional().nullable(),
  designation: z.string().trim().optional().nullable(),
  email: z.string().trim().optional().nullable(),
  password: z.string().optional().nullable(),
  emailVerified: z.coerce.boolean().optional().default(false),
  verificationToken: z.string().trim().optional().nullable(),
  hrNotRequired: z.coerce.boolean().optional().default(false),
  hrEmail: z.string().trim().optional().nullable().or(z.literal('')),
  hrName: z.string().trim().optional().nullable().or(z.literal('')),
  financeNotRequired: z.coerce.boolean().optional().default(false),
  financeEmail: z.string().trim().optional().nullable().or(z.literal('')),
  financeName: z.string().trim().optional().nullable().or(z.literal('')),
  licenseQuantity: z.coerce.number().int().min(1).optional().nullable(),
  subscriptionYears: z.coerce.number().int().min(1).max(10).optional().default(1),
  couponCode: z.string().trim().optional().nullable(),
  gstEnabled: z.coerce.boolean().optional().default(true),
  gstin: z.string().trim().optional().nullable().or(z.literal('')),
  gstAddress: z.string().trim().max(500).optional().nullable().or(z.literal('')),
  paymentMethod: z.string().trim().optional().nullable(),
});

export const otpRequestSchema = z
  .object({
    email: z.string().trim().email('Invalid email address format'),
    domainName: z.string().trim().min(1, 'Company domain is required'),
  })
  .refine((data) => {
    const res = validateOfficialEmailMatch(data.email, data.domainName);
    return res.valid;
  }, {
    message: 'Email domain must match registered company domain exactly',
    path: ['email'],
  });

export const otpVerifySchema = z.object({
  email: z.string().trim().email('Invalid email address format'),
  otp: z.string().trim().min(4, 'OTP must be at least 4 digits').max(10, 'OTP cannot exceed 10 digits'),
});

export const registrationSchema = z
  .object({
    companyName: z
      .string()
      .trim()
      .min(2, 'Company name must be at least 2 characters')
      .max(120, 'Company name cannot exceed 120 characters')
      .refine((val) => validateCompanyName(val).valid, {
        message: 'Company name cannot be an email address, URL, or invalid format',
      }),
    companyType: z.string().trim().min(1, 'Company type is required'),
    organizationStructureId: z.string().trim().optional(),
    domainName: z
      .string()
      .trim()
      .min(1, 'Domain name is required')
      .refine((val) => validateDomainSyntax(val).valid, {
        message: 'Invalid domain syntax or public email provider domain used',
      }),
    subdomain: z
      .string()
      .trim()
      .optional()
      .nullable()
      .or(z.literal(''))
      .refine((val) => validateSubdomainSyntax(val).valid, {
        message: 'Invalid subdomain format (3-40 lowercase alphanumeric/hyphen characters, non-reserved)',
      }),
    fullName: z
      .string()
      .trim()
      .min(2, 'Full name must be at least 2 characters')
      .max(100, 'Full name cannot exceed 100 characters')
      .refine((val) => validateFullName(val).valid, {
        message: 'Full name cannot be an email address, URL, or numbers-only',
      }),
    designationId: z.string().trim().optional().nullable(),
    designation: z.string().trim().min(1, 'Designation is required').max(100, 'Designation cannot exceed 100 characters'),
    email: z.string().trim().email('Invalid email address'),
    password: z.string().max(128, 'Password cannot exceed 128 characters').optional().nullable().or(z.literal('')),
    confirmPassword: z.string().max(128).optional().nullable().or(z.literal('')),

    // Stakeholders (HR and Finance)
    hrNotRequired: z.boolean().default(false),
    hrName: z
      .string()
      .trim()
      .max(100, 'HR full name cannot exceed 100 characters')
      .optional()
      .nullable()
      .or(z.literal('')),
    hrEmail: z.string().trim().optional().nullable().or(z.literal('')),

    financeNotRequired: z.boolean().default(false),
    financeName: z
      .string()
      .trim()
      .max(100, 'Finance full name cannot exceed 100 characters')
      .optional()
      .nullable()
      .or(z.literal('')),
    financeEmail: z.string().trim().optional().nullable().or(z.literal('')),

    // Purchase Configuration (CMD Controlled)
    additionalLicenses: z.coerce.number().int().min(0, 'Additional licenses cannot be negative').optional(),
    licenseQuantity: z.coerce.number().int().min(1, 'License quantity must be at least 1').optional(),
    subscriptionYears: z.coerce.number().int().min(1).max(10).optional().default(1),
    gstEnabled: z.coerce.boolean().optional().default(true),
    gstin: z
      .string()
      .trim()
      .optional()
      .nullable()
      .refine((val) => validateGstin(val).valid, {
        message: 'Invalid 15-character GSTIN format (e.g. 27ABCDE1234F1Z5)',
      }),
    gstAddress: z.string().trim().max(500).optional().nullable().or(z.literal('')),
    couponCode: z.string().trim().min(1, 'A valid coupon code is required before workspace activation'),
    promoCode: z.string().trim().optional().nullable(),
    logoUrl: z.string().trim().max(1000).optional().nullable().or(z.literal('')),
    paymentMode: z.enum(['ONLINE', 'CHEQUE']).optional().default('ONLINE'),
    handoffToFinance: z.boolean().optional().default(false),
    chequeNumber: z.string().trim().max(100).optional().nullable().or(z.literal('')),
    chequeDate: z.string().trim().optional().nullable().or(z.literal('')),
    chequeBankName: z.string().trim().max(150).optional().nullable().or(z.literal('')),
    chequeProofUrl: z.string().trim().max(1000).optional().nullable().or(z.literal('')),
    draftToken: z.string().trim().optional().nullable(),

    acceptedTerms: z.literal(true, {
      errorMap: () => ({ message: 'You must accept the terms to proceed' }),
    }),
    verificationToken: z.string().min(1, 'Valid email verification token is required'),
  })
  .superRefine((data, ctx) => {
    const hasPasswordInput = Boolean((data.password && data.password.length > 0) || (data.confirmPassword && data.confirmPassword.length > 0));
    if (hasPasswordInput || !data.draftToken) {
      if (!data.password || data.password.length < 8) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Password must be at least 8 characters',
          path: ['password'],
        });
      } else if (!validatePassword(data.password).valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Password must contain at least 1 uppercase letter, 1 lowercase letter, 1 number, 1 special character, and no leading/trailing spaces',
          path: ['password'],
        });
      }
      if (!data.confirmPassword || data.confirmPassword.length < 8) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Confirm password must be at least 8 characters',
          path: ['confirmPassword'],
        });
      } else if (data.password !== data.confirmPassword) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Passwords do not match',
          path: ['confirmPassword'],
        });
      }
    }

    if (!domainMatchesEmail(data.domainName, data.email)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CMD email domain must match registered company domain exactly',
        path: ['email'],
      });
    }

    // HR validation when not marked 'Not Required'
    if (!data.hrNotRequired) {
      const hr = (data.hrEmail || '').trim();
      if (!hr) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'HR Head official email is required (or check "HR Department Not Required")',
          path: ['hrEmail'],
        });
      } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(hr)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid HR Head email address',
          path: ['hrEmail'],
        });
      } else if (!domainMatchesEmail(data.domainName, hr)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'HR email domain must match registered company domain exactly',
          path: ['hrEmail'],
        });
      }
    }

    // Finance validation when not marked 'Not Required'
    if (!data.financeNotRequired) {
      const fin = (data.financeEmail || '').trim();
      if (!fin) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Finance Head official email is required (or check "Finance Department Not Required")',
          path: ['financeEmail'],
        });
      } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fin)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid Finance Head email address',
          path: ['financeEmail'],
        });
      } else if (!domainMatchesEmail(data.domainName, fin)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Finance email domain must match registered company domain exactly',
          path: ['financeEmail'],
        });
      }
    }

    if (!data.hrNotRequired && data.hrEmail && data.hrEmail.trim().toLowerCase() === data.email.trim().toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'HR email must be different from CMD official email (or select "HR Department Not Required")',
        path: ['hrEmail'],
      });
    }
    if (!data.financeNotRequired && data.financeEmail && data.financeEmail.trim().toLowerCase() === data.email.trim().toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Finance email must be different from CMD official email (or select "Finance Department Not Required")',
        path: ['financeEmail'],
      });
    }

    if (data.paymentMode === 'CHEQUE' && !data.handoffToFinance) {
      const hasChequeNum = Boolean(data.chequeNumber && data.chequeNumber.trim());
      const hasChequeDate = Boolean(data.chequeDate && data.chequeDate.trim());
      const hasProof = Boolean(data.chequeProofUrl && data.chequeProofUrl.trim());
      if (!hasProof && !(hasChequeNum && hasChequeDate)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Please provide cheque number & date, or upload a cheque image/document for verification.',
          path: ['chequeNumber'],
        });
      }
    }
  });

export const resendPaymentLinkSchema = z.object({
  draftToken: z.string().trim().optional().nullable(),
  email: z.string().trim().email('Valid email address required').optional().nullable(),
});
