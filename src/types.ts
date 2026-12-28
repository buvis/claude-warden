export interface ParsedCommand {
  command: string;
  originalCommand: string;
  args: string[];
  envPrefixes: string[];
  raw: string;
  originalPath?: string;
  resolvedFrom?: string;
  effectiveCwd?: string;
  /** A standalone local invocation, never an extracted script or runner argument. */
  localRsync?: import('./local-rsync').LocalRsync;
  /** Certified only on a direct invocation, never on a script extracted as a command. */
  readOnlyCheck?: {
    kind: 'shellSyntaxCheck' | 'syntaxCheck' | 'formatCheck' | 'batteryStatus' | 'powerStatus' | 'toolInfo' | 'bytecodeListing';
    files: string[];
  };
  /** Set when the command consumes a single heredoc redirect (`<<`/`<<-`) with
   *  non-empty captured body. Absent for 0 or 2+ heredocs, or empty/missing
   *  content (those keep the pre-existing ask). `quotedDelimiter` is true for
   *  `<<'EOF'`/`<<"EOF"` (shell does no expansion in the body). */
  heredoc?: { content: string; quotedDelimiter: boolean };
  /** Files this command's redirects write (`>`, `>>`, `>|`, `&>`, `&>>`, `<>`,
   *  `>&file`); fd duplications (`2>&1`, `>&-`) are not listed. Absent when
   *  the command has no writing redirect. */
  writeRedirects?: string[];
  /** Files this command's redirects read (`<`, `<>`); heredocs, herestrings and
   *  fd duplications (`<&3`) are not listed. Absent when the command has no
   *  reading redirect. */
  readRedirects?: string[];
  /** Redirect of a `<shell> -c` wrapper, emitted as its own nameless command. */
  shellRedirect?: boolean;
}

export interface ChainAssignment {
  value: string | null;
  isDynamic: boolean;
  /** Index of the first command in `commands` that runs after this assignment. Absent: in force from the start. */
  from?: number;
  /** The assignment this one replaced, for commands that ran before it. */
  earlier?: ChainAssignment;
}

export interface ParseResult {
  commands: ParsedCommand[];
  hasSubshell: boolean;
  subshellCommands: string[];
  /** Parallel to `subshellCommands`: the index in `commands` of the command that owns each substitution.
   *  A bare assignment has no command, so it gets the index of the next one (`commands.length` when it is
   *  last). Absent without a substitution. */
  subshellIndexes?: number[];
  parseError: boolean;
  chainAssignments: Map<string, ChainAssignment>;
  /** True when walkNode met a node type it could not fully extract. */
  incomplete?: boolean;
  /** The node type(s) walkNode could not fully extract (the offending types). Populated only when `incomplete` is set. */
  incompleteNodeTypes?: string[];
  /** True when the command nested deeper than MAX_NESTING_DEPTH, or parse/walkNode threw RangeError. Paired with `parseError: true`, or with `parseError: false` when only a nested `-c` body was too deep. */
  tooDeep?: boolean;
  /** The `subshellCommands` written as backticks inside double quotes: usually literal text
   *  (a markdown code span in a search pattern), which bash runs all the same. */
  quotedBacktickCommands?: string[];
  /** True when the parse failed on an unclosed backtick inside double quotes. Paired with `parseError: true`. */
  unclosedQuotedBacktick?: boolean;
  /** True when `commands` may not run once each in list order (a loop or a function body), or when a
   *  nested `-c` body set variables, which `chainAssignments` does not hold. */
  repeats?: boolean;
}

export type Decision = 'allow' | 'deny' | 'ask';

/** Why a command, or a part of it, could not be read. */
export type Unreadable = 'too-deep' | 'syntax';

export interface MatchCondition {
  /** Regex patterns tested against the full argument string (joined with spaces) */
  argsMatch?: string[];
  /** Regex patterns tested against individual arguments */
  anyArgMatches?: string[];
  /** True if the command has no arguments */
  noArgs?: boolean;
  /** Argument count constraints */
  argCount?: { min?: number; max?: number };
  /** Negate the entire match */
  not?: boolean;
}

export interface ArgPattern {
  description?: string;
  decision: Decision;
  reason?: string;
  match: MatchCondition;
  /** Internal only — never parsed, never in KNOWN_ARG_PATTERN_KEYS. Stamped by
   *  `collectMergedRule` on a shallow copy of a pattern contributed by a
   *  `fromProject` layer, so `evaluateRule` can tag the winning pattern's
   *  provenance precisely. */
  fromProject?: boolean;
  /** Internal only, stamped like `fromProject`, for a pattern contributed by
   *  the `builtin` layer, so `evaluateRule` can cap it at a user or project
   *  `default`. */
  fromBuiltin?: boolean;
}

