import { readFileSync, existsSync } from 'fs';
import { parse as parseYaml } from 'yaml';
import { homedir } from 'os';
import { join, dirname, sep } from 'path';
import type {
  WardenConfig, ConfigLayer, ConfigWarning, TrustedTarget,
  TrustedRemote, RemoteContext, TargetPolicy, PathPolicy, DatabasePolicy, EndpointPolicy,
  CommandRule, Decision,
} from './types';
import { DEFAULT_CONFIG } from './defaults';
import {
  KNOWN_COMMAND_RULE_KEYS, KNOWN_ARG_PATTERN_KEYS,
  KNOWN_MATCH_CONDITION_KEYS, KNOWN_ARG_COUNT_KEYS, KNOWN_LAYER_KEYS,
  KNOWN_TRUSTED_REMOTE_KEYS, KNOWN_TRUSTED_TARGET_KEYS,
  KNOWN_PATH_POLICY_KEYS, KNOWN_DATABASE_POLICY_KEYS,
  KNOWN_ENDPOINT_POLICY_KEYS, KNOWN_TOP_LEVEL_KEYS,
  KNOWN_TRUSTED_PROJECT_ENTRY_KEYS,
  nearestKey,
} from './config-schema';
import { parsePrivatePaths } from './private-paths';
import { realpathLenient } from './write-scope';
import { findProjectRoot } from './project-cli';
import { DECISION_RANK } from './decision-rank';

// Expands a leading `~`, `$HOME`, or `${HOME}` token in a user-scope-only
// path field (currently just auditPath) to the real home directory. Only a
// leading token is expanded (`~other/x` is a different user's home, left
// untouched); anything else (absolute/relative paths) passes through as-is.
function expandHomeToken(path: string): string {
  const home = process.env.HOME ?? homedir();
  if (path === '~') return home;
  if (path.startsWith('~/')) return join(home, path.slice(2));
  if (path.startsWith('$HOME/') || path === '$HOME') {
    return join(home, path.slice('$HOME'.length + 1));
  }
  if (path.startsWith('${HOME}/') || path === '${HOME}') {
    return join(home, path.slice('${HOME}'.length + 1));
  }
  return path;
}

const VALID_DECISIONS = new Set(['allow', 'deny', 'ask']);
function isValidDecision(value: string): value is 'allow' | 'deny' | 'ask' {
  return VALID_DECISIONS.has(value);
}

// Default to quiet: when running as a PreToolUse hook, any stderr
// output is surfaced by Claude Code as "hook error" — even with exit
// code 0. Silent-by-default means any new hook entry point is safe
// without extra wiring. CLI entry points (cli.ts, codex-export.ts)
// explicitly call setQuiet(false) to restore full verbosity.
let quiet = true;
export function setQuiet(value: boolean): void {
  quiet = value;
}
export function warn(message: string): void {
  if (quiet) return;
  process.stderr.write(message);
}

let warningSink: ConfigWarning[] | null = null;
let currentFile = '';
let currentIsProject = false;

function report(path: string, message: string, suggestion?: string): void {
  if (warningSink) {
    warningSink.push({
      file: currentFile, path, message, isProject: currentIsProject,
      ...(suggestion !== undefined && { suggestion }),
    });
  }
  warn(`[warden] Warning: ${message}\n`);
}

// Report each key of `obj` not in `known`. pathPrefix '' -> path is the bare key;
// non-empty -> `${pathPrefix}.${key}`.
function scanKeys(
  obj: Record<string, unknown>,
  known: ReadonlySet<string>,
  pathPrefix: string,
): void {
  for (const key of Object.keys(obj)) {
    if (known.has(key)) continue;
    const path = pathPrefix ? `${pathPrefix}.${key}` : key;
    report(path, `unknown key "${key}"`, nearestKey(key, known));
  }
}

const USER_CONFIG_PATHS = [
  join(homedir(), '.claude', 'warden.yaml'),
  join(homedir(), '.claude', 'warden.json'),
];

const PROJECT_CONFIG_NAMES = [
  '.claude/warden.yaml',
  '.claude/warden.json',
];

