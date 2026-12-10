import { getCachedPlatformBranding } from './platformBranding.service.js';

/**
 * invoiceLayout.service.js — turning designer settings into an invoice template.
 *
 * The designer is a settings form, not a markup editor, so this is where those
 * settings become the Mustache template that the existing renderer already
 * consumes. Everything downstream — renderInvoiceTemplate, buildInvoiceView,
 * sanitisation, version pinning, the print page — is unchanged.
 *
 * That is the point: the designer is a new front end onto the existing
 * pipeline, not a second pipeline.
 *
 * Some sections are LOCKED ON. A tax invoice must identify the supplier and
 * their GSTIN, carry its number and date, identify the recipient, and show the
 * taxable value and tax separately. Those cannot be switched off, which is what
 * replaces the old "required token missing" check — the mistake is now
 * unmakeable rather than merely caught.
 */

/** Sections a GST invoice cannot legally omit, with why, shown in the designer. */
export const LOCKED_SECTIONS = {
  showCompanyDetails: 'the supplier must be identified on a tax invoice',
  showInvoiceNumber: 'every tax invoice needs its serial number',
  showInvoiceDate: 'a tax invoice must be dated',
  showCustomerDetails: 'the recipient must be identified',
  showProductTable: 'the goods or services supplied must be described',
  showTaxBreakdown: 'the taxable value and tax must be shown separately',
  showTotal: 'the invoice total must be stated',
};

/** Everything the designer can switch, and what it defaults to. */
export const DEFAULT_SETTINGS = {
  layoutStyle: 'CLASSIC',          // CLASSIC | MODERN | COMPACT

  logoUrl: null,
  watermarkUrl: null,

  headerBackground: '#ffffff',
  footerBackground: '#ffffff',
  primaryBrand: '#0f172a',
  secondaryText: '#64748b',
  accentBackground: '#f5f3ff',
  fontFamily: 'Helvetica',         // Helvetica | Georgia | Courier
  baseFontSize: 13,
  borderStyle: 'SOLID',            // SOLID | DASHED | NONE

  paperSize: 'A4',                 // A4 | LETTER | LEGAL
  orientation: 'PORTRAIT',
  pageMargin: 16,                  // mm
  showPageNumbers: true,

  sacCode: '998314',
  issuerCin: '',
  reverseCharge: 'No',
  gstDisplayMode: 'SPLIT',         // SPLIT | COMBINED

  showCompanyLogo: true,
  showCompanyDetails: true,
  showInvoiceNumber: true,
  showInvoiceDate: true,
  showDueDate: true,
  showCustomerDetails: true,
  showCustomerGstin: true,
  showProductTable: true,
  showTermPeriod: true,
  showDiscount: true,
  showCoupon: true,
  showTaxBreakdown: true,
  showTotal: true,
  showPaymentHistory: true,
  showAmountPaid: true,
  showNotes: true,
  showSignature: false,
  showSeal: false,
  showFooter: true,

  footerMessage: '',
  termsText: '',
};

/** Preset defaults for the Modern Branded invoice template. */
export const MODERN_BRANDED_DEFAULTS = {
  ...DEFAULT_SETTINGS,
  layoutStyle: 'MODERN',
  primaryBrand: '#6417FF',
  secondaryText: '#64748b',
  accentBackground: '#F5F3FF',
  headerBackground: '#ffffff',
  footerBackground: '#ffffff',
  borderStyle: 'SOLID',
  pageMargin: 12,
  gstDisplayMode: 'SPLIT',
  sacCode: '998314',
  reverseCharge: 'No',
};

const FONT_STACK = {
  Helvetica: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  Georgia: "Georgia, 'Times New Roman', serif",
  Courier: "'Courier New', Courier, monospace",
};

const PAPER = {
  A4: '210mm 297mm',
  LETTER: '8.5in 11in',
  LEGAL: '8.5in 14in',
};

/** Merges saved settings over the defaults and forces the locked sections on. */
export function normaliseSettings(input) {
  const s = { ...DEFAULT_SETTINGS, ...(input || {}) };
  // Belt and braces: the designer renders these as locked, the API validates
  // them, and they are forced here too. A tax invoice missing its GSTIN is the
  // kind of thing that should take three independent failures to produce.
  for (const key of Object.keys(LOCKED_SECTIONS)) s[key] = true;
  return s;
}

/** Which locked sections a submitted settings object tried to switch off. */
export function disabledLockedSections(input) {
  return Object.entries(LOCKED_SECTIONS)
    .filter(([key]) => input && input[key] === false)
    .map(([key, why]) => ({ section: key, why }));
}

