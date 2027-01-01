import { type JourneyDefinition, JourneySendMessageStepSchema } from '@aom/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { StepSettings } from '../components/journeys/StepSettings.tsx';
import { addStep } from '../lib/journeys.ts';

const FORM_ID = '11111111-1111-4111-8111-111111111111';
vi.mock('../api/queries/forms.ts', () => ({
  useForms: () => ({ data: [{ id: FORM_ID, title: 'Application' }] }),
  useForm: (id: string | undefined) => ({
    data: id
      ? {
          definition: {
            fields: [
              { id: 'full_name', type: 'short_text', label: 'Full name' },
              { id: 'email_addr', type: 'email', label: 'E-mail' },
              { id: 'cv', type: 'file', label: 'CV' },
              { id: 'motivation', type: 'long_text', label: 'Motivation' },
            ],
          },
        }
      : undefined,
  }),
}));

const def = (): JourneyDefinition =>
  ({
    name: 'J',
    description: '',
    recordType: 'client',
    firstStepId: 'a',
    steps: [{ kind: 'wait', id: 'a', label: 'Wait' }],
    handoffs: [],
  }) as unknown as JourneyDefinition;

const wrap = (ui: React.ReactNode) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{ui}</MemoryRouter>
    </QueryClientProvider>,
  );

describe('Send a message step in the designer', () => {
  it('is added in review mode with no recipient, and the default passes the shared schema', () => {
    const step = addStep(def(), 'send_message', 'Send a message').steps.at(-1)!;
    expect(step).toMatchObject({ kind: 'send_message', mode: 'review', formId: null, link: null });
    for (const k of ['to', 'recipient', 'email']) expect(step).not.toHaveProperty(k);
    expect(JourneySendMessageStepSchema.safeParse(step).success).toBe(true);
  });

  it('offers only the form e-mail fields as the recipient, no address box, and the two modes', async () => {
    const patches: Array<Record<string, unknown>> = [];
    const d = addStep(def(), 'send_message', 'Send a message');
    const step = { ...d.steps.at(-1)!, formId: FORM_ID } as never;
    wrap(<StepSettings def={d} step={step} onStep={(p) => patches.push(p)} />);
    const to = screen.getByLabelText('Send to: the e-mail field') as HTMLSelectElement;
    expect([...to.options].map((o) => o.value)).toEqual(['', 'email_addr']);
    // no box to type a recipient: the only text boxes are subject, text and the link
    expect(screen.queryByRole('textbox', { name: /recipient|e-mail|send to/i })).toBeNull();
    expect(screen.getAllByRole('textbox').map((b) => b.getAttribute('aria-label') ?? b.id)).toHaveLength(4);
    // the file, long text and e-mail fields are not offered as answers for the text
    expect(screen.getByTestId('message-answers')).toHaveTextContent('Full name');
    expect(screen.getByTestId('message-answers')).not.toHaveTextContent('CV');
    expect(screen.getByTestId('message-answers')).not.toHaveTextContent('Motivation');
    await userEvent.click(screen.getByLabelText(/Full name/));
    expect(patches.at(-1)).toEqual({ fields: ['full_name'] });
    expect(screen.getByLabelText('Read it first, then send (recommended)')).toBeChecked();
    await userEvent.click(screen.getByLabelText('Send by itself'));
    expect(patches.at(-1)).toEqual({ mode: 'automatic' });
  });

  it('says why a link or a text is refused', () => {
    const d = addStep(def(), 'send_message', 'Send a message');
    const step = {
      ...d.steps.at(-1)!,
      formId: FORM_ID,
      subject: 'Hi {answer.full_name}',
      body: 'see www.example.com',
      link: { url: 'http://cal.example.com/{answer.x}', label: '' },
    } as never;
    wrap(<StepSettings def={d} step={step} onStep={() => {}} />);
    expect(screen.getByTestId('message-link-problem')).toHaveTextContent('placeholder');
    const text = screen.getByTestId('message-text-problems');
    expect(text).toHaveTextContent('not one of the answers picked');
    expect(text).toHaveTextContent('cannot hold a web address');
  });
});
