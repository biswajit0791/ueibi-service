/**
 * Confirmation cards for the engagement modules:
 *   - message leadership (CXO Connect)        POST /cxo/messages
 *   - schedule a 1:1                          POST /team/:employeeId/one-on-ones
 *   - appreciate a colleague                  POST /profile/:id/appreciations
 *   - record an achievement                   POST /team/:employeeId/achievements
 *   - follow a goal or task                   POST /followers
 *   - approve / reject profile changes        POST /profile/change-requests/:id/approve|reject
 *
 * Same contract as plan.js: nothing is written here; the person confirms and
 * their browser calls the module's own endpoint.
 */
import { prisma } from '../../../lib/prisma.js';
import { listCapabilityHolders, CAPABILITIES } from '../../../lib/capabilities.js';
import { answer, followUp } from '../lib/answer.js';
import { LINKS, truncate, titleCase, firstName } from '../lib/format.js';
import { pendingProfileRequests } from '../resolvers/engage.js';
import { localToday, iso, escapeRe } from './dates.js';
import { trimEdges } from './detect.js';
import { capitalise, actionCard, done, nameOf, peopleNamed, assignableOptions, findTarget, whichOne, notFound } from './common.js';

const LEAD_RE = /^(?:(?:hey|hi|ok|okay)\s*,?\s+)?(?:k-?connect\s*,?\s*)?(?:(?:please|pls|plz|kindly|can you|could you|would you|will you|i want to|i'd like to|i would like to|help me|let's|lets)\s+)*/i;
const LEADER_WORDS = /\b(?:the\s+)?(?:leadership(?: team| panel)?|top management|management|cxos?|cxo connect|cmd|ceo|md|founders?|directors?)\b/i;

/** The sentence without "please"/"can you". */
const sentence = (ctx) => String(ctx.q.raw || '').replace(/\s+/g, ' ').trim().replace(LEAD_RE, '');

/* ─────────────────────────── CXO Connect ─────────────────────────── */

const CXO_CATEGORIES = ['SUGGESTION', 'CONCERN', 'QUESTION', 'APPRECIATION'];

function cxoCategory(text) {
  if (/\b(?:concern|concerned|worried|worry|issue|problem|complain|complaint|unhappy|unfair|harass|unsafe)\w*/i.test(text)) return 'CONCERN';
  if (/\b(?:appreciat|thank|kudos|great job|well done|proud)\w*/i.test(text)) return 'APPRECIATION';
  if (/\?|\b(?:question|why|how come|could we know|can we know|when will)\b/i.test(text)) return 'QUESTION';
  return 'SUGGESTION';
}