// Project config candidates, nearest first: every directory from cwd up to
// the repository root (findProjectRoot: the nearest directory holding a `.git`
// dir or file). Without a repository root only cwd is searched. Paths are
// compared after symlink resolution. The home directory and its ancestors are
// never candidates (home's .claude/warden.* is the user config), so the walk
// stops at home and a cwd at or above home searches nothing.
function projectConfigPaths(cwd: string): string[] {
  const home = realpathLenient(homedir());
  const start = realpathLenient(cwd);
  const root = findProjectRoot(start) ?? start;
  const atOrAboveHome = (d: string) => d === home || home.startsWith(d.endsWith(sep) ? d : d + sep);
  const dirs: string[] = [];
  for (let dir = start; !atOrAboveHome(dir); dir = dirname(dir)) {
    dirs.push(dir);
    if (dir === root) break;
  }
  return dirs.flatMap(d => PROJECT_CONFIG_NAMES.map(n => join(d, n)));
}

const PROJECT_ALLOW_DROPPED_MESSAGE = 'project config cannot allow; entry ignored (use ~/.claude/warden.yaml or trustedProjects)';

/** The shared allow-filter for a project-sourced ConfigLayer. Drops
 *  `alwaysAllow` entirely (no exception — matches the decision's "ignore it
 *  entirely" ruling). For `rules`: keeps every rule, but keeps its `default`
 *  only when it is explicitly `'deny'` or `'ask'` (omitted otherwise), keeps
 *  only explicitly deny/ask `argPatterns[]` entries, and clears `override`,
 *  so `collectMergedRule` keeps walking lower layers.
 *  Applied to: the workspace layer at `config.layers` construction, and the
 *  project branch of `trustedContextOverrides`. Callers stamp `fromProject`
 *  on the result. NEVER applied to the user layer, the default layer, or an
 *  escape-hatch layer — those pass `extractLayer`'s output straight through. */
function filterProjectLayer(layer: ConfigLayer, pathPrefix = ''): ConfigLayer {
  const rules: CommandRule[] = [];
  layer.alwaysAllow.forEach((_, i) => {
    report(`${pathPrefix}alwaysAllow[${i}]`, PROJECT_ALLOW_DROPPED_MESSAGE);
  });
  for (let i = 0; i < layer.rules.length; i++) {
    const rule = layer.rules[i];
    rule.argPatterns?.forEach((p, j) => {
      if (p.decision === 'allow') {
        report(`${pathPrefix}rules[${i}].argPatterns[${j}]`, PROJECT_ALLOW_DROPPED_MESSAGE);
      }
    });
    const argPatterns = rule.argPatterns?.filter(p => p.decision === 'deny' || p.decision === 'ask');
    const keepDefault = rule.default === 'deny' || rule.default === 'ask';
    if (rule.default === 'allow') {
      report(`${pathPrefix}rules[${i}].default`, PROJECT_ALLOW_DROPPED_MESSAGE);
    }
    rules.push({
      command: rule.command,
      ...(keepDefault ? { default: rule.default } : {}),
      argPatterns,
      override: false,
    });
  }
  return { alwaysAllow: [], alwaysDeny: layer.alwaysDeny, rules };
}

/** Project-layer filter for targetPolicies: drop `decision: allow` entries,
 *  clear `allowAll` and `commands` (warning on `commands`) on every surviving
 *  entry, and stamp `fromProject`. */
function filterProjectTargetPolicies(policies: TargetPolicy[]): TargetPolicy[] {
  policies.forEach((p, i) => {
    if (p.decision === 'allow') {
      report(`targetPolicies[${i}]`, PROJECT_ALLOW_DROPPED_MESSAGE);
    }
  });
  return policies
    .map((policy, i) => ({ policy, i }))
    .filter(({ policy }) => policy.decision !== 'allow')
    .map(({ policy, i }) => {
      const { allowAll, commands, ...rest } = policy;
      if (commands !== undefined) {
        report('targetPolicies', `targetPolicies[${i}]'s "commands" field is ignored in project config (narrows scope; use the default command set instead)`);
      }
      return { ...rest, fromProject: true } as TargetPolicy;
    });
}

// A project config candidate is excluded when its *resolved* path is one of
// the user's own config files - a symlinked `.claude` directory inside the
// project tree can point there even though projectConfigPaths already
// resolved `cwd` and stopped the directory walk at the (unresolved) home
// ancestor. A real repository nested below home keeps its own project
// config; only a resolved match on the user config files themselves excludes.
function resolvesToUserConfig(configPath: string, resolvedUserConfigPaths: string[]): boolean {
  const resolved = realpathLenient(configPath);
  return resolvedUserConfigPaths.includes(resolved);
}

