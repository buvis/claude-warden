import { basename } from 'path';
import { runProbe } from './probe';
import { wardenEval } from './core';
import { setQuiet, loadConfig } from './rules';
import { readAuditLog, aggregateAsks, parseDurationMs } from './audit-analyze';
import { buildCommandSnippet, formatSuggestionReport } from './suggest';
import { runDiagnostics } from './diagnose';
import type { CheckResult } from './diagnose';
import type { Decision } from './types';

// CLI is interactive — surface config-loading warnings to stderr.
// (rules.ts defaults to quiet mode for hook entry points.)
setQuiet(false);

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: warden eval [options] <command>',
      '       warden probe <seconds> <command> [args...]',
      '       warden suggest [options]',
      '       warden snippet <command> [<subcommand>]',
      '       warden validate [options]',
      '       warden diagnose [options]',
      '       warden doctor [options]',
      '',
      'Evaluate a shell command against Warden safety rules, suggest',
      'warden.yaml rules from the audit log, validate config files,',
      'or run a diagnostics health-check.',
      '',
      'Commands:',
      '  eval       Evaluate a shell command',
      '  probe      Run a disposable foreground command for up to 1-86400 seconds',
      '  suggest    Suggest rules from audit log',
      '  snippet    Print the yaml that allows a command',
      '  validate   Validate warden.yaml config files',
      '  diagnose   Run diagnostics health-check',
      '  doctor     Alias for diagnose',
      '',
      'Options:',
      '  --cwd <dir>   Set working directory for config loading',
      '  --json        Output result as JSON',
      '  -h, --help    Show this help',
      '',
      'Exit codes:',
      '  probe:        child status, 124 on timeout, 126/127 on launch failure',
      '  eval:         0 = allow, 1 = ask, 2 = deny',
      '  suggest:      0 = report printed, 1 = usage or read error',
      '  snippet:      0 = yaml printed, 1 = usage error or no subcommand rule possible',
      '  validate:     0 = no warnings, 1 = warnings found',
      '  diagnose:     0 = all checks pass, 1 = fail/unknown found',
      '',
      'Examples:',
      '  warden eval "ls -la"',
      '  warden eval --json "git push --force"',
      '  warden eval --cwd /path/to/project "rm -rf dist"',
      '  warden suggest --json --top 5',
      '  warden suggest --since 7d',
      '  warden validate',
      '  warden validate --json',
      '  warden diagnose',
      '  warden diagnose --json',
      '',
    ].join('\n'),
  );
}

const EXIT_CODES: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };

function takeCwd(argv: string[], i: number): string {
  const value = argv[i + 1];
  if (!value || value.startsWith('--')) {
    process.stderr.write('Error: --cwd requires a value\n');
    process.exit(1);
  }
  return value;
}

function runEval(argv: string[]): void {
  let cwd = process.cwd();
  let json = false;
  let command: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cwd') {
      cwd = takeCwd(argv, i);
      i++;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    } else if (!command) {
      command = arg;
    }
  }

  if (!command) {
    process.stderr.write('Error: no command provided\n');
    printHelp();
    process.exit(1);
  }

  const result = wardenEval(command, { cwd });

  if (json) {
    process.stdout.write(JSON.stringify(result) + '\n');
  } else {
    process.stdout.write(`${result.decision}: ${result.reason}\n`);
  }

  process.exit(EXIT_CODES[result.decision]);
}

function parseValidateArgs(argv: string[]): { cwd: string; json: boolean } {
  let cwd = process.cwd();
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cwd') {
      cwd = takeCwd(argv, i);
      i++;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
  }

  return { cwd, json };
}

function printWarningReport(warnings: NonNullable<ReturnType<typeof loadConfig>['warnings']>): void {
  const byFile = new Map<string, typeof warnings>();
  for (const w of warnings) {
    const arr = byFile.get(w.file);
    if (arr) {
      arr.push(w);
    } else {
      byFile.set(w.file, [w]);
    }
  }
  for (const [file, fileWarnings] of byFile) {
    process.stdout.write(file + '\n');
    for (const w of fileWarnings) {
      const line = `  ${w.path}: ${w.message}`;
      const suggestionLine = w.suggestion ? ` (did you mean "${w.suggestion}")` : '';
      process.stdout.write(line + suggestionLine + '\n');
    }
  }
  if (warnings.length === 0) {
    process.stdout.write('ok - no config problems\n');
  } else {
    process.stdout.write(`${warnings.length} warning(s) found\n`);
  }
}

function runValidate(argv: string[]): void {
  setQuiet(true);

  const { cwd, json } = parseValidateArgs(argv);
  const config = loadConfig(cwd);
  const warnings = config.warnings ?? [];

  if (json) {
    process.stdout.write(JSON.stringify(warnings) + '\n');
  } else {
    printWarningReport(warnings);
  }

  process.exit(warnings.length > 0 ? 1 : 0);
}

