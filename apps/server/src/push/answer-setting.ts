import type { AnswerSetting } from '@aom/shared';
import type { Ctx } from '../context.ts';
import { one } from '../db/sql.ts';

/** Whether the person has added a phone: a push device that is a phone or a tablet. */
export async function phoneAddedFor(ctx: Ctx, userId: string): Promise<boolean> {
  return !!(await one(
    ctx.pool,
    `SELECT 1 FROM push_subscriptions WHERE user_id=$1 AND kind IN ('phone','tablet') LIMIT 1`,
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
  return {
    enabled: row ? row.enabled : phoneAdded,
    explicit: row ? row.enabled : null,
    phoneAdded,
    // The wrist policy is the same value: "Nothing: just tell me" once the person turned it off.
    wristPolicy: row && !row.enabled ? 'nothing' : 'routine',
  };
}

export async function saveAnswerSetting(ctx: Ctx, userId: string, enabled: boolean): Promise<AnswerSetting> {
  await ctx.pool.query(
    `INSERT INTO push_answer_settings (user_id, enabled, updated_at) VALUES ($1,$2,$3)
     ON CONFLICT (user_id) DO UPDATE SET enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at`,
    [userId, enabled, ctx.clock.now()],
  );
  return answerSettingFor(ctx, userId);
}
