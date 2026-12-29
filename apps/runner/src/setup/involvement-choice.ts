import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ChooseFirstInvolvementRequest,
  InvolvementKind,
  InvolvementLevel,
  SwitchValue,
} from '@aom/shared';
import { z } from 'zod';
import { assertNotAgentSession, checkSeal, sealIfKeyed } from '../policy/integrity.ts';
import { writeFileAtomic } from '../policy/store.ts';
import { readAllOffers, readSetupOffers, SETUP_OFFERS_FILE } from './offers.ts';

/**
 * The Owner's first answer to "How involved do you want to be?", given at this computer (the desktop app or the terminal
 * installer). It is kept in `<pairing dir>/involvement-choice.json` (600, sealed with the policy key like the paired
 * browsers) until the server answers; the runner service sends it on `welcome` and every minute. Only the server
 * decides: it applies the answer once, for the Owner's own computer, while nobody has chosen.
 */
export const INVOLVEMENT_CHOICE_FILE = 'involvement-choice.json';
export const INVOLVEMENT_CHOICE_TTL_MS = 7 * 24 * 3_600_000;

export const InvolvementChoiceRecordSchema = z.object({
  version: z.literal(1),
  choiceId: z.uuid(),
  orgId: z.uuid(),
  level: InvolvementLevel,
  kinds: z.partialRecord(InvolvementKind, SwitchValue).optional(),
  goWithRecommendations: z.boolean().optional(),
  createdAt: z.number(),
});
export type InvolvementChoiceRecord = z.infer<typeof InvolvementChoiceRecordSchema>;

const fileOf = (pairingDir: string): string => join(pairingDir, INVOLVEMENT_CHOICE_FILE);

/** Removes the record (nothing to do when there is none). */
export function clearInvolvementChoice(pairingDir: string): void {
  try {
    rmSync(fileOf(pairingDir), { force: true });
  } catch {
    // nothing to remove
  }
}

/** The waiting record, or null. An unsealed, badly sealed, malformed or old file is deleted and ignored. */
export function readInvolvementChoice(
  pairingDir: string,
  policyDir: string,
  now: number = Date.now(),
): InvolvementChoiceRecord | null {
  const file = fileOf(pairingDir);
  if (!existsSync(file)) return null;
  try {
    const { check, body } = checkSeal(policyDir, JSON.parse(readFileSync(file, 'utf8')));
    // no key on this machine: nothing seals, so nothing is checked; a key that does not match is a forgery
    if (check !== 'ok' && check !== 'no_key')
      throw new Error('not sealed by the Guildwise app on this computer');
    const rec = InvolvementChoiceRecordSchema.parse(body);
    if (now - rec.createdAt > INVOLVEMENT_CHOICE_TTL_MS) throw new Error('too old');
    return rec;
  } catch {
    clearInvolvementChoice(pairingDir);
    return null;
  }
}

/** Writes the record. Refuses an agent session; never writes unless the stored offer for the organization asks. */
export function writeInvolvementChoice(
  pairingDir: string,
  policyDir: string,
  answer: ChooseFirstInvolvementRequest & { orgId: string },
  now: number = Date.now(),
): InvolvementChoiceRecord | null {
  assertNotAgentSession();
  const offer = readSetupOffers(pairingDir).find((o) => o.orgId === answer.orgId);
  if (!offer?.involvement?.ask) return null;
  const rec: InvolvementChoiceRecord = InvolvementChoiceRecordSchema.parse({
    version: 1,
    choiceId: randomUUID(),
    orgId: answer.orgId,
    level: answer.level,
    ...(answer.kinds ? { kinds: answer.kinds } : {}),
    ...(answer.goWithRecommendations === undefined
      ? {}
      : { goWithRecommendations: answer.goWithRecommendations }),
    createdAt: now,
  });
  writeFileAtomic(fileOf(pairingDir), `${JSON.stringify(sealIfKeyed(policyDir, rec))}\n`, 0o600);
  return rec;
}

