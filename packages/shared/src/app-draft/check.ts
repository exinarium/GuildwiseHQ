/**
 * The one checker for an app draft, used by the runner (to build its result) and again by the server (on the untrusted
 * result, with fresh facts). The checker, not the prompt, keeps the draft from inventing people, workflows or addresses.
 */
import { validateFormDefinition } from '../forms/definition.ts';
import { JourneyDefinitionSchema, type JourneyStep } from '../journeys/schema.ts';
import type { JourneyApprover, TimeoutAction } from '../journeys/steps-wait.ts';
import { validateJourney } from '../journeys/validate.ts';
import { planTextHasSecret } from '../projects/plan.ts';
import { APP_DRAFT_JSON_MARKER, type AppDraftFacts } from './run.ts';
import {
  type AppDraft,
  type AppDraftAnswers,
  type AppDraftQuestion,
  AppDraftQuestionSchema,
  AppDraftSchema,
} from './schema.ts';

export type AppDraftParsed = { kind: 'draft'; raw: unknown } | { kind: 'question'; question: string } | null;

/** The first complete `{...}` object of a text (braces inside strings do not count); what follows is ignored. */
function firstJsonObject(body: string): string | null {
  const start = body.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return body.slice(start, i + 1);
  }
  return null;
}

/** Reads the last marker block of Ada's answer. A `{"question": "..."}` object is her question. */
export function parseAppDraftAnswer(text: string): AppDraftParsed {
  const at = text.lastIndexOf(APP_DRAFT_JSON_MARKER);
  if (at < 0) return null;
  let body = text.slice(at + APP_DRAFT_JSON_MARKER.length).trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)```/.exec(body);
  if (fence) body = (fence[1] ?? '').trim();
  const first = firstJsonObject(body);
  if (first === null) return null;
  let json: unknown;
  try {
    json = JSON.parse(first);
  } catch {
    return null;
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  const o = json as Record<string, unknown>;
  if (typeof o.question === 'string' && Object.keys(o).length === 1)
    return { kind: 'question', question: o.question };
  return { kind: 'draft', raw: json };
}

export type AppDraftCheck = { ok: true; draft: AppDraft } | { ok: false; reason: string };

const DEFAULT_FORM_WAIT = { amount: 7, unit: 'days' } as const;
const DEFAULT_FORM_REMINDER = { action: 'remind', maxReminders: 3, afterLast: 'escalate' } as const;
const REFUSED_WAITS = new Set(['webhook']);
const slug = (id: string): string => id.slice(0, 34);
export const urlQuestionKey = (stepId: string): string => `text:${slug(stepId)}_url`;

/** Every whole web address in a text, with and without trailing punctuation ("see https://a.example/x." gives both). */
export function urlTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    out.add(m[0]);
    out.add(m[0].replace(/[.,;:!?)\]}]+$/, ''));
  }
  return out;
}

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

/** Question ids that may excuse a validator error. */
const EXCUSE: Record<string, (q: AppDraftQuestion, stepId: string) => boolean> = {
  no_workflow: (q, s) => q.kind === 'workflow' && q.stepId === s,
  no_approver: (q, s) => q.kind === 'approver' && q.stepId === s,
  no_url: (q, s) => q.kind === 'text' && q.key === urlQuestionKey(s),
};

/**
 * Checks and normalises a raw draft. `userTexts` is everything the owner wrote (description, tweaks, answers): a web
 * hook address is kept only when it is one whole address in them. Web hook headers and credentials, a form logo image,
 * a workflow step's playbook, and escalations to a member the organisation does not have, are dropped.
 */
export function checkAppDraft(raw: unknown, facts: AppDraftFacts, userTexts: string[]): AppDraftCheck {
  const shape = AppDraftSchema.safeParse(raw);
  if (!shape.success) {
    const i = shape.error.issues[0];
    return {
      ok: false,
      reason: `The draft has the wrong shape: ${i?.path.join('.') ?? ''} ${i?.message ?? ''}`.trim(),
    };
  }
  const form = validateFormDefinition(shape.data.form);
  if (!form.ok) {
    const i = form.issues[0];
    return { ok: false, reason: `The form is not valid: ${i?.message ?? 'unknown problem'}` };
  }
  const jr = JourneyDefinitionSchema.safeParse(shape.data.journey);
  if (!jr.success)
    return { ok: false, reason: `The journey is not valid: ${jr.error.issues[0]?.message ?? ''}` };

  const journey = structuredClone(jr.data);
  const formDef = structuredClone(form.definition);
  const questions = new Map<string, AppDraftQuestion>();
  const ask = (q: AppDraftQuestion) => {
    if (!questions.has(q.key)) questions.set(q.key, q);
  };
  // Questions the model asked stay, but only text questions are the model's to ask: the others come from the checker.
  for (const q of shape.data.questions) if (q.kind === 'text') ask(q);

  const memberIds = new Set(facts.members.map((m) => m.userId));
  const workflowKeys = new Set(facts.workflows.map((w) => w.key));
  const userUrls = urlTokens(userTexts.join('\n'));
  /** An escalation to a member the organisation does not have falls back to the journey's default target. */
  const dropUnknownEscalation = (t: TimeoutAction | undefined): void => {
    if (t?.action === 'escalate' && t.to?.kind === 'member' && !memberIds.has(t.to.userId)) delete t.to;
  };

  const steps: JourneyStep[] = journey.steps;
  for (const s of steps) {
    if (s.kind === 'pr_review' || s.kind === 'send_message')
      return { ok: false, reason: `Step "${s.label}" is a kind the draft cannot use.` };
    if (s.kind === 'wait') {
      if (s.waitFor && REFUSED_WAITS.has(s.waitFor.kind))
        return { ok: false, reason: `Step "${s.label}" waits for a web hook, which the draft cannot use.` };
      if (s.waitFor?.kind === 'form') {
        s.waitFor.formId = facts.formId;
        // A wait for a form always has a time limit and a reminder, so a request cannot hang for ever.
        s.duration ??= DEFAULT_FORM_WAIT;
        s.onTimeout ??= DEFAULT_FORM_REMINDER;
      }
      dropUnknownEscalation(s.onTimeout);
    } else if (s.kind === 'gate') {
      if (s.approver?.kind === 'member' && !memberIds.has(s.approver.userId)) delete s.approver;
      dropUnknownEscalation(s.deadline?.onTimeout);
      if (!s.approver)
        ask({ kind: 'approver', key: `approver:${s.id}`, stepId: s.id, text: `Who decides "${s.label}"?` });
    } else if (s.kind === 'workflow') {
      // A playbook is never the draft's to choose: the owner picks it in the journey designer.
      delete s.playbook;
      if (s.workflowKey && !workflowKeys.has(s.workflowKey)) s.workflowKey = null;
      if (!s.workflowKey)
        ask({
          kind: 'workflow',
          key: `workflow:${s.id}`,
          stepId: s.id,
          text: `Which workflow handles "${s.label}"?`,
        });
    } else if (s.kind === 'webhook_call') {
      s.workstationId = facts.workstationId;
      // Credentials and headers are never the draft's to choose: the owner adds them in the journey designer.
      s.headers = [];
      s.credentialHeaders = [];
      delete s.signWith;
      if (s.url && !userUrls.has(s.url)) s.url = '';
      if (!s.url.trim())
        ask({
          kind: 'text',
          key: urlQuestionKey(s.id),
          stepId: s.id,
          text: `Which address should "${s.label}" call?`,
        });
    }
  }
  // Storage is never guessed: no destination is ever set by the model.
  formDef.settings.answersDestination.connectionId = null;
  for (const f of formDef.fields) if (f.type === 'file') f.destination.connectionId = null;
  // A logo image is never the draft's to choose: the owner adds it in the form designer.
  formDef.settings.logo = null;
  ask({ kind: 'storage', key: 'storage', text: 'Where should the answers be kept?' });

  const all = [...questions.values()];
  const draft: AppDraft = { ...shape.data, form: formDef, journey, questions: all };
  if (!AppDraftQuestionSchema.array().max(12).safeParse(all).success)
    return { ok: false, reason: 'The draft asks too many questions.' };
  if (strings(draft).some(planTextHasSecret))
    return { ok: false, reason: 'The draft held a password or key.' };

  const v = validateJourney(journey, {
    enabledWorkflowKeys: facts.workflows.map((w) => w.key),
    publishedFormIds: [facts.formId],
  });
  for (const e of v.errors) {
    const excuse = e.stepId ? EXCUSE[e.code] : undefined;
    if (excuse && e.stepId && all.some((q) => excuse(q, e.stepId as string))) continue;
    return { ok: false, reason: `The journey is not valid: ${e.message}` };
  }
  return { ok: true, draft: AppDraftSchema.parse(draft) };
}

export interface AppliedDraft {
  form: AppDraft['form'];
  journey: AppDraft['journey'];
  open: AppDraftQuestion[];
}

/** Puts the answers into a copy of the draft and lists the questions still open. Pure, no model call. */
export function applyAppDraftAnswers(draft: AppDraft, answers: AppDraftAnswers): AppliedDraft {
  const form = structuredClone(draft.form);
  const journey = structuredClone(draft.journey);
  const open: AppDraftQuestion[] = [];
  for (const q of draft.questions) {
    const a = answers[q.key];
    if (!a || a.kind !== q.kind) {
      open.push(q);
      continue;
    }
    if (q.kind === 'approver' && a.kind === 'approver') {
      const s = journey.steps.find((x) => x.id === q.stepId);
      if (s?.kind === 'gate') s.approver = a.approver;
    } else if (q.kind === 'workflow' && a.kind === 'workflow') {
      const s = journey.steps.find((x) => x.id === q.stepId);
      if (s?.kind === 'workflow') s.workflowKey = a.workflowKey;
    } else if (q.kind === 'storage' && a.kind === 'storage') {
      form.settings.answersDestination.connectionId = a.connectionId;
      for (const f of form.fields) if (f.type === 'file') f.destination.connectionId = a.connectionId;
    }
  }
  return { form, journey, open };
}

/** Keeps the answers that still apply to a new version of the draft: same key, same kind, step still there. */
export function carryAnswers(old: AppDraftAnswers, next: AppDraft): AppDraftAnswers {
  const out: AppDraftAnswers = {};
  for (const q of next.questions) {
    const a = old[q.key];
    if (!a || a.kind !== q.kind) continue;
    if ('stepId' in q && q.stepId && !next.journey.steps.some((s) => s.id === q.stepId)) continue;
    out[q.key] = a;
  }
  return out;
}

export interface AppDraftNames {
  members: { userId: string; name: string }[];
  workflows: { key: string; name: string }[];
  computerName?: string;
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Who approves, in words: "Not chosen yet" when nobody is set. */
export function approverName(a: JourneyApprover | undefined, members: AppDraftNames['members']): string {
  if (!a) return 'Not chosen yet';
  if (a.kind === 'org_owner') return 'Owner';
  if (a.kind === 'org_role') return a.role === 'owner' ? 'Owner' : 'Admins';
  if (a.kind === 'project_owner') return 'Project owner';
  return members.find((m) => m.userId === a.userId)?.name ?? 'A member';
}

export type WhoDoesWhatKind = 'person' | 'role' | 'workflow' | 'computer' | 'unset';
export interface WhoDoesWhatRow {
  kind: WhoDoesWhatKind;
  who: string;
  what: string;
}

/** "Who does what", derived from the draft; never model text. */
export function whoDoesWhat(draft: AppDraft, names: AppDraftNames): WhoDoesWhatRow[] {
  const out: WhoDoesWhatRow[] = [];
  for (const s of draft.journey.steps) {
    if (s.kind === 'wait' && s.waitFor?.kind === 'form') {
      out.push({ kind: 'role', who: 'Project owner', what: 'sends the form link (Desk task)' });
      out.push({
        kind: 'person',
        who: 'The person on the record',
        what: `fills in ${draft.form.settings.title}`,
      });
    } else if (s.kind === 'gate') {
      const a = s.approver;
      const kind: WhoDoesWhatKind = !a ? 'unset' : a.kind === 'member' ? 'person' : 'role';
      out.push({ kind, who: approverName(a, names.members), what: s.question?.trim() || s.label });
    } else if (s.kind === 'workflow') {
      const w = s.workflowKey ? names.workflows.find((x) => x.key === s.workflowKey)?.name : undefined;
      out.push({
        kind: 'workflow',
        who: w ?? 'Workflow not chosen yet',
        what: `works the card "${s.label}"`,
      });
    } else if (s.kind === 'webhook_call') {
      out.push({
        kind: 'computer',
        who: names.computerName ?? 'Your computer',
        what: s.url ? `calls ${hostOf(s.url)}` : `calls an address (not given yet)`,
      });
    }
  }
  return out;
}

export type CardsAndScreensKind = 'form' | 'desk_task' | 'desk_question' | 'card' | 'run';
export interface CardsAndScreensRow {
  kind: CardsAndScreensKind;
  name: string;
  what: string;
}

/** "Cards and screens", each with what it is for. No data table, no phone line: those do not exist. */
export function cardsAndScreenRows(draft: AppDraft): CardsAndScreensRow[] {
  const out: CardsAndScreensRow[] = [
    { kind: 'form', name: `Form page: ${draft.form.settings.title}`, what: 'Where people send a request' },
  ];
  for (const s of draft.journey.steps) {
    if (s.kind === 'wait' && s.waitFor?.kind === 'form')
      out.push({
        kind: 'desk_task',
        name: 'Desk task: send the form link',
        what: 'Tells the project owner to send the link',
      });
    else if (s.kind === 'gate')
      out.push({
        kind: 'desk_question',
        name: `Desk question: ${s.question?.trim() || s.label}`,
        what: 'Asks the approver to decide',
      });
    else if (s.kind === 'workflow')
      out.push({
        kind: 'card',
        name: `Card on the board: ${s.label}`,
        what: 'A workflow works it on the board',
      });
  }
  out.push({ kind: 'run', name: 'Run page: follow each request', what: 'Shows where each request is' });
  return out;
}

/** "Cards and screens", derived from the draft: the names of `cardsAndScreenRows`. */
export function cardsAndScreens(draft: AppDraft): string[] {
  return cardsAndScreenRows(draft).map((r) => r.name);
}