async function planCxoMessage(ctx, cmd) {
  const { user } = ctx;
  const raw = sentence(ctx);
  const leaders = (await listCapabilityHolders(user.tenantId, CAPABILITIES.LEADERSHIP)).filter((l) => l.id !== user.id);
  // A leader named in the sentence ("tell Meera that…") is the recipient.
  const named = leaders.find((l) => l.name && new RegExp(`\\b${escapeRe(l.name.split(' ')[0])}\\b`, 'i').test(raw));
  if (!named && !LEADER_WORDS.test(raw)) {
    // A message to a colleague belongs in Messages; K-Connect doesn't replace it.
    return done('cxo.send', answer({
      reply: "I can send messages to **leadership** through CXO Connect. For a direct message to a colleague, please use **Messages**.",
      followUps: [followUp('Send a message to leadership', 'send a message to leadership'), followUp('My CXO messages', 'my cxo messages')],
    }));
  }

  // Everything after the recipient (and "that"/":"/"about") is the message.
  let content = raw;
  const anchor = named ? new RegExp(`\\b${escapeRe(named.name.split(' ')[0])}(?:\\s+\\w+)?\\b`, 'i') : LEADER_WORDS;
  const at = content.search(anchor);
  if (at >= 0) content = content.slice(at).replace(anchor, '');
  else content = content.replace(/^\S+\s+(?:an?\s+)?(?:\w+\s+)?(?:message|note|suggestion|concern|question|feedback|ticket|idea)s?\b/i, '');
  content = content.replace(/^\s*(?:that|:|-|—|,|saying|to say|about|regarding|re:?|on)\s*/i, '').replace(/\banonymous(?:ly)?\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const isAnonymous = /\banonymous(?:ly)?\b/i.test(raw);
  const body = capitalise(content);
  const subject = body ? truncate(body.split(/[.!?]\s/)[0].split(' ').slice(0, 9).join(' '), 80).replace(/[.!?]$/, '') : '';

  const card = actionCard(ctx, {
    kind: 'cxo.send',
    icon: 'inbox',
    title: 'Message leadership',
    summary: 'Sent through CXO Connect. Leadership replies there, and you will be notified.',
    fields: [
      { key: 'to', label: 'To', type: 'select', value: named?.id || '', options: [{ value: '', label: 'Leadership panel (everyone)' }, ...leaders.map((l) => ({ value: l.id, label: l.title ? `${l.name} · ${truncate(l.title, 28)}` : l.name }))] },
      { key: 'category', label: 'Type', type: 'select', value: cxoCategory(raw), options: CXO_CATEGORIES.map((c) => ({ value: c, label: titleCase(c) })) },
      { key: 'subject', label: 'Subject', type: 'text', value: subject, required: true, minLength: 3, maxLength: 150, placeholder: 'A short topic' },
      { key: 'body', label: 'Message', type: 'textarea', value: body, required: true, minLength: 10, maxLength: 1000, placeholder: 'What would you like leadership to know?' },
      { key: 'anonymous', label: 'Send anonymously (leadership will not see your name)', type: 'checkbox', value: isAnonymous },
    ],
    steps: [{ method: 'POST', path: '/cxo/messages', body: { subject: '$subject', body: '$body', category: '$category', isAnonymous: '$anonymous', targetLeaderId: '$to' } }],
    confirmLabel: 'Send',
    successText: 'Sent to leadership',
    href: LINKS.cxo,
    next: [followUp('My CXO messages', 'my cxo messages')],
  });
  return done('cxo.send', answer({
    reply: `Here's your message to ${named ? `**${named.name}**` : 'the **leadership panel**'}${isAnonymous ? ', sent **anonymously**' : ''}. ${body.length >= 10 ? 'Review it and press **Send**.' : 'Write your message, then press **Send**.'}`,
    cards: [card],
    sources: ['CXO Connect'],
  }));
}

/* ───────────────────────────── 1:1s ───────────────────────────── */

function timeOf(text) {
  const m = text.match(/\b(?:at\s+)?(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)/i) || text.match(/\b(?:at\s+)?([01]?\d|2[0-3])[:.](\d{2})\b/);
  if (!m) {
    if (/\bmorning\b/i.test(text)) return '10:00';
    if (/\bafternoon\b|\bpost[- ]?lunch\b/i.test(text)) return '15:00';
    if (/\bevening\b|\beod\b/i.test(text)) return '17:30';
    return null;
  }
  let h = Number(m[1]);
  const min = m[2] ? Number(m[2]) : 0;
  const ap = (m[3] || '').toLowerCase().replace(/\./g, '');
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function durationOf(text) {
  const m = text.match(/\b(\d{2,3})\s*(?:min|mins|minutes)\b/i);
  if (m) return Number(m[1]);
  if (/\bhalf an hour\b/i.test(text)) return 30;
  if (/\b(?:an|one|1)\s*hour\b/i.test(text)) return 60;
  if (/\b(?:1\.5|one and a half)\s*hours?\b/i.test(text)) return 90;
  return 30;
}

async function planOneOnOne(ctx, cmd) {
  const { user, clock, directory } = ctx;
  const raw = sentence(ctx);
  const people = (await peopleNamed(ctx)).filter((p) => !p.self);
  let who = people[0] || null;
  const managerId = directory.byId.get(user.id)?.managerId;
  if (!who && managerId && /\bmy\s+(?:manager|boss|lead|reporting manager|supervisor)\b/i.test(raw)) {
    who = { id: managerId, label: nameOf(ctx, managerId) };
  }
  const options = assignableOptions(ctx, { includeSelf: false });
  if (managerId && !options.some((o) => o.value === managerId)) options.unshift({ value: managerId, label: `${nameOf(ctx, managerId)} (your manager)` });
  if (who && !options.some((o) => o.value === who.id)) options.unshift({ value: who.id, label: who.label });

  const time = timeOf(raw);
  const day = cmd.date?.date && !cmd.date.past ? cmd.date.date : null;
  const when = day ? `${day}T${time || '10:00'}` : '';
  const agenda = (raw.match(/\b(?:about|to discuss|regarding|re:|agenda:?|on the topic of|for discussing)\s+(.+)$/i)?.[1] || '')
    .replace(/\b(?:for\s+)?\d{2,3}\s*(?:min|mins|minutes)\b|\bfor (?:half an|an|one|1) hour\b/gi, '').trim();
  const nowLocal = new Date(Date.now() + clock.shiftMs).toISOString().slice(0, 16);

  const card = actionCard(ctx, {
    kind: 'oneonone.create',
    icon: 'users',
    title: who ? `1:1 with ${who.label}` : 'Schedule a 1:1',
    summary: 'They are notified as soon as it is scheduled.',
    fields: [
      { key: 'participant', label: 'With', type: 'select', value: who?.id || '', required: true, options },
      { key: 'when', label: 'Date & time', type: 'datetime', value: when, required: true, min: nowLocal },
      { key: 'duration', label: 'Duration', type: 'select', value: String(durationOf(raw)), options: [15, 30, 45, 60, 90].map((m) => ({ value: String(m), label: `${m} min` })) },
      { key: 'agenda', label: 'Agenda (optional)', type: 'textarea', value: capitalise(agenda), maxLength: 2000, placeholder: 'What do you want to cover?' },
      { key: 'location', label: 'Where (optional)', type: 'text', value: '', maxLength: 300, placeholder: 'Room, or a meeting link' },
    ],
    steps: [{ method: 'POST', path: '/team/$participant/one-on-ones', body: { scheduledAt: '$iso:when', durationMins: '$duration', agenda: '$agenda', location: '$location' } }],
    confirmLabel: 'Schedule',
    successText: '1:1 scheduled',
    next: [followUp('My upcoming 1:1s', 'my upcoming 1:1s')],
  });
  const missing = [!who && 'who it is with', !when && 'a date and time'].filter(Boolean);
  return done('oneonone.create', answer({
    reply: missing.length
      ? `Let's set up a 1:1${who ? ` with **${who.label}**` : ''}. Add ${missing.join(' and ')}, then press **Schedule**.`
      : `1:1 with **${who.label}** on **${clock.formatDate(new Date(`${day}T00:00:00Z`))} at ${time || '10:00'}**${time ? '' : ' (I picked 10:00 — change it if you like)'}. Press **Schedule** to book it.`,
    cards: [card],
    sources: ['Team'],
  }), who ? { type: 'person', id: who.id, label: who.label } : null);
}

/* ─────────────────────── appreciation & achievements ─────────────────────── */

/** "appreciate Rohan for fixing the search bug" → "fixing the search bug". */
function reasonAfterName(raw, person) {
  const first = escapeRe(person.label.split(' ')[0]);
  const m = raw.match(new RegExp(`\\b${first}(?:\\s+\\w+)?(?:'s)?\\s*(?:for|on|about|because|:|-|—|,)?\\s*(.*)$`, 'i'));
  let rest = m ? m[1] : '';
  // "Rohan Das for …" — drop the surname when the full name was typed.
  const last = person.label.split(' ').slice(1).join(' ');
  if (last && rest.toLowerCase().startsWith(last.toLowerCase())) rest = rest.slice(last.length);
  return trimEdges(rest.replace(/^\s*(?:for|on|about|because|:|-|—|,)\s*/i, ''));
}

async function planAppreciation(ctx) {
  const { scope } = ctx;
  const person = (await peopleNamed(ctx)).find((p) => !p.self);
  if (!person) {
    if (!ctx.q.nameWords.length) return null; // "thank you" is small talk, not a command
    // Someone outside the caller's view: don't confirm who exists — point to their profile instead.
    return done('appreciation.create', answer({
      reply: "I can prepare appreciations for people in your team. For anyone else, open their profile and use **Appreciate** there — it goes through the same approval.",
      followUps: [followUp('Who is in my team?', 'show my team workload')],
    }));
  }
  const reason = reasonAfterName(sentence(ctx), person);
  const approverNote = scope.leadsPeople || scope.isHr ? '' : ` It appears on ${firstName(person.label)}'s profile once their manager or HR approves it.`;
  return done('appreciation.create', answer({
    reply: `Here's your appreciation for **${person.label}**. ${reason ? 'Polish it if you like and' : 'Say what they did, then'} press **Send**.${approverNote}`,
    cards: [actionCard(ctx, {
      kind: 'appreciation.create',
      icon: 'award',
      tone: 'green',
      title: `Appreciate ${person.label}`,
      fields: [{ key: 'details', label: 'What they did', type: 'textarea', value: capitalise(reason), required: true, maxLength: 2000, placeholder: 'e.g. Stayed late to fix the search bug before the release' }],
      steps: [{ method: 'POST', path: `/profile/${person.id}/appreciations`, body: { details: '$details' } }],
      confirmLabel: 'Send',
      successText: `Appreciation added to ${firstName(person.label)}'s profile`,
      next: [followUp(`${firstName(person.label)}'s achievements`, `achievements of ${person.label}`, [{ type: 'person', id: person.id }])],
    })],
    sources: ['Employee Profile'],
  }), { type: 'person', id: person.id, label: person.label });
}

async function planAchievement(ctx, cmd) {
  const { clock, user } = ctx;
  const people = await peopleNamed(ctx);
  const person = people.find((p) => !p.self) || (/\b(?:my|me|myself|i)\b/i.test(ctx.q.raw) ? { id: user.id, label: nameOf(ctx, user.id), self: true } : null);
  const raw = sentence(ctx).replace(/^\S+\s+(?:an?\s+)?(?:new\s+)?(?:achievement|award|accomplishment)s?\b/i, '');
  const title = capitalise(person && !person.self ? reasonAfterName(raw, person) : trimEdges(raw.replace(/^\s*(?:for\s+)?(?:me|myself)\b/i, '').replace(/^\s*(?:for|:|-)\s*/i, '')));
  const today = iso(localToday(clock));
  return done('achievement.create', answer({
    reply: `${person ? `Recording an achievement for **${person.self ? 'you' : person.label}**.` : 'Who is the achievement for?'} ${title ? 'Check the details and press **Save**.' : 'Add a title, then press **Save**.'}`,
    cards: [actionCard(ctx, {
      kind: 'achievement.create',
      icon: 'award',
      tone: 'green',
      title: 'Record an achievement',
      fields: [
        { key: 'employee', label: 'For', type: 'select', value: person?.id || '', required: true, options: assignableOptions(ctx) },
        { key: 'title', label: 'Achievement', type: 'text', value: title, required: true, maxLength: 200, placeholder: 'e.g. Won the internal hackathon' },
        { key: 'description', label: 'Details', type: 'textarea', value: title, required: true, maxLength: 5000 },
        { key: 'occurredOn', label: 'Date', type: 'date', value: cmd.date && !cmd.date.past ? cmd.date.date : today, required: true, max: today },
        { key: 'category', label: 'Category (optional)', type: 'text', value: '', maxLength: 100, placeholder: 'e.g. Award, Certification, Delivery' },
      ],
      steps: [{ method: 'POST', path: '/team/$employee/achievements', body: { title: '$title', description: '$description', occurredOn: '$occurredOn', category: '$category' } }],
      confirmLabel: 'Save',
      successText: 'Achievement recorded',
      next: person ? [followUp('See their achievements', `achievements of ${person.label}`, person.self ? undefined : [{ type: 'person', id: person.id }])] : [],
    })],
    sources: ['Team'],
  }));
}

/* ───────────────────────────── follow ───────────────────────────── */

async function planFollow(ctx, cmd) {
  const { user } = ctx;
  const people = await peopleNamed(ctx);
  const types = cmd.object === 'goal' ? ['goal'] : cmd.object === 'task' ? ['task'] : ['goal', 'task'];
  const found = await findTarget(ctx, cmd, types, people);
  if (found.ambiguous) return whichOne('follow', ctx, found.ambiguous);
  if (found.missing) return done('follow', answer({ reply: 'Which goal or task should I follow for you? Name it, or pick it with **#**.' }));
  if (found.notFound) return notFound('follow', ctx, found.notFound, types.length === 1 ? types[0] : 'goal or task', 'follow');
  const hit = found.hit;
  const entityType = hit.type === 'goal' ? 'GOAL' : 'TASK';
  const already = await prisma.follower.findFirst({ where: { tenantId: user.tenantId, entityType, entityId: hit.id, userId: user.id }, select: { id: true } });
  const ref = { type: hit.type, id: hit.id, label: hit.label };
  if (already) {
    return done('follow', answer({ reply: `You're already following **${truncate(hit.label, 60)}**.`, followUps: [followUp('Tell me about it', 'tell me about it', [ref]), followUp("What I'm following", 'what am i following')] }), ref);
  }
  return done('follow', answer({
    reply: `Follow **${truncate(hit.label, 60)}** to get its updates?`,
    cards: [actionCard(ctx, {
      kind: 'follow',
      icon: 'bell',
      title: `Follow ${truncate(hit.label, 60)}`,
      steps: [{ method: 'POST', path: '/followers', body: { entityType, entityId: hit.id } }],
      confirmLabel: 'Follow',
      successText: 'Following',
      next: [followUp("What I'm following", 'what am i following')],
    })],
    sources: [hit.type === 'goal' ? 'Goals' : 'Tasks'],
  }), ref);
}

/* ───────────────────────── profile approvals ───────────────────────── */

/** Pending profile change requests as decision items (used by plan.js). */
export async function profileItems(ctx, cmd, { people = [] } = {}) {
  const approve = cmd.verb === 'approve';
  const rows = await pendingProfileRequests(ctx, { people });
  return rows.map((r) => ({
    id: `profile:${r.id}`,
    group: 'profile',
    title: nameOf(ctx, r.employeeId),
    subtitle: `${r.sectionLabel} · ${titleCase(r.action)} · ${ctx.clock.relativePast(r.submittedAt)}`,
    pill: { label: 'Profile', tone: 'blue' },
    steps: [{
      method: 'POST',
      path: `/profile/change-requests/${r.id}/${approve ? 'approve' : 'reject'}`,
      body: approve ? { remarks: '$comment' } : { rejectionReason: '$comment' },
    }],
  }));
}

/* ───────────────────────────── entry ───────────────────────────── */

export async function planEngage(ctx, cmd) {
  switch (cmd.verb) {
    case 'message': return planCxoMessage(ctx, cmd);
    case 'schedule': return planOneOnOne(ctx, cmd);
    case 'appreciate': return planAppreciation(ctx, cmd);
    case 'record': return planAchievement(ctx, cmd);
    case 'follow': return planFollow(ctx, cmd);
    default: return null;
  }
}