function findConfigFile(
  paths: string[],
  isProject: boolean,
): { found: { path: string; raw: Record<string, unknown>; layer: ConfigLayer } | null; failed: boolean } {
  let failed = false;
  const resolvedUserConfigPaths = isProject ? USER_CONFIG_PATHS.map(p => realpathLenient(p)) : [];
  // For project candidates, a malformed file at the nearest directory must
  // not fall through to a farther ancestor's config ("nearest wins, other
  // not merged"): once a directory's own candidate(s) have been exhausted
  // with a failure and no success, stop the walk there.
  let failedDir: string | null = null;
  for (const configPath of paths) {
    if (isProject && resolvesToUserConfig(configPath, resolvedUserConfigPaths)) continue;
    if (isProject && failedDir !== null && dirname(configPath) !== failedDir) break;
    currentFile = configPath;
    currentIsProject = isProject;
    const raw = tryLoadFile(configPath);
    if (raw === 'failed') {
      failed = true;
      if (isProject) failedDir = dirname(configPath);
    } else if (raw) {
      return { found: { path: configPath, raw, layer: extractLayer(raw) }, failed };
    }
  }
  return { found: null, failed };
}

export function loadConfig(cwd?: string): WardenConfig {
  const warnings: ConfigWarning[] = [];
  warningSink = warnings;
  try {
    const config = structuredClone(DEFAULT_CONFIG);
    const defaultLayer = config.layers[0];

    const { found: userResult, failed: userConfigFailed } = findConfigFile(USER_CONFIG_PATHS, false);
    if (userConfigFailed) config.userConfigFailed = true;
    const projectPaths = cwd ? projectConfigPaths(cwd) : [];
    const { found: workspaceResult } = findConfigFile(projectPaths, true);

    // Reset provenance to the user file before resolving the hatch: the
    // `findConfigFile(projectPaths, true)` call just above left module state
    // at the LAST project candidate path tried (found or not) with
    // `currentIsProject = true`. Without this reset, any warning
    // `resolveTrustedProjectOverride` reports (invalid path, non-hatchable
    // field) would be mistagged `isProject: true` and attributed to the
    // workspace file — `buildConfigHealthNote` would then wrongly drop a
    // user-authored hatch problem from the SessionStart detail text.
    currentFile = userResult ? userResult.path : currentFile;
    currentIsProject = false;
    const hatch = userResult
      ? resolveTrustedProjectOverride(userResult.raw.trustedProjects, cwd)
      : null;

    // filterProjectLayer reports warnings against the module's current
    // provenance, so stamp the workspace file before it runs.
    if (workspaceResult) {
      currentFile = workspaceResult.path;
      currentIsProject = true;
    }
    config.layers = [
      ...(hatch ? [hatch.layer] : []),
      ...(workspaceResult ? [{ ...filterProjectLayer(workspaceResult.layer), fromProject: true }] : []),
      ...(userResult ? [userResult.layer] : []),
      defaultLayer,
    ];

    if (userResult) {
      currentFile = userResult.path;
      currentIsProject = false;
      scanKeys(userResult.raw, KNOWN_TOP_LEVEL_KEYS, '');
      mergeNonLayerFields(config, userResult.raw, false);
    }
    if (workspaceResult) {
      currentFile = workspaceResult.path;
      currentIsProject = true;
      scanKeys(workspaceResult.raw, KNOWN_TOP_LEVEL_KEYS, '');
      mergeNonLayerFields(config, workspaceResult.raw, true);
    }

    if (hatch) applyTrustedProjectOverride(config, hatch);

    config.warnings = warnings;
    return config;
  } finally {
    warningSink = null;
  }
}

