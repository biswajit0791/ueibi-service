import { z } from 'zod';

// Optional PAN validation: if provided, must match 10-character PAN format or masked format.
export const panSchema = z
  .string()
  .trim()
  .transform((val) => val.toUpperCase())
  .refine(
    (val) => !val || /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/.test(val) || /^X{6}[0-9]{3,4}[A-Z]?$/.test(val),
    "PAN must be in format: 5 letters, 4 digits, 1 letter (e.g. ABCDE1234F)"
  )
  .optional()
  .nullable()
  .or(z.literal(''));

// Aadhaar validation (UIDAI Section 29 compliance): 12 digits, non-repeating sequence, or valid masked format
export const aadhaarSchema = z
  .string()
  .trim()
  .refine(
    (val) => {
      if (!val) return true;
      const clean = val.replace(/[\s-]/g, '');
      // If 12 digits, ensure not repeating dummy digits like 000000000000 or 111111111111
      if (/^\d{12}$/.test(clean)) {
        return !/^(\d)\1{11}$/.test(clean);
      }
      // Or valid masked format (e.g. XXXX-XXXX-1234, XXXXXXXX1234, ••••••••1234)
      return /^(X{4}-X{4}-\d{4}|X{8}\d{4}|[•*]{8}\d{4})$/i.test(val);
    },
    "Aadhaar must be a valid 12-digit number (e.g. 1234-5678-9012) or masked format"
  )
  .optional()
  .nullable()
  .or(z.literal(''));

const ratingSchema = z.coerce.number().int().min(1, "Rating must be between 1 and 10").max(10, "Rating must be between 1 and 10");

export const employeeIdOnlyParamSchema = z.object({
  id: z.string().min(1),
});