export interface CommandRule {
  command: string;
  default?: Decision;
  argPatterns?: ArgPattern[];
  /** When true, this rule completely replaces lower-layer rules instead of merging with them. */
  override?: boolean;
  /** Internal only — never parsed from YAML/JSON, never in KNOWN_COMMAND_RULE_KEYS.
   *  Set by `collectMergedRule` on its SYNTHETIC merged-rule return value to
   *  record whether the winning `default` came from a `fromProject` layer. */
  defaultFromProject?: boolean;
  /** Internal only, set like `defaultFromProject`: whether the winning
   *  `default` came from the `builtin` layer. */
  defaultFromBuiltin?: boolean;
}

export interface ConfigLayer {
  alwaysAllow: string[];
  alwaysDeny: string[];
  rules: CommandRule[];
  /** Set only on the ConfigLayer `filterProjectLayer` produces. Never set on
   *  the user layer, the default layer, or the trustedProjects hatch layer. */
  fromProject?: boolean;
  /** Set only on the default layer in `DEFAULT_CONFIG` (src/defaults.ts). */
  builtin?: boolean;
}

export interface TrustedTarget {
  name: string;
  allowAll?: boolean;
  overrides?: ConfigLayer;
}

export type RemoteContext = 'ssh' | 'docker' | 'kubectl' | 'sprite' | 'fly';

export interface TrustedRemote extends TrustedTarget {
  context: RemoteContext;
}

export interface TargetPolicyBase {
  decision: Decision;
  reason?: string;
  commands?: string[];
  allowAll?: boolean;
  /** Set only on a policy produced by filterProjectTargetPolicies. */
  fromProject?: boolean;
}

export interface PathPolicy extends TargetPolicyBase {
  type: 'path';
  path: string;
  recursive?: boolean;
}

export interface DatabasePolicy extends TargetPolicyBase {
  type: 'database';
  host: string;
  port?: number;
  database?: string;
}

export interface EndpointPolicy extends TargetPolicyBase {
  type: 'endpoint';
  pattern: string;
}

export type TargetPolicy = PathPolicy | DatabasePolicy | EndpointPolicy;

export interface ConfigWarning {
  file: string;    // absolute path of the config file the warning came from
  path: string;    // dotted location, e.g. "rules[2].default", "trustedRemotes[0].context"
  message: string; // human-readable, WITHOUT the "[warden] Warning: " prefix and trailing newline
  /** Nearest known key when edit-distance <= 2; omitted otherwise. */
  suggestion?: string;
  /** True when this warning's config file was the project (workspace) layer.
   *  Project-sourced warnings count toward the SessionStart health note's
   *  total but never supply its message/path text (src/index.ts). */
  isProject: boolean;
}

/** One entry in a user config's `trustedProjects:` escape hatch. The listed
 *  hatchable fields apply, unfiltered, ONLY to a session whose cwd
 *  canonicalizes (via `realpathLenient`) to `path`. Every value lives in
 *  this entry — never re-read from the project's own config file. */
export interface TrustedProjectEntry {
  path: string;
  defaultDecision?: Decision;
  alwaysAllow?: string[];
  rules?: unknown[];
  trustedRemotes?: unknown[];
  targetPolicies?: unknown[];
  trustedContextOverrides?: Record<string, unknown>;
  askOnSubshell?: boolean;
  notifyOnAsk?: boolean;
  notifyOnDeny?: boolean;
}

export interface WardenConfig {
  layers: ConfigLayer[];
  trustedRemotes: TrustedRemote[];
  targetPolicies: TargetPolicy[];
  trustedContextOverrides?: ConfigLayer;
  defaultDecision: Decision;
  /**
   * Decision for an unknown bare command whose PATH-resolved executable lies
   * inside the cwd's project root. `allow` never applies under
   * `defaultDecision: 'deny'` (it asks instead). Unset behaves as `ask`.
   */
  projectCliDefault?: 'ask' | 'allow';
  askOnSubshell: boolean;
  notifyOnAsk: boolean;
  notifyOnDeny: boolean;
  audit: boolean;
  auditPath: string;
  auditAllowDecisions: boolean;
  /**
   * Text injected into every Claude Code session via the SessionStart hook.
   * `string` — override the built-in guidance.
   * `false` — disable injection entirely.
   * `undefined` — use the built-in guidance (interpolated with `tempScriptDir`).
   */
  sessionGuidance?: string | false;
  /**
   * Directory the built-in guidance tells Claude to save throwaway multi-line
   * scripts to. Defaults to `/tmp`. Only used when `sessionGuidance` is unset.
   */
  tempScriptDir?: string;
  privatePaths?: import('./private-paths').PrivatePathsConfig;
  warnings?: ConfigWarning[];
  /** Set when a user config file exists but fails to parse to a plain object.
   *  Every allow decision is then upgraded to ask. */
  userConfigFailed?: boolean;
}

