import type { AnswerSetting } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';

/**
 * Whether the person has added a phone. Until phone pairing exists this is a push subscription from a phone (its label
 * names Android, iPhone or iPad). Only this function changes when pairing lands.
 */
export async function phoneAddedFor(ctx: Ctx, userId: string): Promise<boolean> {
  return !!(await one(
    ctx.pool,
    `SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND label ~ '^(Android|iPhone|iPad)\\M' LIMIT 1`,
    [userId],
  ));
}

/** "Answer from notifications": the person's own choice, or on once a phone is added. Per person, every device. */
export async function answerSettingFor(ctx: Ctx, userId: string): Promise<AnswerSetting> {
  const row = await one<{ enabled: boolean }>(
    ctx.pool,
    'SELECT enabled FROM push_answer_settings WHERE user_id=$1',
    [userId],
  );
  const phoneAdded = await phoneAddedFor(ctx, userId);
  return { enabled: row ? row.enabled : phoneAdded, explicit: row ? row.enabled : null, phoneAdded };
}

export async function saveAnswerSetting(ctx: Ctx, userId: string, enabled: boolean): Promise<AnswerSetting> {
  await ctx.pool.query(
    `INSERT INTO push_answer_settings (user_id, enabled, updated_at) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at`,
    [userId, enabled, ctx.clock.now()],
  );
  return answerSettingFor(ctx, userId);
}
