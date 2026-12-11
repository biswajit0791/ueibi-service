/**
 * The response contract shared by every resolver and the client.
 *
 * Answer {
 *   reply:     string                 one or two sentences; **bold** allowed
 *   cards:     Card[]                 structured results the UI renders
 *   followUps: FollowUp[]             suggested next questions
 *   context:   { type, id, label }?   subject the next "it"/"its" refers to
 *   sources:   string[]               modules the answer was read from
 * }
 *
 * Card types (one renderer each on the client):
 *   list    { title, icon, items[{ title, subtitle?, status?, meta?, metaTone?, progress?, href? }], total?, emptyText?, actions? }
 *   entity  { kind, title, status?, progress?, fields[{ label, value, tone? }], sections?[{ title, items[] }], actions? }
 *   table   { title, icon, columns[{ key, label, align? }], rows[], actions? }
 *   stats   { title, icon, items[{ label, value, tone?, hint? }], actions? }
 *   balance { title, items[{ label, remaining, total, used, pending }], actions? }
 *   progress{ title, subtitle?, percent, status?, steps[{ title, status, owner? }], actions? }
 *   digest  { sections[{ key, label, icon, count, tone, items[], href? }] }
 *   notice  { tone: 'info'|'warning'|'lock'|'soon', title, text, actions? }
 *   capabilities { categories[{ key, label, icon, examples[] }] }
 */

export function answer({ reply, cards = [], followUps = [], context = null, sources = [] }) {
  const seen = new Set();
  const chips = followUps.filter((f) => f && !seen.has(f.label.toLowerCase()) && seen.add(f.label.toLowerCase()));
  return { reply, cards: cards.filter(Boolean), followUps: chips.slice(0, 4), context, sources };
}

/** A suggested question. `refs` pins an exact record so the next answer can't guess wrong. */
export function followUp(label, query = label, refs = undefined) {
  return refs ? { label, query, refs } : { label, query };
}

export function action(label, href) {
  return { label, href };
}

export function noticeCard(tone, title, text, actions = []) {
  return { type: 'notice', tone, title, text, actions };
}

export function listCard({ title, icon, items, total, emptyText, actions = [] }) {
  return { type: 'list', title, icon, items, total: total ?? items.length, emptyText, actions };
}

/** Standard reply when the caller's role can't see what they asked for. */
export function noAccess(what, followUps = []) {
  return answer({
    reply: `That information isn't available for your role, so I can't show ${what}.`,
    cards: [noticeCard('lock', 'Restricted for your role', `Access to ${what} follows the same permissions as the rest of Karyam. If you think you should see this, ask your HR administrator.`)],
    followUps,
  });
}
