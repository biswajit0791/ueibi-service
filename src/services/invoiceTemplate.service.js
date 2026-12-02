/**
 * invoiceTemplate.service.js — turning an invoice into a printable document.
 *
 * Templates are Mustache, which is logic-less on purpose: a template can insert
 * a value, loop a list or test a flag, and nothing else. There is no expression
 * evaluation, so an authored template cannot compute, branch arbitrarily or
 * reach anything the view object does not hand it.
 *
 * Two safeguards apply to every template:
 *
 *   1. **Required tokens.** An invoice is a tax document. Publishing is refused
 *      unless the fields a GST invoice must legally carry are present, so
 *      deleting {{issuerGstin}} by accident cannot produce invoices that fail
 *      an audit.
 *   2. **Sanitisation on write**, with the Mustache delimiters preserved. The
 *      rendered output is sanitised again before it is served.
 */
import Mustache from 'mustache';
import { env } from '../config/env.js';
import { num, round2, invoiceBalances } from './billing.service.js';

/**
 * Tokens a GST invoice cannot legally do without.
 *
 * Each entry is [token, what it is, why it is required]. The `why` is shown to
 * the operator when publishing is refused, because "INVOICE_MISSING_TOKEN" on
 * its own does not tell anybody what to put back.
 */
export const REQUIRED_TOKENS = [
  ['issuerName', 'your registered name', 'the supplier must be identified on a tax invoice'],
  ['issuerGstin', 'your GSTIN', 'a tax invoice must carry the supplier GSTIN'],
  ['invoiceNumber', 'the invoice number', 'every tax invoice needs its serial number'],
  ['issuedAt', 'the issue date', 'a tax invoice must be dated'],
  ['billToName', 'the customer name', 'the recipient must be identified'],
  ['subtotal', 'the taxable value', 'the value before tax must be shown separately'],
  ['gstAmount', 'the tax amount', 'the tax charged must be shown separately'],
  ['total', 'the total payable', 'the invoice total must be stated'],
];

/** Every token a template may use, for the editor's reference panel. */
export const TOKEN_REFERENCE = [
  { group: 'Your details', tokens: [
    ['issuerName', 'Your registered name'],
    ['issuerGstin', 'Your GSTIN'],
    ['issuerAddress', 'Your registered address'],
  ] },
  { group: 'Invoice', tokens: [
    ['invoiceNumber', 'e.g. UEIBI/2026-27/0008'],
    ['issuedAt', 'Issue date'],
    ['dueAt', 'Due date, blank if none'],
    ['state', 'DRAFT, ISSUED, PAID, VOID…'],
    ['notes', 'Notes recorded on the invoice'],
    ['currency', 'INR'],
  ] },
  { group: 'Customer', tokens: [
    ['billToName', 'Company name'],
    ['billToGstin', 'Their GSTIN, blank if none'],
    ['billToAddress', 'Customer GST / billing address, blank if none'],
    ['billToEmail', 'Billing email'],
    ['city', 'Customer city'],
    ['bdmName', 'BDM / account owner name'],
  ] },
  { group: 'Amounts', tokens: [
    ['quantity', 'Number of licences'],
    ['unitPrice', 'Price per licence'],
    ['subtotal', 'Before discount and tax'],
    ['discountAmount', 'Discount given'],
    ['couponCode', 'Coupon used, blank if none'],
    ['gstRatePercent', 'e.g. 18'],
    ['gstAmount', 'Tax charged'],
    ['total', 'Total payable'],
    ['amountPaid', 'Received so far'],
    ['amountRefunded', 'Refunded'],
    ['outstanding', 'Still owed'],
  ] },
  { group: 'Subscription & Validity', tokens: [
    ['packageName', 'What was sold'],
    ['paidDurationMonths', 'Paid subscription duration in months (e.g. 12)'],
    ['freeDurationMonths', 'Promotional free duration in months (e.g. 2)'],
    ['totalDurationMonths', 'Total validity in months (e.g. 14)'],
    ['paidDurationText', 'Formatted paid duration (e.g. 12 Months)'],
    ['freeDurationText', 'Formatted free duration (e.g. 2 Months)'],
    ['totalDurationText', 'Formatted total validity (e.g. 14 Months)'],
    ['subscriptionStartsAt', 'Subscription start date'],
    ['subscriptionEndsAt', 'Subscription expiry date'],
    ['termStart', 'Term start date'],
    ['termEnd', 'Term end date, or blank if perpetual'],
    ['isPerpetual', 'Flag: a licence with no end date'],
  ] },
  { group: 'Lists and flags', tokens: [
    ['#payments', 'Loop: date, method, reference, amount'],
    ['#refunds', 'Loop: date, reason, amount'],
    ['#hasDiscount', 'Only shown when a discount applies'],
    ['#isPaid', 'Only shown when nothing is outstanding'],
    ['#hasOutstanding', 'Only shown when money is still owed'],
    ['#isVoid', 'Only shown on a voided invoice'],
    ['#hasUnverifiedPayment', 'Only shown when a payment predates gateway verification'],
  ] },
];

