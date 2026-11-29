export interface ParsedCommand {
  command: string;
  originalCommand: string;
  args: string[];
  envPrefixes: string[];
  raw: string;
  originalPath?: string;
  resolvedFrom?: string;
  effectiveCwd?: string;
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
}

export interface ChainAssignment {
  value: string | null;
  isDynamic: boolean;
}

export interface ParseResult {
  commands: ParsedCommand[];
  hasSubshell: boolean;
  subshellCommands: string[];
  parseError: boolean;
  chainAssignments: Map<string, ChainAssignment>;
  /** True when walkNode met a node type it could not fully extract. */
  incomplete?: boolean;
  /** The node type(s) walkNode could not fully extract (the offending types). Populated only when `incomplete` is set. */
  incompleteNodeTypes?: string[];
}

export type Decision = 'allow' | 'deny' | 'ask';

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
}

export interface CommandRule {
  command: string;
  default: Decision;
  argPatterns?: ArgPattern[];
  /** When true, this rule completely replaces lower-layer rules instead of merging with them. */
  override?: boolean;
}

export interface ConfigLayer {
  alwaysAllow: string[];
  alwaysDeny: string[];
  rules: CommandRule[];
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
}

export interface EvalResult {
  decision: Decision;
  reason: string;
  details: CommandEvalDetail[];
}

export interface CommandEvalDetail {
  command: string;
  args: string[];
  decision: Decision;
  reason: string;
  matchedRule?: string;
  resolvedFrom?: string;
  /** Set only when `matchedRule === 'project-cli'`: the classified binary's resolved real path, independent of decision. */
  realPath?: string;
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
