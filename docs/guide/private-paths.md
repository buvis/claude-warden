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

## Decision and host behavior

A hit asks, except:

- **Codex**: always denies. Codex has no interactive prompt a human can
  answer, so `ask` would either hang or (worse) silently resolve one way or
  the other depending on the integration - deny is the safe default.
- **Unattended runs** (`WARDEN_UNATTENDED=1`/`true`, e.g. an autopilot batch):
  always denies, for the same reason `WARDEN_UNATTENDED` already converts any
  other `ask` to `deny` elsewhere in warden.

**The Codex and Copilot `deny` behavior above is unverified.** The spike
behind this feature tested Claude Code 2.1.332 only; whether a hook `ask`
actually surfaces as a hook error on Codex, or is converted to `deny` by
Copilot's autopilot integration, has not been confirmed against a live
account. Until a dedicated fixture or spike confirms it, treat this as the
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