export interface EvalResult {
  decision: Decision;
  reason: string;
  /** The same composite as `reason`, built from each detail's raw `.reason`
   *  instead of the display-redacted `displayReason(d)`. A wrapper (uv run,
   *  xargs, find -exec, npx/bunx, command/env/time/timeout/nohup/nice/watch,
   *  ssh/docker/kubectl/sprite/fly) that rebuilds its own `CommandEvalDetail`
   *  around a nested `evaluate()` call must read `rawReason` for that detail's
   *  own `.reason` field, so `details[].reason` stays raw all the way up. */
  rawReason: string;
  details: CommandEvalDetail[];
  /** Set on an ask/deny caused by a backtick inside double quotes, so
   *  `finalizeDecision` can tell the agent to requote instead of prompting. */
  quotedBacktick?: boolean;
  /** Set when every detail contributing to `reason` is project-config-sourced
   *  (see `CommandEvalDetail.fromProjectConfig`), so a wrapper that rebuilds
   *  its own reason string around this result can propagate the flag. */
  fromProjectConfig?: boolean;
  /** Set when any part of the command could not be read, whatever the decision.
   *  A marked result is never an allow. */
  unreadable?: Unreadable;
}

export interface CommandEvalDetail {
  /** Local signal command in args, or a target list supplied by xargs. */
  signalIndex?: number | 'input';
  command: string;
  args: string[];
  decision: Decision;
  reason: string;
  matchedRule?: string;
  resolvedFrom?: string;
  /** Set only when `matchedRule === 'project-cli'`: the classified binary's resolved real path, independent of decision. */
  realPath?: string;
  /** Set when this decision's reason/matchedRule text originated from a rule,
   *  argPattern, or target policy sourced from the WORKSPACE config file
   *  (`.claude/warden.yaml`/`.json`) — never set for the user config, the
   *  built-in defaults, or the trustedProjects hatch. */
  fromProjectConfig?: boolean;
  /** Set only on an `alwaysDeny`/`alwaysAllow` match (src/evaluator.ts
   *  `scopedAlwaysPolicy`): which config layer supplied the matched entry.
   *  Lets suggest.ts tell a built-in `alwaysDeny` (liftable with `alwaysAllow`)
   *  from a user- or project-written one (not liftable; the user must remove
   *  their own entry). */
  matchedLayer?: 'user' | 'project' | 'default';
  /** Precomputed display-safe text for a detail built by a wrapper around a
   *  nested `evaluate()` result (see `EvalResult.rawReason`). When set,
   *  `suggest.ts`'s `displayReason()` returns it verbatim instead of the
   *  whole-string `fromProjectConfig` swap — the nested composite may mix a
   *  raw user-rule segment with an already-redacted project-rule segment, and
   *  a whole-string swap would discard the user segment. */
  displayReason?: string;
  /** The mark of a nested `evaluate()` result (see `EvalResult.unreadable`). */
  unreadable?: Unreadable;
}

export interface HookInput {
  session_id: string;
  hook_event_name: string;
  /** Present for PreToolUse; absent for SessionStart and other events. */
  tool_name?: string;
  /** Present for PreToolUse; absent for SessionStart. */
  tool_input?: { command?: string; [key: string]: unknown };
  cwd: string;
  /** PreToolUse-only; not sent for SessionStart. */
  permission_mode?:
    | 'default'
    | 'plan'
    | 'acceptEdits'
    | 'auto'
    | 'dontAsk'
    | 'bypassPermissions';
  /** SessionStart-only: reason the session is (re)starting. */
  source?: 'startup' | 'resume' | 'clear' | 'compact';
  /** PreToolUse-only; identifies the call for audit `call`. */
  tool_use_id?: string;
  /** Present only on a Codex payload; its presence is the host discriminator. */
  turn_id?: string;
}

export interface HookOutput {
  hookSpecificOutput?: {
    hookEventName: string;
    permissionDecision?: Decision;
    permissionDecisionReason?: string;
    /** SessionStart: text appended to the session as a system message. */
    additionalContext?: string;
  };
  systemMessage?: string;
}
