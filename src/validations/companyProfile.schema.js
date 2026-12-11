import { z } from 'zod';

const optionalText = (max = 250) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable();

const optionalEmail = () =>
  z
    .union([z.literal(''), z.string().trim().email('Enter a valid email address').max(180)])
    .optional()
    .nullable();

export const updateCompanyProfileSchema = z
  .object({
    companyName: z.string().trim().min(2, 'Company name must be at least 2 characters').max(160).optional(),
    industry: optionalText(120),
    companyType: optionalText(100),
    cin: optionalText(40),
    pan: z
      .union([
        z.literal(''),
        z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'Invalid PAN format (e.g. AAHCK1234F)'),
      ])
      .optional()
      .nullable(),
    gstin: z
      .union([
        z.literal(''),
        z
          .string()
          .trim()
          .toUpperCase()
          .regex(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'Invalid GSTIN format (15 characters)'),
      ])
      .optional()
      .nullable(),
    establishmentDate: z
      .union([z.literal(''), z.string().trim().refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date')])
      .optional()
      .nullable(),
    registeredAddress: optionalText(500),
    registeredCity: optionalText(120),
    registeredState: optionalText(120),
    registeredPostalCode: optionalText(20),
    registeredCountry: optionalText(100),
    corporateAddress: optionalText(500),
    corporateCity: optionalText(120),
    corporateState: optionalText(120),
    corporatePostalCode: optionalText(20),
    corporateCountry: optionalText(100),
    authorizedPersonName: optionalText(140),
    authorizedPersonDesignation: optionalText(120),
    officialEmail: optionalEmail(),
    officialPhone: optionalText(30),
    supportEmail: optionalEmail(),
    website: optionalText(200),
  })
  .strict();
