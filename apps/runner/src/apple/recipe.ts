/**
 * APP-21: the Apple recipe (design 5.2), read from the commit (never from the working folder). Strict at every level:
 * an unknown key anywhere refuses the recipe. `tablet` (a kind) and `packages` (a step) are reserved for later versions,
 * so they fit without a change of this format.
 */

import { z } from 'zod';
import { isDeviceName, isSafeRelPath, type Kind, ONLY_TESTING_RE, SCHEME_RE } from './names.ts';

const relPath = z.string().refine(isSafeRelPath, 'not a safe path inside the commit');
const scheme = z.string().regex(SCHEME_RE, 'not a valid name');
const device = z.string().refine(isDeviceName, 'not a valid device name');

const simulatorTest = {
  scheme,
  device,
  testPlan: scheme.optional(),
  onlyTesting: z.array(z.string().regex(ONLY_TESTING_RE, 'not a valid test name')).max(50).optional(),
};

const RecipeSchema = z
  .object({
    version: z.literal(1),
    projectPath: relPath,
    container: z.union([
      z
        .object({ project: relPath.refine((p) => p.endsWith('.xcodeproj'), 'must end in .xcodeproj') })
        .strict(),
      z
        .object({ workspace: relPath.refine((p) => p.endsWith('.xcworkspace'), 'must end in .xcworkspace') })
        .strict(),
    ]),
    kinds: z
      .object({
        build: z
          .object({
            targets: z
              .array(z.object({ scheme, platform: z.enum(['iOS', 'watchOS']) }).strict())
              .min(1)
              .max(8),
          })
          .strict()
          .optional(),
        phone: z.object(simulatorTest).strict().optional(),
        watch: z
          .object({ ...simulatorTest, pairWith: z.literal('phone') })
          .strict()
          .optional(),
      })
      .strict(),
    helper: z
      .object({
        cmd: z
          .array(z.string())
          .min(1)
          .max(8)
          .refine(
            (c) => c[0] === 'python3' && c.slice(1).every(isSafeRelPath),
            'the helper runs python3 with files in the commit',
          ),
        port: z.number().int().min(1024).max(65535),
      })
      .strict()
      .optional(),
  })
  .strict();

export type Recipe = z.infer<typeof RecipeSchema>;

export type RecipeResult = { ok: true; recipe: Recipe } | { ok: false; problems: string[] };

/** Checks the recipe text for the requested kind; every problem is a plain sentence with its place in the recipe. */
export function checkRecipe(text: string, kind: string): RecipeResult {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problems: ['The recipe is not valid JSON.'] };
  }
  const problems: string[] = [];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const r = raw as Record<string, unknown>;
    if ('packages' in r) problems.push('A package step comes in a later version of the Guildwise app.');
    const kinds = r.kinds as Record<string, unknown> | undefined;
    if (kinds && typeof kinds === 'object' && 'tablet' in kinds)
      problems.push('The tablet kind comes in a later version of the Guildwise app.');
  }
  if (kind === 'tablet') problems.push('The tablet kind comes in a later version of the Guildwise app.');
  else if (!['build', 'phone', 'watch'].includes(kind))
    problems.push(`Not a kind of run: ${JSON.stringify(kind)} (use build, phone or watch).`);
  if (problems.length) return { ok: false, problems };
  const p = RecipeSchema.safeParse(raw);
  if (!p.success) {
    for (const i of p.error.issues) {
      const where = i.path.join('.') || 'recipe';
      if (i.code === 'unrecognized_keys')
        for (const k of i.keys)
          problems.push(`${where === 'recipe' ? k : `${where}.${k}`}: not a recipe setting`);
      else problems.push(`${where}: ${i.message}`);
    }
    return { ok: false, problems };
  }
  const recipe = p.data;
  const k = kind as Kind;
  if (!recipe.kinds[k]) return { ok: false, problems: [`kinds.${k}: the recipe has no ${k} kind`] };
  if (k === 'watch' && !recipe.kinds.phone)
    return {
      ok: false,
      problems: ['kinds.watch.pairWith: a watch run needs kinds.phone.device to pair with'],
    };
  return { ok: true, recipe };
}
