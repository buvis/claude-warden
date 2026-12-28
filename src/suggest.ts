import { parse as parseYaml } from 'yaml';
import type { CommandEvalDetail } from './types';
import type { AskGroup } from './audit-analyze';
import { makeCommand } from './args';
import { mayRunProbe } from './probe';
import { hasSignalTarget } from './process-signals';
import { DEFAULT_CONFIG } from './defaults';
// evaluator.ts imports this file too: use these inside functions only.
import { commandMatchesName, evaluate } from './evaluator';
import { parseCommand } from './parser';

// A user rule only replaces a built-in rule for the same command when it sets
// override: true; without it the built-in argPatterns still apply.
const BUILT_IN_RULE_COMMANDS = new Set(DEFAULT_CONFIG.layers.flatMap(l => l.rules.map(r => r.command)));

function allowRuleLines(command: string): string[] {
  if (BUILT_IN_RULE_COMMANDS.has(command)) {
    return [
      '  # override: true also drops the built-in argument checks for this command.',
      `  - command: "${command}"`,
      '    default: allow',
      '    override: true',
    ];
  }
  return [`  - command: "${command}"`, '    default: allow'];
}

// The matched entry is in the user's own ~/.claude/warden.yaml: a deny from
// that layer wins over any allow, so no alwaysAllow snippet can lift it. The
// user has to remove their own entry instead.
function blockedByOwnPolicyMessage(cmd: string): string {
  return `"${cmd}" is blocked by your own alwaysDeny in ~/.claude/warden.yaml. Remove that entry to allow it.`;
}

// One line per command that a rule of the project's .claude/warden.yaml stops,
// keyed by command. A trustedProjects alwaysAllow is offered only when every
// such rule is one of the command's own.
function projectRuleLines(details: CommandEvalDetail[]): Map<string, string> {
  const ownRulesOnly = new Map<string, boolean>();
  for (const d of details) {
    if (d.decision === 'allow' || !(d.fromProjectConfig === true || d.matchedLayer === 'project')) continue;
    const ownRule = ['alwaysDeny', `${d.command}:default`, `${d.command}:argPattern`].includes(d.matchedRule ?? '');
    ownRulesOnly.set(d.command, ownRule && (ownRulesOnly.get(d.command) ?? true));
  }
  return new Map(
    [...ownRulesOnly].map(([cmd, ownRule]) => {
      const trust = ownRule ? `, or add ${cmd} to alwaysAllow of a trustedProjects entry in ~/.claude/warden.yaml` : '';
      return [cmd, `A rule in .claude/warden.yaml of this project stops "${cmd}". Change it there${trust}.`];
    }),
  );
}

export interface AllowAdvice {
  // "blocked by your own alwaysDeny/project policy" lines - no yaml to paste.
  messages: string[];
  // The pasteable alwaysAllow:/rules: snippet, or '' when nothing is pasteable.
  yaml: string;
  // Commands that actually got a yaml entry (alwaysAllow or rules), for a
  // preamble that never lists a command blocked by its own policy.
  yamlCommands: string[];
}

export function generateAllowAdvice(details: CommandEvalDetail[]): AllowAdvice {
  const lines: string[] = [];
  const alwaysAllowCmds: string[] = [];
  const ruleCmds: string[] = [];
  const projectLines = projectRuleLines(details);
  const blockedMessages: string[] = [];

  for (const d of details) {
    if (d.decision === 'allow') continue;

    const projectLine = projectLines.get(d.command);
    if (projectLine !== undefined) {
      if (!blockedMessages.includes(projectLine)) blockedMessages.push(projectLine);
      continue;
    }

    if (d.matchedRule === 'alwaysDeny') {
      if (d.matchedLayer === 'user') {
        const msg = blockedByOwnPolicyMessage(d.command);
        if (!blockedMessages.includes(msg)) blockedMessages.push(msg);
        continue;
      }
      if (!alwaysAllowCmds.includes(d.command)) {
        alwaysAllowCmds.push(d.command);
      }
    } else if (d.matchedRule === 'default') {
      if (!alwaysAllowCmds.includes(d.command)) {
        alwaysAllowCmds.push(d.command);
      }
    } else if (d.matchedRule?.endsWith(':default') || d.matchedRule?.endsWith(':argPattern')) {
      if (!ruleCmds.includes(d.command)) {
        ruleCmds.push(d.command);
      }
    }
  }

  if (alwaysAllowCmds.length > 0) {
    lines.push('alwaysAllow:');
    for (const cmd of alwaysAllowCmds) {
      lines.push(`  - "${cmd}"`);
    }
  }

  if (ruleCmds.length > 0) {
    lines.push('rules:');
    for (const cmd of ruleCmds) {
      lines.push(...allowRuleLines(cmd));
    }
  }

  return { messages: blockedMessages, yaml: lines.join('\n'), yamlCommands: [...alwaysAllowCmds, ...ruleCmds] };
}

