import { type CreateStep, EXACT_VERSION } from './catalogue.ts';

export function isExactVersion(v: string): boolean {
  return EXACT_VERSION.test(v);
}

export interface StepValues {
  name: string;
  port?: number;
}

/** Replaces `{name}` and `{port}` in a piece of text. */
export function fillText(text: string, v: StepValues): string {
  return text
    .replaceAll('{name}', v.name)
    .replaceAll('{port}', v.port === undefined ? '{port}' : String(v.port));
}

export function fillArgv(argv: readonly string[], v: StepValues): string[] {
  return argv.map((a) => fillText(a, v));
}

/** A step with its placeholders filled. */
export function fillStep(step: CreateStep, v: StepValues): CreateStep {
  if (step.kind === 'write') return { ...step, path: fillText(step.path, v), text: fillText(step.text, v) };
  const env = step.env && Object.fromEntries(Object.entries(step.env).map(([k, x]) => [k, fillText(x, v)]));
  return { ...step, argv: fillArgv(step.argv, v), ...(env ? { env } : {}) };
}

const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replaceAll('"', '\\"')}"`);

/** The command as a person reads it (never run through a shell). `write` steps read "write <path>". */
export function commandText(steps: readonly CreateStep[], v?: StepValues): string {
  return steps
    .map((s) => {
      const f = v ? fillStep(s, v) : s;
      return f.kind === 'write' ? `write ${f.path}` : f.argv.map(quote).join(' ');
    })
    .join(' && ');
}