function parseDiagnoseArgs(argv: string[]): { cwd: string; json: boolean } {
  let cwd = process.cwd();
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cwd') {
      cwd = takeCwd(argv, i);
      i++;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
  }

  return { cwd, json };
}

function printDiagnoseReport(checks: CheckResult[]): void {
  const symbolMap: Record<string, string> = {
    pass: '✓',
    fail: '✗',
    warn: '⚠',
    info: 'ℹ',
    skip: '–',
    unknown: '?',
  };

  for (const check of checks) {
    const symbol = symbolMap[check.status] ?? '?';
    process.stdout.write(`${symbol} ${check.id}: ${check.detail}\n`);
    if ((check.status === 'fail' || check.status === 'warn' || check.status === 'unknown') && check.fix) {
      process.stdout.write(`  → fix: ${check.fix}\n`);
    }
  }

  const problems = checks.filter(c => c.status === 'fail' || c.status === 'warn' || c.status === 'unknown').length;
  process.stdout.write(`${checks.length} check(s), ${problems} problem(s)\n`);
}

function runDiagnose(argv: string[]): void {
  setQuiet(true);

  const { cwd, json } = parseDiagnoseArgs(argv);
  const checks = runDiagnostics({ cwd });

  if (json) {
    process.stdout.write(JSON.stringify({ checks }) + '\n');
  } else {
    printDiagnoseReport(checks);
  }

  process.exit(checks.some(c => c.status === 'fail' || c.status === 'unknown') ? 1 : 0);
}

function runSuggest(argv: string[]): void {
  let cwd = process.cwd();
  let json = false;
  let top: number | undefined;
  let since: string | undefined;

  const VALUE_FLAGS = ['--cwd', '--top', '--since'] as const;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((VALUE_FLAGS as readonly string[]).includes(arg)) {
      if (arg === '--cwd') {
        cwd = takeCwd(argv, i);
        i++;
        continue;
      }
      const value = argv[i + 1];
      if (value === undefined) {
        process.stderr.write(`Error: ${arg} requires a value\n`);
        process.exit(1);
      }
      if (arg === '--top') {
        const parsed = parseInt(value, 10);
        if (!/^\d+$/.test(value) || parsed <= 0) {
          process.stderr.write('Error: invalid --top value\n');
          process.exit(1);
        }
        top = parsed;
      } else if (arg === '--since') {
        since = value;
      }
      i++;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-h' || arg === '--help') {
      printHelp();
      process.exit(0);
    }
  }

  let sinceMs: number | undefined;
  if (since !== undefined) {
    const parsed = parseDurationMs(since);
    if (parsed === null) {
      process.stderr.write('Error: invalid --since value\n');
      process.exit(1);
    }
    sinceMs = parsed;
  }

  const config = loadConfig(cwd);
  let entries: ReturnType<typeof readAuditLog>;
  try {
    entries = readAuditLog(config.auditPath, { sinceMs });
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code ?? (err as Error).message;
    process.stderr.write(
      `warden suggest: cannot read the audit log at ${config.auditPath} (${code}). Run "warden diagnose" to check the audit settings.\n`,
    );
    process.exit(1);
  }
  const groups = aggregateAsks(entries);
  const out = formatSuggestionReport(groups, { top, json, auditPath: config.auditPath });
  process.stdout.write(out + (out.endsWith('\n') ? '' : '\n'));
  process.exit(0);
}

function runSnippet(argv: string[]): void {
  if (argv[0] === '-h' || argv[0] === '--help') {
    printHelp();
    process.exit(0);
  }

  const validWords = argv.every(word => /^[A-Za-z0-9_.@:\/+=,~-]+$/.test(word) && !word.endsWith(':'));
  const command = basename(argv[0] ?? '');
  // basename drops trailing slashes, which can leave a colon at the end
  if (argv.length < 1 || argv.length > 2 || !validWords || argv[0].includes('=') || command === '' || command.endsWith(':')) {
    process.stderr.write('Usage: warden snippet <command> [<subcommand>]\n');
    process.exit(1);
  }

  const subcommand: string | undefined = argv[1];
  const snippet = buildCommandSnippet(command, subcommand);
  if (snippet === null) {
    process.stderr.write(`a built-in rule covers ${command} ${subcommand}; only the full command can be allowed\n`);
    process.exit(1);
  }
  process.stdout.write(snippet + '\n');
  process.exit(0);
}

function main(): void {
  const argv = process.argv.slice(2);

  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    printHelp();
    process.exit(0);
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (subcommand === 'probe') {
    runProbe(argv);
  } else if (subcommand === 'eval') {
    runEval(rest);
  } else if (subcommand === 'suggest') {
    runSuggest(rest);
  } else if (subcommand === 'snippet') {
    runSnippet(rest);
  } else if (subcommand === 'validate') {
    runValidate(rest);
  } else if (subcommand === 'diagnose' || subcommand === 'doctor') {
    runDiagnose(rest);
  } else {
    process.stderr.write(`Unknown subcommand: ${subcommand}\n`);
    printHelp();
    process.exit(1);
  }
}

main();
