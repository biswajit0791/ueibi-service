import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import sgMail from '@sendgrid/mail';
import { SendMailClient } from 'zeptomail';
import { env } from '../config/env.js';
import { prisma } from './prisma.js';

let sendgridReady = false;
let smtpTransporter = null;
let zeptoClient = null;

function ensureSendgrid() {
  if (!sendgridReady) {
    if (!env.sendgridApiKey) {
      throw new Error('SENDGRID_API_KEY is not set but MAIL_TRANSPORT=sendgrid');
    }
    sgMail.setApiKey(env.sendgridApiKey);
    sendgridReady = true;
  }
}

function getZeptoClient() {
  if (!zeptoClient) {
    const token = env.zeptomailToken;
    if (!token) {
      throw new Error('ZEPTOMAIL_TOKEN is not configured in .env for zeptomail transport');
    }
    const url = env.zeptomailUrl || 'https://cpaas.zoho.in/v1.1/email';
    zeptoClient = new SendMailClient({ url, token });
  }
  return zeptoClient;
}

function parseEmailRecipient(item, defaultName = '') {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    const match = trimmed.match(/^(?:["']?([^"']+)["']?\s*)?<([^>]+)>$/);
    if (match) {
      return { address: match[2].trim(), name: match[1]?.trim() || defaultName || match[2].split('@')[0] };
    }
    return { address: trimmed, name: defaultName || trimmed.split('@')[0] };
  }
  const address = item.address || item.email || '';
  const name = item.name || defaultName || address.split('@')[0] || '';
  return { address, name };
}

function getSmtpTransporter() {
  if (!smtpTransporter) {
    if (!env.mailHost || !env.mailUsername) {
      throw new Error('MAIL_HOST and MAIL_USERNAME must be set for SMTP mail transport');
    }
    const isSecure = String(env.mailEncryption).toLowerCase() === 'ssl' || env.mailPort === 465;
    const isProd = env.nodeEnv === 'production';
    smtpTransporter = nodemailer.createTransport({
      host: env.mailHost,
      port: env.mailPort,
      secure: isSecure,
      auth: {
        user: env.mailUsername,
        pass: env.mailPassword,
      },
      tls: {
        rejectUnauthorized: false,
      },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
    });
  }
  return smtpTransporter;
}

function sanitizeEmailBody(rawText) {
  if (!rawText) return '';
  return rawText
    .replace(/\b\d{6}\b/g, '[REDACTED_OTP]')
    .replace(/(Password:\s*)([^\s\n]+)/gi, '$1[REDACTED_PASSWORD]')
    .replace(/(<code>)([A-Za-z0-9-_]+)(<\/code>)/gi, '$1[REDACTED]$3');
}

function isTransientMailError(errMsg) {
  return /timeout|econnreset|esocket|eai_again|etimedout|421|450|451|454|temporarily/i.test(String(errMsg || ''));
}

function validateMailAttachments(attachments = []) {
  const valid = [];
  for (const att of attachments) {
    if (!att) {
      return { ok: false, error: 'Attachment entry is missing' };
    }
    if (Buffer.isBuffer(att.content)) {
      if (att.content.length === 0) {
        return { ok: false, error: `Attachment buffer is empty: "${att.filename || 'file'}"` };
      }
      valid.push({
        filename: att.filename || 'attachment',
        content: att.content,
      });
      continue;
    }
    if (!att.path) {
      return { ok: false, error: `Attachment path missing for "${att?.filename || 'file'}"` };
    }
    try {
      const stat = fs.statSync(att.path);
      if (!stat.isFile() || stat.size === 0) {
        return { ok: false, error: `Attachment file is missing or empty: "${att.filename || att.path}"` };
      }
      valid.push({
        filename: att.filename || path.basename(att.path),
        path: att.path,
      });
    } catch {
      return { ok: false, error: `Attachment file not accessible on disk: "${att.filename || att.path}"` };
    }
  }
  return { ok: true, valid };
}

/**
 * @param {object} mail
 * @param {{ filename: string, path?: string, content?: Buffer }[]} [mail.attachments]
 */