export const listEmployeesQuerySchema = z.object({
  search: z.string().max(200).optional(),
  role: z.enum(['SUPER_ADMIN', 'ADMIN', 'CMD', 'HR', 'FINANCE', 'MANAGER', 'EMPLOYEE', 'STUDENT', 'MENTOR']).optional(),
  status: z.enum(['INVITED', 'ACTIVE', 'EXITED']).optional(),
  department: z.string().max(120).optional(),
  departmentId: z.string().cuid().nullable().optional(),
  empType: z.enum(['PERMANENT', 'CONTRACT', 'PROBATION', 'INTERN', 'PART_TIME']).optional(),
  verificationStatus: z.enum(['ALL', 'PENDING_HR', 'VERIFIED', 'PENDING_SETUP', 'UNVERIFIED', 'PENDING_UEIBI']).optional(),
  onboardingStatus: z.enum(['ALL', 'PENDING', 'IN_PROGRESS', 'COMPLETED']).optional(),
  sortBy: z.enum(['name', 'employeeId', 'designation', 'department', 'joinDate', 'empType', 'status', 'createdAt']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  page: z.coerce.number().int().min(1).max(1000).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export const releaseLicenseSchema = z.object({
  mode: z.enum(['EMPLOYEE_REASSIGNMENT', 'EMPLOYEE_AND_WALLET', 'CAPACITY_WALLET_CREDIT']).default('EMPLOYEE_AND_WALLET'),
  employeeId: z.string().min(1).optional().nullable(),
  employeeIds: z.array(z.string().min(1)).max(200).optional(),
  seats: z.coerce.number().int().min(1).max(10000).optional(),
  reason: z.string().trim().min(3, 'Please provide a brief reason (minimum 3 characters).').max(500),
  idempotencyKey: z.string().trim().max(120).optional(),
});

export const sendWelcomeEmailsSchema = z.object({
  employeeIds: z.array(z.string().min(1)).min(1, 'Select at least one employee.').max(200),
  allowResend: z.boolean().optional().default(true),
});

export const validateFieldSchema = z.object({
  field: z.string().min(1, "Field name is required"),
  value: z.any(),
  employeeIdToExclude: z.string().optional().nullable(),
});

const nameRegex = /^[\p{L}\s.'-]+$/u;
export const employeeNameField = z.string().trim()
  .min(2, "Name must be at least 2 characters")
  .max(50, "Name cannot exceed 50 characters")
  .refine(val => !/^\d+$/.test(val.replace(/[\s.'-]/g, '')), "Name cannot be numbers only")
  .refine(val => (val.match(/[\p{L}]/gu) || []).length >= 2, "Name must contain at least 2 letters")
  .refine(val => !/\d/.test(val), "Name cannot contain numbers")
  .refine(val => nameRegex.test(val), "Name contains invalid characters");

export const employeePhoneField = z.string().trim()
  .refine(val => !val || !/[a-zA-Z]/.test(val), "Phone number cannot contain alphabetic letters")
  .refine(val => {
    if (!val) return true;
    const digits = val.replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15;
  }, "Phone number must contain between 7 and 15 digits")
  .optional()
  .nullable()
  .or(z.literal(''));

export const employeeDesignationField = z.string().trim()
  .min(2, "Designation must be at least 2 characters")
  .max(100, "Designation cannot exceed 100 characters");

export const inviteEmployeeSchema = z.object({
  email: z.string().trim().toLowerCase().email("A valid email address is required"),
  employeeId: z.string().trim().max(30).optional().nullable().or(z.literal('')),
  empType: z.enum(['PERMANENT', 'CONTRACT', 'PROBATION', 'INTERN', 'PART_TIME']).optional().nullable().or(z.literal('')),
  firstName: employeeNameField.optional().nullable().or(z.literal('')),
  lastName: employeeNameField.optional().nullable().or(z.literal('')),
  name: z.string().trim().min(2).max(100).optional().nullable().or(z.literal('')),
  role: z.string().optional().nullable().or(z.literal('')),
  designation: employeeDesignationField.optional().nullable().or(z.literal('')),
  department: z.string().trim().min(1, "Department is required").optional().nullable().or(z.literal('')),
  band: z.string().optional().nullable().or(z.literal('')),
  managerId: z.string().min(1).optional().nullable().or(z.literal('')),
  joinDate: z.string().optional().nullable().or(z.literal('')),
  phone: employeePhoneField,
  pan: panSchema,
  aadhaar: aadhaarSchema,
  dob: z.string().optional().nullable().or(z.literal('')),
  feedbackRemarks: z.string().optional().nullable().or(z.literal('')),
}).passthrough();

export const bulkInviteEmployeesSchema = z.object({
  employees: z.array(
    z.object({
      email: z.string().trim().toLowerCase().email("Valid email required"),
      employeeId: z.string().trim().max(30).optional().nullable().or(z.literal('')),
      empType: z.string().optional().nullable().or(z.literal('')),
      firstName: z.string().trim().optional().nullable().or(z.literal('')),
      lastName: z.string().trim().optional().nullable().or(z.literal('')),
      name: z.string().trim().optional().nullable().or(z.literal('')),
      role: z.string().optional().nullable().or(z.literal('')),
      designation: z.string().trim().optional().nullable().or(z.literal('')),
      department: z.string().trim().optional().nullable().or(z.literal('')),
      joinDate: z.string().optional().nullable().or(z.literal('')),
      managerId: z.string().optional().nullable().or(z.literal('')),
      phone: employeePhoneField,
    }).passthrough()
  ).min(1, "At least one employee must be provided"),
});

const workHistoryEntrySchema = z.object({
  companyName: z.string().min(1, "Company name is required"),
  designation: z.string().min(1, "Designation is required"),
  startDate: z.string().min(1, "Start date is required"),
  endDate: z.string().optional().nullable(),
  isCurrent: z.boolean().optional(),
  reasonForExit: z.string().optional().nullable(),
  remarks: z.string().optional().nullable(),
}).refine((data) => {
  if (data.startDate && data.endDate) {
    return new Date(data.startDate) <= new Date(data.endDate);
  }
  return true;
}, {
  message: "End date cannot be earlier than start date",
  path: ["endDate"],
});

const educationEntrySchema = z.object({
  qualification: z.string().min(1, "Qualification is required"),
  institutionName: z.string().min(1, "Institution name is required"),
  boardUniversity: z.string().optional().nullable().or(z.literal('')),
  passingYear: z.string().optional().nullable().or(z.literal('')),
  percentageCgpa: z.string().optional().nullable().or(z.literal('')),
});

// Explicit allow-list of fields an HR/Admin edit may change on an active employee.
// Anything not listed here (passwordHash, status, role, isDeleted, tenantId, …) is ignored.
export const updateEmployeeSchema = z.object({
  name: employeeNameField.optional(),
  email: z.string().trim().toLowerCase().email("A valid email address is required").optional(),
  employeeId: z.string().trim().max(30).optional().nullable().or(z.literal('')),
  designation: employeeDesignationField.optional(),
  department: z.string().optional(),
  band: z.string().optional().nullable(),
  officeLocation: z.string().optional().nullable(),
  empType: z.enum(['PERMANENT', 'CONTRACT', 'PROBATION', 'INTERN', 'PART_TIME']).optional(),
  managerId: z.string().min(1).optional().nullable(),
  joinDate: z.string().optional().nullable(),
  confirmationDate: z.string().optional().nullable(),
  phone: employeePhoneField,
  personalEmail: z.string().email().optional().or(z.literal('')),
  gender: z.string().optional().nullable(),
  dob: z.string().optional().nullable(),
  bloodGroup: z.string().optional().nullable(),
  emergencyContact: z.string().optional().nullable(),
  pan: panSchema,
  aadhaar: aadhaarSchema,
  uan: z.string().optional().nullable(),
  esic: z.string().optional().nullable(),
  remarks: z.string().optional().nullable(),
  docs: z.any().optional(),
  presentAddressLine1: z.string().optional().nullable(),
  presentAddressLine2: z.string().optional().nullable(),
  presentCity: z.string().optional().nullable(),
  presentState: z.string().optional().nullable(),
  presentPincode: z.string().optional().nullable(),
  permanentAddressLine1: z.string().optional().nullable(),
  permanentAddressLine2: z.string().optional().nullable(),
  permanentCity: z.string().optional().nullable(),
  permanentState: z.string().optional().nullable(),
  permanentPincode: z.string().optional().nullable(),
  sameAsPresentAddress: z.boolean().optional().nullable(),
  linkedinUrl: z.string().optional().nullable().or(z.literal('')),
  profilePhoto: z.string().optional().nullable(),
  primarySkills: z.array(z.string()).optional(),
  secondarySkills: z.array(z.string()).optional(),
  // Nested relation payloads — handled separately in the controller via upsert/delete-recreate
  bankDetails: z.object({
    bankName: z.string().optional(),
    accountNumber: z.string().optional(),
    ifscCode: z.string().optional(),
    branchName: z.string().optional(),
  }).partial().optional().nullable(),
  workHistory: z.array(workHistoryEntrySchema).optional().nullable(),
  educationHistory: z.array(educationEntrySchema).optional().nullable(),
});

export const onboardEmployeeSchema = z.object({
  newPassword: z.string().optional().nullable().or(z.literal('')),
  phone: z.string().optional().nullable().or(z.literal('')),
  pan: panSchema,
  aadhaar: aadhaarSchema,
  dob: z.string().optional().nullable().or(z.literal('')),
  joinDate: z.string().optional().nullable().or(z.literal('')),
  gender: z.string().optional().nullable().or(z.literal('')),
  maritalStatus: z.string().optional().nullable().or(z.literal('')),
  bloodGroup: z.string().optional().nullable().or(z.literal('')),
  nationality: z.string().optional().nullable().or(z.literal('')),
  personalEmail: z.string().email("A valid personal email address is required").optional().nullable().or(z.literal('')),
  alternatePhone: z.string().optional().nullable().or(z.literal('')),
  emergencyContact: z.string().optional().nullable().or(z.literal('')),
  emergencyContactRelation: z.string().optional().nullable().or(z.literal('')),
  emergencyContactName: z.string().optional().nullable().or(z.literal('')),
  emergencyContactPhone: z.string().optional().nullable().or(z.literal('')),
  nominees: z.array(z.object({
    name: z.string().trim().min(1),
    relationship: z.string().trim().min(1),
    dob: z.string().optional().nullable(),
    contactNumber: z.string().optional().nullable(),
    address: z.string().optional().nullable(),
  })).optional().nullable(),
  uan: z.string().optional().nullable().or(z.literal('')),
  esic: z.string().optional().nullable().or(z.literal('')),
  // Address Details
  presentAddressLine1: z.string().optional().nullable(),
  presentAddressLine2: z.string().optional().nullable(),
  presentCity: z.string().optional().nullable(),
  presentState: z.string().optional().nullable(),
  presentPincode: z.string().optional().nullable(),
  permanentAddressLine1: z.string().optional().nullable(),
  permanentAddressLine2: z.string().optional().nullable(),
  permanentCity: z.string().optional().nullable(),
  permanentState: z.string().optional().nullable(),
  permanentPincode: z.string().optional().nullable(),
  sameAsPresentAddress: z.boolean().optional().nullable(),
  // Professional Details
  linkedinUrl: z.string().optional().nullable().or(z.literal('')),
  primarySkills: z.array(z.string()).optional().nullable(),
  secondarySkills: z.array(z.string()).optional().nullable(),
  // Profile Photo
  profilePhoto: z.string().optional().nullable(),
  // Education History
  educationHistory: z.array(educationEntrySchema).optional().nullable(),
  // Bank Details — name, account and IFSC are required together; branch is optional.
  bankDetails: z.object({
    bankName: z.string().trim().min(1, "Bank name is required"),
    accountNumber: z.string().trim().regex(/^\d{9,18}$/, "Account number must be 9 to 18 digits"),
    ifscCode: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, "IFSC code must look like SBIN0001234"),
    branchName: z.string().trim().optional().nullable().or(z.literal('')),
  }).optional().nullable(),
  // Work History
  workHistory: z.array(workHistoryEntrySchema).optional().nullable(),
  docs: z.any().optional(),
}).passthrough();

export const createExEmployeeSchema = z.object({
  firstName: z.string().min(1, "First name is required"),
  lastName: z.string().min(1, "Last name is required"),
  email: z.string().email("A valid email address is required"),
  phone: z.string().min(6, "Phone number is required"),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i, "PAN must be in format: ABCDE1234F"),
  dob: z.union([z.string(), z.number()]).optional(),
  designation: z.string().min(1, "Designation is required"),
  department: z.string().min(1, "Department is required"),
  serviceStart: z.string().min(1, "Service start date is required"),
  serviceEnd: z.string().min(1, "Service end date is required"),
  exitReason: z.string().optional(),
  techRating: ratingSchema.optional(),
  attitudeRating: ratingSchema.optional(),
  conductValue: z.enum(['Excellent', 'Good', 'Average', 'Poor']).optional(),
  feedback: z.string().optional(),
  docs: z.any().optional(),
}).passthrough();

export const createNonJoinerSchema = z.object({
  firstName: z.string().min(1, "First name is required"),
  lastName: z.string().min(1, "Last name is required"),
  email: z.string().email("A valid email address is required"),
  phone: z.string().min(6, "Phone number is required"),
  pan: z.string().regex(/^[A-Z]{5}[0-9]{4}[A-Z]{1}$/i, "PAN must be in format: ABCDE1234F"),
  dob: z.union([z.string(), z.number()]).optional(),
  designation: z.string().min(1, "Designation is required"),
  department: z.string().min(1, "Department is required"),
  offerReleaseDate: z.string().min(1, "Offer release date is required"),
  dateOfJoining: z.string().min(1, "Proposed joining date is required"),
  salary: z.union([z.string(), z.number()]).optional(),
  offerAccepted: z.enum(['Yes', 'No', 'Sent']).optional(),
  feedback: z.string().optional(),
  docs: z.any().optional(),
}).passthrough();

export const updateActiveEmployeeSchema = z.object({
  name: z.string().min(2, "Name must be at least 2 characters").optional(),
  designation: z.string().min(2, "Designation is required").optional(),
  phone: z.string().min(10, "Phone must be at least 10 characters").optional().or(z.literal('')),
  pan: panSchema,
}).passthrough(); // Allow other fields to pass through without erroring

export const updateExEmployeeSchema = z.object({
  serviceStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Service start date must be YYYY-MM-DD").optional().or(z.literal('')),
  serviceEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Service end date must be YYYY-MM-DD").optional().or(z.literal('')),
  conductValue: z.enum(['Excellent', 'Good', 'Average', 'Poor']).optional(),
  techRating: z.number().min(1).max(10).optional(),
  attitudeRating: z.number().min(1).max(10).optional(),
  feedback: z.string().optional(),
}).passthrough();

export const updateNonJoinerSchema = z.object({
  offerReleaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Offer release date must be YYYY-MM-DD").optional().or(z.literal('')),
  dateOfJoining: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Proposed joining date must be YYYY-MM-DD").optional().or(z.literal('')),
  feedback: z.string().optional(),
}).passthrough();

/**
 * Schema for the dedicated employee exit / offboarding workflow.
 * Used by POST /api/employees/:id/exit to validate exit details before
 * atomically transitioning the TenantUser to EXITED and creating the
 * corresponding ExEmployeeRecord.
 */
export const exitEmployeeSchema = z.object({
  serviceStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Service start date must be YYYY-MM-DD"),
  serviceEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Service end / relieving date must be YYYY-MM-DD"),
  exitReason: z.enum([
    'Resigned', 'Terminated', 'Contract Ended', 'Retired', 'Absconded', 'Other'
  ], { errorMap: () => ({ message: 'Please select a valid exit reason' }) })
    .optional()
    .default('Resigned'),
  techRating: z.coerce.number().int().min(1, "Tech rating must be 1–10").max(10, "Tech rating must be 1–10").optional().default(8),
  attitudeRating: z.coerce.number().int().min(1, "Attitude rating must be 1–10").max(10, "Attitude rating must be 1–10").optional().default(8),
  conductValue: z.enum(['Excellent', 'Good', 'Average', 'Poor']).optional().default('Good'),
  feedback: z.string().optional().default(''),
  docs: z.any().optional(),
});

// Per-row shape is intentionally still loose (z.record) rather than the full
// createExEmployeeSchema/createNonJoinerSchema — the controller already does
// its own thorough per-row validation (email/PAN regex, rating bounds,
// defensive parsing) and deliberately SKIPS invalid rows rather than failing
// the whole batch, so a strict per-row schema here would change that partial-
// success behavior. The max() cap is the real hardening: it stops an
// unbounded array from being processed synchronously in one request.
export const bulkExEmployeeSchema = z.object({
  items: z.array(z.record(z.any())).min(1, 'Items array cannot be empty').max(500, 'Bulk import is limited to 500 rows per request'),
});

export const bulkNonJoinerSchema = z.object({
  items: z.array(z.record(z.any())).min(1, 'Items array cannot be empty').max(500, 'Bulk import is limited to 500 rows per request'),
});

export const addLicenseSchema = z.object({
  additionalSeats: z.coerce.number().int().min(1, 'Must add at least 1 license seat').max(10000, 'Cannot add more than 10,000 seats at once'),
  reason: z.string().trim().max(500).optional(),
});



export const retractLicenseSchema = z.object({
  seats: z.coerce.number().int().min(1, 'Must retract at least 1 license seat').max(10000),
  reason: z.string().trim().max(500).optional(),
});