// Returns null for a missing or whitespace-only file, 'failed' when the file
// parses to something other than a plain object (including an explicit
// top-level null document).
function tryLoadFile(filePath: string): Record<string, unknown> | 'failed' | null {
  if (!existsSync(filePath)) return null;

  try {
    const raw = readFileSync(filePath, 'utf-8');
    // A blank (or whitespace-only) file is the same as no file. `yaml.parse`
    // returns `null` for it, which is indistinguishable from an explicit
    // top-level `null`/`~` document - so the emptiness check has to run on
    // the raw text, not on the parsed value, before that ambiguity is lost.
    if (raw.trim() === '') return null;
    const parsed = filePath.endsWith('.yaml') || filePath.endsWith('.yml')
      ? parseYaml(raw)
      : JSON.parse(raw);

    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    // An explicit top-level null/scalar/list document is not "missing": the
    // user wrote something and it resolved to no usable mapping. Silently
    // treating it as missing would return the defaults without the user's
    // intended rules and without ever setting userConfigFailed.
    report(filePath, `failed to parse config ${filePath}: top level is not a mapping`);
  } catch (err) {
    report(filePath, `failed to parse config ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return 'failed';
}

// Validates and filters a rule's argPatterns, dropping (with one warning each,
// naming the pattern's ORIGINAL index in the source array) null entries, scalar
// entries, and object entries with no usable "match". A surviving object entry
// gets the same validation extractLayer always ran: scanKeys against
// KNOWN_ARG_PATTERN_KEYS, decision coercion to "ask" when missing/invalid, and
// the nested match/argCount key scan.
function filterArgPatterns(patterns: unknown[], rulePath: string, command: unknown): unknown[] {
  const kept: unknown[] = [];
  for (let originalIndex = 0; originalIndex < patterns.length; originalIndex++) {
    const pattern = patterns[originalIndex];
    const patPath = `${rulePath}.argPatterns[${originalIndex}]`;
    if (!pattern || typeof pattern !== 'object') {
      report(patPath, `argPattern for "${command}" is not an object, dropping the pattern`);
      continue;
    }
    const pat = pattern as Record<string, unknown>;
    scanKeys(pat, KNOWN_ARG_PATTERN_KEYS, patPath);
    if (pat.match === undefined || typeof pat.match !== 'object' || pat.match === null || Array.isArray(pat.match)) {
      report(`${patPath}.match`, `argPattern for "${command}" has no "match", dropping the pattern`);
      continue;
    }
    // A missing decision would evaluate as undefined, which reads as allow.
    if (!isValidDecision(pat.decision as string)) {
      report(`${patPath}.decision`, `missing or invalid pattern decision "${pat.decision}" for "${command}", using "ask"`);
      pat.decision = 'ask';
    }
    const matchObj = pat.match as Record<string, unknown>;
    scanKeys(matchObj, KNOWN_MATCH_CONDITION_KEYS, `${patPath}.match`);
    if (matchObj.argCount && typeof matchObj.argCount === 'object') {
      scanKeys(matchObj.argCount as Record<string, unknown>, KNOWN_ARG_COUNT_KEYS, `${patPath}.match.argCount`);
    }
    kept.push(pattern);
  }
  return kept;
}

function extractLayer(
  raw: Record<string, unknown>,
  pathPrefix?: string,
): ConfigLayer {
  const rules = Array.isArray(raw.rules) ? raw.rules : [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule && typeof rule === 'object') {
      const rulePath = pathPrefix ? `${pathPrefix}.rules[${i}]` : `rules[${i}]`;
      scanKeys(rule as Record<string, unknown>, KNOWN_COMMAND_RULE_KEYS, rulePath);
      if (rule.default && !isValidDecision(rule.default)) {
        report(`${rulePath}.default`, `invalid rule default "${rule.default}" for "${rule.command}", using "ask"`);
        rule.default = 'ask';
      }
      if (Array.isArray(rule.argPatterns)) {
        rule.argPatterns = filterArgPatterns(rule.argPatterns, rulePath, rule.command);
      }
    }
  }
  if (pathPrefix) {
    scanKeys(raw, KNOWN_LAYER_KEYS, pathPrefix);
  }
  return {
    alwaysAllow: Array.isArray(raw.alwaysAllow) ? raw.alwaysAllow : [],
    alwaysDeny: Array.isArray(raw.alwaysDeny) ? raw.alwaysDeny : [],
    rules,
  };
}

export function parseTrustedList(
  raw: unknown[],
  pathPrefix: string = '',
): TrustedTarget[] {
  return raw.map((entry, i) => {
    if (typeof entry === 'string') return { name: entry };
    if (entry && typeof entry === 'object' && 'name' in entry) {
      const obj = entry as Record<string, unknown>;
      const entryPath = pathPrefix ? `${pathPrefix}[${i}]` : `[${i}]`;
      scanKeys(obj, KNOWN_TRUSTED_TARGET_KEYS, entryPath);
      const target: TrustedTarget = { name: String(obj.name) };
      if (obj.allowAll === true) target.allowAll = true;
      if (obj.overrides && typeof obj.overrides === 'object') {
        target.overrides = extractLayer(obj.overrides as Record<string, unknown>, `${entryPath}.overrides`);
      }
      return target;
    }
    return null;
  }).filter((t): t is TrustedTarget => t !== null);
}

const VALID_REMOTE_CONTEXTS = new Set<RemoteContext>(['ssh', 'docker', 'kubectl', 'sprite', 'fly']);

function parseTrustedRemotes(
  raw: unknown[],
  pathPrefix: string = 'trustedRemotes',
): TrustedRemote[] {
  const results: TrustedRemote[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const entryPath = `${pathPrefix}[${i}]`;
    scanKeys(obj, KNOWN_TRUSTED_REMOTE_KEYS, entryPath);
    const context = String(obj.context || '');
    if (!VALID_REMOTE_CONTEXTS.has(context as RemoteContext)) {
      report(`${entryPath}.context`, `unknown remote context "${context}", skipping`);
      continue;
    }
    const name = String(obj.name || '');
    if (!name) continue;
    const remote: TrustedRemote = { name, context: context as RemoteContext };
    if (obj.allowAll === true) remote.allowAll = true;
    if (obj.overrides && typeof obj.overrides === 'object') {
      remote.overrides = extractLayer(obj.overrides as Record<string, unknown>, `${entryPath}.overrides`);
    }
    results.push(remote);
  }
  return results;
}

function buildTargetPolicy(
  obj: Record<string, unknown>,
  typeKey: 'path' | 'database' | 'endpoint',
  entryPath: string,
): TargetPolicy | null {
  const base = {
    decision: obj.decision as 'allow' | 'deny' | 'ask',
    ...(typeof obj.reason === 'string' && { reason: obj.reason }),
    ...(Array.isArray(obj.commands) && { commands: obj.commands as string[] }),
    ...(obj.allowAll === true && { allowAll: true }),
  };
  if (typeKey === 'path') {
    if (typeof obj.path !== 'string') {
      report(entryPath, `path targetPolicy missing "path" field, skipping`);
      return null;
    }
    return { ...base, type: 'path', path: obj.path, recursive: typeof obj.recursive === 'boolean' ? obj.recursive : true } as PathPolicy;
  }
  if (typeKey === 'database') {
    if (typeof obj.host !== 'string') {
      report(entryPath, `database targetPolicy missing "host" field, skipping`);
      return null;
    }
    return { ...base, type: 'database', host: obj.host, ...(typeof obj.port === 'number' && { port: obj.port }), ...(typeof obj.database === 'string' && { database: obj.database }) } as DatabasePolicy;
  }
  // endpoint
  if (typeof obj.pattern !== 'string') {
    report(entryPath, `endpoint targetPolicy missing "pattern" field, skipping`);
    return null;
  }
  return { ...base, type: 'endpoint', pattern: obj.pattern } as EndpointPolicy;
}

export function parseTargetPolicies(
  raw: unknown[],
  pathPrefix: string = 'targetPolicies',
): TargetPolicy[] {
  const results: TargetPolicy[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object' || !('type' in entry)) {
      report(`targetPolicies[${i}]`, `targetPolicies entry missing "type" field, skipping`);
      continue;
    }
    const obj = entry as Record<string, unknown>;
    const entryPath = `${pathPrefix}[${i}]`;
    const policyType = String(obj.type);
    if (!['path', 'database', 'endpoint'].includes(policyType)) {
      report(entryPath, `unknown targetPolicy type "${policyType}", skipping`);
      continue;
    }
    const typeKey = policyType as 'path' | 'database' | 'endpoint';
    const typeTable = typeKey === 'path' ? KNOWN_PATH_POLICY_KEYS
      : typeKey === 'database' ? KNOWN_DATABASE_POLICY_KEYS
      : KNOWN_ENDPOINT_POLICY_KEYS;
    scanKeys(obj, typeTable, entryPath);
    if (typeof obj.decision !== 'string' || !isValidDecision(obj.decision)) {
      report(entryPath, `targetPolicies entry missing or invalid "decision", skipping`);
      continue;
    }
    const policy = buildTargetPolicy(obj, typeKey, entryPath);
    if (policy) results.push(policy);
  }
  return results;
}

const PROJECT_NON_HATCHABLE_KEYS = [
  'sessionGuidance', 'tempScriptDir', 'audit', 'auditPath', 'auditAllowDecisions',
] as const;

interface ResolvedHatch {
  layer: ConfigLayer;
  trustedRemotes: TrustedRemote[];
  targetPolicies: TargetPolicy[];
  trustedContextOverrides?: ConfigLayer;
  defaultDecision?: Decision;
  askOnSubshell?: boolean;
  notifyOnAsk?: boolean;
  notifyOnDeny?: boolean;
}

function resolveTrustedProjectOverride(raw: unknown, cwd?: string): ResolvedHatch | null {
  if (!Array.isArray(raw) || !cwd) return null;
  const sessionReal = realpathLenient(cwd);

  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const entryPath = `trustedProjects[${i}]`;

    const badFields = PROJECT_NON_HATCHABLE_KEYS.filter(k => k in obj);
    if (badFields.length > 0) {
      report(entryPath, `${entryPath} lists non-hatchable field(s) ${badFields.join(', ')}; entry ignored`);
      continue;
    }
    scanKeys(obj, KNOWN_TRUSTED_PROJECT_ENTRY_KEYS, entryPath);

    if (typeof obj.path !== 'string' || !obj.path.startsWith('/')) {
      report(`${entryPath}.path`, `${entryPath}.path must be an absolute path, skipping entry`);
      continue;
    }
    if (realpathLenient(obj.path) !== sessionReal) continue;

    const layer: ConfigLayer = {
      alwaysAllow: Array.isArray(obj.alwaysAllow) ? obj.alwaysAllow as string[] : [],
      alwaysDeny: [],
      rules: Array.isArray(obj.rules)
        ? extractLayer({ rules: obj.rules }, `${entryPath}.rules`).rules
        : [],
    };
    const trustedRemotes = Array.isArray(obj.trustedRemotes)
      ? parseTrustedRemotes(obj.trustedRemotes, `${entryPath}.trustedRemotes`)
      : [];
    const targetPolicies = Array.isArray(obj.targetPolicies)
      ? parseTargetPolicies(obj.targetPolicies, `${entryPath}.targetPolicies`)
      : [];
    const trustedContextOverrides = obj.trustedContextOverrides && typeof obj.trustedContextOverrides === 'object'
      ? extractLayer(obj.trustedContextOverrides as Record<string, unknown>, `${entryPath}.trustedContextOverrides`)
      : undefined;

    return {
      layer, trustedRemotes, targetPolicies, trustedContextOverrides,
      ...(typeof obj.defaultDecision === 'string' && isValidDecision(obj.defaultDecision) && { defaultDecision: obj.defaultDecision }),
      ...(typeof obj.askOnSubshell === 'boolean' && { askOnSubshell: obj.askOnSubshell }),
      ...(typeof obj.notifyOnAsk === 'boolean' && { notifyOnAsk: obj.notifyOnAsk }),
      ...(typeof obj.notifyOnDeny === 'boolean' && { notifyOnDeny: obj.notifyOnDeny }),
    };
  }
  return null;
}

function applyTrustedProjectOverride(config: WardenConfig, hatch: ResolvedHatch): void {
  if (hatch.defaultDecision) config.defaultDecision = hatch.defaultDecision;
  config.trustedRemotes = [...config.trustedRemotes, ...hatch.trustedRemotes];
  config.targetPolicies = [...config.targetPolicies, ...hatch.targetPolicies];
  if (hatch.trustedContextOverrides) {
    config.trustedContextOverrides = config.trustedContextOverrides
      ? {
        alwaysAllow: [...hatch.trustedContextOverrides.alwaysAllow, ...config.trustedContextOverrides.alwaysAllow],
        alwaysDeny: [...hatch.trustedContextOverrides.alwaysDeny, ...config.trustedContextOverrides.alwaysDeny],
        rules: [...hatch.trustedContextOverrides.rules, ...config.trustedContextOverrides.rules],
      }
      : hatch.trustedContextOverrides;
  }
  if (hatch.askOnSubshell !== undefined) config.askOnSubshell = hatch.askOnSubshell;
  if (hatch.notifyOnAsk !== undefined) config.notifyOnAsk = hatch.notifyOnAsk;
  if (hatch.notifyOnDeny !== undefined) config.notifyOnDeny = hatch.notifyOnDeny;
}

const LEGACY_REMOTE_MAP: Record<string, RemoteContext> = {
  trustedSSHHosts: 'ssh',
  trustedDockerContainers: 'docker',
  trustedKubectlContexts: 'kubectl',
  trustedSprites: 'sprite',
  trustedFlyApps: 'fly',
};


// trustedRemotes — unified key + legacy keys, both gated under isProject
// (still parsed, so unknown-key/context scanning and deprecation warnings
// still fire, but never appended to config.trustedRemotes for a project file).
function mergeTrustedRemotesFields(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  if (Array.isArray(raw.trustedRemotes)) {
    if (isProject) {
      parseTrustedRemotes(raw.trustedRemotes);
      raw.trustedRemotes.forEach((_, i) => {
        report(`trustedRemotes[${i}]`, PROJECT_ALLOW_DROPPED_MESSAGE);
      });
    } else {
      config.trustedRemotes = [...config.trustedRemotes, ...parseTrustedRemotes(raw.trustedRemotes)];
    }
  }
  for (const [key, context] of Object.entries(LEGACY_REMOTE_MAP)) {
    if (Array.isArray(raw[key])) {
      report(key, `${key} is deprecated, use trustedRemotes with context: "${context}" instead`);
      const targets = parseTrustedList(raw[key] as unknown[], key);
      if (!isProject) {
        config.trustedRemotes = [...config.trustedRemotes, ...targets.map(t => ({ ...t, context }))];
      }
    }
  }
}

// targetPolicies — filtered under isProject (drops decision: allow entries,
// clears allowAll on survivors).
function mergeTargetPoliciesField(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  if (Array.isArray(raw.targetPolicies)) {
    const parsed = parseTargetPolicies(raw.targetPolicies, 'targetPolicies');
    config.targetPolicies = [...config.targetPolicies, ...(isProject ? filterProjectTargetPolicies(parsed) : parsed)];
  }
}

// Scalar fields gated under isProject: a project config may only narrow
// (deny-leaning defaultDecision is user-scope only; projectCliDefault: allow
// is user-scope only; the three booleans may only flip to `true` from a
// project file, never override a user `false` back to the default).
function mergeGatedScalarFields(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  if (!isProject && typeof raw.defaultDecision === 'string') {
    if (isValidDecision(raw.defaultDecision)) {
      config.defaultDecision = raw.defaultDecision;
    } else {
      report('defaultDecision', `invalid defaultDecision "${raw.defaultDecision}", ignoring`);
    }
  }
  if (raw.projectCliDefault === 'ask' || raw.projectCliDefault === 'allow') {
    // 'allow' widens classification to auto-allow; a cloned repo's own project
    // config must not be able to switch that on for its own vendored binaries
    // (gated by PRD 00027's still-open trust ruling) - user-scope only.
    if (raw.projectCliDefault === 'allow' && isProject) {
      report('projectCliDefault', 'projectCliDefault: allow is user-scope only; ignored in project config');
    } else {
      config.projectCliDefault = raw.projectCliDefault;
    }
  } else if (raw.projectCliDefault !== undefined) {
    report('projectCliDefault', `invalid projectCliDefault ${JSON.stringify(raw.projectCliDefault)} (expected "ask" or "allow"), ignoring`);
  }
  if (typeof raw.askOnSubshell === 'boolean' && (!isProject || raw.askOnSubshell === true)) {
    config.askOnSubshell = raw.askOnSubshell;
  }
  if (typeof raw.notifyOnAsk === 'boolean' && (!isProject || raw.notifyOnAsk === true)) {
    config.notifyOnAsk = raw.notifyOnAsk;
  }
  if (typeof raw.notifyOnDeny === 'boolean' && (!isProject || raw.notifyOnDeny === true)) {
    config.notifyOnDeny = raw.notifyOnDeny;
  }
}

// User-scope-only fields: entirely ignored (silently) from a project file.
function mergeUserOnlyFields(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  if (isProject) return;
  if (typeof raw.sessionGuidance === 'string' || raw.sessionGuidance === false) {
    config.sessionGuidance = raw.sessionGuidance;
  } else if (raw.sessionGuidance !== undefined) {
    report('sessionGuidance', `invalid sessionGuidance (expected string or false), ignoring`);
  }
  if (typeof raw.tempScriptDir === 'string' && raw.tempScriptDir.length > 0) {
    config.tempScriptDir = raw.tempScriptDir;
  } else if (raw.tempScriptDir !== undefined) {
    report('tempScriptDir', `invalid tempScriptDir (expected non-empty string), ignoring`);
  }
  if (typeof raw.audit === 'boolean') {
    config.audit = raw.audit;
  }
  if (typeof raw.auditPath === 'string') {
    config.auditPath = expandHomeToken(raw.auditPath);
  }
  if (typeof raw.auditAllowDecisions === 'boolean') {
    config.auditAllowDecisions = raw.auditAllowDecisions;
  }
}

// Merge same-command trustedContextOverrides rules the way collectMergedRule
// merges layers: keep both rules' argPatterns and the most restrictive
// `default` (deny > ask > allow > none) with its provenance, so neither the
// user nor the project rule is dropped whole for the same command.
function mergeOverrideRules(incoming: CommandRule[], existing: CommandRule[]): CommandRule[] {
  const byCommand = new Map<string, CommandRule>();
  for (const rule of [...incoming, ...existing]) {
    const current = byCommand.get(rule.command);
    if (!current) {
      byCommand.set(rule.command, rule);
      continue;
    }
    // -1 (not 0) for "no default": DECISION_RANK's lowest real rank is
    // allow:0, so 0 would collide with an explicit `default: allow` and lose
    // it to a rule that defines no default at all.
    const currentScore = current.default ? DECISION_RANK[current.default] : -1;
    const ruleScore = rule.default ? DECISION_RANK[rule.default] : -1;
    byCommand.set(rule.command, {
      ...current,
      argPatterns: [...(current.argPatterns ?? []), ...(rule.argPatterns ?? [])],
      ...(ruleScore > currentScore && { default: rule.default, defaultFromProject: rule.defaultFromProject }),
      override: !!(current.override || rule.override),
    });
  }
  return [...byCommand.values()];
}

// Stamp provenance on each project override rule itself, since the merged
// override layer cannot carry one layer-wide fromProject flag.
function tagProjectRules(rules: CommandRule[]): CommandRule[] {
  return rules.map(rule => ({
    ...rule,
    argPatterns: rule.argPatterns?.map(p => ({ ...p, fromProject: true })),
    ...(rule.default !== undefined && { defaultFromProject: true }),
  }));
}

// privatePaths (user-scope only, warned when seen in a project file),
// trustedContextOverrides (filtered through filterProjectLayer under
// isProject, merged with existing overrides), and the trustedProjects
// project-scope warning (the hatch itself is resolved and applied
// separately in loadConfig, which needs `cwd`).
function mergePrivateAndOverrideFields(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  if ('trustedProjects' in raw && isProject) {
    report('trustedProjects', 'trustedProjects is user-scope only; ignored in project config');
  }
  if ('privatePaths' in raw) {
    if (isProject) {
      report('privatePaths', 'privatePaths is user-scope only; ignored in project config');
    } else {
      const { config: privatePaths, warnings } = parsePrivatePaths(raw.privatePaths, process.env);
      config.privatePaths = privatePaths;
      for (const w of warnings) report('privatePaths', w);
    }
  }
  if (raw.trustedContextOverrides && typeof raw.trustedContextOverrides === 'object') {
    const overrides = raw.trustedContextOverrides as Record<string, unknown>;
    const extracted = extractLayer(overrides, 'trustedContextOverrides');
    const filtered = isProject ? filterProjectLayer(extracted, 'trustedContextOverrides.') : extracted;
    const layer = isProject ? { ...filtered, rules: tagProjectRules(filtered.rules), fromProject: true } : extracted;
    // Merge with existing overrides (later config wins by prepending), but
    // keep the most restrictive `default` per command: a project-sourced
    // `default: ask` must not shadow a user-sourced `default: deny` for the
    // same command (see mergeOverrideRules).
    if (config.trustedContextOverrides) {
      config.trustedContextOverrides = {
        alwaysAllow: [...layer.alwaysAllow, ...config.trustedContextOverrides.alwaysAllow],
        alwaysDeny: [...layer.alwaysDeny, ...config.trustedContextOverrides.alwaysDeny],
        rules: mergeOverrideRules(layer.rules, config.trustedContextOverrides.rules),
      };
    } else {
      config.trustedContextOverrides = layer;
    }
  }
}

function mergeNonLayerFields(config: WardenConfig, raw: Record<string, unknown>, isProject: boolean): void {
  mergeTrustedRemotesFields(config, raw, isProject);
  mergeTargetPoliciesField(config, raw, isProject);
  mergeGatedScalarFields(config, raw, isProject);
  mergeUserOnlyFields(config, raw, isProject);
  mergePrivateAndOverrideFields(config, raw, isProject);
}