export function generateAllowSnippet(details: CommandEvalDetail[]): string {
  const { messages, yaml } = generateAllowAdvice(details);
  return [...messages, ...(yaml ? [yaml] : [])].join('\n');
}

export function generateFullAllowSnippet(command: string): string {
  return ['rules:', ...allowRuleLines(command)].join('\n');
}

export function generateSubcommandSnippet(command: string, subcommand: string): string {
  const lines = [
    'rules:',
    `  - command: "${command}"`,
    // A user default is capped against a matching built-in argPattern of the
    // same command, so a built-in-ruled command must not get one here - it
    // would cap every other built-in allow pattern of that command down to ask.
    ...(BUILT_IN_RULE_COMMANDS.has(command) ? [] : ['    default: ask']),
    '    argPatterns:',
    '      - match:',
    `          argsMatch: ['^${escapeRegex(subcommand)}( |$)']`,
    '        decision: allow',
    `        description: Allow ${command} ${subcommand}`,
  ];
  return lines.join('\n');
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function generateMultiSubcommandSnippet(command: string, subs: string[]): string {
  const lines = [
    'rules:',
    `  - command: "${command}"`,
    ...(BUILT_IN_RULE_COMMANDS.has(command) ? [] : ['    default: ask']),
    '    argPatterns:',
  ];
  for (const sub of subs) {
    lines.push('      - match:');
    lines.push(`          argsMatch: ['^${escapeRegex(sub)}( |$)']`);
    lines.push('        decision: allow');
    lines.push(`        description: Allow ${command} ${sub}`);
  }
  return lines.join('\n');
}

// The yaml that allows a command, or one subcommand of it. Null when a built-in
// rule still stops the subcommand with the snippet in place.
export function buildCommandSnippet(command: string, subcommand?: string): string | null {
  if (subcommand === undefined) {
    const cmd = makeCommand(command, []);
    return DEFAULT_CONFIG.layers[0].alwaysDeny.some(p => commandMatchesName(cmd, p))
      ? `alwaysAllow:\n  - "${command}"`
      : generateFullAllowSnippet(command);
  }
  const snippet = generateSubcommandSnippet(command, subcommand);
  const { rules } = parseYaml(snippet);
  const config = {
    ...DEFAULT_CONFIG,
    layers: [{ alwaysAllow: [], alwaysDeny: [], rules }, ...DEFAULT_CONFIG.layers],
  };
  return evaluate(parseCommand(`${command} ${subcommand}`), config).decision === 'allow' ? snippet : null;
}

export interface FormattedMessage {
  reason: string;
  systemMessage?: string;
}

export function displayReason(d: CommandEvalDetail): string {
  if (d.displayReason !== undefined) return d.displayReason;
  return d.fromProjectConfig ? `project rule for ${d.command}` : d.reason;
}

export function formatSystemMessage(
  decision: 'deny' | 'ask',
  rawCommand: string,
  details: CommandEvalDetail[],
  fallbackReason?: string,
): FormattedMessage {
  const relevant = details.filter(d => d.decision !== 'allow');

  if (decision === 'ask') {
    // Compact 1-line reason - use resolved name if available
    const seenReasons = new Set<string>();
    const parts: string[] = [];
    for (const d of relevant) {
      const key = JSON.stringify([d.command, displayReason(d)]);
      if (seenReasons.has(key)) continue;
      seenReasons.add(key);
      const displayName = d.resolvedFrom ? `${d.command} (via ${d.resolvedFrom})` : d.command;
      parts.push(`${displayName}: ${displayReason(d)}`);
    }
    const projectLines = projectRuleLines(relevant);
    const cmds = [...new Set(relevant.map(d => d.command))].filter(c => !projectLines.has(c));
    const onlyProject = cmds.length === 0 && projectLines.size > 0;
    const allowHint = cmds.length === 1 ? `/warden:allow ${cmds[0]}` : '/warden:allow';
    const body = parts.length > 0 ? parts.join('; ') : (fallbackReason || '');
    if (relevant.some(d => hasSignalTarget(d))) {
      return {
        reason: `[warden] ${body}`,
        systemMessage: `${body}\nWarden cannot verify these targets are disposable probes. Check the targets before approving.`,
      };
    }
    if (relevant.some(d => d.command === 'warden' && mayRunProbe(d.args))) {
      return { reason: `[warden] ${body}`, systemMessage: 'Check the probe command and its duration in seconds.' };
    }
    const reason = onlyProject ? `[warden] ${body}` : `[warden] ${body} (${allowHint})`;

    // Verbose help in systemMessage - use resolved command name for allow hints
    const helpLines: string[] = [...projectLines.values()];
    if (onlyProject) return { reason, systemMessage: helpLines.join('\n') };
    helpLines.push('To auto-allow, add to ~/.claude/warden.yaml:');
    const advisedCmds = new Set<string>(projectLines.keys());
    for (const d of relevant) {
      if (advisedCmds.has(d.command)) continue;
      advisedCmds.add(d.command);
      helpLines.push(`- Allow all \`${d.command}\` → \`/warden:allow ${d.command}\``);
      if (d.args.length > 0) {
        const sub = d.args[0];
        helpLines.push(`- Allow only \`${d.command} ${sub}\` → \`/warden:allow ${d.command} ${sub}\``);
      }
    }
    helpLines.push('- Temporarily allow all → `/warden:yolo`');

    return { reason, systemMessage: helpLines.join('\n') };
  }

  // Deny
  const seenDenyReasons = new Set<string>();
  const parts: string[] = [];
  for (const d of relevant) {
    const key = JSON.stringify([d.command, displayReason(d)]);
    if (seenDenyReasons.has(key)) continue;
    seenDenyReasons.add(key);
    parts.push(`${d.command}: ${displayReason(d)}`);
  }
  const body = parts.length > 0 ? parts.join('; ') : (fallbackReason || '');
  const reason = `[warden] blocked ${body}`;

  // Messages go first so that everything after the preamble is pasteable yaml.
  const { messages, yaml, yamlCommands } = generateAllowAdvice(details);
  const helpLines = [...messages];
  if (yaml) {
    const cmds = yamlCommands.map(c => `"${c}"`).join(', ');
    helpLines.push(`To allow ${cmds}, add to ~/.claude/warden.yaml:`, yaml);
  }

  return { reason, systemMessage: helpLines.length > 0 ? helpLines.join('\n') : undefined };
}

export interface SuggestionReportOptions {
  top?: number;
  json?: boolean;
  auditPath?: string;
}

function isSuggestable(g: AskGroup): boolean {
  if (g.decisionSample !== 'ask') return false;
  return (
    g.matchedRuleSample === undefined ||
    g.matchedRuleSample === 'default' ||
    g.matchedRuleSample === `${g.command}:default`
  );
}

// Snippet fragments (and any review-manually comments) for one command's
// suggestable groups, per the design's rule-bearing decision table. A group
// seen with a flag first gets a comment only: its argShape is empty like that
// of a bare call, so the table would propose an allow-all rule for it.
function commandFragments(
  command: string,
  cGroups: AskGroup[],
): { fragments: string[]; comments: string[] } {
  const remaining = cGroups.filter(g => !g.flagFirst);
  const comments: string[] = [];
  if (remaining.length < cGroups.length) {
    comments.push(`# review manually: ${command} asked with a flag first; allow it by hand if all its flags are safe`);
  }
  if (remaining.length === 0) return { fragments: [], comments };

  const ruleBearing = remaining.some(g => g.matchedRuleSample === `${command}:default`);
  const hasBare = remaining.some(g => g.argShape === '');
  const subs: string[] = [];
  for (const g of remaining) {
    if (g.argShape !== '' && !subs.includes(g.argShape)) subs.push(g.argShape);
  }

  const bareComment = `# review manually: ${command} asked bare but is rule-gated`;

  const subFragment = (): string[] =>
    subs.length === 1
      ? [generateSubcommandSnippet(command, subs[0])]
      : [generateMultiSubcommandSnippet(command, subs)];

  if (ruleBearing) {
    if (hasBare) comments.push(bareComment);
    return { fragments: subs.length === 0 ? [] : subFragment(), comments };
  }

  if (hasBare && subs.length === 0) {
    return { fragments: [generateFullAllowSnippet(command)], comments };
  }
  if (hasBare) {
    comments.push(
      `# review manually: ${command} asked bare AND with subcommands (${subs.join(', ')}) - no blanket allow emitted`,
    );
  }
  return { fragments: subFragment(), comments };
}

// A name from the audit log may hold a line break, which would end a comment
// and leave the rest of the name as live yaml.
function oneLine(s: string): string {
  return s.replace(/\r\n|[\n\r\u0085\u2028\u2029]/g, '\\n');
}

// One aggregate "flip the default" hint for every project-cli classified
// group, collected independently of any topN cut so a recurring ask ranked
// below the top-N slice still gets the hint. Null when there are none.
function projectCliHint(groups: AskGroup[]): string | null {
  const pcGroups = groups.filter(g => g.matchedRuleSample === 'project-cli');
  if (pcGroups.length === 0) return null;
  const commands: string[] = [];
  for (const g of pcGroups) {
    const command = oneLine(g.command);
    if (!commands.includes(command)) commands.push(command);
  }
  return [
    `# ${pcGroups.length} command(s) classified project-cli (${commands.join(', ')}):`,
    '# set projectCliDefault: allow in ~/.claude/warden.yaml',
    '# to stop asking for repo-built tools instead of adding per-name rules.',
  ].join('\n');
}

function buildAllowlistSnippet(groups: AskGroup[], hint: string | null): string {
  const commentLines: string[] = [];
  const allowFragments: string[] = [];

  const nonProjectCliGroups = groups.filter(g => g.matchedRuleSample !== 'project-cli');

  // Separate suggestable vs review-manually groups, preserving input order
  const suggestableByCommand = new Map<string, AskGroup[]>();
  for (const g of nonProjectCliGroups) {
    const argPart = g.argShape ? ` ${g.argShape}` : '';
    const name = `${g.command}${argPart}`;
    if (!isSuggestable(g)) {
      commentLines.push(`# review manually: ${name} (${g.sampleReason})`);
    } else if (oneLine(name) !== name) {
      commentLines.push(`# review manually: ${name} (the name has a line break; no rule)`);
    } else {
      const list = suggestableByCommand.get(g.command);
      if (list) list.push(g);
      else suggestableByCommand.set(g.command, [g]);
    }
  }

  // Build allow fragments per command in first-appearance order
  for (const [command, cGroups] of suggestableByCommand) {
    const { fragments, comments } = commandFragments(command, cGroups);
    allowFragments.push(...fragments);
    commentLines.push(...comments);
  }

  const lines: string[] = [...(hint === null ? [] : [hint]), ...commentLines.map(oneLine)];
  if (lines.length === 0 && allowFragments.length === 0) return '';

  if (allowFragments.length > 0) {
    lines.push('rules:');
    for (const frag of allowFragments) {
      for (const line of frag.split('\n').slice(1)) lines.push(line);
    }
  }

  return lines.join('\n');
}

export function formatSuggestionReport(groups: AskGroup[], opts?: SuggestionReportOptions): string {
  const topN = opts?.top ?? 10;
  const topGroups = groups.slice(0, topN);

  if (groups.length === 0) {
    if (opts?.json) {
      return JSON.stringify({ auditPath: opts.auditPath, period: { from: null, to: null }, totalAskDeny: 0, distinctGroups: 0, top: [], snippet: '' });
    }
    return 'No recurring ask/deny entries found.';
  }

  let totalAskDeny = 0;
  let from: string | null = null;
  let to: string | null = null;
  for (const g of groups) {
    totalAskDeny += g.count;
    if (from === null || Date.parse(g.firstSeen) < Date.parse(from)) from = g.firstSeen;
    if (to === null || Date.parse(g.lastSeen) > Date.parse(to)) to = g.lastSeen;
  }
  const distinctGroups = groups.length;
  const hint = projectCliHint(groups);
  const snippet = buildAllowlistSnippet(topGroups, hint);

  if (opts?.json) {
    return JSON.stringify({ auditPath: opts.auditPath, period: { from, to }, totalAskDeny, distinctGroups, top: topGroups, snippet });
  }

  const lines: string[] = [];
  lines.push(`Warden suggest - ${from} .. ${to}`);
  lines.push(`${totalAskDeny} recurring ask/deny occurrences across ${distinctGroups} groups`);
  lines.push('');
  lines.push('Top repeated ask/deny entries:');
  for (const g of topGroups) {
    const argPart = g.argShape ? ` ${g.argShape}` : '';
    lines.push(`  ${g.count}x  ${g.command}${argPart}   [${g.decisionSample}] (${g.sampleReason})`);
  }
  lines.push('');
  lines.push('Suggested warden.yaml additions:');
  lines.push(snippet);

  return lines.join('\n');
}