/** Writes the answer in the first pairing whose stored offer asks for the organization; null when none does. */
export function saveInvolvementAnswer(
  pairingDirs: readonly string[],
  policyDir: string,
  answer: ChooseFirstInvolvementRequest & { orgId: string },
  now: number = Date.now(),
): InvolvementChoiceRecord | null {
  for (const dir of pairingDirs) {
    const rec = writeInvolvementChoice(dir, policyDir, answer, now);
    if (rec) return rec;
  }
  return null;
}

/** The server answered: the record goes, and the stored offer follows the answer so nobody is asked again. */
export function recordInvolvementResult(
  pairingDir: string,
  result: { choiceId: string; level: z.infer<typeof InvolvementLevel> },
): void {
  const file = join(pairingDir, SETUP_OFFERS_FILE);
  try {
    const rec = existsSync(fileOf(pairingDir))
      ? InvolvementChoiceRecordSchema.safeParse(JSON.parse(readFileSync(fileOf(pairingDir), 'utf8')))
      : null;
    if (rec && (!rec.success || rec.data.choiceId !== result.choiceId)) return;
    if (existsSync(file)) {
      const cur = JSON.parse(readFileSync(file, 'utf8')) as {
        orgs?: Array<{ orgId: string; involvement?: unknown }>;
      };
      const orgId = rec?.success ? rec.data.orgId : undefined;
      if (orgId && Array.isArray(cur.orgs)) {
        for (const o of cur.orgs) if (o.orgId === orgId) o.involvement = { level: result.level, ask: false };
        writeFileAtomic(file, `${JSON.stringify(cur, null, 2)}\n`, 0o600);
      }
    }
  } catch {
    // the next welcome rewrites the offers from the server anyway
  }
  clearInvolvementChoice(pairingDir);
}

/**
 * What the app shows: the question, the answer waiting for the server, or the level already stored. `ceoName` is the
 * name the organization gave its CEO (absent: none, shown as Ada).
 */
export type InvolvementState =
  | { state: 'none' }
  | {
      state: 'ask';
      orgId: string;
      orgName: string;
      level: z.infer<typeof InvolvementLevel>;
      ceoName?: string;
    }
  | {
      state: 'saving';
      orgId: string;
      orgName: string;
      level: z.infer<typeof InvolvementLevel>;
      ceoName?: string;
    }
  | {
      state: 'set';
      orgId: string;
      orgName: string;
      level: z.infer<typeof InvolvementLevel>;
      ceoName?: string;
    };

/** The first organization that is asked, else the first with a stored level. A waiting record shows as `saving`. */
export function involvementStateOf(
  pairingDirs: readonly string[],
  policyDir: string,
  now: number = Date.now(),
): InvolvementState {
  const waiting = pairingDirs.map((d) => readInvolvementChoice(d, policyDir, now)).find((r) => r !== null);
  const all = readAllOffers([...pairingDirs]).orgs;
  const orgs = all.filter((o) => o.involvement);
  // each organization's own CEO name, looked up in every offer (also one without an involvement block)
  const named = (orgId: string) => {
    const n = all.find((o) => o.orgId === orgId)?.ceoName;
    return n ? { ceoName: n } : {};
  };
  if (waiting) {
    const o = orgs.find((x) => x.orgId === waiting.orgId);
    return {
      state: 'saving',
      orgId: waiting.orgId,
      orgName: o?.orgName ?? '',
      level: waiting.level,
      ...named(waiting.orgId),
    };
  }
  const ask = orgs.find((o) => o.involvement?.ask);
  if (ask?.involvement)
    return {
      state: 'ask',
      orgId: ask.orgId,
      orgName: ask.orgName,
      level: ask.involvement.level,
      ...named(ask.orgId),
    };
  const set = orgs[0];
  if (set?.involvement)
    return {
      state: 'set',
      orgId: set.orgId,
      orgName: set.orgName,
      level: set.involvement.level,
      ...named(set.orgId),
    };
  return { state: 'none' };
}
