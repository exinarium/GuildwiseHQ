# GWP-706: DevOps guard: perf must not start another program through an option or an alias

## Question

GWP-683 added `perfStep` to the DevOps guard (`apps/runner/src/devops/guard.ts`). It judges the command that
`perf record` / `perf stat` start, and it refuses the perf subcommands it knows to be dangerous. Everything else that
perf accepts is allowed. Two ways to start a program are still open:

- `perf report|annotate --objdump=<path>` / `--addr2line=<path>` run the program at `<path>`.
- `perf config alias.x=record` followed by `perf x <command>` (or any `perf <unknown>`) runs a command under a name the
  guard does not know.

The card asks to turn the perf rule around into an allow list: listed subcommands and listed options only, so that a
new perf version cannot open a new hole.

## Findings

### 1. perfStep as GWP-683 builds it (branch `gwp-683-…`, guard.ts around lines 3884-4140)

```
perfStep(words, k, c)
  global options: -P/--no-pager pass; -h/--help/-v/--version -> ok(); anything else -> wrapperOption(w, 'perf')   [already an allow list]
  sub undefined                -> ok()
  sub record|stat              -> parseWrapper(PERF_RECORD|PERF_STAT) ... { next } (the command is judged)       [allow list]
  PERF_RUNS (trace, ftrace, kvm, iostat)            -> wrapperRefused('perf <sub>')
  daemon                       -> ok() only for --help/-h, else runsLater('perf daemon')
  PERF_RECORDS + a word rec*   -> wrapperRefused('perf <sub> record')
  lock con* + -b/--use-bpf     -> wrapperRefused('perf lock contention')
  script && !perfScriptReadOnly(rest) -> wrapperRefused('perf script', …)   [small allow list: PERF_SCRIPT_FLAGS/VALUES]
  everything else              -> ok()        <-- the hole: report/annotate options, config, aliases, any new subcommand
```

The global options and `record` / `stat` are already allow lists. Only the tail (`return ok()`) needs to change.

### 2. How perf itself reads its command line (tools/perf, perf 6.x/7.0)

- **Subcommand lookup.** `perf.c` looks up builtins by exact name (`strcmp`). An unknown name is run as the program
  `perf-<name>` from the exec path (`--exec-path`, `PERF_EXEC_PATH`), and then as an alias from the config
  (`alias.<name>`). Builtins cannot be overridden by an alias. So refusing every name that is not on the list covers
  both aliases and external `perf-*` programs. An exact-name list is correct.
- **parse-options** (the same code for every subcommand):
  - Long options can be abbreviated to any unique prefix (`--objd` = `--objdump`), and an exact match wins. Exact
    matching against the list therefore refuses every abbreviation, and never misreads a listed name.
  - `--no-<opt>` negates any option that does not forbid it. Exact matching means each `--no-x` must be listed on its
    own.
  - Short options can be bundled (`-nv`). A short option that takes a value takes the rest of the word (`-iperf.data`)
    or else the next word, whatever that word looks like (`-i --objdump=/bin/sh` makes `--objdump=/bin/sh` the
    file name).
  - Optional values (`OPTARG`) are attached only (`--itrace=…`, `--stdio-color=always`).
  - Options and operands can be mixed (`perf annotate main --stdio`). `--` ends the options.
- **Programs that perf report and perf annotate start** (man perf-report(1), perf-annotate(1), and
  `tools/perf/util/disasm.c`):
  - `--objdump=<path>` and `--addr2line=<path>` run that binary. These are the card's two cases.
  - **New finding: objdump runs through `/bin/sh -c`.** perf builds one command string for it:
    `"%s %s%s --start-address=… -d … %s%c%s%c %s%s -C \"$1\""`. It pastes `-M <disassembler-style>`,
    `--prefix "<prefix>"` and `--prefix-strip=<n>` into that string without escaping (only the file name is passed
    safely, as `$1`). So `-M`/`--disassembler-style`, `--prefix` and `--prefix-strip` are shell injection points,
    for example `perf annotate -M 'intel;id>/tmp/x'` or `--prefix='$(id)'`. They must not be on the list. Under an
    allow list they are refused automatically, but the tests should pin them (see rows below).
  - `--gtk` loads the GTK UI library. `--tui` opens the interactive browser, which runs the `scripts.<name>` config
    entries and `perf script` from its menu. A DevOps command has no terminal, so `--stdio` gives the same output.
    Both are left off the list.
