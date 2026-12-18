import type { CalendarEvent, MailItem } from '../interop/model.js';
import type { InboxItem } from './inbox.js';
import type { TaskWeight } from '../models/router.js';

export type WorkflowType = 'daily-digest' | 'follow-ups' | 'meeting-prep' | 'weekly-review' | 'custom';
export const WORKFLOW_TYPES: WorkflowType[] = ['daily-digest', 'follow-ups', 'meeting-prep', 'weekly-review', 'custom'];

export type Schedule = { kind: 'manual' } | { kind: 'daily'; time: string } | { kind: 'weekly'; weekday: number; time: string };

export interface Gathered {
  emails: MailItem[];
  events: CalendarEvent[];
  forwarded: InboxItem[];
  /** Text read from the outside tools the owner connected, one entry per tool. */
  tools: { name: string; lines: string[] }[];
  /** Plain fact lines made by this app itself (ledger numbers, counts). */
  facts: string[];
  /** Sources that could not be read this time, to tell the owner. */
  problems: string[];
}

export interface WorkflowOutput {
  summary: string;
  sections: { key: string; title?: string; items: string[] }[];
  drafts: { to: string; subject: string; body: string; regarding: string }[];
  problems: string[];
  counts: { emails: number; events: number; forwarded: number; memories: number; tools?: number };
  partner?: string;
  model?: string;
}

export interface Template {
  type: WorkflowType;
  name: { zh: string; en: string };
  about: { zh: string; en: string };
  schedule: Schedule;
  weight: TaskWeight;
  /** Which material it reads. */
  mail: 'since-last' | 'week' | null;
  calendar: 'today' | 'next-day' | 'week' | null;
  inbox: boolean;
  /** Also read the outside tools the owner connected and switched on. */
  tools?: boolean;
  ledger: boolean;
  sections: string[];
  drafts: boolean;
  instruction: string;
  /** First guess at the minutes this run saved. The owner can correct it on each run. */
  minutes(g: Gathered, out: WorkflowOutput): number;
}

export const TEMPLATES: Record<WorkflowType, Template> = {
  'daily-digest': {
    type: 'daily-digest',
    name: { zh: '每日汇总', en: 'Daily digest' },
    about: { zh: '把新邮件、今天的日程和你转来的消息，理成待办和回复草稿。草稿等你确认后才发。', en: 'Turns new mail, today\'s calendar and the messages you forwarded into to-dos and draft replies. Drafts wait for your yes.' },
    schedule: { kind: 'daily', time: '08:00' },
    weight: 'heavy',
    mail: 'since-last',
    calendar: 'today',
    inbox: true,
    tools: true,
    ledger: false,
    sections: ['schedule', 'todos', 'fyi'],
    drafts: true,
    instruction:
      'Make the owner\'s daily digest from the material. "schedule": today\'s events in time order, one line each with the time. "todos": concrete things the owner has to do, most pressing first, each naming who it is for and any deadline given in the material. "fyi": things worth knowing that need no action; leave out newsletters and promotions. "drafts": a short reply for each email or forwarded message that plainly needs an answer from the owner, written in the first person as the owner, polite, in the language of the message being answered. For "to", use the sender\'s email address exactly as given in the material, or an empty string when there is none. Promise nothing on the owner\'s behalf that the material does not support; where a decision is the owner\'s, leave a bracketed gap such as [your answer].',
    minutes: (g, out) => 3 + g.emails.length * 1.5 + g.forwarded.length * 1 + g.events.length * 0.5 + out.drafts.length * 4,
  },
  'follow-ups': {
    type: 'follow-ups',
    name: { zh: '承诺和跟进提醒', en: 'Commitments and follow-ups' },
    about: { zh: '从最近一周的邮件和转来的消息里，找出你答应过别人的事，和别人还没回你的事。', en: 'Finds what you promised others and what others still owe you, from the past week\'s mail and forwarded messages.' },
    schedule: { kind: 'daily', time: '16:00' },
    weight: 'heavy',
    mail: 'week',
    calendar: null,
    inbox: true,
    ledger: false,
    sections: ['promised', 'waiting'],
    drafts: false,
    instruction:
      'From the material, list the owner\'s open commitments. "promised": things the owner said they would do for someone, each with who and by when if stated. "waiting": things someone else said they would do for the owner or has not answered, each with who and since when. Only list what the material supports; do not guess. Leave a list empty when nothing fits.',
    minutes: (g) => 2 + g.emails.length * 0.7 + g.forwarded.length * 0.7,
  },
  'meeting-prep': {
    type: 'meeting-prep',
    name: { zh: '会前准备', en: 'Meeting prep' },
    about: { zh: '为接下来一天的每个会议，备好相关的记忆、最近的往来和要点。', en: 'For each meeting in the next day, gathers related memories, recent exchanges and talking points.' },
    schedule: { kind: 'daily', time: '07:30' },
    weight: 'heavy',
    mail: 'week',
    calendar: 'next-day',
    inbox: false,
    ledger: false,
    sections: ['meetings'],
    drafts: false,
    instruction:
      'For each event in the calendar material that looks like a meeting with other people, write one item in "meetings": the time and title, then what the owner should know going in (from the shared memories and recent mail that relate to it) and two or three points to raise. Skip events that are not meetings. If nothing relates to a meeting, say so in its item instead of inventing background.',
    minutes: (g, out) => (out.sections.find((s) => s.key === 'meetings')?.items.length ?? 0) * 8,
  },
  'weekly-review': {
    type: 'weekly-review',
    name: { zh: '每周小结', en: 'Weekly review' },
    about: { zh: '回看这一周：做了什么、AI 伙伴省了多少时间、用了多少 token，下周先看什么。', en: 'Looks back at the week: what got done, the time your AI partners saved, the tokens used, and what to look at first next week.' },
    schedule: { kind: 'weekly', weekday: 5, time: '17:00' },
    weight: 'heavy',
    mail: 'week',
    calendar: 'week',
    inbox: false,
    ledger: true,
    sections: ['done', 'numbers', 'next'],
    drafts: false,
    instruction:
      'Write the owner\'s weekly review. "done": what the week\'s mail and calendar show got done or moved forward. "numbers": restate the figures under <facts> in plain words, changing none of them. "next": three things at most to look at first next week, drawn from what is still open in the material.',
    minutes: () => 15,
  },
  custom: {
    type: 'custom',
    name: { zh: '自定义工作流', en: 'Custom workflow' },
    about: { zh: '用你自己的话说明要做什么，选好读哪些材料和什么时候跑。', en: 'Say in your own words what to do, pick the material it reads and when it runs.' },
    schedule: { kind: 'manual' },
    weight: 'heavy',
    mail: 'since-last',
    calendar: 'today',
    inbox: true,
    ledger: false,
    sections: ['result'],
    drafts: false,
    instruction: '',
    minutes: () => 5,
  },
};

export const OUTPUT_RULES = (t: { sections: string[]; drafts: boolean }) =>
  [
    'Answer with one JSON object and nothing else, in this shape:',
    `{"summary": "two sentences at most", "sections": [${t.sections.map((k) => `{"key": "${k}", "items": ["..."]}`).join(', ')}]${t.drafts ? ', "drafts": [{"to": "", "subject": "", "body": "", "regarding": "which message this answers"}]' : ''}}`,
    'Each item is one plain sentence or line. Use an empty list when a section has nothing.',
  ].join('\n');
