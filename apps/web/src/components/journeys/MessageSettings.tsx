import { httpsLinkProblem, type JourneyStep, messageTextProblems, SEND_MESSAGE_LIMITS } from '@aom/shared';
import { Link } from 'react-router';
import { useForm, useForms } from '../../api/queries/forms.ts';
import { Select, TextArea, TextInput } from '../ui.tsx';

type SendStep = Extract<JourneyStep, { kind: 'send_message' }>;

/**
 * Settings of a "Send a message" step. There is no box for an address: the message goes to the e-mail answer of the
 * form that started the run. Only the answers picked here can be used in the text, and the link is one fixed https
 * address.
 */
export function MessageSettings({
  step,
  disabled,
  onStep,
}: {
  step: SendStep;
  disabled?: boolean | undefined;
  onStep: (p: Record<string, unknown>) => void;
}) {
  const forms = useForms('active');
  const form = useForm(step.formId ?? undefined);
  const fields = form.data?.definition.fields ?? [];
  const emailFields = fields.filter((f) => f.type === 'email');
  // short answers only, as the journey check allows (a long text or a file cannot go into a message)
  const answerFields = fields.filter(
    (f) => f.type !== 'email' && f.type !== 'file' && f.type !== 'long_text',
  );
  const picked = new Set(step.fields);
  const textProblems = messageTextProblems(step);
  const linkProblem = step.link ? httpsLinkProblem(step.link.url) : null;
  const togglePicked = (id: string) =>
    onStep({ fields: picked.has(id) ? step.fields.filter((f) => f !== id) : [...step.fields, id] });

  return (
    <div className="mt-3 flex flex-col gap-3" data-testid={`message-settings-${step.id}`}>
      <p className="text-sm text-muted">
        The message goes to the person who filled in the form that started the run, at the e-mail address they
        gave. Replies go to your organization's reply address (Organization &gt; General).{' '}
        <Link className="underline" to="/settings/org">
          Set the reply address
        </Link>
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Select
          label="Form that starts the run"
          disabled={disabled}
          value={step.formId ?? ''}
          onChange={(e) => onStep({ formId: e.target.value || null, emailField: null, fields: [] })}
        >
          <option value="">Pick a form…</option>
          {(forms.data ?? []).map((f) => (
            <option key={f.id} value={f.id}>
              {f.title}
            </option>
          ))}
        </Select>
        <Select
          label="Send to: the e-mail field"
          disabled={disabled || !step.formId}
          value={step.emailField ?? ''}
          onChange={(e) => onStep({ emailField: e.target.value || null })}
        >
          <option value="">
            {step.formId && form.data && emailFields.length === 0
              ? 'This form has no e-mail field'
              : 'Pick the e-mail field…'}
          </option>
          {emailFields.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </Select>
      </div>
      {answerFields.length > 0 && (
        <fieldset className="flex flex-col gap-1" data-testid="message-answers">
          <legend className="text-sm font-medium">
            Answers you can use (at most {SEND_MESSAGE_LIMITS.fields})
          </legend>
          {answerFields.map((f) => (
            <label key={f.id} className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                disabled={disabled || (!picked.has(f.id) && step.fields.length >= SEND_MESSAGE_LIMITS.fields)}
                checked={picked.has(f.id)}
                onChange={() => togglePicked(f.id)}
              />
              {f.label} <code className="text-xs text-muted">{`{answer.${f.id}}`}</code>
            </label>
          ))}
          <p className="text-xs text-muted">
            Answers are put in as plain text. {'{org.name}'} is your organization's name.
          </p>
        </fieldset>
      )}
      <TextInput
        label="Subject"
        disabled={disabled}
        maxLength={SEND_MESSAGE_LIMITS.subject}
        value={step.subject}
        onChange={(e) => onStep({ subject: e.target.value })}
      />
      <TextArea
        label="Text"
        rows={6}
        disabled={disabled}
        maxLength={SEND_MESSAGE_LIMITS.body}
        value={step.body}
        onChange={(e) => onStep({ body: e.target.value })}
      />
      {textProblems.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-danger" data-testid="message-text-problems">
          {textProblems.map((p) => (
            <li key={`${p.path}-${p.message}`}>{p.message}</li>
          ))}
        </ul>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <TextInput
          label="Link (optional, one https address)"
          autoCapitalize="none"
          autoCorrect="off"
          inputMode="url"
          disabled={disabled}
          value={step.link?.url ?? ''}
          onChange={(e) =>
            onStep({ link: e.target.value ? { url: e.target.value, label: step.link?.label ?? '' } : null })
          }
        />
        <TextInput
          label="Link text"
          disabled={disabled || !step.link}
          maxLength={SEND_MESSAGE_LIMITS.linkLabel}
          value={step.link?.label ?? ''}
          onChange={(e) => step.link && onStep({ link: { ...step.link, label: e.target.value } })}
        />
      </div>
      {linkProblem && (
        <p className="text-sm text-danger" data-testid="message-link-problem">
          {linkProblem}
        </p>
      )}
      <p className="text-xs text-muted">
        For example a booking page. The link is the same for everyone and cannot hold answers.
      </p>
      <fieldset className="flex flex-col gap-1">
        <legend className="text-sm font-medium">How it goes out</legend>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`mode-${step.id}`}
            disabled={disabled}
            checked={step.mode !== 'automatic'}
            onChange={() => onStep({ mode: 'review' })}
          />
          Read it first, then send (recommended)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="radio"
            name={`mode-${step.id}`}
            disabled={disabled}
            checked={step.mode === 'automatic'}
            onChange={() => onStep({ mode: 'automatic' })}
          />
          Send by itself
        </label>
      </fieldset>
      {step.mode !== 'automatic' && (
        <Select
          label="Who reads it first"
          disabled={disabled}
          value={step.reviewer ? (step.reviewer as { kind: string }).kind : 'project_owner'}
          onChange={(e) => onStep({ reviewer: { kind: e.target.value } })}
        >
          <option value="project_owner">The project owner</option>
          <option value="org_owner">The organization owner</option>
        </Select>
      )}
    </div>
  );
}
