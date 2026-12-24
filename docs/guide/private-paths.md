# Private Paths

`privatePaths` asks before any tool reads a configured private root - a notes
vault, a secrets directory, a personal journal - whether that read comes
through a Bash command, `Read`/`Edit`/`Write`/`MultiEdit`/`NotebookEdit`,
`Grep`/`Glob`, or an MCP tool's structured arguments.

It is **user-scope only**: `privatePaths` lives in `~/.claude/warden.yaml`,
never a project `.claude/warden.yaml`. A project config that sets it is
ignored with a warning - a repo cannot grant itself access to (or waive
protection on) another user's private roots.

## Configuration

```yaml
privatePaths:
  roots:
    - ~/vault
    - ~/journal
  commands:
    - command: bim
      allowSubcommands: [create]
      valueFlags: [--config]
```

| Field | Type | Description |
|-------|------|-------------|
| `roots` | `[string]` | Private root directories. `~`, `~/`, `$HOME/`, `${HOME}/` expand against `env.HOME`; a relative or non-string entry is skipped with a warning. |
| `commands` | `[{command, allowSubcommands?, valueFlags?}]` | Per-command gating: a command whose basename matches `command` hits unless its subcommand is in `allowSubcommands`. `valueFlags` names flags that consume the next arg as a value (so it isn't misread as the subcommand). A rule still checks that command's own args/redirects for a direct root hit even when the subcommand is allowed. |

## What it covers

- **Bash**: every command's path argument, flag value, write/read redirect,
  and (for `rg`/`fd`/`find`/`tree`, plus `grep -r`/`ls -R`) a recursive scan
  that starts above or inside a root.
- **`Read`/`Edit`/`Write`/`MultiEdit`**: `file_path`.
- **`NotebookEdit`**: `notebook_path`.
- **`Grep`/`Glob`**: the search `path`, and for `Glob` a pattern whose literal
  prefix (before the first `*?[{`) resolves into a root.
- **`mcp__*` tools**: every string value in `tool_input`, walked recursively
  to a bounded depth, that looks like a path (`/`, `~`, `$HOME`, `${HOME}`, or
  `file://`).

A command that fails to parse is treated as a hit (fail closed) - this gate
has no downstream "ask on parse error" safety net the way the main rules
pipeline does.

### Literal-text matching

The gate classifies the literal text of a Bash argument. It does not expand
it the way the shell will. A `$VAR`, a glob (`*`, `?`, `[...]`), or a brace
form (`{a,b}`) stays as written, so a hit happens only when that literal
text itself resolves into a root. One exception is the home token: `~`,
`~/`, `$HOME/`, and `${HOME}/` expand against `HOME`, the same as in `roots`.
A narrow second exception: `cd $D` follows a literal absolute value that the
same command line assigns (`D=/abs/dir && cd $D && cat x`), so later relative
paths resolve against `/abs/dir`.

A `cd` may not run (`false && cd x`, `(cd x)`, an untaken branch), so each
command is checked from every directory the command line has passed through
so far, not only the last one. When a `cd` target cannot be followed (`cd $X`
with an unknown value), the directory is unknown: a relative path operand, a
relative executable (`./bin/x`) or a recursive search after it counts as a
hit. For a file-reading command (`cat`, `tac`, `head`, `tail`, `less`,
`more`, `bat`, `nl`, `wc`, `sort`, `uniq`, `cut`, `grep`, `egrep`, `fgrep`,
`awk`, `sed`, `jq`, `yq`, `diff`, `cmp`, `file`, `stat`, `strings`, `xxd`,
`od`, `hexdump`, `base64`, `cp`, `mv`, `scp`, `source`, `.`, `tar`, `unzip`,
`zip`, `ls`, `open`, `tee`), every non-flag word also counts as a hit when
the directory is unknown this way - not only a bare file name (`cat
secret.txt`), but any other word the command receives, including a
grep-style pattern or a plain number (`grep FAIL`, `head -n 20`) - because
even a non-path word cannot be ruled out as a file read without knowing the
directory; flags and `scheme://` URLs are not counted. `npm test | grep
FAIL` and `git log | head -n 20` are both caught this way when the
directory is unknown.

With `roots: [~/private]`:

| Form | Command | Result |
|------|---------|--------|
| `$VAR` | `NOTES=~/private` in the environment, then `cat $NOTES/secret.txt` | **Not caught.** The literal text `$NOTES/secret.txt` is a relative path under the current directory, not under a root. |
| Literal | `cat ~/private/secret.txt` | **Caught.** The same file, named by literal text that is root-shaped. |
| Glob | `cat ~/priv*/secret.txt` | **Not caught.** The literal directory `priv*` is not `private`. |
| Glob | `cat ~/private/*.txt` | **Caught.** The literal text is already inside `~/private`. |
| Brace | `cat ~/{private,public}/secret.txt` | **Not caught.** The literal directory `{private,public}` is not `private`. |
| Brace | `cat ~/private/{secret,notes}.txt` | **Caught.** The literal text is already inside `~/private`. |

Treat this gate as a guard against plain, literal reads of a root, not
against a command that builds the path at run time.

## Decision and host behavior

A hit asks, except:

- **Codex**: always denies. Codex has no interactive prompt a human can
  answer, so `ask` would either hang or (worse) silently resolve one way or
  the other depending on the integration - deny is the safe default.
- **Unattended runs** (`WARDEN_UNATTENDED=1`/`true`, e.g. an autopilot batch):
  always denies, for the same reason `WARDEN_UNATTENDED` already converts any
  other `ask` to `deny` elsewhere in warden.
- **`bypassPermissions`** (Claude Code, `permission_mode: bypassPermissions`):
  always denies. In this mode an `ask` is not shown to anyone, so it cannot
  protect the root - deny is the only outcome that does. The private-path
  check runs before warden's own `bypassPermissions` early exit, so this
  mode never lifts the gate. Copilot sends no permission mode, so on
  Copilot this rule does not apply.

**The Codex, Copilot, and `bypassPermissions` reasons above are unverified.**
The spike behind this feature tested Claude Code 2.1.332 only; whether a hook
`ask` actually surfaces as a hook error on Codex, is converted to `deny` by
Copilot's autopilot integration, or is suppressed by Claude Code under
`bypassPermissions`, has not been confirmed against a live account or
session. Warden's own `deny` output under Codex and `bypassPermissions` is
covered by hook tests; the host behavior that makes `deny` necessary is not.
Until a dedicated fixture or spike confirms it, treat this as the
safe-by-default assumption it is, not a verified fact.

## Audit

Every hit writes one JSONL line to the normal audit log
(`auditPath`, see [Notifications & Audit](notifications-audit.md)),
independent of the regular decision log:

```json
{"ts":"2026-01-01T00:00:00.000Z","sid":"abc123","host":"claude","tool":"Read","call":"tool-use-1","decision":"ask","reason":"private-path"}
```

The line never contains the matched path or command - only which tool asked,
on which host, and what was decided.

## Known gaps (v1)

- **Interpreters, archivers, and copy tools bypass the gate entirely.** A
  `python3` script, `tar`, `rsync`, or similar that opens a path from inside
  its own logic is invisible to this gate, same as the
  [write-scope fence](write-scope.md)'s own known gaps. Filesystem-layer
  isolation (a Seatbelt vault rule) would close this, and is explicitly out
  of scope for v1.
- **Codex and Copilot cover Bash only.** Their non-Bash tool surfaces are not
  wired to this check in v1.
- **Every covered non-Bash tool call pays a config-load cost.** The second
  `PreToolUse` matcher spawns a fresh hook process for every `Read`/`Edit`/
  `Write`/`Grep`/`Glob`/`mcp__*` call and loads config before the "no private
  roots configured" fast path can short-circuit - this is a real latency cost
  on every call for every warden user, not something scoped to users who
  configure `privatePaths`. It is the same per-call cost the Bash path has
  already paid; this feature only widens the matcher set that pays it.
- **A command substitution is classified from the session cwd, not the base
  a prior `cd` in the same chain set.** `cd <vault> && echo $(rg foo)` run
  from an outside cwd does not hit, because the substitution's base is never
  looked up against the chain's `cd` history (PRD 00063 R19). Closing this
  needs the substitution's position in the command list threaded through to
  the matching `cdChainBases` entry; no tracking reference exists yet.
- **A wildcard-free absolute `Glob` pattern is classified by its own literal
  text, not by how the host's `Glob` tool actually searches.** `globLiteralPrefix`
  treats a pattern with no `*?[{` as naming exactly one file, so a pattern
  outside a root (`<work>/secret.md`) is not caught even if the host's `Glob`
  tool in fact searches `dirname(pattern)` recursively for the basename -
  which would let it surface a same-named file inside a root
  (`<work>/priv/secret.md`) with no prompt. Whether `Glob` actually behaves
  this way has not been confirmed against the installed binary; closing this
  gap, if confirmed, needs an additional "ask when `dirname(pattern)` reaches
  a root" check, which would also flip today's intended no-hit on a
  wildcard-free pattern named directly at a non-root file (`<work>/plain.txt`,
  `${HOME}/plain.txt`).
