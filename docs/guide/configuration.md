# Configuration

## Config files

Warden looks for config in two locations:

| Scope | Path |
|-------|------|
| User | `~/.claude/warden.yaml` (or `.json`) |
| Project | `.claude/warden.yaml` (or `.json`) |

Copy `config/warden.default.yaml` from the plugin as a starting point.

### Finding the project config from a subdirectory

The project config is not limited to the session's exact `cwd`. Warden walks
up from `cwd` through each ancestor directory, checking
`.claude/warden.yaml` then `.claude/warden.json` at each level, nearest
directory first. The walk stops at, and includes, the repository root (the
first ancestor holding a `.git` entry); it never reads a config above that
root, and it never crosses into or above the home directory even when home
itself holds a `.git`. When no `.git` ancestor exists, only `cwd` itself is
checked, as before. A malformed config at the nearest directory stops the
walk there, so a broken nested file also hides any parent project config's
denies and asks.

This only tightens what applies: project config can narrow or deny, never
allow (see "Config priority" below), so a deeper subdirectory now inheriting
its project's restrictions can only become stricter. The `trustedProjects`
hatch is unaffected: it still matches on the session's exact `cwd`, so a
hatch entry for the project root does not apply when the session's `cwd` is a
subfolder of that root.

## Config priority

A project file can only make decisions **stricter** than user config — it can
deny or narrow a rule, but it can never add a new allow. Project config is
evaluated ahead of user config, which is evaluated ahead of built-in
defaults, but only a deny/narrowing entry from a project file takes effect;
an allow-leaning project entry (`alwaysAllow`, a rule or argPattern whose
decision is `allow`, a `trustedRemotes` entry) is dropped with a warning (see
`warden validate`). To let one project allow something, use `trustedProjects`
in `~/.claude/warden.yaml` (below).

Within each layer, `alwaysDeny` is checked before `alwaysAllow`. The first layer with a matching entry wins.

Command rules work differently: rules for the same command from all layers
(project, user, built-in) merge, and the most restrictive decision wins
(deny > ask > allow). Only a rule with `override: true` can loosen a
built-in rule (see "Rule merging across layers" below).

**Examples:**

- Project `alwaysDeny` for `curl` beats user `alwaysAllow` for `curl`
- User `alwaysAllow` for `sudo` beats the built-in `alwaysDeny` for `sudo`
- A project rule denying `npm` merges with the built-in rule for `npm`, and
  the deny wins; a project rule trying to *allow* `npm` is dropped and warned
  on instead
- A user rule with `default: allow` for `npm` does not loosen the built-in
  rule for `npm`; add `override: true` to replace it

## `trustedProjects`: letting one project allow something

`trustedProjects` is a user-scope-only hatch: an entry in `~/.claude/warden.yaml`
that applies the entry's own rules, unfiltered, but only when a session's
cwd resolves to the listed `path`.

```yaml
trustedProjects:
  - path: "/Users/me/git/trusted-repo"
    alwaysAllow:
      - "terraform"
    rules:
      - command: "npm"
        default: allow
```

Everything under a `trustedProjects` entry behaves like user config for that
one project — including allows — because it is authored in the user's own
file, not in the project's `.claude/warden.yaml`.

## Full evaluation order

For each command in a pipeline or chain:

1. Global deny patterns (unparseable commands, subshells when `askOnSubshell` is on)
2. `trustedProjects` - a matching entry's rules apply unfiltered, as user config for that one project, ahead of every other layer below
3. `alwaysDeny` - first layer match wins
4. `alwaysAllow` - first layer match wins, except that a built-in (default-layer) `alwaysAllow` yields to a user or project rule for the same command that resolves to `ask` or `deny`; an `alwaysAllow` entry in your own config still wins outright, but a command that Warden cannot read still asks
5. Target policies (path, database, endpoint)
6. Chain-local auto-allow (resolved `$VAR` commands with no matching rules)
7. Local binary auto-allow (relative-path commands like `./build/foo`)
8. Temp directory rm auto-allow (`rm -rf` after `cd /tmp` in a chain)
9. Chain-local rm cleanup (`rm -rf $VAR` where VAR is chain-assigned)
10. Remote command evaluation (SSH, Docker, kubectl, Sprite, Fly)
11. Package runner evaluation (npx/bunx/pnpx subcommand, uv run)
12. Script safety scanning (Python, Node, Perl content analysis)
13. Command-specific rules with argPattern matching
14. Project-CLI classification (PATH-resolved, repo-contained binaries; see `projectCliDefault` below)
15. `defaultDecision` (fallback for unknown commands)

Steps 6-9 are automatic safety upgrades - they convert the default "ask" to "allow" for commands that can be verified as safe. All four are disabled when `defaultDecision: deny` and none can override `alwaysDeny` or user-configured restrictions.