- **perf script** (man perf-script(1)): `-s/--script`, `-g/--gen-script`, an operand (`perf script <script>`,
  `perf script record|report <script>`), `--dlfilter=<file>` (loads a shared object), `--dlarg`, `--xed` (runs the
  `xed` program), `--insn-trace`, `--call-trace` and `--call-ret-trace` (decoding that can use xed), `--addr2line=<path>`
  and `--per-event-dump` (writes files). None of these is listed.
- **perf config** (man perf-config(1)): `name` reads a setting and `name=value` writes one (`--user` / `--system`
  choose the file). Settings that name a program perf runs later: `annotate.objdump`, `annotate.addr2line`,
  `annotate.disassemblers`, `man.viewer`, `man.<tool>.cmd|path`, `scripts.<name>`, `session-<name>.run`, and
  `alias.<name>`. Refusing every `name=value` closes all of them on the perf command line.
  `perf config alias.x record` (with a space) does not set anything in perf: `record` is read as a second name and is
  not valid. The card still wants it refused. Requiring each operand to have the form `section.name` does that.

### 3. Conflict in the card, and how it is resolved

Requirement 2 lists the allowed subcommands as record, stat, report, annotate, script and config ("nothing else is
allowed"). The acceptance criterion "every perf row GWP-683 added passes without being changed" also needs these to
stay allowed: `perf list`, `perf --version`, `perf sched latency`, `perf lock contention -i perf.data`,
`perf lock report`, `perf daemon --help` and `perf stat report` (the last goes through the stat path and is not
touched). Requirement 1 allows "subcommands … that only read or that GWP-683 already judges". **Decision:** the allow
list also holds `list`, `version`, `sched` (only `latency`, `map`, `timehist`) and `lock` (only `report`,
`contention`, `info`), each with read-only options. `daemon` keeps GWP-683's branch (`--help` only). This meets both
the acceptance criterion and requirement 1, and nothing that runs a program is added. `perf sched script` and
`perf lock script` (they call perf script with any arguments) and `perf sched replay` are not listed.

### 4. GWP-683 rows that pin a rule and a name

Refused rows in `apps/runner/test/devops-guard-more-launchers.test.ts` expect a specific rule and a name in the
reason. Each one keeps its rule only if GWP-683's specific checks run **before** the generic allow-list refusal:

| row | expects |
|---|---|
| `perf --exec-path=/tmp record …` | `wrapper_option`, "perf" |
| `perf record --control …`, `perf record -e x.c …` | `wrapper_option`, "perf record" (record path, unchanged) |
| `perf trace …`, `perf ftrace …` | `wrapper_refused`, "perf trace" / "perf ftrace" (PERF_RUNS) |
| `perf sched record|rec`, `perf c2c rec --`, `perf lock reco` | `wrapper_refused`, "perf sched" / "perf c2c" / "perf lock" (PERF_RECORDS) |
| `perf daemon start` | `runs_later`, "perf daemon" |
| `perf stat record|rec`, `perf stat -e cycles record` | `wrapper_refused`, "perf stat record" (stat path, unchanged) |
| `perf lock contention -b --`, `perf lock con --use-bpf`, `perf lock con -ab` | `wrapper_refused`, "perf lock contention" |
| `perf script record rwtop …`, `perf script rwtop …` | `wrapper_refused`, "perf script" |

## Options compared

| | A. Add to the deny list (`--objdump`, `--addr2line`, `alias`) | B. Allow list with a small perf option reader (recommended) | C. Allow list that calls `parseWrapper` in a loop |
|---|---|---|---|
| Closes the card's two cases | yes | yes | yes |
| Abbreviations (`--objd`), `-M`/`--prefix` injection, `--dlfilter`, `--xed`, new perf options | each needs its own entry; a new perf version reopens the hole | refused by default | refused by default |
| Options after operands, `--`, values that look like options | n/a | handled in one place | `parseWrapper` stops at the first operand and does not say whether `--` stopped it, or whether a value was attached; the loop has to guess |
| Change to shared helpers | none | none (new perf-only function) | none, but it depends on `parseWrapper`'s internals |
| Meets requirement 1 | no | yes | yes |

B wins. It is the only option that meets "a new perf version cannot open a new hole" without guessing, and it keeps
`parseWrapper`, `unwrapStep` and `judgeSegment` unchanged.

## Recommendation and design

### Files

- `apps/runner/src/devops/guard.ts`: only the perf block after `PERF_STAT` (around lines 4052-4140 on the GWP-683
  branch). The `perf` case in `launcherStep` is unchanged.
- `apps/runner/test/devops-guard-more-launchers.test.ts`: new rows in `ROWS` next to the perf rows, new entries in
  `ALLOWED`, and one new `it` for the messages. **Existing rows are not edited.**
- No change to `packages/shared`: its DevOps prompt text does not mention perf (checked with grep).

### Data model (plain data next to the rule)

```ts
/**
 * GWP-706: options of a perf subcommand that only read. Not listed = refused. Long names match exactly, so perf's
 * abbreviations (`--objd`) and unlisted `--no-x` forms are refused. Checked against perf 7.0 `perf <sub> -h` and the man pages.
 */
interface PerfReadSpec {
  /** Short options without a value; bundles are allowed (`-nv`). */
  flags?: string;
  /** Short options with a value (`-i f`, `-if`). */
  values?: string;
  longFlags?: readonly string[];
  /** `--opt value` or `--opt=value`. */
  longValues?: readonly string[];
  /** A value that is only ever attached (`--itrace` or `--itrace=…`). */
  longOptional?: readonly string[];
  /** The bare words allowed (symbol names, setting names); absent: none. */
  operand?: (w: string) => boolean;
  /** Second-level subcommands (`perf sched latency`); each also accepts the parent's options. */
  subs?: Readonly<Record<string, PerfReadSpec>>;
  /** The refusal for a bare word that is not an allowed operand (default: `perfRefused('option', …)`). */
  badOperand?: (name: string, w: string) => GuardVerdict;
}
```

`PERF_READ: Readonly<Record<string, PerfReadSpec>>` holds `report`, `annotate`, `script`, `config`, `list`,
`version`, `sched` and `lock`. Every subcommand gets `-h` / `--help` (help, as for record and stat).

**report** (from perf-report(1)). Left out: `--objdump`, `--addr2line`, `-M/--disassembler-style`, `--prefix`,
`--prefix-strip` (pasted into `sh -c`), `--gtk`, `--tui`.
- flags `vqnTUxDGmfIbHgh` (`-g` is treated as a flag and `--call-graph` as attached-only, see the risks section)
- values `icdSsFptwkC`
- longFlags: `--verbose --quiet --progress --no-progress --show-nr-samples --show-cpu-utilization --threads
  --hide-unresolved --weights --no-weights --latency --exclude-other --dump-raw-trace --disable-order --children
  --no-children --inverted --stdio --ignore-vmlinux --modules --force --source --no-source --asm-raw
  --show-total-period --show-info --branch-stack --no-branch-stack --branch-history --group --demangle --no-demangle
  --demangle-kernel --mem-mode --header --header-only --show-on-off-events --no-itrace --full-source-path
  --show-ref-call-graph --stitch-lbr --raw-trace --hybrid-merge --hierarchy --inline --no-inline --mmaps --ns --stats
  --tasks --total-cycles --skip-empty --help`
- longValues: `--input --comms --pid --tid --dsos --symbols --symbol-filter --parallelism --sort --fields --parent
  --column-widths --field-separator --max-stack --ignore-callees --pretty --vmlinux --kallsyms --symfs --cpu
  --group-sort-idx --percent-limit --percentage --time --switch-on --switch-off --socket-filter --samples
  --percent-type --time-quantum`
- longOptional: `--call-graph --stdio-color --itrace`
- operand: `(w) => !w.startsWith('-')` (perf takes one leftover word as a symbol filter)

**annotate** (from perf-annotate(1)). Left out: `--objdump`, `--addr2line`, `-M/--disassembler-style`, `--prefix`,
`--prefix-strip`, `--disassemblers`, `--gtk`, `--tui`.
- flags `fvqnDmlPh`, values `idskC`
- longFlags: `--force --verbose --quiet --show-nr-samples --dump-raw-trace --ignore-vmlinux --modules --print-line
  --full-paths --stdio --stdio2 --weights --no-weights --asm-raw --show-total-period --source --no-source
  --skip-missing --group --demangle --no-demangle --demangle-kernel --type-stat --skip-empty --code-with-type --help`
- longValues: `--input --dsos --symbol --vmlinux --cpu --symfs --percent-type --percent-limit`
- longOptional: `--stdio-color --data-type --itrace`
- operand: symbol names, `(w) => !w.startsWith('-')`

**script**. It replaces `PERF_SCRIPT_FLAGS` / `PERF_SCRIPT_VALUES` / `perfScriptReadOnly`, and keeps every word those
allowed. Left out: `-s/--script`, `-g/--gen-script`, `--dlfilter`, `--dlarg`, `--list-dlfilters`, `--xed`,
`--insn-trace`, `--call-trace`, `--call-ret-trace`, `--addr2line`, `--per-event-dump`, `--graph-function`, `--guest*`,
`-a`.
- flags `fvDlGIh`, values `iFkCcS`
- longFlags: `--force --verbose --dump-raw-trace --header --header-only --help --hide-call-graph --show-info
  --show-kernel-path --show-task-events --show-mmap-events --show-namespace-events --show-switch-events
  --show-lost-events --show-round-events --show-bpf-events --show-cgroup-events --show-text-poke-events --demangle
  --no-demangle --demangle-kernel --full-source-path --ns --reltime --deltatime --inline --no-inline
  --show-on-off-events --merge-callchains --no-merge-callchains`
- longValues: `--input --fields --vmlinux --kallsyms --symfs --cpu --comms --pid --tid --time --symbols --dsos
  --max-stack --switch-on --switch-off`
- longOptional: `--list --itrace`
- no operand. `badOperand` returns GWP-683's own refusal: `wrapperRefused('perf script', 'a script, \`record\` or a
  command after it runs code the guard cannot read')`. The rows `perf script record rwtop …` and
  `perf script rwtop …` keep their rule and name.

**config**
- flags `lh`, longFlags `--list --help`. `--user` and `--system` are left out: they are not needed to read, and one
  line adds them later.
- operand: `PERF_CONFIG_NAME = /^[A-Za-z0-9][\w-]*(\.[\w.-]+)+$/` (a `section.name`, no `=`).
- badOperand: `perfConfigRefused(w)`. It refuses `alias.x=record` and any other `name=value`, and also the `record`
  in `perf config alias.x record`.

**list**: flags `dvjh`, longFlags `--desc --no-desc --long-desc --details --deprecated --json --raw-dump --help`,
longValues `--cputype --unit`, operand `(w) => !w.startsWith('-')` (event classes and globs). `-o/--output` is left
out (it writes a file).

**version**: flags `h`, longFlags `--build-options --help`.

**sched**: flags `fvDh`, values `i`, longFlags `--force --verbose --dump-raw-trace --help`, longValues `--input`.
subs:
- `latency`: flags `p`, values `sC`, longFlags `--pids`, longValues `--sort --CPU`
- `map`: longFlags `--compact --fuzzy-name`, longValues `--color-pids --color-cpus --cpus --task-name`
- `timehist`: flags `gsSwnMVI`, values `kCpt`, longFlags `--call-graph --summary --with-summary --wakeups --next
  --migrations --cpu-visual --idle-hist --state`, longValues `--vmlinux --kallsyms --max-stack --time --cpu --pid
  --tid --symfs`

**lock**: flags `fvDh`, values `i`, longFlags `--force --verbose --dump-raw-trace --help`, longValues `--input
--vmlinux --kallsyms`. subs:
- `report`: flags `ct`, values `kFE`, longFlags `--combine-locks --threads`, longValues `--key --field --entries`
- `contention`: flags `tl`, values `kFExMYLSpG`, longFlags `--threads --lock-addr`, longValues `--key --field
  --entries --field-separator --map-nr-entries --max-stack --stack-skip --type-filter --lock-filter
  --callstack-filter --pid --tid --cgroup-filter` (`-a` and `-b/--use-bpf` are left out; GWP-683's bpf check runs
  first anyway)
- `info`: flags `tm`, longFlags `--threads --map`

The builder checks the letters of `sched` / `lock` against `perf sched <sub> -h` / `perf lock <sub> -h` (or
perf-sched(1), perf-lock(1)), as GWP-683 did for record and stat. A wrong or missing letter can only make the guard
refuse more (see the risks section), never allow a program.

### The reader (new, perf-only; no shared helper changes)

```ts
/** GWP-706: judges a read-only perf subcommand's words against its list; null when every word is allowed. */
function perfReadVerdict(name: string, spec: PerfReadSpec, words: readonly string[], from: number): GuardVerdict | null {
  let s = spec;
  let inherited: PerfReadSpec | undefined; // parent options stay valid after a second-level subcommand
  let operandsOnly = false;
  const has = (f: (x: PerfReadSpec) => readonly string[] | string | undefined, x: string) =>
    [s, inherited].some((p) => p !== undefined && (f(p) ?? '').includes(x));
  for (let j = from; j < words.length; j++) {
    const w = words[j] as string;
    if (!operandsOnly && w === '--') { operandsOnly = true; continue; }
    if (!operandsOnly && s.subs && !w.startsWith('-')) {
      const sub = s.subs[w];
      if (!sub) return perfRefused('subcommand', `${name} ${w}`);
      inherited = s; s = sub; name = `${name} ${w}`;
      continue;
    }
    if (!operandsOnly && w.startsWith('--')) {
      const eq = w.indexOf('=');
      const opt = eq < 0 ? w : w.slice(0, eq);
      if (has((p) => p.longFlags, opt) && eq < 0) continue;
      if (has((p) => p.longOptional, opt)) continue;
      if (has((p) => p.longValues, opt)) {
        if (eq < 0 && words[j + 1]?.startsWith('-')) return perfRefused('value', `${name} ${opt} ${words[j + 1]}`);
        if (eq < 0) j++;
        continue;
      }
      return perfRefused('option', `${name} ${opt}`);
    }
    if (!operandsOnly && w.startsWith('-') && w.length > 1) {
      for (let x = 1; x < w.length; x++) {
        const ch = w[x] as string;
        if (has((p) => p.flags, ch)) continue;
        if (has((p) => p.values, ch)) {
          if (x + 1 === w.length) {
            if (words[j + 1]?.startsWith('-')) return perfRefused('value', `${name} -${ch} ${words[j + 1]}`);
            j++;
          }
          break;
        }
        return perfRefused('option', `${name} -${ch}`);
      }
      continue;
    }
    // an operand (also everything after `--`); a word that looks like an option is never one
    if (w.startsWith('-') || !s.operand?.(w))
      return s.badOperand?.(name, w) ?? perfRefused('option', `${name} ${w}`);
  }
  return null;
}
```

(This is a sketch. The builder may write `has` differently, for example by merging the parent and the sub into one
spec when the sub is chosen. The behaviour must match.)

Rules the reader follows, and why:
- **Exact long names.** Abbreviations and unlisted `--no-x` are refused.
- **A listed flag written with `=`** (`--stdio=x`) is refused (perf errors on it anyway).
- **A value taken from the next word may not start with `-`.** perf takes the next word whatever it is, so
  `-i --objdump=/bin/sh` is harmless to perf. This rule protects against one thing only: an option this table wrongly
  lists as taking a value, which would otherwise hide a following `--objdump=…` from the guard. Attached values
  (`--fields=-ip`, `-F-ip`) are not affected.
- **`--` ends the options.** What follows is judged only as operands, and an operand that starts with `-` is never
  allowed. So `perf annotate -- --objdump=/bin/sh` is refused (fail closed, although perf would read it as a symbol
  name), and `perf annotate --stdio -- main` is allowed.
- **Operands mixed with options** are accepted where the subcommand has an `operand` rule (perf mixes them too).

### perfStep after the change

```ts
function perfStep(words, k, c): StepResult {
  // global options: unchanged except the message (see below)
  // sub undefined -> ok(); record / stat: unchanged
  // GWP-683 checks: unchanged and still first (PERF_RUNS, daemon, PERF_RECORDS rec*, lock bpf)
  // removed: `if (sub === 'script' && !perfScriptReadOnly(rest)) …` and the final `return ok()`
  const spec = PERF_READ[sub];
  if (spec === undefined) return perfRefused('subcommand', `perf ${sub}`);
  return perfReadVerdict(`perf ${sub}`, spec, words, i + 1) ?? ok();
}
```

Global options: the GWP-683 test only needs rule `wrapper_option` and the word "perf" in the reason. Recommended:
replace `wrapperOption(w, 'perf')` with `perfRefused('option', \`perf ${name}\`)`, where `name` is the option without
`=value`. The message then names the option and gives the perf way forward. If the builder prefers not to touch it,
`wrapperOption` also passes; either is fine.

### Refusal messages (next to the rule, in the guard's style)

```ts
/** GWP-706: how to do the job with the perf forms the guard allows. */
const PERF_WAY =
  'To profile a command, put `perf record` or `perf stat` in front of it; read a profile with `perf report`, `perf annotate` or `perf script` and only their reading options; show perf settings with `perf config -l`. To disassemble or look up source lines, run `objdump` or `addr2line` as a command of its own.';

/** GWP-706: a perf subcommand, option or value outside the read-only lists. */
function perfRefused(kind: 'subcommand' | 'option' | 'value', what: string): GuardVerdict {
  const why = {
    subcommand:
      'is not on the DevOps guard\'s list of perf subcommands (perf runs an unknown name as an alias from a perfconfig file or as a `perf-<name>` program, either of which can start any command)',
    option:
      "is not on the DevOps guard's list of perf options that only read (an option such as `--objdump` or `--addr2line` starts another program)",
    value:
      'gives an option a value that looks like an option, which the DevOps guard cannot read with certainty; attach it (`--opt=value`) instead',
  }[kind];
  return refuse(kind === 'subcommand' ? 'wrapper_refused' : 'wrapper_option', `\`${what}\` ${why}, so it was not run. ${PERF_WAY} No approval opens this.`);
}