/** Escapes a value for safe inclusion in generated markup. */
const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/** A colour we are willing to put in a stylesheet. */
const colour = (v, fallback) => (/^#[0-9a-f]{3,8}$/i.test(String(v || '')) ? v : fallback);

/** An image URL we are willing to render. Same-origin uploads or https only. */
const imageUrl = (v) => {
  const s = String(v || '').trim();
  if (!s) return null;
  if (s.startsWith('/uploads/') || s.startsWith('/api/uploads/')) return s;
  if (/^https:\/\//i.test(s)) return s;
  return null;
};

const svgIcon = (stroke, body) => (
  `<svg class="mb-ico" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
);

const ICONS = {
  doc: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 12 12 17 22 12"/><polyline points="2 17 12 22 22 17"/>',
  tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/>',
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  card: '<rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
};

function buildModernBrandedHtml(s) {
  const pb = getCachedPlatformBranding();
  const brand = colour(s.primaryBrand, pb.primaryColor || '#054CAE');
  const logo = imageUrl(s.logoUrl || pb.logoUrl);
  const signature = imageUrl(s.signatureUrl);
  const seal = imageUrl(s.sealUrl);
  const out = [];

  out.push('<div class="mb-sheet">');

  // Top-right decorative purple wave swoosh
  out.push(
    `<svg class="mb-wave-top" viewBox="0 0 280 180" aria-hidden="true">`
    + `<path d="M90,0 C140,45 190,30 225,85 C250,124 250,155 280,175 L280,0 Z" fill="${brand}" opacity="0.16"/>`
    + `<path d="M145,0 C180,38 220,52 248,108 C262,135 270,158 280,168 L280,0 Z" fill="${brand}" opacity="0.28"/>`
    + `</svg>`,
  );

  // Header row (Left: Logo + TAX INVOICE title + bar; Right: Pill badge + Issuer company info)
  out.push('<table class="mb-head"><tr><td class="mb-head-left">');
  if (s.showCompanyLogo) {
    if (logo) {
      out.push(`<img class="mb-logo" src="${esc(logo)}" alt="{{issuerName}}" />`);
    } else {
      out.push(
        `<div class="mb-brand-lockup">`
        + `<span class="mb-monogram" aria-hidden="true">`
        + `<svg viewBox="0 0 32 32" width="22" height="22" fill="none"><rect x="3" y="4" width="6" height="24" rx="3" fill="#0ea5e9"/><path d="M13 16 L24 5" stroke="${brand}" stroke-width="5" stroke-linecap="round"/><path d="M13 16 L24 27" stroke="#2563eb" stroke-width="5" stroke-linecap="round"/></svg>`
        + `</span>`
        + `<span class="mb-wordmark">{{issuerName}}</span>`
        + `</div>`,
      );
    }
  }
  out.push('<h1 class="mb-title">{{#isVoid}}VOID INVOICE{{/isVoid}}{{^isVoid}}TAX INVOICE{{/isVoid}}</h1>');
  out.push('<div class="mb-title-bar"></div>');
  out.push('</td><td class="mb-head-right">');
  out.push('<span class="mb-pill-badge">{{#isVoid}}Voided Invoice{{/isVoid}}{{#isDraft}}Draft Invoice{{/isDraft}}{{^isVoid}}{{^isDraft}}Tax Invoice{{/isDraft}}{{/isVoid}}</span>');
  out.push('<h2 class="mb-issuer-name">{{issuerName}}</h2>');
  out.push('{{#hasIssuerAddress}}<p class="mb-issuer-addr">{{issuerAddress}}</p>{{/hasIssuerAddress}}');
  out.push('<div class="mb-issuer-ids">');
  out.push('<div><span class="mb-id-k">GSTIN</span><span class="mb-id-colon">:</span><span class="mb-id-v">{{#hasIssuerGstin}}{{issuerGstin}}{{/hasIssuerGstin}}{{^hasIssuerGstin}}—{{/hasIssuerGstin}}</span></div>');
  out.push('{{#hasIssuerCin}}<div><span class="mb-id-k">CIN</span><span class="mb-id-colon">:</span><span class="mb-id-v">{{issuerCin}}</span></div>{{/hasIssuerCin}}');
  out.push('</div>');
  out.push('</td></tr></table>');

  out.push('{{#isVoid}}<div class="void">This invoice was voided on {{voidedAt}}. {{voidReason}} It is not payable.</div>{{/isVoid}}');

  // Top 2-column Bill To + Invoice Metadata cards
  out.push('<table class="mb-info-grid"><tr><td class="mb-col-billto">');
  out.push('<div class="mb-billto-card">');
  out.push('<p class="mb-card-title">Bill To:</p>');
  out.push('<table class="mb-kv">');
  out.push('<tr><td class="mb-kv-k">Name</td><td class="mb-kv-c">:</td><td class="mb-kv-v"><strong>{{billToName}}</strong></td></tr>');
  if (s.showCustomerGstin) {
    out.push('<tr><td class="mb-kv-k">GSTIN</td><td class="mb-kv-c">:</td><td class="mb-kv-v">{{#billToGstin}}{{billToGstin}}{{/billToGstin}}{{^billToGstin}}—{{/billToGstin}}</td></tr>');
  }
  out.push('<tr><td class="mb-kv-k">Address</td><td class="mb-kv-c">:</td><td class="mb-kv-v mb-addr">{{#hasAddress}}{{billToAddress}}{{/hasAddress}}{{^hasAddress}}{{billToEmail}}{{/hasAddress}}</td></tr>');
  out.push('{{#hasCity}}<tr><td class="mb-kv-k">City</td><td class="mb-kv-c">:</td><td class="mb-kv-v">{{city}}</td></tr>{{/hasCity}}');
  out.push('</table></div>');
  out.push('</td><td class="mb-col-spacer"></td><td class="mb-col-meta">');
  out.push('<div class="mb-meta-card"><table class="mb-meta-list">');
  out.push(`<tr><td class="mb-meta-ico">${svgIcon(brand, ICONS.doc)}</td><td class="mb-meta-k">Invoice No.</td><td class="mb-meta-c">:</td><td class="mb-meta-v"><strong>{{invoiceNumber}}</strong></td></tr>`);
  out.push(`<tr><td class="mb-meta-ico">${svgIcon(brand, ICONS.calendar)}</td><td class="mb-meta-k">Invoice Date</td><td class="mb-meta-c">:</td><td class="mb-meta-v">{{issuedAt}}</td></tr>`);
  out.push(`{{#hasPrimeRef}}<tr class="mb-meta-highlight"><td class="mb-meta-ico">${svgIcon(brand, ICONS.doc)}</td><td class="mb-meta-k">Prime Invoice Ref.</td><td class="mb-meta-c">:</td><td class="mb-meta-v"><strong>{{primeInvoiceRef}}</strong></td></tr>{{/hasPrimeRef}}`);
  if (s.showDueDate) {
    out.push(`{{#dueAt}}<tr><td class="mb-meta-ico">${svgIcon(brand, ICONS.calendar)}</td><td class="mb-meta-k">Due Date</td><td class="mb-meta-c">:</td><td class="mb-meta-v">{{dueAt}}</td></tr>{{/dueAt}}`);
  }
  if (s.showTermPeriod) {
    out.push(`<tr><td class="mb-meta-ico">${svgIcon(brand, ICONS.calendar)}</td><td class="mb-meta-k">Billing Period</td><td class="mb-meta-c">:</td><td class="mb-meta-v">{{billingPeriodText}}</td></tr>`);
  }
  out.push(`{{#hasBdm}}<tr><td class="mb-meta-ico">${svgIcon(brand, ICONS.user)}</td><td class="mb-meta-k">Account BDM</td><td class="mb-meta-c">:</td><td class="mb-meta-v">{{bdmName}}</td></tr>{{/hasBdm}}`);
  out.push('</table></div>');
  out.push('</td></tr></table>');

  // Purple Gradient Item Table (locked product table)
  out.push('<div class="mb-table-wrap"><table class="mb-lines">');
  out.push('<thead><tr>');
  out.push('<th>Item</th><th class="center">SAC Code</th><th class="center">Qty</th><th class="right">Unit Price</th>');
  if (s.showTermPeriod) out.push('<th class="center">Subscription Period</th>');
  out.push('<th class="right">Amount</th>');
  out.push('</tr></thead><tbody><tr>');
  out.push('<td><div class="mb-item-title">{{packageName}}</div><div class="mb-item-sub">({{subscriptionType}}){{#hasFreeMonths}} &middot; +{{freeDurationText}} Promo Free{{/hasFreeMonths}}</div></td>');
  out.push('<td class="center">{{sacCode}}</td>');
  out.push('<td class="center">{{quantity}}</td>');
  out.push('<td class="right">{{unitPrice}}</td>');
  if (s.showTermPeriod) {
    out.push('<td class="center"><div class="mb-period-main">{{totalDurationText}}</div><div class="mb-item-sub">({{billingPeriodText}})</div></td>');
  }
  out.push('<td class="right"><strong>{{subtotal}}</strong></td>');
  out.push('</tr></tbody></table></div>');

  // Lower Two-Column Section: Subscription Metadata & Payment Method (left) | Financial Totals & Grand Total Pill (right)
  out.push('<table class="mb-lower-grid"><tr><td class="mb-lower-left">');
  out.push('<table class="mb-facts">');
  out.push(`<tr><td class="mb-fact-ico"><span class="mb-ico-box">${svgIcon(brand, ICONS.layers)}</span></td><td class="mb-fact-body"><div class="mb-fact-k">Subscription Type</div><div class="mb-fact-v">{{subscriptionType}}</div></td></tr>`);
  if (s.showCoupon) {
    out.push(`{{#hasCoupon}}<tr><td class="mb-fact-ico"><span class="mb-ico-box">${svgIcon(brand, ICONS.tag)}</span></td><td class="mb-fact-body"><div class="mb-fact-k">Coupon / Offer Applied</div><div class="mb-fact-v">{{couponCode}}{{#hasFreeMonths}} &middot; +{{freeDurationText}} Free{{/hasFreeMonths}}</div></td></tr>{{/hasCoupon}}`);
    out.push(`{{^hasCoupon}}{{#hasFreeMonths}}<tr><td class="mb-fact-ico"><span class="mb-ico-box">${svgIcon(brand, ICONS.tag)}</span></td><td class="mb-fact-body"><div class="mb-fact-k">Promotional Extension</div><div class="mb-fact-v">{{paidDurationText}} Paid + {{freeDurationText}} Free</div></td></tr>{{/hasFreeMonths}}{{/hasCoupon}}`);
  }
  out.push(`<tr><td class="mb-fact-ico"><span class="mb-ico-box">${svgIcon(brand, ICONS.info)}</span></td><td class="mb-fact-body"><div class="mb-fact-k">Reverse Charge Applicable</div><div class="mb-fact-v">{{reverseCharge}}</div></td></tr>`);
  if (s.showPaymentHistory) {
    out.push(`<tr><td class="mb-fact-ico"><span class="mb-ico-box">${svgIcon(brand, ICONS.card)}</span></td><td class="mb-fact-body"><div class="mb-fact-k">Payment Method</div><div class="mb-fact-v">{{paymentMethodDisplay}}</div></td></tr>`);
  }
  out.push('</table>');
  out.push('</td><td class="mb-lower-divider"></td><td class="mb-lower-right">');

  out.push('<table class="mb-totals">');
  out.push('<tr><td>Subtotal</td><td class="right">{{subtotal}}</td></tr>');
  if (s.showDiscount) {
    const label = s.showCoupon ? 'Discount {{#couponCode}}({{couponCode}}){{/couponCode}}' : 'Discount';
    out.push(`{{#hasDiscount}}<tr class="mb-disc-row"><td>${label}</td><td class="right">&minus;{{discountAmount}}</td></tr>{{/hasDiscount}}`);
  }
  if (s.gstDisplayMode === 'COMBINED') {
    out.push('<tr><td>{{taxName}} ({{gstRatePercent}}%)</td><td class="right">{{gstAmount}}</td></tr>');
  } else {
    out.push('<tr><td>CGST ({{cgstRatePercent}}%)</td><td class="right">{{cgstAmount}}</td></tr>');
    out.push('<tr><td>SGST ({{sgstRatePercent}}%)</td><td class="right">{{sgstAmount}}</td></tr>');
  }
  out.push('{{#hasCreditRedeemed}}<tr class="mb-disc-row"><td>Wallet Credit</td><td class="right">&minus;{{creditRedeemed}}</td></tr>{{/hasCreditRedeemed}}');
  out.push('</table>');

  out.push('<div class="mb-grand-pill"><span>Grand Total</span><span class="mb-grand-amt">{{total}}</span></div>');

  if (s.showAmountPaid) {
    out.push('<table class="mb-settlement">');
    out.push('{{#isPaid}}<tr class="mb-paid-row"><td>Amount Paid</td><td class="right">{{amountPaid}}</td></tr>{{/isPaid}}');
    out.push('{{#hasOutstanding}}<tr><td>Amount Paid</td><td class="right">{{amountPaid}}</td></tr><tr class="mb-due-row"><td>Balance Due</td><td class="right">{{outstanding}}</td></tr>{{/hasOutstanding}}');
    out.push('</table>');
  }
  out.push('</td></tr></table>');

  // Detailed payment receipts / refunds when present
  if (s.showPaymentHistory) {
    out.push('{{#hasPayments}}<div class="mb-subtable-wrap"><p class="mb-subtable-label">Payment Receipts</p><table class="mb-payments">'
      + '{{#payments}}<tr><td class="muted">{{date}} &middot; {{methodTitle}}{{#reference}} &middot; {{reference}}{{/reference}}</td>'
      + '<td class="right"><strong>{{amount}}</strong></td></tr>{{/payments}}</table></div>{{/hasPayments}}');
    out.push('{{#hasRefunds}}<div class="mb-subtable-wrap"><p class="mb-subtable-label">Refunds Processed</p><table class="mb-payments">'
      + '{{#refunds}}<tr><td class="muted">{{date}} &middot; {{method}}{{#reason}} &middot; {{reason}}{{/reason}}</td>'
      + '<td class="right">&minus;{{amount}}</td></tr>{{/refunds}}</table></div>{{/hasRefunds}}');
    out.push('{{#hasUnverifiedPayment}}<p class="warn">One or more payments shown were carried '
      + 'forward from the pre-billing signup flow. Their references predate gateway '
      + 'verification and have not been reconciled against a bank statement.</p>{{/hasUnverifiedPayment}}');
  }

  // Highlighted lavender Note bar
  if (s.showNotes) {
    out.push('{{#notes}}<div class="mb-note-bar"><span class="mb-note-label">Note:</span> {{notes}}</div>{{/notes}}');
  }

  // Signature & seal (supports either template settings asset or uploaded InvoiceSetting asset)
  if (s.showSignature || s.showSeal) {
    out.push('<table class="marks"><tr>');
    out.push('<td>' + (s.showSignature
      ? (signature
        ? `<img class="mark" src="${esc(signature)}" alt="Authorised signature" /><p class="muted">Authorised signature</p>`
        : '{{#hasSignature}}<img class="mark" src="{{issuerSignatureUrl}}" alt="Authorised signature" /><p class="muted">Authorised signature</p>{{/hasSignature}}')
      : '') + '</td>');
    out.push('<td class="right">' + (s.showSeal
      ? (seal
        ? `<img class="mark" src="${esc(seal)}" alt="Company seal" />`
        : '{{#hasSeal}}<img class="mark" src="{{issuerSealUrl}}" alt="Company seal" />{{/hasSeal}}')
      : '') + '</td>');
    out.push('</tr></table>');
  }

  const legalNotice = s.termsText
    ? esc(s.termsText)
    : "This is computer generated invoice and doesn't require signature.";
  out.push(`<div class="mb-legal-line">${legalNotice}</div>`);

  if (s.showFooter) {
    const footerCopy = s.footerMessage
      ? esc(s.footerMessage)
      : 'Thank you for choosing <span class="mb-footer-brand">{{issuerName}}.</span>';
    out.push(`<div class="mb-footer">${footerCopy}</div>`);
  }

  // Bottom decorative lavender/purple wave
  out.push(
    `<svg class="mb-wave-bottom" viewBox="0 0 800 95" preserveAspectRatio="none" aria-hidden="true">`
    + `<path d="M0,48 C180,90 360,18 560,60 C670,82 745,58 800,32 L800,95 L0,95 Z" fill="${brand}" opacity="0.14"/>`
    + `<path d="M0,66 C210,32 430,92 640,54 C720,40 765,52 800,64 L800,95 L0,95 Z" fill="${brand}" opacity="0.24"/>`
    + `</svg>`,
  );

  out.push('</div>');
  return out.join('\n');
}

function buildModernBrandedCss(s) {
  const brand = colour(s.primaryBrand, '#6417FF');
  const muted = colour(s.secondaryText, '#64748b');
  const accent = colour(s.accentBackground, '#F5F3FF');
  const headerBg = colour(s.headerBackground, '#ffffff');
  const footerBg = colour(s.footerBackground, '#ffffff');
  const font = FONT_STACK[s.fontFamily] || "'Inter', 'Helvetica Neue', Helvetica, Arial, sans-serif";
  const size = Math.min(Math.max(Number(s.baseFontSize) || 13, 8), 20);
  const border = s.borderStyle === 'NONE' ? 'none'
    : s.borderStyle === 'DASHED' ? `1px dashed #d8d0f5`
      : '1px solid #ede9fe';
  const watermark = imageUrl(s.watermarkUrl);
  const marginMm = Math.min(Math.max(Number(s.pageMargin) || 12, 5), 40);

  return `
:root { color-scheme: light; }
* { font-family: ${font}; box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body, .doc { font-size: ${size}px; color: #1e1b4b; line-height: 1.5; margin: 0; }
.mb-sheet { position: relative; padding: 26px 28px 54px; overflow: hidden; background: ${headerBg}; border-radius: 10px; ${watermark ? `background-image: url("${watermark}"); background-repeat: no-repeat; background-position: center; background-size: 55%;` : ''} }
.mb-sheet table { width: 100%; border-collapse: collapse; margin: 0; }
.mb-sheet td, .mb-sheet th { border-bottom: none; background: transparent; }
.mb-sheet tr:hover td { background: transparent; }
.mb-wave-top { position: absolute; top: 0; right: 0; width: 250px; height: 150px; pointer-events: none; z-index: 0; }
.mb-wave-bottom { position: absolute; bottom: 0; left: 0; width: 100%; height: 82px; pointer-events: none; z-index: 0; }
.mb-head, .mb-info-grid, .mb-table-wrap, .mb-lower-grid, .mb-subtable-wrap, .mb-note-bar, .mb-legal-line, .mb-footer, .marks { position: relative; z-index: 1; }
.mb-head { width: 100%; border-collapse: collapse; margin-bottom: 22px; }
.mb-head td { vertical-align: top; padding: 0; }
.mb-head-left { width: 48%; padding-right: 14px !important; }
.mb-head-right { width: 52%; text-align: left; padding-left: 14px !important; }
.mb-logo { max-height: 46px; max-width: 190px; object-fit: contain; display: block; margin-bottom: 14px; }
.mb-brand-lockup { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; }
.mb-monogram { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 8px; background: ${accent}; border: 1px solid #e9d5ff; flex-shrink: 0; }
.mb-monogram svg { width: 22px; height: 22px; display: block; }
.mb-wordmark { font-size: ${size + 11}px; font-weight: 800; color: #0f172a; letter-spacing: -0.02em; }
.mb-title { font-size: ${size + 14}px; font-weight: 800; letter-spacing: 0.01em; color: #18134a; margin: 0 0 8px; line-height: 1.1; }
.mb-title-bar { width: 58px; height: 4px; border-radius: 99px; background: linear-gradient(90deg, ${brand} 0%, #8b5cf6 100%); }
.mb-pill-badge { display: inline-block; padding: 4px 12px; border-radius: 99px; background: ${accent}; color: ${brand}; font-size: ${size - 1}px; font-weight: 700; margin-bottom: 8px; }
.mb-issuer-name { font-size: ${size + 5}px; font-weight: 800; color: #18134a; margin: 0 0 4px; }
.mb-issuer-addr { font-size: ${size - 1}px; color: #334155; margin: 0 0 8px; white-space: pre-line; line-height: 1.45; }
.mb-issuer-ids { font-size: ${size - 1}px; color: #1e293b; line-height: 1.55; }
.mb-id-k { display: inline-block; min-width: 52px; font-weight: 700; color: #1e1b4b; }
.mb-id-colon { padding: 0 6px; color: ${muted}; }
.mb-info-grid { width: 100%; border-collapse: collapse; margin-bottom: 22px; table-layout: fixed; }
.mb-info-grid > tbody > tr > td { vertical-align: stretch; padding: 0; }
.mb-col-billto { width: 47%; }
.mb-col-spacer { width: 3%; }
.mb-col-meta { width: 50%; }
.mb-billto-card { height: 100%; background: ${accent}; border: 1px solid #e9e2ff; border-radius: 12px; padding: 14px 16px; }
.mb-card-title { font-size: ${size + 1}px; font-weight: 800; color: #4c1d95; margin: 0 0 8px; }
.mb-kv { width: 100%; border-collapse: collapse; }
.mb-kv td { padding: 2.5px 0; vertical-align: top; font-size: ${size - 0.5}px; color: #1e1b4b; }
.mb-kv-k { width: 66px; color: #334155; font-weight: 500; }
.mb-kv-c { width: 14px; color: ${muted}; }
.mb-addr { white-space: pre-line; }
.mb-meta-card { height: 100%; background: #ffffff; border: 1px solid #ede9fe; border-radius: 12px; padding: 8px 12px; }
.mb-meta-list { width: 100%; border-collapse: collapse; }
.mb-meta-list td { padding: 5px 4px; font-size: ${size - 0.5}px; color: #1e1b4b; border-bottom: 1px solid #f5f3ff; vertical-align: middle; }
.mb-meta-list tr:last-child td { border-bottom: none; }
.mb-meta-highlight td { background: ${accent}; }
.mb-meta-highlight td:first-child { border-top-left-radius: 8px; border-bottom-left-radius: 8px; }
.mb-meta-highlight td:last-child { border-top-right-radius: 8px; border-bottom-right-radius: 8px; }
.mb-meta-ico { width: 24px; text-align: center; }
.mb-ico { display: inline-block; vertical-align: middle; width: 15px; height: 15px; flex-shrink: 0; }
.mb-meta-k { width: 105px; color: #334155; font-weight: 500; white-space: nowrap; }
.mb-meta-c { width: 12px; color: ${muted}; text-align: center; }
.mb-meta-v { font-weight: 600; text-align: left; word-break: break-word; }
.mb-table-wrap { border-radius: 12px; overflow: hidden; border: ${s.borderStyle === 'NONE' ? '1px solid transparent' : '1px solid #ddd6fe'}; margin-bottom: 20px; background: #ffffff; }
.mb-lines { width: 100%; border-collapse: collapse; }
.mb-lines thead th { background: linear-gradient(90deg, ${brand} 0%, #4c1d95 100%); color: #ffffff; font-size: ${size - 0.5}px; font-weight: 700; text-align: left; padding: 11px 13px; border: none; }
.mb-lines thead th.center, .mb-lines tbody td.center { text-align: center; }
.mb-lines thead th.right, .mb-lines tbody td.right { text-align: right; }
.mb-lines tbody td { padding: 14px 13px; font-size: ${size}px; color: #18134a; border-bottom: ${border}; vertical-align: middle; }
.mb-lines tbody tr:last-child td { border-bottom: none; }
.mb-item-title { font-weight: 800; color: #18134a; }
.mb-item-sub { font-size: ${size - 1.5}px; color: ${muted}; margin-top: 2px; }
.mb-period-main { font-weight: 600; color: #18134a; }
.mb-lower-grid { width: 100%; border-collapse: collapse; margin-bottom: 18px; table-layout: fixed; }
.mb-lower-grid > tbody > tr > td { vertical-align: top; padding: 0; }
.mb-lower-left { width: 47%; }
.mb-lower-divider { width: 5%; border-right: 1px solid #ede9fe; }
.mb-lower-right { width: 48%; padding-left: 22px !important; }
.mb-facts { width: 100%; border-collapse: collapse; }
.mb-facts td { padding: 8px 0; border-bottom: 1px solid #f1f5f9; vertical-align: top; }
.mb-facts tr:last-child td { border-bottom: none; }
.mb-fact-ico { width: 34px; padding-right: 8px !important; }
.mb-ico-box { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; border-radius: 8px; background: ${accent}; border: 1px solid #e9d5ff; }
.mb-fact-k { font-size: ${size - 0.5}px; font-weight: 700; color: #4c1d95; }
.mb-fact-v { font-size: ${size - 0.5}px; color: #1e293b; margin-top: 2px; }
.mb-totals { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
.mb-totals td { padding: 7px 4px; font-size: ${size}px; color: #334155; border-bottom: 1px solid #f1f5f9; }
.mb-totals tr:last-child td { border-bottom: none; }
.mb-totals td.right { text-align: right; font-weight: 600; color: #18134a; }
.mb-disc-row td, .mb-disc-row td.right { color: #059669; }
.mb-grand-pill { display: flex; align-items: center; justify-content: space-between; background: linear-gradient(90deg, ${brand} 0%, #5b21b6 100%); color: #ffffff; border-radius: 10px; padding: 11px 16px; font-weight: 800; font-size: ${size + 3}px; box-shadow: 0 4px 14px rgba(100, 23, 255, 0.22); }
.mb-grand-amt { font-size: ${size + 5}px; letter-spacing: -0.01em; }
.mb-settlement { width: 100%; border-collapse: collapse; margin-top: 6px; }
.mb-settlement td { padding: 3px 4px; font-size: ${size - 1.5}px; color: ${muted}; }
.mb-settlement td.right { text-align: right; font-weight: 600; }
.mb-paid-row td { color: #059669; }
.mb-due-row td { color: #b45309; font-weight: 700; }
.mb-subtable-wrap { margin-bottom: 14px; }
.mb-subtable-label { font-size: ${size - 2}px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: ${muted}; margin: 0 0 6px; }
.mb-payments { width: 100%; border-collapse: collapse; }
.mb-payments td { padding: 5px 0; font-size: ${size - 1}px; border-bottom: 1px solid #f1f5f9; }
.mb-payments td.right { text-align: right; }
.mb-note-bar { background: ${accent}; border: 1px solid #e9d5ff; border-radius: 10px; padding: 10px 15px; font-size: ${size - 0.5}px; color: #334155; font-style: italic; margin: 14px 0; }
.mb-note-label { font-weight: 800; color: #4c1d95; font-style: normal; margin-right: 4px; }
.mb-legal-line { margin-top: 16px; padding-top: 10px; border-top: 1px solid #e2e8f0; font-size: ${size - 1}px; color: #475569; white-space: pre-line; }
.mb-footer { margin-top: 18px; padding: 6px 0; text-align: center; font-size: ${size + 3}px; font-weight: 800; font-style: italic; color: #18134a; background: ${footerBg === '#ffffff' ? 'transparent' : footerBg}; }
.mb-footer-brand { color: ${brand}; text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
.void { border: 2px solid #dc2626; color: #dc2626; border-radius: 8px; padding: 10px 14px; margin: 0 0 18px; font-weight: 600; }
.warn { font-size: ${size - 2}px; color: #b45309; line-height: 1.5; margin: 10px 0 0; }
.marks { width: 100%; margin-top: 22px; }
.mark { max-height: 54px; }
.muted { color: ${muted}; }
.right { text-align: right; }
@page { size: ${PAPER[s.paperSize] || PAPER.A4} ${s.orientation === 'LANDSCAPE' ? 'landscape' : 'portrait'}; margin: ${marginMm}mm; }
`.trim();
}

/**
 * Generates the Mustache template body for a settings object.
 *
 * Mustache sections ({{#flag}}) are only emitted for things that vary per
 * invoice. A section the operator has switched OFF is omitted from the markup
 * entirely rather than emitted and hidden, so the printed document carries no
 * trace of it.
 */
export function buildTemplateHtml(rawSettings) {
  const s = normaliseSettings(rawSettings);
  if (s.layoutStyle === 'MODERN') {
    return buildModernBrandedHtml(s);
  }
  const out = [];
  const logo = imageUrl(s.logoUrl);
  const signature = imageUrl(s.signatureUrl);
  const seal = imageUrl(s.sealUrl);

  // ── Header ──
  out.push('<table class="inv-head"><tr><td>');
  if (s.showCompanyLogo && logo) {
    out.push(`<img class="logo" src="${esc(logo)}" alt="{{issuerName}}" />`);
  }
  // Locked on: the supplier and their GSTIN.
  out.push('<h1>{{issuerName}}</h1>');
  out.push('<p class="muted">GSTIN {{issuerGstin}}</p>');
  out.push('{{#issuerAddress}}<p class="muted addr">{{issuerAddress}}</p>{{/issuerAddress}}');
  out.push('</td><td class="right">');
  out.push('<p class="doclabel">{{#isVoid}}VOID{{/isVoid}}{{^isVoid}}TAX INVOICE{{/isVoid}}</p>');
  out.push('<h2 class="number">{{invoiceNumber}}</h2>');          // locked
  out.push('<p class="muted">Issued {{issuedAt}}</p>');            // locked
  if (s.showDueDate) out.push('{{#dueAt}}<p class="muted">Due {{dueAt}}</p>{{/dueAt}}');
  out.push('</td></tr></table>');

  out.push('{{#isVoid}}<p class="void">This invoice was voided on {{voidedAt}}. {{voidReason}} It is not payable.</p>{{/isVoid}}');

  // ── Bill to (locked) ──
  out.push('<p class="label">BILLED TO</p>');
  out.push('<p class="billto">{{billToName}}</p>');
  if (s.showCustomerGstin) out.push('{{#billToGstin}}<p class="muted">GSTIN {{billToGstin}}</p>{{/billToGstin}}');
  out.push('{{#billToAddress}}<p class="muted addr">{{billToAddress}}</p>{{/billToAddress}}');
  out.push('<p class="muted">{{billToEmail}}</p>');

  // ── Line items (locked) ──
  out.push('<table class="lines"><thead><tr>'
    + '<th>Description</th><th class="right">Qty</th>'
    + '<th class="right">Rate</th><th class="right">Amount</th>'
    + '</tr></thead><tbody><tr><td>{{packageName}}');
  if (s.showTermPeriod) {
    out.push('<span class="muted term">{{termStart}}'
      + '{{#isPerpetual}} onwards (perpetual){{/isPerpetual}}'
      + '{{^isPerpetual}} &ndash; {{termEnd}}{{/isPerpetual}}</span>');
    out.push('{{#hasFreeMonths}}<span class="muted term" style="display:block;font-size:11px;color:#059669;margin-top:2px;">Duration: {{paidDurationText}} Paid + {{freeDurationText}} Free = {{totalDurationText}} Total Validity</span>{{/hasFreeMonths}}');
    out.push('{{^hasFreeMonths}}<span class="muted term" style="display:block;font-size:11px;margin-top:2px;">Duration: {{totalDurationText}} Validity</span>{{/hasFreeMonths}}');
  }
  out.push('</td><td class="right">{{quantity}}</td>'
    + '<td class="right">{{unitPrice}}</td>'
    + '<td class="right">{{subtotal}}</td></tr></tbody></table>');

  // ── Totals (tax breakdown and total are locked) ──
  out.push('<table class="totals">');
  out.push('<tr><td>Subtotal</td><td class="right">{{subtotal}}</td></tr>');
  if (s.showDiscount) {
    const couponBit = s.showCoupon ? ' {{couponCode}}' : '';
    out.push(`{{#hasDiscount}}<tr><td>Discount${couponBit}</td><td class="right">&minus; {{discountAmount}}</td></tr>{{/hasDiscount}}`);
  }
  out.push('<tr><td>GST ({{gstRatePercent}}%)</td><td class="right">{{gstAmount}}</td></tr>');
  out.push('<tr class="grand"><td>Total</td><td class="right">{{total}}</td></tr>');
  if (s.showAmountPaid) {
    out.push('{{#hasPayments}}<tr class="paid"><td>Received</td><td class="right">{{amountPaid}}</td></tr>{{/hasPayments}}');
    out.push('{{#hasOutstanding}}<tr class="due"><td>Balance due</td><td class="right">{{outstanding}}</td></tr>{{/hasOutstanding}}');
  }
  out.push('</table>');

  // ── Payments ──
  if (s.showPaymentHistory) {
    out.push('{{#hasPayments}}<p class="label">PAYMENTS RECEIVED</p><table class="payments">'
      + '{{#payments}}<tr><td class="muted">{{date}} &middot; {{method}}'
      + '{{#reference}} &middot; {{reference}}{{/reference}}</td>'
      + '<td class="right">{{amount}}</td></tr>{{/payments}}</table>{{/hasPayments}}');
    // Carried forward from the pre-billing flow and never reconciled; the
    // caveat travels with the document rather than only living in the console.
    out.push('{{#hasUnverifiedPayment}}<p class="warn">One or more payments shown were carried '
      + 'forward from the pre-billing signup flow. Their references predate gateway '
      + 'verification and have not been reconciled against a bank statement.</p>'
      + '{{/hasUnverifiedPayment}}');
  }

  if (s.showNotes) out.push('{{#notes}}<p class="notes">{{notes}}</p>{{/notes}}');

  if (s.termsText) out.push(`<div class="terms">${esc(s.termsText)}</div>`);

  // ── Signature and seal ──
  if ((s.showSignature && signature) || (s.showSeal && seal)) {
    out.push('<table class="marks"><tr>');
    out.push('<td>' + (s.showSignature && signature
      ? `<img class="mark" src="${esc(signature)}" alt="Authorised signature" /><p class="muted">Authorised signature</p>`
      : '') + '</td>');
    out.push('<td class="right">' + (s.showSeal && seal
      ? `<img class="mark" src="${esc(seal)}" alt="Company seal" />`
      : '') + '</td>');
    out.push('</tr></table>');
  }

  if (s.showFooter) {
    const msg = s.footerMessage
      ? esc(s.footerMessage)
      : '{{#hasOutstanding}}Please quote the invoice number with your payment.{{/hasOutstanding}}'
        + '{{#isPaid}}This invoice has been settled in full. No payment is due.{{/isPaid}}';
    out.push(`<p class="footer">${msg}</p>`);
  }

  return out.join('\n');
}

/**
 * The print stylesheet for a settings object.
 *
 * Scoped by the caller to the invoice container, so a template cannot restyle
 * the surrounding page.
 */
export function buildTemplateCss(rawSettings) {
  const s = normaliseSettings(rawSettings);
  if (s.layoutStyle === 'MODERN') {
    return buildModernBrandedCss(s);
  }
  const brand = colour(s.primaryBrand, '#0f172a');
  const muted = colour(s.secondaryText, '#64748b');
  const headerBg = colour(s.headerBackground, '#ffffff');
  const footerBg = colour(s.footerBackground, '#ffffff');
  const font = FONT_STACK[s.fontFamily] || FONT_STACK.Helvetica;
  const size = Math.min(Math.max(Number(s.baseFontSize) || 13, 8), 20);
  const border = s.borderStyle === 'NONE' ? 'none'
    : s.borderStyle === 'DASHED' ? `1px dashed ${muted}`
      : `1px solid #e2e8f0`;
  const watermark = imageUrl(s.watermarkUrl);
  const compact = s.layoutStyle === 'COMPACT';
  const modern = s.layoutStyle === 'MODERN';

  return `
:root { color-scheme: light; }
* { font-family: ${font}; }
body, .doc { font-size: ${size}px; color: ${brand}; line-height: ${compact ? 1.45 : 1.65}; }
${watermark ? `.doc { background-image: url("${watermark}"); background-repeat: no-repeat; background-position: center; background-size: 60%; }` : ''}
.logo { max-height: ${compact ? 34 : 48}px; margin-bottom: 8px; }
.inv-head { width: 100%; margin-bottom: ${compact ? 18 : 30}px; background: ${headerBg}; }
.inv-head td { vertical-align: top; ${headerBg !== '#ffffff' ? 'padding: 14px;' : ''} }
h1 { font-size: ${size + 8}px; font-weight: 800; margin: 0; letter-spacing: -0.01em; color: ${brand}; }
h2.number { font-size: ${size + 4}px; font-weight: 700; font-family: monospace; margin: 4px 0; }
.doclabel { font-size: ${size - 2}px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${muted}; margin: 0; }
.label { font-size: ${size - 2}px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: ${muted}; margin: ${compact ? 14 : 22}px 0 6px; }
.muted { color: ${muted}; font-size: ${size - 1}px; margin: 2px 0; }
.addr { white-space: pre-line; }
.right { text-align: right; }
.billto { font-size: ${size + 2}px; font-weight: 700; margin: 0; }
.void { border: 2px solid #dc2626; color: #dc2626; border-radius: 8px; padding: 11px 15px; margin: 0 0 22px; font-weight: 600; }
.lines { width: 100%; border-collapse: collapse; margin: ${compact ? 16 : 26}px 0 ${compact ? 14 : 22}px; }
.lines th { text-align: left; padding: 8px 0; font-size: ${size - 2}px; letter-spacing: 0.06em; text-transform: uppercase; color: ${muted}; border-bottom: ${modern ? `2px solid ${brand}` : '2px solid #0f172a'}; }
.lines th.right, .lines td.right { text-align: right; }
.lines td { padding: ${compact ? 8 : 13}px 0; border-bottom: ${border}; }
.term { display: block; font-size: ${size - 2}px; margin-top: 2px; }
.totals { margin-left: auto; width: 320px; border-collapse: collapse; }
.totals td { padding: 5px 0; color: ${muted}; }
.totals td.right { color: ${brand}; }
.totals tr.grand td { border-top: 2px solid ${modern ? brand : '#0f172a'}; padding-top: 10px; font-size: ${size + 3}px; font-weight: 800; color: ${brand}; }
.totals tr.paid td { color: #059669; }
.totals tr.due td { font-weight: 700; color: #b45309; }
.payments { width: 100%; border-collapse: collapse; margin-bottom: 18px; }
.payments td { padding: 5px 0; font-size: ${size - 1}px; border-bottom: 1px solid #f1f5f9; }
.warn { font-size: ${size - 2}px; color: #b45309; line-height: 1.6; margin: 16px 0 0; }
.notes { color: ${muted}; line-height: 1.6; margin: 22px 0 0; white-space: pre-line; }
.terms { color: ${muted}; font-size: ${size - 1}px; line-height: 1.6; margin: 22px 0 0; white-space: pre-line; }
.marks { width: 100%; margin-top: 34px; }
.mark { max-height: 60px; }
.footer { margin-top: ${compact ? 24 : 36}px; padding-top: 14px; border-top: 1px solid #e2e8f0; font-size: ${size - 2}px; color: ${muted}; background: ${footerBg}; }
@page { size: ${PAPER[s.paperSize] || PAPER.A4} ${s.orientation === 'LANDSCAPE' ? 'landscape' : 'portrait'}; margin: ${Math.min(Math.max(Number(s.pageMargin) || 16, 5), 40)}mm; }
`.trim();
}