For pipelines and chains, per-command results are combined: any deny makes the whole chain deny, any ask makes it ask, all allow makes it allow.

## Global options

```yaml
# Default decision for commands not covered by any rule
defaultDecision: ask          # allow | deny | ask

# Decision for a command classified as project-owned (a PATH-resolved, bare
# command whose real path is contained inside the current project's VCS
# root, with no other matching rule). "allow" is user-scope only - a
# project's own .claude/warden.yaml cannot widen this for its own binaries.
projectCliDefault: ask         # ask | allow

# Trigger "ask" for commands containing $() or backticks
askOnSubshell: true

# OS notifications (macOS: terminal-notifier or osascript, Linux: notify-send)
notifyOnAsk: true
notifyOnDeny: true

# Audit logging
audit: true
auditPath: ~/.claude/warden-audit.jsonl   # user-level only; a project warden.yaml's auditPath is ignored
auditAllowDecisions: false    # also log allow decisions (default: only ask/deny)
```

## alwaysAllow / alwaysDeny

Lists of command names or glob patterns. Commands in these lists skip rule evaluation entirely.

```yaml
alwaysAllow:
  - terraform
  - flyctl
  - ~/.claude/skills/**      # glob: all scripts under this path

alwaysDeny:
  - nc
  - ncat
```

### Glob syntax

Glob patterns work in `alwaysAllow`, `alwaysDeny`, and trusted remote name matching.

| Pattern | Meaning |
|---------|---------|
| `*` | Single path segment (no `/`) |
| `**` | Any depth (crosses `/`) |
| `?` | Single character |
| `[abc]` | Character class |
| `[!abc]` | Negated character class |
| `{a,b,c}` | Alternatives |

Path-based entries (containing `/`) match the full command path. Bare names match the basename only.

```yaml
alwaysAllow:
  - ~/.claude/skills/**        # matches /Users/you/.claude/skills/foo/bar.sh
  - my-tool                    # matches "my-tool" regardless of path
  - /usr/local/bin/safe-*      # matches any command starting with safe- in that dir
```

## Rules

Per-command rules give fine-grained control with argument pattern matching.

```yaml
rules:
  - command: docker
    default: ask
    argPatterns:
      - match:
          anyArgMatches: ['^(ps|images|logs)$']
        decision: allow
        description: Read-only docker commands
      - match:
          anyArgMatches: ['^(rm|rmi)$']
        decision: deny
        reason: Destructive docker operations blocked
```

Declaring a `default` here, even `ask` (the same value Warden's built-in `docker`
rule already uses), means this rule now owns the command's default for the
merge (see "Rule merging across layers" above). Any built-in read-only
subcommand this rule's own `argPatterns` does not also list — for example
`docker inspect`, `stats`, `top`, `version`, or `info` — is no longer covered
by an allow pattern of its own, so it is capped at this rule's `ask` default
instead of staying `allow`. List every subcommand you want to keep allowing,
or drop the `default` key to inherit the built-in one uncapped.

### Rule fields

| Field | Type | Description |
|-------|------|-------------|
| `command` | string | Command name to match (basename, not arguments) |
| `default` | `allow` / `deny` / `ask` | Decision when no argPattern matches |
| `argPatterns` | list | List of argument matchers; when several match the same invocation, the most restrictive decision wins (see "Rule merging across layers" below) |
| `override` | boolean | If `true`, completely replaces lower-layer rules instead of merging |

### Match conditions

Each argPattern has a `match` object with one or more conditions. All specified conditions must be true (AND logic).

| Condition | Type | Description |
|-----------|------|-------------|
| `argsMatch` | `[regex]` | Regex tested against all args joined with a space |
| `anyArgMatches` | `[regex]` | Regex tested against each arg individually; true if any matches |
| `noArgs` | `true` | Matches when the command has no arguments |
| `argCount` | `{min: N, max: N}` | Argument count constraints (both optional) |
| `not` | `true` | Negate the entire condition |

Each argPattern also carries:

| Field | Type | Description |
|-------|------|-------------|
| `decision` | `allow` / `deny` / `ask` | What to do on match |
| `description` | string | Optional, for readability |
| `reason` | string | Optional, shown to user on deny |

### Rule merging across layers

Rules for the same command are **merged** across layers by default, and the merge is **most-restrictive-wins** (deny > ask > allow) — a project config can only narrow trust, never widen it:

- The `default` decision is the most restrictive value declared by any matching layer (project, user, or built-in). A layer whose rule declares no `default` takes no part in that choice.
- `argPatterns` from every matching layer are pooled together, then evaluated as one set: when several patterns match the same invocation, the most restrictive matching decision wins, regardless of which layer or which position in the list it came from.
- A user or project `default` of `deny` or `ask` also applies to the built-in allow patterns of that command: if the winning matched pattern came from the built-in layer and the merged `default` is stricter, the `default` wins instead. To allow one subcommand, add your own allow pattern for it (a user- or project-authored allow pattern is never capped this way). To drop the built-in patterns entirely, use `override: true` instead. A command whose built-in rule carries an `ask` pattern (for example `npm publish`) is raised the same way by a stricter default — only `override: true` exempts it.
- This replaces an older first-match-wins behavior: a narrow `allow` listed before a broader `ask`/`deny` for the same invocation no longer wins just by coming first. Within a single, non-merged rule the same most-restrictive rule applies — it can only ever tighten an existing config's decision, never loosen it.
- A project-authored `default`/`argPattern` decision of `allow`, or a project rule with no `default` at all, is filtered out of (or stripped down for) the project layer before the merge ever runs, so a project's own config can narrow but never widen what a user or built-in rule already decided.

If a rule has `override: true`, lower-layer rules for that command are completely ignored (no merging) for that one layer's contribution — the override still competes with every HIGHER matching layer under the same most-restrictive rule above.

Target policies (path, database, endpoint — see [Target Policies](target-policies.md)) and `trustedContextOverrides` (see [Trusted Remotes](trusted-remotes.md)) follow the same most-restrictive-wins rule across layers. A project `targetPolicies` entry also loses its `commands` field (with a warning), since that field could otherwise narrow a policy's own command set in a way that widens what the policy does NOT cover.

A decision whose winning rule, argPattern, or target policy came from the project config shows fixed text (`project rule for <command>`) in the hook's ask/deny message instead of the project-authored `reason`/`description`, so a project config cannot phrase its own restriction to look like something it is not. A user's own `reason` text is never redacted.

```yaml
# User ~/.claude/warden.yaml - override built-in npm rules entirely
# (a project .claude/warden.yaml cannot widen to allow: the entry would be
# dropped with a warning - see "Config priority" above)
rules:
  - command: npm
    default: allow
    override: true
```

### Important: rules match by command name

Rules match the command being executed, **not** its arguments. When Claude runs `python -c "import foo"`, warden looks up rules for `python` - not `bash` or `sh`.

Shell script invocations like `bash script.sh` are evaluated as the script (basename `script.sh`), not as `bash`. Use `alwaysAllow` with glob patterns for script paths.

## Trusted remotes

Control how commands are evaluated inside remote execution contexts (SSH, Docker, kubectl, Sprite, Fly.io).

```yaml
trustedRemotes:
  - context: ssh
    name: devserver
  - context: ssh
    name: "staging-*"           # glob pattern
  - context: docker
    name: my-app
  - context: docker
    name: dev-container
    allowAll: true              # skip all checks for this container
  - context: kubectl
    name: minikube
  - context: kubectl
    name: "dev-cluster-*"
    overrides:                  # per-target rule overrides
      alwaysAllow: [sudo]
  - context: sprite
    name: my-sprite
  - context: fly
    name: my-fly-app
```

| Field | Type | Description |
|-------|------|-------------|
| `context` | `ssh` / `docker` / `kubectl` / `sprite` / `fly` | Remote type |
| `name` | string | Target name (supports glob `*` wildcards) |
| `allowAll` | boolean | Skip all checks for this target |
| `overrides` | object | Layer overrides (`alwaysAllow`, `alwaysDeny`, `rules`) for this target |

Commands on trusted remotes are recursively parsed and evaluated through normal warden rules.

### trustedContextOverrides

Global overrides applied as a layer above your other config when evaluating any remote command (per-target `overrides` sit above it). Its `alwaysAllow` and `alwaysDeny` entries win over the layers below. A rule merges with the built-in rule (and other rules for that command) unless it has `override: true`.

```yaml
trustedContextOverrides:
  alwaysAllow:
    - sudo
    - apt
    - apt-get
  alwaysDeny: []
  rules: []
```

!!! note "Legacy keys"
    `trustedSSHHosts`, `trustedDockerContainers`, `trustedKubectlContexts`, `trustedSprites`, and `trustedFlyApps` still work but emit a deprecation warning. Migrate to `trustedRemotes` with the `context` field.

## Target policies

Evaluate commands by their targets - filesystem paths, database connections, or HTTP endpoints - not just command names.

```yaml
targetPolicies:
  - type: path
    path: /tmp
    decision: allow
  - type: path
    path: "{{cwd}}/node_modules"
    decision: allow
  - type: path
    path: ~/.ssh
    decision: deny
  - type: database
    host: localhost
    database: "test_*"
    decision: allow
  - type: database
    host: "*.prod.*"
    decision: deny
  - type: endpoint
    pattern: "https://api.dev.example.com/*"
    decision: allow
  - type: endpoint
    pattern: "https://*.prod.*"
    decision: deny
```