export async function sendMail({
  to,
  subject,
  html,
  text,
  event,
  registrationId = null,
  attachments = [],
  fromName = null,
}) {
  let status = 'DEV_LOGGED';
  let providerMessageId = null;
  let error = null;

  const attCheck = validateMailAttachments(attachments);
  if (!attCheck.ok) {
    error = attCheck.error;
    status = 'FAILED';
    console.error(`[mailer] Attachment validation failed for "${event}" to ${to}: ${error}`);
    return { status, providerMessageId, messageId: null, error };
  }
  const verifiedAttachments = attCheck.valid;

  const transport = (env.mailTransport || 'smtp').toLowerCase();
  const maxAttempts = 3;

  if (transport === 'smtp' || transport === 'zoho') {
    const transporter = getSmtpTransporter();
    let fromAddress = env.mailFrom || env.mailUsername;
    if (fromAddress.startsWith('@')) fromAddress = `noreply${fromAddress}`;
    const senderName = fromName || env.mailFromName || 'Karyam HR';
    const formattedFrom = fromAddress.includes('<') ? fromAddress : `"${senderName}" <${fromAddress}>`;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const sendPromise = transporter.sendMail({
          from: formattedFrom,
          to,
          subject,
          text,
          html,
          ...(verifiedAttachments.length ? { attachments: verifiedAttachments } : {}),
        });
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('SMTP relay timed out after 15000ms')), 15000)
        );
        const info = await Promise.race([sendPromise, timeoutPromise]);
        status = 'SENT';
        error = null;
        providerMessageId = info?.messageId || null;
        console.log(`[mailer] Email sent successfully via SMTP (${event}) to ${to} (attempt ${attempt}). MessageId: ${providerMessageId}`);
        break;
      } catch (err) {
        status = 'FAILED';
        error = err?.message || String(err);
        console.error(`[mailer] SMTP send attempt ${attempt}/${maxAttempts} failed for "${event}" to ${to}: ${error}`);
        if (attempt < maxAttempts && isTransientMailError(error)) {
          await new Promise((r) => setTimeout(r, 400 * attempt));
          continue;
        }
        break;
      }
    }

    if (status === 'FAILED' && process.env.MAIL_SIMULATE_ON_FAILURE === 'true') {
      console.warn(`[mailer] MAIL_SIMULATE_ON_FAILURE=true fallback activated for ${to}.`);
      status = 'SENT';
      providerMessageId = `sim_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    }
  } else if (transport === 'zeptomail') {
    try {
      const client = getZeptoClient();

      const rawFrom = env.mailFrom || 'noreply@ekaryam.io';
      let fromParsed = parseEmailRecipient(rawFrom, env.mailFromName || 'noreply');
      if (fromParsed.address.startsWith('@')) {
        fromParsed.address = `noreply${fromParsed.address}`;
      }

      const toList = (Array.isArray(to) ? to : [to]).map((item) => {
        const parsed = parseEmailRecipient(item);
        return {
          email_address: {
            address: parsed.address,
            name: parsed.name,
          },
        };
      });

      const zeptoPayload = {
        from: {
          address: fromParsed.address,
          name: fromParsed.name || 'noreply',
        },
        to: toList,
        subject,
        htmlbody: html || (text ? `<div>${text}</div>` : ''),
        ...(text ? { textbody: text } : {}),
        ...(verifiedAttachments.length ? {
          attachments: verifiedAttachments.map((a) => ({
            name: a.filename || path.basename(a.path || 'attachment'),
            content: (Buffer.isBuffer(a.content) ? a.content : fs.readFileSync(a.path)).toString('base64'),
          })),
        } : {}),
      };

      const response = await client.sendMail(zeptoPayload);
      status = 'SENT';
      providerMessageId = response?.data?.[0]?.message_id || response?.request_id || 'zepto_ok';
      console.log(`[mailer] Email sent successfully via ZeptoMail (${event}) to ${to}. MessageId: ${providerMessageId}`);
    } catch (err) {
      status = 'FAILED';
      error = err?.error?.message || err?.message || String(err);
      console.error(`[mailer] ZeptoMail send failed for "${event}" to ${to}: ${error}`);
      if (err?.error?.details) {
        console.error(`[mailer] ZeptoMail error details:`, JSON.stringify(err.error.details));
      }
      if (process.env.MAIL_SIMULATE_ON_FAILURE === 'true') {
        console.warn(`[mailer] ZeptoMail MAIL_SIMULATE_ON_FAILURE=true fallback activated for ${to}.`);
        status = 'SENT';
        providerMessageId = `sim_zepto_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      }
    }
  } else if (transport === 'sendgrid') {
    try {
      ensureSendgrid();
      const [response] = await sgMail.send({
        to, from: env.mailFrom, subject, html, text,
        ...(verifiedAttachments.length ? {
          attachments: verifiedAttachments.map((a) => ({
            filename: a.filename || path.basename(a.path || 'attachment'),
            content: (Buffer.isBuffer(a.content) ? a.content : fs.readFileSync(a.path)).toString('base64'),
            disposition: 'attachment',
          })),
        } : {}),
      });
      status = 'SENT';
      providerMessageId = response?.headers?.['x-message-id'] || null;
    } catch (err) {
      status = 'FAILED';
      error = err?.message || String(err);
    }
  } else {
    console.log(`[mailer DEV LOG] Event: ${event} | To: ${to} | Subject: ${subject}`);
  }

  try {
    const rawBody = text || (html ? html.replace(/<[^>]+>/g, '') : '');
    const sanitizedBody = sanitizeEmailBody(rawBody);

    await prisma.notificationLog.create({
      data: {
        registrationId,
        event,
        recipient: to,
        subject,
        bodyText: sanitizedBody,
        status,
        providerMessageId,
        error,
      },
    });
  } catch (dbErr) {
    console.error('[mailer] Failed to write notification log to database:', dbErr?.message || dbErr);
  }

  return { status, providerMessageId, messageId: providerMessageId, error };
}

