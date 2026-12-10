import "dotenv/config";

const required = ["DATABASE_URL", "JWT_SECRET"];

const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) {
  throw new Error(
    `[env] Fatal configuration error: Missing required environment variable(s): ${missing.join(", ")}`,
  );
}

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: parseInt(process.env.PORT || "4000", 10),
  databaseUrl: process.env.DATABASE_URL,
  corsOrigin: process.env.CORS_ORIGIN || "http://localhost:5173",
  frontendOrigin: process.env.FRONTEND_ORIGIN || "http://localhost:5173",
  backendUrl: (process.env.BACKEND_URL || process.env.API_URL || `http://localhost:${process.env.PORT || 4000}`).replace(/\/+$/, ''),

  // Email (Zoho ZeptoMail / SMTP / SendGrid / Console)
  mailTransport: process.env.MAIL_TRANSPORT || "smtp",
  zeptomailUrl: process.env.ZEPTOMAIL_URL || "https://cpaas.zoho.in/v1.1/email",
  zeptomailToken: process.env.ZEPTOMAIL_TOKEN || "",
  mailFromName: process.env.MAIL_FROM_NAME || "noreply",
  mailHost: process.env.MAIL_HOST || "mail.ueibi.com",
  mailPort: parseInt(process.env.MAIL_PORT || "465", 10),
  mailEncryption: process.env.MAIL_ENCRYPTION || "ssl",
  mailUsername: process.env.MAIL_USERNAME || "administrator@ueibi.com",
  mailPassword: process.env.MAIL_PASSWORD || "",
  mailFrom:
    process.env.MAIL_FROM_ADDRESS ||
    process.env.MAIL_FROM ||
    "noreply@ekaryam.io",
  sendgridApiKey: process.env.SENDGRID_API_KEY,
  ueibiNotifyEmail: process.env.UEIBI_NOTIFY_EMAIL || "ops@ueibi.local",

  licenseUnitPrice: parseFloat(process.env.LICENSE_UNIT_PRICE || "3999"),
  gstRate: parseFloat(process.env.GST_RATE || "0.18"),

  // Who the invoice is FROM. A GST invoice must carry the issuer's registered
  // name and GSTIN; these are blank until set, and the invoice page says so
  // rather than printing a placeholder that looks real.
  invoiceIssuerName: process.env.INVOICE_ISSUER_NAME || "UEIBI",
  invoiceIssuerGstin: process.env.INVOICE_ISSUER_GSTIN || "",
  invoiceIssuerAddress: process.env.INVOICE_ISSUER_ADDRESS || "",

  // Razorpay Test Mode (backend-only — NEVER expose keySecret to clients)
  razorpayKeyId: process.env.RAZORPAY_KEY_ID || "",
  razorpayKeySecret: process.env.RAZORPAY_KEY_SECRET || "",

  otpTtlMinutes: parseInt(process.env.OTP_TTL_MINUTES || "10", 10),
  otpMaxAttempts: parseInt(process.env.OTP_MAX_ATTEMPTS || "5", 10),
  actionTokenTtlDays: parseInt(process.env.ACTION_TOKEN_TTL_DAYS || "14", 10),
  passwordResetTokenExpiresMinutes: parseInt(
    process.env.PASSWORD_RESET_TOKEN_EXPIRES_MINUTES || "30",
    10,
  ),

  jwtSecret: process.env.JWT_SECRET,

  // MongoDB & Apache Kafka
  mongodbUri: process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/ueibi",
  kafkaBrokers: (process.env.KAFKA_BROKERS || "127.0.0.1:9092")
    .split(",")
    .map((b) => b.trim()),
  kafkaClientId: process.env.KAFKA_CLIENT_ID || "ueibi-service",
  kafkaGroupId: process.env.KAFKA_GROUP_ID || "ueibi-gallery-consumer-group",
  kafkaTopicGallery: process.env.KAFKA_TOPIC_GALLERY || "ueibi-gallery-events",
  kafkaGroupIdChat: process.env.KAFKA_GROUP_ID_CHAT || "ueibi-chat-consumer-group",
  kafkaTopicChat: process.env.KAFKA_TOPIC_CHAT || "ueibi-chat-events",
  kafkaGroupIdCxo: process.env.KAFKA_GROUP_ID_CXO || "ueibi-cxo-consumer-group",
  kafkaTopicCxo: process.env.KAFKA_TOPIC_CXO || "ueibi-cxo-events",
  kafkaSsl: process.env.KAFKA_SSL === "true",
  kafkaSaslMechanism: process.env.KAFKA_SASL_MECHANISM || "plain",
  kafkaSaslUsername: process.env.KAFKA_SASL_USERNAME || "",
  kafkaSaslPassword: process.env.KAFKA_SASL_PASSWORD || "",

  // File & Object Storage (local | s3)
  storageProvider: (process.env.STORAGE_PROVIDER || "local").trim().toLowerCase(),
  uploadDir: process.env.UPLOAD_DIR || "./uploads",
  awsRegion: (process.env.AWS_REGION || "ap-south-1").trim(),
  awsS3Bucket: (process.env.AWS_S3_BUCKET || "").trim(),
  awsAccessKeyId: (process.env.AWS_ACCESS_KEY_ID || "").trim(),
  awsSecretAccessKey: (process.env.AWS_SECRET_ACCESS_KEY || "").trim(),
  awsS3Prefix: (process.env.AWS_S3_PREFIX || "").trim().replace(/^\/+|\/+$/g, ""),
  awsS3Endpoint: (process.env.AWS_S3_ENDPOINT || "").trim(),
  awsS3ForcePathStyle: process.env.AWS_S3_FORCE_PATH_STYLE === "true",
  awsS3PresignExpiresSeconds: parseInt(process.env.AWS_S3_PRESIGN_EXPIRES_SECONDS || "900", 10),
};