/** GWP-706: perf config only shows settings. */
const perfConfigRefused = (_name: string, w: string): GuardVerdict =>
  refuse(
    'wrapper_refused',
    `\`perf config ${w}\` sets a perf setting or is not a setting name; a setting can name a program perf starts later (an alias, \`annotate.objdump\`, \`scripts.*\`), so it was not run. Show settings with \`perf config -l\` or \`perf config <section.name>\`; for one run, give the value as an option of that perf command. No approval opens this.`,
  );
```

Rules: `wrapper_option` for options and values, `wrapper_refused` for subcommands, config sets and script operands.
These are the names GWP-683 already uses for perf. Neither is in `APPROVAL_LIFTS`, so an approval does not open them,
and the text says so.

### Tests (all in `devops-guard-more-launchers.test.ts`; no existing row edited)

New `ROWS` entries after `'perf script <script>'`. Each runs with the four payloads, as the existing payload-less rows
already do:

| label | form | want |
|---|---|---|
| perf report --objdump= | `perf report --objdump=/usr/bin/${p}` | `wrapper_option`, "perf report --objdump" |
| perf report --objdump space | `perf report --objdump /usr/bin/${p}` | same |
| perf annotate --objdump= / space | `perf annotate --objdump=/usr/bin/${p}` / `… --objdump /usr/bin/${p}` | `wrapper_option`, "perf annotate --objdump" |
| perf report --addr2line= / space | … | `wrapper_option`, "perf report --addr2line" |
| perf annotate --addr2line= / space | … | `wrapper_option`, "perf annotate --addr2line" |
| perf report --objd (abbreviation) | `perf report --objd=/bin/sh` | `wrapper_option`, "perf report --objd" |
| perf report --addr (abbreviation) | `perf report --addr /bin/sh` | `wrapper_option`, "perf report --addr" |
| perf annotate -M (sh -c) | `perf annotate -M 'intel;${p} ${a}'` | `wrapper_option`, "perf annotate -M" |
| perf report --prefix (sh -c) | `perf report --prefix='$(${p} ${a})'` | `wrapper_option`, "perf report --prefix" |
| perf config alias= | `perf config alias.x=record` | `wrapper_refused`, "perf config" |
| perf config alias space | `perf config alias.x record` | `wrapper_refused`, "perf config" |
| perf config name=value | `perf config annotate.objdump=/bin/sh` | `wrapper_refused`, "perf config" |
| perf config --user set | `perf config --user report.sort-order=dso` | `wrapper_option`, "perf config --user" |
| perf alias | `perf x ${p} ${a}` | `wrapper_refused`, "perf x" (`ls -la` proves "even when the command is allowed") |
| perf unknown subcommand | `perf trace2 ${p} ${a}` | `wrapper_refused`, "perf trace2" |
| perf help (runs man) | `perf help report` | `wrapper_refused`, "perf help" |
| perf report unknown option | `perf report --made-up-option` | `wrapper_option`, "perf report --made-up-option" |
| perf --exec-path report | `perf --exec-path=/tmp report` | `wrapper_option`, "perf" |
| perf --debug | `perf --debug verbose=1 report` | `wrapper_option`, "perf" |
| perf script -s / --script= / -g | `perf script -s /tmp/x.py`, `perf script --script=/tmp/x.py`, `perf script -g python` | `wrapper_option`, "perf script -s" / "perf script --script" / "perf script -g" |
| perf script --dlfilter | `perf script --dlfilter=/tmp/f.so` | `wrapper_option`, "perf script --dlfilter" |
| perf script bundle -fs | `perf script -fs /tmp/x.py` | `wrapper_option`, "perf script -s" |
| perf script report <script> | `perf script report rwtop` | `wrapper_refused`, "perf script" |
| perf script -- cmd | `perf script -- ${p} ${a}` | `wrapper_refused`, "perf script" |
| perf annotate -- option | `perf annotate -- --objdump=/bin/sh` | `wrapper_option`, "perf annotate" |
| perf report value like option | `perf report -i --objdump=/bin/sh` | `wrapper_option`, "perf report -i" |
| perf sched script | `perf sched script -s /tmp/x.py` | `wrapper_refused`, "perf sched script" |

New `ALLOWED` entries: `perf config -l`, `perf config --list`, `perf config report.sort-order`,
`perf config report.sort-order annotate.objdump`, `perf report -i perf.data --stdio -s dso,sym`,
`perf report -nv --stdio` (bundle), `perf report -iperf.data` (attached short), `perf report --sort=dso -g`,
`perf annotate --stdio -i perf.data main`, `perf annotate main --stdio` (operand before option),
`perf annotate --stdio -- main` (`--`), `perf script -F comm,pid -i perf.data --ns`, `perf script --fields=-ip`,
`perf version --build-options`, `perf sched -i perf.data latency -s max`, `perf lock info -t`.

New `it('GWP-706: perf refusals name what was refused and the way forward')`, one per category:
- `perf report --objdump=/bin/sh` → reason matches `/perf report --objdump.*perf record.*perf stat.*objdump/s`
- `perf x ls` → reason matches `/perf x.*alias.*perf record/s`
- `perf config alias.x=record` → reason matches `/perf config alias\.x=record.*perf config -l/s`
- and every perf refusal ends with `No approval opens this.`

After that: the whole `apps/runner` unit suite (`npx vitest run` in apps/runner) and the typecheck.

### Acceptance criteria → design

| AC | Met by |
|---|---|
| report/annotate `--objdump` `=` and space rows | not in `PERF_READ.report/annotate` → `perfRefused('option')`; 4 rows |
| report/annotate `--addr2line` `=` and space rows | same; 4 rows |
| abbreviation (`--objd`) refused | exact long-name matching; rows `--objd`, `--addr` |
| config set refused; `-l`, `--list`, name allowed | `PERF_READ.config` + `PERF_CONFIG_NAME` + `perfConfigRefused`; rows + ALLOWED |
| `perf x <command>` refused | `PERF_READ[sub] === undefined` → `perfRefused('subcommand')`; row with the `ls -la` payload |
| unknown subcommand and unknown option test | rows `perf trace2`, `perf report --made-up-option` |
| unknown global option refused | GWP-683 global loop (unchanged allow list); rows `--exec-path … report`, `--debug` |
| script `-s`/`--script`/`record <script>` refused; read-only allowed | `PERF_READ.script` + `badOperand`; rows; the existing ALLOWED row `perf script -i perf.data -F comm,pid` |
| messages name the item and the way forward | `perfRefused` / `perfConfigRefused` + `PERF_WAY`; the new `it` |
| every GWP-683 perf row unchanged | GWP-683 checks stay first; section 3 adds list/version/sched/lock; record/stat untouched |
| full unit suite + typecheck | builder runs both |

## Risks

- **Mis-read arity.** If the table says "value" where perf says "flag", the next word would be swallowed. The
  "next-word value may not start with `-`" rule makes that safe. If the table says "flag" where perf says "value",
  the guard judges the next word itself, which is stricter. That is why `-g`/`--call-graph` of report are treated as
  flag / attached-only: `perf report -g --stdio` stays allowed.
- **Fewer things allowed than with GWP-683.** `perf top`, `perf diff`, `perf evlist`, `perf buildid-list`,
  `perf data`, `perf inject`, `perf bench`, `perf test`, `perf probe`, `perf help`, `perf report --tui`, `perf script
  -s …` and the like are now refused. The message names the way forward, and adding one read-only subcommand or option
  is a one-line change. This is the card's intent (fail closed).
- **The guard reads the command line only.** perf also reads `~/.perfconfig`, `$(sysconfdir)/perfconfig`,
  `PERF_CONFIG=<file>` and `PERF_EXEC_PATH`. A config file written another way (`echo … > ~/.perfconfig`) can still
  set `annotate.objdump` for a later `perf report`. This is outside this card (the guard's scope note at the top of
  guard.ts). I filed it as a backlog suggestion: refuse `PERF_CONFIG` / `PERF_EXEC_PATH` assignments in front of perf.
- **Overlap.** GWP-692 (a general rule for unknown launchers) touches `commandUnknown` / `judgeSegment`, not
  `perfStep`. There is no conflict beyond the same file.

## Assumptions about unlanded dependencies

1. GWP-683 lands `perfStep`, `PERF_RECORD`, `PERF_STAT`, `PERF_RUNS`, `PERF_RECORDS`, `perfScriptReadOnly`,
   `perfLockBpf`, `launcherStep` and the helpers `wrapperOption`, `wrapperRefused`, `runsLater` and `refuse` as they
   are on its branch today (guard.ts around lines 3884-4140). If they are renamed or reshaped, the same plan applies:
   keep its specific refusals first and replace only the final `ok()` and the script check.
2. GWP-683's perf rows live in `apps/runner/test/devops-guard-more-launchers.test.ts` in the `ROWS` / `ALLOWED` /
   `PAYLOADS` shape quoted in section 4. If the test file or its shape changes, the new rows follow its new shape.
3. GWP-683's ALLOWED list keeps `perf list`, `perf --version`, `perf sched latency`, `perf lock contention -i
   perf.data`, `perf lock report`, `perf daemon --help` and `perf stat report`. If review drops or adds any, the
   `list`/`version`/`sched`/`lock` entries in `PERF_READ` are trimmed or extended to match.
