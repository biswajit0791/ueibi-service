/**
 * Conversational glue: greetings, thanks, help, "coming soon" topics and the
 * fallback when a question isn't understood.
 */
import { answer, followUp, noticeCard } from '../lib/answer.js';
import { firstName, pick } from '../lib/format.js';
import { has } from '../nlu/parse.js';

/** Category tiles — shared by the help card and the client's welcome screen. */
export function categories(scope) {
  const leads = scope.leadsPeople || scope.isElevated;
  return [
    { key: 'approvals', label: 'Approvals & Requests', icon: 'inbox', examples: ['Show my pending approvals', 'Status of my leave request'] },
    { key: 'work', label: 'Tasks & Projects', icon: 'target', examples: ['What is due today?', "What's blocking my work?", 'Show my goals'] },
    { key: 'leave', label: 'Leave & WFH', icon: 'calendar', examples: ['Apply for casual leave 15–17 Dec for a family function', 'WFH tomorrow', 'How much leave do I have?', 'Withdraw my leave request'] },
    { key: 'people', label: 'HR & Team', icon: 'users', examples: leads ? ['Who is in my team?', 'Who in my team has high pending tasks?', 'New joiners status', 'Active exits'] : ['My onboarding progress', 'My appraisal status'] },
    leads && { key: 'insights', label: 'Leadership Insights', icon: 'chart', examples: ['How many ongoing projects?', 'Which projects will be delivered next week?', 'Who is performing best in my team?', 'Who will be free in the next 15 days?', 'Which projects will slip?'] },
    !leads && { key: 'me', label: 'My Performance', icon: 'chart', examples: ['How am I performing?', 'When will I be free?'] },
    leads && { key: 'actions', label: 'Do It For Me', icon: 'zap', examples: ['Approve all pending leaves', 'Approve all pending goals', 'Create a task to review the vendor contract by Friday', 'Create a goal to launch the new website by 31 March'] },
    !leads && { key: 'actions', label: 'Do It For Me', icon: 'zap', examples: ['Create a task to prepare the weekly report by Friday', 'Create a goal to finish my certification by 31 March'] },
    { key: 'engage', label: 'People & Engagement', icon: 'award', examples: ['Schedule a 1:1 with my manager tomorrow at 4pm', 'Appreciate a teammate for their help', 'Tell leadership we need better parking', 'My 360 feedback', 'Upcoming events'] },
    { key: 'records', label: 'Records & Reviews', icon: 'user', examples: leads ? ['Profile change requests to approve', 'Open disputes', 'What am I rated on?', 'Which reports can I run?'] : ['My achievements and trainings', 'My profile change requests', 'What am I rated on?', "What am I following?"] },
    { key: 'self', label: 'My Appraisal & To-dos', icon: 'check', examples: ['Fill my self-appraisal', 'Give feedback to a colleague', 'Accept the leave policy', 'Comment on the KYC task: waiting for vendor', 'Mark all notifications as read'] },
    { key: 'policy', label: 'Policies', icon: 'shield', examples: ['Policies I have not accepted', 'Show me the leave policy'] },
  ].filter(Boolean);
}

export function greetingAnswer(ctx) {
  const hour = ctx.clock.localHour;
  const part = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  return answer({
    reply: `${part}, ${firstName(ctx.user.name)}! ${pick(['What would you like an update on?', 'How can I help you today?', 'What can I look up for you?'], ctx.seed)}`,
    followUps: [followUp("What's new for me?", "what's new"), followUp('Show my pending approvals'), followUp('What is due today?')],
  });
}

export function thanksAnswer(ctx) {
  return answer({
    reply: pick(['Happy to help!', 'Anytime!', 'Glad I could help.', "You're welcome!"], ctx.seed),
    followUps: [followUp("What's new for me?", "what's new"), followUp('Show my goals')],
  });
}

export function helpAnswer(ctx) {
  return answer({
    reply: "I can pull live updates from across Karyam so you don't have to open each module. Ask in your own words, or type **#** to pick a goal or task and **@** to pick a colleague.",
    cards: [{ type: 'capabilities', categories: categories(ctx.scope) }],
    followUps: [followUp("What's new for me?", "what's new"), followUp('Show my goals'), followUp('My leave balance')],
  });
}

export function comingSoonAnswer(ctx) {
  const { q } = ctx;
  const topic = has(q, 'reminder') ? 'Reminders' : has(q, 'support') ? 'Support tickets & SLAs' : 'Sales & renewal targets';
  return answer({
    reply: `**${topic}** aren't connected to K-Connect yet — they're on the roadmap. Meanwhile, I can help with goals, tasks, approvals, leave, onboarding, exits, appraisals and policies.`,
    cards: [noticeCard('soon', `${topic} — coming soon`, 'This area will be available in K-Connect once the module is live in Karyam.')],
    followUps: [followUp("What's new for me?", "what's new"), followUp('Show my goals'), followUp('What can you do?')],
  });
}

export function fallbackAnswer(ctx, suggestions = []) {
  return answer({
    reply: pick([
      "I'm not sure I understood that. Try asking about a goal, task, leave, approvals or a colleague — or pick one of these:",
      "I didn't quite catch that. Here are some things I can help with:",
    ], ctx.seed),
    cards: [{ type: 'capabilities', categories: categories(ctx.scope).slice(0, 4) }],
    followUps: suggestions.length ? suggestions : [followUp("What's new for me?", "what's new"), followUp('Show my pending approvals'), followUp('What is due today?')],
  });
}
