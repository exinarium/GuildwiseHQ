import { z } from 'zod';
import { IsoTime } from './common.ts';

/**
 * A24: something a workstation holds until a local yes (or a passkey) and that the web shows on the Desk, the nav, the
 * Workstations page, the card page and the daily report. The decision itself is never made by the server.
 */
export const WorkstationHoldDtoSchema = z.object({
  /** The row id on the server. */
  id: z.uuid(),
  /** The runner's id of the held item (`approve <id>`). */
  holdId: z.string(),
  workstationId: z.uuid(),
  workstationName: z.string(),
  /** The runner's kind code (`env.ensure`); never shown to a person, see `kindLabel`. */
  kind: z.string(),
  /** The kind in plain words ("preparing an environment"), for the badge. */
  kindLabel: z.string().optional(),
  /** What the step does, with the project's name in place of its id. */
  summary: z.string(),
  heldAt: IsoTime,
  expiresAt: IsoTime,
  /** The workstation's runner is connected now. When false the hold stays open and shows as offline. */
  online: z.boolean(),
  open: z.boolean(),
  closeReason: z.string().nullable(),
  card: z.object({ id: z.uuid(), ref: z.string(), title: z.string() }).nullable(),
  devopsRequestId: z.uuid().nullable(),
  /** `<cli> approve <id>` for the machine. */
  approveCommand: z.string().nullable(),
  /** `<cli> deny <id>` for the machine. */
  denyCommand: z.string().nullable(),
  /** The kind may be approved with a passkey (the live challenge decides whether the button shows). */
  passkeyKind: z.boolean(),
  /** The server can relay a refusal now (online and the runner knows `approval.deny`). */
  canRelayDeny: z.boolean(),
  denyRequestedAt: IsoTime.nullable(),
  denyError: z.string().nullable(),
});
export type WorkstationHoldDto = z.infer<typeof WorkstationHoldDtoSchema>;

/** `GET /api/cards/:id`: the workstations a card waits on for an approval. */
export const WaitingOnWorkstationSchema = z.object({
  workstationId: z.uuid(),
  workstationName: z.string(),
  count: z.number().int(),
  online: z.boolean(),
  /** The Desk item, only for the workstation's owner. */
  deskItemId: z.uuid().nullable(),
  mine: z.boolean(),
});
export type WaitingOnWorkstation = z.infer<typeof WaitingOnWorkstationSchema>;

/** The states of a command a computer was sent, as the page shows it while it waits (Environments: the save, a try). */
export const COMPUTER_WAIT_STATES = [
  /** Sent, not answered yet, under a minute. */
  'sending',
  /** The computer holds it for an approval. */
  'held',
  /** The hold closed (approved there); the answer is on its way. */
  'writing',
  /** The computer is not connected and holds nothing for it. */
  'not_connected',
  /** Connected, no hold, no answer for a minute. */
  'no_answer',
  /** Refused on the computer or from the Desk. */
  'refused',
  /** The approval ran out (24 hours). */
  'expired',
] as const;
export type ComputerWaitState = (typeof COMPUTER_WAIT_STATES)[number];

/** After this long without an answer (and no hold) the page says the computer did not answer. */
export const NO_ANSWER_AFTER_MS = 60_000;

/** What the page may show of the computer a command waits on; only for that computer's owner (the rule of every hold view). */
export const ComputerWaitComputerSchema = z.object({
  workstationId: z.uuid(),
  name: z.string(),
  online: z.boolean(),
  /** The runner's id of the held item (`approve <id>`), when it holds the command. */
  holdId: z.string().nullable(),
  /** `setup`: the first-time questions on that computer are not finished; approving waits for them. */
  reason: z.enum(['setup']).nullable(),
  /** `<cli> approve <id>` as the runner rendered it (used when the computer's command is not known). */
  approveCommand: z.string().nullable(),
  deskItemId: z.uuid().nullable(),
  expiresAt: IsoTime.nullable(),
});
export type ComputerWaitComputer = z.infer<typeof ComputerWaitComputerSchema>;

export const ComputerWaitDtoSchema = z.object({
  state: z.enum(COMPUTER_WAIT_STATES),
  /** When the command was sent (or queued, when it never was). */
  since: IsoTime,
  /** Only for the owner of that computer; null for everyone else. */
  computer: ComputerWaitComputerSchema.nullable(),
});
export type ComputerWaitDto = z.infer<typeof ComputerWaitDtoSchema>;