const inr = (n, symbol = '₹') => `${symbol}${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (d) => (d
  ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  : '');
const formatMethodTitle = (m) => {
  const s = String(m || '').trim().toUpperCase();
  if (!s) return '';
  if (s === 'UPI') return 'UPI';
  if (s === 'NEFT' || s === 'RTGS' || s === 'IMPS') return s;
  return s.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
};

export function buildInvoiceView(invoice, issuer = null, templateSettings = null) {
  const bal = invoiceBalances(invoice);
  const symbol = issuer?.currencySymbol || (invoice.currency === 'USD' ? '$' : '₹');
  const formatCurrency = (val) => inr(val, symbol);
  const payments = (invoice.payments || []).map((p) => ({
    date: date(p.receivedAt),
    method: String(p.method || '').replace(/_/g, ' ').toLowerCase(),
    methodTitle: formatMethodTitle(p.method),
    reference: p.reference || '',
    amount: formatCurrency(num(p.amount)),
    amountRaw: num(p.amount),
    // Carried forward from the pre-billing flow and never reconciled.
    unverified: p.method === 'LEGACY',
  }));
  const refunds = (invoice.refunds || []).map((r) => ({
    date: date(r.refundedAt),
    reason: r.reason || '',
    method: String(r.method || '').replace(/_/g, ' ').toLowerCase(),
    amount: formatCurrency(num(r.amount)),
    amountRaw: num(r.amount),
  }));

  const sub = invoice.subscription;
  const paidMonths = invoice.paidDurationMonths || sub?.paidDurationMonths || 12;
  const freeMonths = invoice.freeDurationMonths ?? sub?.freeDurationMonths ?? 0;
  const totalMonths = invoice.totalDurationMonths || sub?.totalDurationMonths || (paidMonths + freeMonths);

  const gstRateFraction = num(invoice.gstRate);
  const gstRatePercentNum = round2(gstRateFraction * 100);
  const gstAmountNum = num(invoice.gstAmount);
  const cgstRatePercentNum = round2(gstRatePercentNum / 2);
  const sgstRatePercentNum = round2(gstRatePercentNum - cgstRatePercentNum);
  const cgstAmountNum = round2(gstAmountNum / 2);
  const sgstAmountNum = round2(gstAmountNum - cgstAmountNum);
  const creditNum = num(invoice.creditRedeemed);
  const hasDiscount = num(invoice.discountAmount) > 0;
  const periodStartStr = date(invoice.periodStartsAt || sub?.startsAt || invoice.issuedAt);
  const periodEndStr = date(invoice.periodEndsAt || sub?.endsAt);
  const billingPeriodText = periodStartStr && periodEndStr
    ? `${periodStartStr} – ${periodEndStr}`
    : (periodStartStr ? `${periodStartStr} onwards` : `${totalMonths} Months`);

  const cityVal = invoice.city && invoice.city !== '—' ? invoice.city : '';
  const bdmVal = invoice.bdmName && invoice.bdmName !== '—' ? invoice.bdmName : '';
  const addressVal = invoice.billToAddress || cityVal || '';

  const isAddon = /add[-\s]?on|additional/i.test(`${sub?.packageName || ''} ${invoice.notes || ''}`);
  const isRenewal = Boolean(sub?.renewedFromId) || /renewal/i.test(`${invoice.notes || ''}`);
  const subscriptionType = isAddon
    ? 'Add-on License Purchase'
    : isRenewal
      ? 'Subscription Renewal'
      : 'Workspace Subscription';

  const latestPayment = payments[0] || null;
  const regMethod = invoice.tenant?.registration?.paymentMethod;
  const paymentMethodDisplay = latestPayment
    ? `${latestPayment.methodTitle}${latestPayment.reference ? ` · ${latestPayment.reference}` : ''}`
    : regMethod
      ? formatMethodTitle(regMethod)
      : (bal.outstanding > 0.005 ? 'Pending Payment' : 'Settled');

  const resolvedIssuerName = issuer?.issuerName || env.invoiceIssuerName || 'Karyam';
  const resolvedIssuerGstin = issuer?.issuerGstin || env.invoiceIssuerGstin || '';
  const resolvedIssuerAddress = issuer?.issuerAddress || env.invoiceIssuerAddress || '';
  const resolvedIssuerCin = templateSettings?.issuerCin || env.invoiceIssuerCin || '';
  const resolvedSignatureUrl = issuer?.signatureUrl || '';
  const resolvedSealUrl = issuer?.sealUrl || '';
  const sacCode = (templateSettings?.sacCode || '998314').trim();
  const reverseCharge = (templateSettings?.reverseCharge || 'No').trim();
  const taxName = issuer?.taxName || 'GST';
  const primeRefVal = invoice.registration?.paymentReference
    || invoice.tenant?.registration?.paymentReference
    || sub?.renewedFrom?.invoiceNumber
    || '';

  return {
    issuerName: resolvedIssuerName,
    issuerGstin: resolvedIssuerGstin,
    issuerAddress: resolvedIssuerAddress,
    issuerCin: resolvedIssuerCin,
    issuerSignatureUrl: resolvedSignatureUrl,
    issuerSealUrl: resolvedSealUrl,
    hasIssuerGstin: Boolean(resolvedIssuerGstin),
    hasIssuerAddress: Boolean(resolvedIssuerAddress),
    hasIssuerCin: Boolean(resolvedIssuerCin),
    hasSignature: Boolean(resolvedSignatureUrl),
    hasSeal: Boolean(resolvedSealUrl),
    taxName,
    sacCode,
    reverseCharge,

    invoiceNumber: invoice.invoiceNumber || 'DRAFT',
    issuedAt: date(invoice.issuedAt),
    dueAt: date(invoice.dueAt),
    state: invoice.state,
    notes: invoice.notes || '',
    currency: invoice.currency || issuer?.currencyCode || 'INR',
    primeInvoiceRef: primeRefVal,
    hasPrimeRef: Boolean(primeRefVal),

    billToName: invoice.billToName,
    billToGstin: invoice.billToGstin || '',
    billToAddress: addressVal,
    billToEmail: invoice.billToEmail,
    city: cityVal,
    bdmName: bdmVal,
    hasCity: Boolean(cityVal),
    hasBdm: Boolean(bdmVal),
    hasAddress: Boolean(addressVal),

    quantity: invoice.quantity,
    unitPrice: formatCurrency(num(invoice.unitPrice)),
    subtotal: formatCurrency(num(invoice.subtotalAmount)),
    discountAmount: formatCurrency(num(invoice.discountAmount)),
    couponCode: invoice.couponCode || '',
    hasCoupon: Boolean(invoice.couponCode),
    creditRedeemed: formatCurrency(creditNum),
    hasCreditRedeemed: creditNum > 0,
    gstRatePercent: String(gstRatePercentNum),
    gstAmount: formatCurrency(gstAmountNum),
    hasGst: gstRatePercentNum > 0 || gstAmountNum > 0,
    cgstRatePercent: String(cgstRatePercentNum),
    sgstRatePercent: String(sgstRatePercentNum),
    cgstAmount: formatCurrency(cgstAmountNum),
    sgstAmount: formatCurrency(sgstAmountNum),
    total: formatCurrency(bal.total),
    amountPaid: formatCurrency(bal.paid),
    amountRefunded: formatCurrency(bal.refunded),
    outstanding: formatCurrency(bal.outstanding),

    totalRaw: bal.total,
    outstandingRaw: bal.outstanding,

    packageName: sub?.packageName || `${invoice.quantity || 10} Employee Licenses`,
    subscriptionType,
    paymentMethodDisplay,
    billingPeriodText,
    termStart: periodStartStr,
    termEnd: periodEndStr,
    isPerpetual: Boolean(sub && !sub.endsAt),

    paidDurationMonths: paidMonths,
    freeDurationMonths: freeMonths,
    totalDurationMonths: totalMonths,
    paidDurationText: `${paidMonths} Months`,
    freeDurationText: freeMonths > 0 ? `${freeMonths} Months` : '0 Months',
    totalDurationText: `${totalMonths} Months`,
    hasFreeMonths: freeMonths > 0,
    subscriptionStartsAt: periodStartStr,
    subscriptionEndsAt: periodEndStr,

    payments,
    refunds,
    hasPayments: payments.length > 0,
    hasRefunds: refunds.length > 0,
    hasDiscount,
    isPaid: bal.outstanding <= 0.005 && bal.paid > 0,
    hasOutstanding: bal.outstanding > 0.005,
    isVoid: invoice.state === 'VOID',
    isDraft: invoice.state === 'DRAFT',
    hasUnverifiedPayment: payments.some((p) => p.unverified),
    voidReason: invoice.voidReason || '',
    voidedAt: date(invoice.voidedAt),
  };
}

/**
 * Which required tokens a template body is missing.
 *
 * Deliberately a plain scan rather than a Mustache parse: a token inside a
 * section, a comment or an unusual amount of whitespace still counts as
 * present, and the check should never reject a template for a formatting
 * reason it cannot explain.
 */
export function missingRequiredTokens(bodyHtml) {
  const html = String(bodyHtml || '');
  const hasToken = (t) => new RegExp(`\\{\\{\\{?\\s*&?\\s*${t}\\s*\\}?\\}\\}`).test(html);
  return REQUIRED_TOKENS
    .filter(([token]) => {
      if (token === 'gstAmount') {
        return !hasToken('gstAmount') && !(hasToken('cgstAmount') && hasToken('sgstAmount'));
      }
      return !hasToken(token);
    })
    .map(([token, what, why]) => ({ token, what, why }));
}

/**
 * Renders a template against an invoice.
 *
 * Mustache escapes by default, so a company named `<script>` is printed as
 * text rather than executed. The caller sanitises the result as well.
 */
export function renderInvoiceTemplate(bodyHtml, invoice, issuer = null, templateSettings = null) {
  return renderWithView(bodyHtml, buildInvoiceView(invoice, issuer, templateSettings));
}

/**
 * Renders against a view that has already been built — used by preview, which
 * may be working from sample data rather than a real invoice.
 */
export function renderWithView(bodyHtml, view) {
  try {
    return { html: Mustache.render(String(bodyHtml || ''), view), error: null };
  } catch (err) {
    // A malformed template is the author's mistake, not a server fault, so the
    // message is returned for display rather than thrown.
    return { html: null, error: err.message };
  }
}

/** Sample data for previewing a template with no invoice selected. */
export function sampleInvoiceView(issuer = null, templateSettings = null) {
  return buildInvoiceView({
    invoiceNumber: 'KRY-2026-001',
    issuedAt: new Date(),
    dueAt: new Date(Date.now() + 14 * 86400000),
    state: 'PAID',
    billToName: 'Sample Enterprise Pvt Ltd',
    billToGstin: '29ABCDE1234F1Z5',
    billToAddress: 'Plot 42, Electronic City Phase 1, Bengaluru, Karnataka - 560100',
    billToEmail: 'accounts@sample.test',
    city: 'Bengaluru',
    bdmName: 'Pratik Parida',
    currency: issuer?.currencyCode || 'INR',
    quantity: 10,
    unitPrice: 4999,
    subtotalAmount: 49990,
    discountAmount: 4999,
    couponCode: 'OFFER-DEMO10',
    gstRate: 0.18,
    gstAmount: 8098.38,
    totalAmount: 53089.38,
    amountPaid: 53089.38,
    amountRefunded: 0,
    paidDurationMonths: 12,
    freeDurationMonths: 2,
    totalDurationMonths: 14,
    notes: 'Enterprise workspace subscription with 2 promotional bonus months.',
    subscription: {
      packageName: '10 Licenses (14 Months incl. 2 Mo Free)',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 365 * 86400000),
    },
    payments: [{
      receivedAt: new Date(),
      method: 'ONLINE',
      reference: 'pay_DemoTxn001',
      amount: 53089.38,
    }],
    refunds: [],
  }, issuer, templateSettings);
}
