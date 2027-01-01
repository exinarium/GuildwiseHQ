import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The `--json` fields of the pinned gh (the "Available fields" list each command prints for an unknown field). The fake
 * gh of every test refuses any other field the way the real one does, so a call asking for a field gh does not have
 * fails in the tests too.
 */
export const GH_JSON_FIELDS = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'gh-2.107.0-json-fields.json'), 'utf8'),
) as { version: string; commands: Record<string, string[]> };

/** The value after `--json`, or undefined when the call asks for no JSON. */
function jsonArg(args: readonly string[]): string | undefined {
  const i = args.indexOf('--json');
  return i >= 0 ? (args[i + 1] ?? '') : undefined;
}

/** What real gh answers for a `--json` field it does not have (exit 1); null when every field is known. */
export function ghJsonFieldError(
  args: readonly string[],
): { exitCode: 1; stdout: ''; stderr: string } | null {
  const want = jsonArg(args);
  if (want === undefined) return null;
  const command = `${args[0]} ${args[1]}`;
  const allowed = GH_JSON_FIELDS.commands[command];
  if (!allowed)
    return { exitCode: 1, stdout: '', stderr: `fake gh: no field list for "${command}" --json\n` };
  const bad = want.split(',').find((f) => !allowed.includes(f));
  if (bad === undefined) return null;
  return {
    exitCode: 1,
    stdout: '',
    stderr: `Unknown JSON field: "${bad}"\nAvailable fields:\n${allowed.map((f) => `  ${f}`).join('\n')}\n`,
  };
}

/**
 * The same check as a POSIX sh snippet for the shell-script fakes (put it first in the script): an unknown field
 * prints gh's words and exits 1. Made from the same list, so the two cannot drift.
 */
export function ghJsonFieldCheckSh(): string {
  const cases = Object.entries(GH_JSON_FIELDS.commands)
    .map(([cmd, fields]) => `    "${cmd}") allowed=",${fields.join(',')}," ;;`)
    .join('\n');
  return `gh_json_check() {
  want=""; prev=""; seen=""
  for a in "$@"; do
    if [ "$prev" = "--json" ]; then want="$a"; seen=1; fi
    prev="$a"
  done
  [ -z "$seen" ] && return 0
  case "$1 $2" in
${cases}
    *) echo "fake gh: no field list for \\"$1 $2\\" --json" >&2; exit 1 ;;
  esac
  old_ifs=$IFS; IFS=,
  for f in $want; do
    case "$allowed" in
      *",$f,"*) ;;
      *) IFS=$old_ifs
         printf 'Unknown JSON field: "%s"\\nAvailable fields:\\n' "$f" >&2
         echo "$allowed" | tr ',' '\\n' | sed '/^$/d; s/^/  /' >&2
         exit 1 ;;
    esac
  done
  IFS=$old_ifs
}
gh_json_check "$@"
`;
}
