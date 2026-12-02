import { z } from "zod";

export const loginSchema = z.object({
  email: z
    .string({ error: "Email is required" })
    .trim()
    .toLowerCase()
    .email("Please enter a valid email address"),
  password: z
    .string({ error: "Password is required" })
    .min(1, "Password cannot be empty"),
});

export const forgotPasswordSchema = z.object({
  email: z
    .string({ error: "Email is required" })
    .trim()
    .toLowerCase()
    .email("Please enter a valid email address"),
});

export const resetPasswordSchema = z.object({
  token: z
    .string({ error: "Reset token is required" })
    .trim()
    .min(1, "Reset token cannot be empty"),
  newPassword: z
    .string({ error: "New password is required" })
    .min(8, "Password must be at least 8 characters long")
    .max(128, "Password must not exceed 128 characters"),
  confirmPassword: z
    .string()
    .optional(),
}).refine(
  (data) => data.confirmPassword === undefined || data.newPassword === data.confirmPassword,
  { message: "Passwords do not match", path: ["confirmPassword"] }
);

export const resendSetupLinkSchema = z.object({
  email: z.string().trim().toLowerCase().email("Please enter a valid email address").optional(),
  token: z.string().trim().min(1).optional(),
}).refine(
  (data) => Boolean(data.email || data.token),
  { message: "Either email or token is required" }
);