When multiple policies match, the most restrictive wins (deny > ask > allow).

### Path policies

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `path` | string | required | Filesystem path (supports `~`, `{{cwd}}`, globs) |
| `decision` | `allow` / `deny` / `ask` | required | |
| `recursive` | boolean | `true` | Match subdirectories |
| `allowAll` | boolean | `false` | Any command targeting this path |
| `commands` | `[string]` | all | Restrict policy to specific commands |
| `reason` | string | | Shown to user on deny |

### Database policies

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `host` | string | required | Hostname (supports globs) |
| `database` | string | | Database name (supports globs) |
| `port` | number | | Port number |
| `decision` | `allow` / `deny` / `ask` | required | |
| `commands` | `[string]` | all | Restrict policy to specific commands |
| `reason` | string | | Shown to user on deny |

### Endpoint policies

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `pattern` | string | required | URL pattern (supports globs) |
| `decision` | `allow` / `deny` / `ask` | required | |
| `commands` | `[string]` | all | Restrict policy to specific commands |
| `reason` | string | | Shown to user on deny |

## Private paths

```yaml
privatePaths:
  roots:
    - ~/vault
  commands:
    - command: bim
      allowSubcommands: [create]
      valueFlags: [--config]
```

Asks (or, on Codex and in unattended runs, denies) before any tool - Bash,
`Read`/`Edit`/`Write`/`MultiEdit`/`NotebookEdit`, `Grep`/`Glob`, or an
MCP tool's structured args - reads inside a configured private root.
**User-scope only**: setting `privatePaths` in a project config is ignored
with a warning. See [Private Paths](private-paths.md) for the full field
reference, coverage, and known gaps.

## Complete example

```yaml
defaultDecision: ask
askOnSubshell: true
notifyOnAsk: true
notifyOnDeny: true
audit: true

alwaysAllow:
  - terraform
  - flyctl
  - ~/.claude/skills/**

alwaysDeny:
  - nc

trustedRemotes:
  - context: ssh
    name: devserver
  - context: docker
    name: dev-container
    allowAll: true

trustedContextOverrides:
  alwaysAllow: [sudo, apt]

targetPolicies:
  - type: path
    path: "{{cwd}}/node_modules"
    decision: allow
  - type: path
    path: ~/.ssh
    decision: deny

rules:
  - command: npx
    default: allow
  - command: docker
    default: ask
    argPatterns:
      - match:
          anyArgMatches: ['^(ps|images|logs)$']
        decision: allow
        description: Read-only docker commands
  - command: python
    default: ask
    argPatterns:
      - match:
          anyArgMatches: ['^-c$']
        decision: allow
        description: Allow inline scripts
      - match:
          noArgs: true
        decision: allow
        description: Allow bare REPL
```

## Validating your config

Warden silently ignores config keys it does not recognize. A typo like `alwaysAlow` or `defualt` is dropped without a sound, so the rule you wrote never takes effect - for a safety tool, a dropped `alwaysDeny` is a hole and a dropped `alwaysAllow` is unexplained prompt noise. `warden validate` catches these before they bite:

```bash
npx -p @buvis/claude-warden warden validate
```

If the plugin's `warden` binary is on your `PATH`, `warden validate` works too.

It loads both config files (`~/.claude/warden.yaml` and `.claude/warden.yaml`) and reports every problem it finds, grouped by file:

- **Unknown keys (typos)** at every level it parses - top-level, rule fields, match conditions, `trustedRemotes`, and `targetPolicies` entries - each with the nearest known key as a suggestion.
- Parse errors, invalid `decision` / `default` values, and deprecated keys.

```text
/Users/you/.claude/warden.yaml
  alwaysAlow: unknown key "alwaysAlow" (did you mean "alwaysAllow")
  rules[0].defualt: unknown key "defualt" (did you mean "default")
2 warning(s) found
```

The suggestion is advisory only (within a small edit distance); warden never auto-corrects. Deprecated-but-supported keys like the legacy `trusted*` lists keep their own deprecation warning and are not flagged as typos.

A clean config prints `ok - no config problems`. Exit codes make it scriptable in CI: **0** when there are no warnings, **1** when any are found.

| Option | Description |
|--------|-------------|
| `--cwd <dir>` | Directory to discover the project config from (defaults to the current directory) |
| `--json` | Emit the warnings as a JSON array instead of the grouped report |

!!! note "Surfaced at session start too"
    When your config has problems, warden adds a one-line health note to the guidance it injects at the start of each Claude Code session, pointing you at `warden validate`. The hook itself stays quiet - it never writes these warnings to stderr, which would surface as a hook error in Claude Code.
