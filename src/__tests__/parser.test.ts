import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { parseCommand, probeShellText, walkNode, type WalkResult } from '../parser';

describe('parseCommand', () => {
  it('parses a simple command', () => {
    const result = parseCommand('ls -la');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('ls');
    expect(result.commands[0].args).toEqual(['-la']);
    expect(result.hasSubshell).toBe(false);
    expect(result.parseError).toBe(false);
  });

  it('parses piped commands', () => {
    const result = parseCommand('cat a.txt | grep foo | wc -l');
    expect(result.commands).toHaveLength(3);
    expect(result.commands[0].command).toBe('cat');
    expect(result.commands[1].command).toBe('grep');
    expect(result.commands[1].args).toEqual(['foo']);
    expect(result.commands[2].command).toBe('wc');
    expect(result.commands[2].args).toEqual(['-l']);
  });

  it('parses chained commands with &&', () => {
    const result = parseCommand('mkdir -p dir && cd dir && npm init -y');
    expect(result.commands).toHaveLength(3);
    expect(result.commands[0].command).toBe('mkdir');
    expect(result.commands[1].command).toBe('cd');
    expect(result.commands[2].command).toBe('npm');
    expect(result.commands[2].args).toEqual(['init', '-y']);
  });

  it('parses commands with ||', () => {
    const result = parseCommand('test -f file || touch file');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('test');
    expect(result.commands[1].command).toBe('touch');
  });

  it('parses commands with ;', () => {
    const result = parseCommand('echo hello; echo world');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[0].args).toEqual(['hello']);
    expect(result.commands[1].command).toBe('echo');
    expect(result.commands[1].args).toEqual(['world']);
  });

  it('extracts env prefixes', () => {
    const result = parseCommand('NODE_ENV=production npx next build');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('npx');
    expect(result.commands[0].args).toEqual(['next', 'build']);
    expect(result.commands[0].envPrefixes).toEqual(['NODE_ENV=production']);
  });

  it('handles multiple env prefixes', () => {
    const result = parseCommand('A=1 B=2 npm run test');
    expect(result.commands[0].envPrefixes).toEqual(['A=1', 'B=2']);
    expect(result.commands[0].command).toBe('npm');
  });

  it('handles quoted arguments', () => {
    const result = parseCommand('echo "hello world" | wc -c');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].args).toEqual(['hello world']);
  });

  it('handles single-quoted arguments with pipes inside', () => {
    const result = parseCommand("grep 'a|b' file.txt");
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('grep');
    expect(result.commands[0].args).toEqual(['a|b', 'file.txt']);
  });

  it('detects subshells with $()', () => {
    const result = parseCommand('echo $(whoami)');
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toEqual(['whoami']);
  });

  it('detects subshells with backticks', () => {
    const result = parseCommand('echo `date`');
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toEqual(['date']);
  });

  it('extracts subshellCommands from complex $() expansion', () => {
    const result = parseCommand('echo $(curl http://example.com)');
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toEqual(['curl http://example.com']);
  });

  it('extracts multiple subshellCommands', () => {
    const result = parseCommand('echo $(date) $(whoami)');
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toContain('date');
    expect(result.subshellCommands).toContain('whoami');
  });

  it('does not set subshellCommands for regular commands', () => {
    const result = parseCommand('ls -la');
    expect(result.subshellCommands).toEqual([]);
  });

  it('normalizes command paths to basename', () => {
    const result = parseCommand('/usr/bin/node --version');
    expect(result.commands[0].command).toBe('node');
  });

  it('handles empty input', () => {
    const result = parseCommand('');
    expect(result.commands).toHaveLength(0);
    expect(result.parseError).toBe(false);
  });

  it('handles whitespace-only input', () => {
    const result = parseCommand('   ');
    expect(result.commands).toHaveLength(0);
  });

  it('recursively parses sh -c commands', () => {
    const result = parseCommand('sh -c "cat file.txt | wc -l"');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('cat');
    expect(result.commands[1].command).toBe('wc');
  });

  it('recursively parses bash -c commands', () => {
    const result = parseCommand('bash -c "npm run build && npm test"');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('npm');
    expect(result.commands[1].command).toBe('npm');
  });

  it('recursively parses bash -c commands (exact non-bundled form)', () => {
    const result = parseCommand('bash -c "rm -rf /x"');
    expect(result.commands.some((c) => c.command === 'rm')).toBe(true);
  });

  it('recognizes -c bundled into a short flag group (bash -lc)', () => {
    const result = parseCommand('bash -lc "rm -rf /x"');
    expect(result.commands.some((c) => c.command === 'rm')).toBe(true);
  });

  it('recognizes -c bundled into a short flag group (sh -ec)', () => {
    const result = parseCommand('sh -ec "rm -rf /x"');
    expect(result.commands.some((c) => c.command === 'rm')).toBe(true);
  });

  it('recognizes a bundled -c carrying a benign inner command', () => {
    const result = parseCommand('bash -lc "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(true);
  });

  it('recognizes a bundled -c (sh -ec) carrying a benign inner command', () => {
    const result = parseCommand('sh -ec "ls"');
    expect(result.commands.some((c) => c.command === 'ls')).toBe(true);
  });

  it('recognizes -c appearing after a leading long flag (bash --norc -c)', () => {
    const result = parseCommand('bash --norc -c "rm -rf /x"');
    expect(result.commands.some((c) => c.command === 'rm')).toBe(true);
  });

  it('recognizes -c after a value-taking long flag (bash --rcfile FILE -c)', () => {
    const result = parseCommand('bash --rcfile FILE -c "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(true);
    expect(result.commands.some((c) => c.command === 'FILE')).toBe(false);
  });

  it('recognizes -c after a value-taking long flag (bash --init-file FILE -c)', () => {
    const result = parseCommand('bash --init-file FILE -c "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(true);
    expect(result.commands.some((c) => c.command === 'FILE')).toBe(false);
  });

  it('recognizes -c after a value-taking short flag (bash -o posix -c)', () => {
    const result = parseCommand('bash -o posix -c "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(true);
    expect(result.commands.some((c) => c.command === 'posix')).toBe(false);
  });

  it('stops the -c carrier scan at a lone - (bash - -c), pinned to current script-extraction behavior', () => {
    const result = parseCommand('bash - -c "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo hi');
  });

  it('extracts script as command from bash script.sh', () => {
    const result = parseCommand('bash script.sh');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('script.sh');
    expect(result.commands[0].args).toEqual([]);
  });

  it('routes a single-dash flag not shaped like -c to script extraction (bash -l script.sh)', () => {
    const result = parseCommand('bash -l script.sh');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('script.sh');
  });

  it('does not mistake a bare -l flag for a -c carrier (bash -l "echo hi")', () => {
    const result = parseCommand('bash -l "echo hi"');
    expect(result.commands.some((c) => c.command === 'echo')).toBe(false);
  });

  it('extracts script as command from bash -x /path/to/script.sh arg1', () => {
    const result = parseCommand('bash -x /path/to/script.sh arg1');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('script.sh');
    expect(result.commands[0].originalCommand).toBe('/path/to/script.sh');
    expect(result.commands[0].args).toEqual(['arg1']);
  });

  it('extracts script as command from sh with multiple flags', () => {
    const result = parseCommand('sh -xe /tmp/setup.sh -f config.yaml');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('setup.sh');
    expect(result.commands[0].originalCommand).toBe('/tmp/setup.sh');
    expect(result.commands[0].args).toEqual(['-f', 'config.yaml']);
  });

  it('keeps bash --version as bash command', () => {
    const result = parseCommand('bash --version');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('bash');
    expect(result.commands[0].args).toEqual(['--version']);
  });

  it('keeps bare bash as bash command', () => {
    const result = parseCommand('bash');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('bash');
  });

  it('extracts script from zsh invocation', () => {
    const result = parseCommand('zsh /path/to/init.sh');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('init.sh');
  });

  it('handles heredocs by extracting base command', () => {
    const result = parseCommand('cat <<EOF\nhello\nEOF');
    expect(result.hasSubshell).toBe(false); // heredoc body is data, not a subshell
    expect(result.commands.length).toBeGreaterThanOrEqual(1);
    expect(result.commands[0].command).toBe('cat');
  });

  it('handles complex real-world command', () => {
    const result = parseCommand('NODE_OPTIONS="--max-old-space-size=4096" npx jest --coverage && echo done');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('npx');
    expect(result.commands[0].args).toContain('jest');
    expect(result.commands[1].command).toBe('echo');
  });

  it('walks into nested subshells without flagging hasSubshell', () => {
    const result = parseCommand('(echo hello; (echo nested))');
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toContain('echo');
  });

  it('detects command substitution in double quotes', () => {
    const result = parseCommand('echo "today is $(date)"');
    expect(result.hasSubshell).toBe(true);
    expect(result.commands[0].command).toBe('echo');
  });

  it('handles mixed pipes and logical operators', () => {
    const result = parseCommand('cat file | sort && echo done || echo fail');
    expect(result.commands).toHaveLength(4);
    expect(result.commands[0].command).toBe('cat');
    expect(result.commands[1].command).toBe('sort');
    expect(result.commands[2].command).toBe('echo');
    expect(result.commands[3].command).toBe('echo');
  });

  it('returns parseError for invalid syntax', () => {
    const result = parseCommand('"unterminated');
    expect(result.parseError).toBe(true);
  });

  it('handles $(cat <<EOF) as string interpolation, not subshell', () => {
    const result = parseCommand('gh pr create --title "test" --body "$(cat <<\'EOF\'\ntest body\nEOF\n)"');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('gh');
  });

  it('handles $(cat <<EOF) without quotes on marker', () => {
    const result = parseCommand('git commit -m "$(cat <<EOF\ncommit message\nEOF\n)"');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('git');
  });

  it('does not flag << inside quoted string args as heredoc', () => {
    // << inside a quoted argument should NOT trigger the heredoc first-line extraction path.
    // << inside a quoted argument is text, not a heredoc redirect.
    const result = parseCommand('git commit -m "fix: handle <<EOF pattern"');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('git');
    expect(result.commands[0].args).toContain('fix: handle <<EOF pattern');
  });

  it('handles $(cat <<EOF) inside quoted args without false heredoc detection', () => {
    // $(cat <<EOF) inside a quoted string is a CommandExpansion (hasSubshell=true),
    // but should NOT be treated as string interpolation (no proper body).
    const result = parseCommand('git commit -m "fix: handle $(cat <<EOF) heredoc"');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(true); // has CommandExpansion
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('git');
  });

  it('does not flag bare heredocs as subshell - body is data, not code', () => {
    const result = parseCommand('cat <<EOF\nhello\nEOF');
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.length).toBeGreaterThanOrEqual(1);
    expect(result.commands[0].command).toBe('cat');
  });

  it('handles heredoc with redirect (cat > file << EOF)', () => {
    const result = parseCommand("cat > /tmp/out.md << 'EOF'\nsome content\nEOF");
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.length).toBeGreaterThanOrEqual(1);
    expect(result.commands[0].command).toBe('cat');
  });

  it('handles heredoc with tee', () => {
    const result = parseCommand("tee /tmp/out.txt << 'EOF'\nhello world\nEOF");
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands[0].command).toBe('tee');
  });

  // --- Path parentheses (e.g. Next.js route groups) ---

  it('handles unquoted parentheses in file paths', () => {
    const result = parseCommand('cd /path/to/project && git show HEAD -- apps/mobile/app/(app)/_layout.tsx | head -100');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(3);
    expect(result.commands[0].command).toBe('cd');
    expect(result.commands[1].command).toBe('git');
    expect(result.commands[2].command).toBe('head');
  });

  it('handles simple path with parentheses', () => {
    const result = parseCommand('ls apps/(app)');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('ls');
  });

  it('handles multiple path-parens tokens', () => {
    const result = parseCommand('diff src/(auth)/page.tsx src/(public)/page.tsx');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('diff');
  });

  it.each([
    ['(A=/b; sudo reboot)', ['sudo']],
    ['(/sbin/reboot)', ['reboot']],
    ['true&&(/sbin/reboot)', ['true', 'reboot']],
    ['(PATH=/x; mytool)', ['mytool']],
    ['(cd /tmp/x)', ['cd']],
  ])('keeps a real subshell in %s instead of quoting it as one path word', (cmd, names) => {
    const result = parseCommand(cmd);
    expect(result.parseError).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(names);
  });

  it('preserves already-quoted paths with parentheses', () => {
    const result = parseCommand('git diff -- "src/(auth)/page.tsx"');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('git');
  });

  it('does not affect $() command substitution', () => {
    const result = parseCommand('echo $(date)');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(true);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('walks explicit subshell into commands without flagging hasSubshell', () => {
    const result = parseCommand('echo hello && (cd /tmp && ls)');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    const cmds = result.commands.map(c => c.command);
    expect(cmds).toContain('echo');
    expect(cmds).toContain('cd');
    expect(cmds).toContain('ls');
  });

  // --- POSIX shell variants: dash, ksh, mksh, ash ---

  it('recursively parses dash -c commands', () => {
    const result = parseCommand('dash -c "rm -rf /tmp/x"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('rm');
  });

  it('recursively parses ksh -c commands', () => {
    const result = parseCommand('ksh -c "rm -rf /tmp/x"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('rm');
  });

  it('recursively parses mksh -c commands', () => {
    const result = parseCommand('mksh -c "echo hi"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('recursively parses ash -c commands', () => {
    const result = parseCommand('ash -c "echo hi"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('recursively parses dash -c commands with pipe operator', () => {
    const result = parseCommand('dash -c "cat f | wc -l"');
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('cat');
    expect(result.commands[1].command).toBe('wc');
  });

  it.each(['dash', 'ksh', 'mksh', 'ash'])('extracts script as command from %s script.sh', (shell) => {
    const result = parseCommand(`${shell} deploy.sh`);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('deploy.sh');
    expect(result.commands[0].args).toEqual([]);
  });

  it('still recursively parses sh -c commands (regression)', () => {
    const result = parseCommand('sh -c "echo hi"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('still recursively parses bash -c commands (regression)', () => {
    const result = parseCommand('bash -c "echo hi"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('still recursively parses zsh -c commands (regression)', () => {
    const result = parseCommand('zsh -c "echo hi"');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });
});

describe('chain-local variable tracking', () => {
  it('tracks static chain assignments', () => {
    const result = parseCommand('ZDB=/path/to/zdb && echo ok');
    expect(result.chainAssignments.has('ZDB')).toBe(true);
    const a = result.chainAssignments.get('ZDB')!;
    expect(a.isDynamic).toBe(false);
    expect(a.value).toBe('/path/to/zdb');
  });

  it('tracks dynamic chain assignments', () => {
    const result = parseCommand('TMPDIR=$(mktemp -d) && echo ok');
    expect(result.chainAssignments.has('TMPDIR')).toBe(true);
    const a = result.chainAssignments.get('TMPDIR')!;
    expect(a.isDynamic).toBe(true);
    expect(a.value).toBeNull();
  });

  it('resolves variable in command position', () => {
    const result = parseCommand('ZDB=/usr/bin/zdb && $ZDB init');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('zdb');
    expect(result.commands[0].originalCommand).toBe('/usr/bin/zdb');
  });

  it('preserves resolvedFrom on resolved command', () => {
    const result = parseCommand('ZDB=/usr/bin/zdb && $ZDB init');
    expect(result.commands[0].resolvedFrom).toBe('$ZDB');
  });

  it('does not resolve untracked variables', () => {
    const result = parseCommand('$UNKNOWN init');
    expect(result.commands[0].command).toBe('$UNKNOWN');
    expect(result.commands[0].resolvedFrom).toBeUndefined();
  });

  it('does not resolve dynamic variables in command position', () => {
    const result = parseCommand('CMD=$(which zdb) && $CMD init');
    expect(result.commands[0].command).toBe('$CMD');
    expect(result.commands[0].resolvedFrom).toBe('$CMD');
  });

  it('does not track env prefixes as chain assignments', () => {
    const result = parseCommand('FOO=bar npm test');
    expect(result.chainAssignments.has('FOO')).toBe(false);
  });

  it('tracks multiple standalone assignments in a chain', () => {
    const result = parseCommand('A=1 && B=2 && echo ok');
    expect(result.chainAssignments.has('A')).toBe(true);
    expect(result.chainAssignments.has('B')).toBe(true);
    expect(result.chainAssignments.get('A')!.value).toBe('1');
    expect(result.chainAssignments.get('B')!.value).toBe('2');
  });

  it('preserves $VAR in args (not resolved)', () => {
    const result = parseCommand('DIR=/tmp/build && rm -rf $DIR');
    expect(result.commands[0].args).toContain('$DIR');
  });

  it('handles ${VAR} brace syntax in command position', () => {
    const result = parseCommand('ZDB=/usr/bin/zdb && ${ZDB} init');
    expect(result.commands[0].command).toBe('zdb');
    expect(result.commands[0].resolvedFrom).toBe('${ZDB}');
  });
});

describe('special characters in double-quoted args', () => {
  it('handles $ in double-quoted args', () => {
    const result = parseCommand('gh api repos/org/repo/pulls/1/comments -f body="regex /^[A-Za-z_][A-Za-z0-9_]*$/" -F in_reply_to=123');
    expect(result.parseError).toBe(false);
    expect(result.commands.length).toBe(1);
    expect(result.commands[0].command).toBe('gh');
    expect(result.commands[0].args[0]).toBe('api');
  });

  it('handles pipes with $ in args', () => {
    const result = parseCommand('echo "$invalid" | gh api foo');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('gh');
  });

  it('handles env prefixes with $ in args', () => {
    const result = parseCommand('FOO=bar gh api repos/org/repo/issues -f body="test $value"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
    expect(result.commands[0].envPrefixes).toContain('FOO=bar');
  });

  it('handles $ at end of double-quoted string', () => {
    const result = parseCommand('gh api repos/org/repo/issues -f body="price is 100$"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });

  it('handles multiple $ characters in args', () => {
    const result = parseCommand('gh api repos/org/repo/issues -f body="costs $5 or $10"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });

  it('normalizes full path commands with $ in args', () => {
    const result = parseCommand('/usr/bin/gh api repos/org/repo/issues -f body="$test"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });

  it('preserves single-quoted args with $ characters', () => {
    const result = parseCommand("gh api repos/org/repo/issues -f body='has $dollar signs'");
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });

  it('handles && chains with $ in args', () => {
    const result = parseCommand('echo "$bad" && echo ok');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('echo');
  });

  it('handles semicolons with $ in args', () => {
    const result = parseCommand('echo "$bad"; echo ok');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('echo');
  });
});

describe('$ in various double-quote positions', () => {
  it('$ followed by / in double quotes (regex anchors)', () => {
    const result = parseCommand('curl -X POST -d "pattern: /^foo$/" http://example.com');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('curl');
  });

  it('$ followed by ] in double quotes (character classes)', () => {
    const result = parseCommand('echo "match [a-z$]"');
    expect(result.parseError).toBe(false);
  });

  it('$ followed by ) in double quotes', () => {
    const result = parseCommand('gh issue create -f body="validate($)"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });

  it('multiline body with $ characters', () => {
    const result = parseCommand('gh api repos/org/repo/pulls/1/comments -f body="line1\nregex: /^[A-Z]$+/\nline3"');
    expect(result.parseError).toBe(false);
    expect(result.commands[0].command).toBe('gh');
  });
});

describe('pipelines and chains with special characters', () => {
  it('parses multi-segment pipe with $ in grep args', () => {
    const result = parseCommand('gh run view 123 2>&1 | grep -v "^$" | grep -i "step\\|fail" | head -20');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(4);
    expect(result.commands[0].command).toBe('gh');
    expect(result.commands[1].command).toBe('grep');
    expect(result.commands[2].command).toBe('grep');
    expect(result.commands[3].command).toBe('head');
  });

  it('parses simple pipe with $ at end of double-quoted string', () => {
    const result = parseCommand('echo "$" | head -1');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('head');
  });

  it('parses && chain with $ in args', () => {
    const result = parseCommand('echo "foo$" && head file');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('head');
  });

  it('parses || operator with $ in args', () => {
    const result = parseCommand('echo "$bad" || echo fallback');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('echo');
  });

  it('parses mixed pipe and && with $ in args', () => {
    const result = parseCommand('echo "test$" | grep test && echo ok');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(3);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('grep');
    expect(result.commands[2].command).toBe('echo');
  });

  it('does not split pipe inside quotes', () => {
    const result = parseCommand('echo "hello | world$"');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('echo');
  });

  it('parses semicolons with $ in args', () => {
    const result = parseCommand('echo "$bad"; echo ok');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(2);
    expect(result.commands[0].command).toBe('echo');
    expect(result.commands[1].command).toBe('echo');
  });

  it('propagates chain assignments across segments for $VAR resolution', () => {
    // Chain assignments should propagate and resolve $ZDB even with special chars
    const result = parseCommand('ZDB=/usr/bin/zdb && $ZDB query "pattern $"');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('zdb');
    expect(result.commands[0].originalCommand).toBe('/usr/bin/zdb');
    expect(result.commands[0].resolvedFrom).toBe('$ZDB');
  });

  it('propagates chain assignments with ${VAR} syntax', () => {
    const result = parseCommand('ZDB=/usr/bin/zdb && ${ZDB} query "test $"');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('zdb');
    expect(result.commands[0].resolvedFrom).toBe('${ZDB}');
  });

  it('marks dynamic chain assignments as resolvedFrom without resolving', () => {
    const result = parseCommand('CMD=$(which zdb) && $CMD query "test $"');
    expect(result.parseError).toBe(false);
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('$CMD');
    expect(result.commands[0].resolvedFrom).toBe('$CMD');
  });

  it('does not split on pipe inside $() command substitution', () => {
    const result = parseCommand('echo $(cat file | head -1) something$');
    // Pipe inside $() must not be treated as a pipeline operator
    if (!result.parseError) {
      expect(result.commands).toHaveLength(1);
      expect(result.commands[0].command).toBe('echo');
    }
  });

  it('does not split on pipe inside backticks', () => {
    const result = parseCommand('echo `cat file | head -1` something$');
    if (!result.parseError) {
      expect(result.commands).toHaveLength(1);
      expect(result.commands[0].command).toBe('echo');
    }
  });
});

describe('shell control flow constructs', () => {
  it('extracts commands from while loop', () => {
    const result = parseCommand('while ps -p 22396 > /dev/null 2>&1; do sleep 5; done; echo "DONE"');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['ps', 'sleep', 'echo']));
  });

  it('extracts commands from if-then-else', () => {
    const result = parseCommand('if test -f foo.txt; then cat foo.txt; else echo missing; fi');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['test', 'cat', 'echo']));
  });

  it('extracts commands from for loop', () => {
    const result = parseCommand('for f in a b c; do echo $f; done');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toContain('echo');
  });

  it('extracts commands from until loop', () => {
    const result = parseCommand('until test -f /tmp/ready; do sleep 1; done');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['test', 'sleep']));
  });

  it('extracts commands from case statement', () => {
    const result = parseCommand('case $x in a) echo one;; b) echo two;; esac');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toContain('echo');
  });

  it('extracts commands from nested if inside while', () => {
    const result = parseCommand('while true; do if test -f done; then break; fi; sleep 1; done');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['true', 'test', 'sleep']));
  });

  it('extracts commands from nested for inside if', () => {
    const result = parseCommand('if test -d src; then for f in a b; do echo $f; done; fi');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['test', 'echo']));
  });

  it('extracts commands from while inside while', () => {
    const result = parseCommand('while true; do while false; do echo inner; done; echo outer; done');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['true', 'false', 'echo']));
  });

  it('extracts commands from if-elif-else', () => {
    const result = parseCommand('if test -f a; then echo a; elif test -f b; then echo b; else echo c; fi');
    expect(result.parseError).toBe(false);
    expect(result.hasSubshell).toBe(false);
    expect(result.commands.map(c => c.command)).toEqual(expect.arrayContaining(['test', 'echo']));
  });
});

describe('chain cwd tracking', () => {
  it('stamps effectiveCwd from cd /absolute in chain', () => {
    const result = parseCommand('cd /tmp && ls');
    expect(result.parseError).toBe(false);
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBe('/tmp');
  });

  it('tracks nested cd in chain', () => {
    const result = parseCommand('cd /tmp && mkdir test && cd test && rm -rf .git');
    expect(result.parseError).toBe(false);
    const rm = result.commands.find(c => c.command === 'rm');
    expect(rm?.effectiveCwd).toBe('/tmp/test');
  });

  it('does not set effectiveCwd for cd with no prior absolute base', () => {
    const result = parseCommand('cd relative && ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBeUndefined();
  });

  it('resolves chain-assigned variable in cd', () => {
    const result = parseCommand('DIR=/tmp/build && cd $DIR && ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBe('/tmp/build');
  });

  it('resets effectiveCwd on cd with no args', () => {
    const result = parseCommand('cd /tmp && cd && ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBeUndefined();
  });

  it('resets effectiveCwd on cd -', () => {
    const result = parseCommand('cd /tmp && cd - && ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBeUndefined();
  });

  it('does not set effectiveCwd before first cd in chain', () => {
    const result = parseCommand('ls && cd /tmp && rm foo');
    const ls = result.commands.find(c => c.command === 'ls');
    const rm = result.commands.find(c => c.command === 'rm');
    expect(ls?.effectiveCwd).toBeUndefined();
    expect(rm?.effectiveCwd).toBe('/tmp');
  });

  it('does not propagate effectiveCwd across pipeline', () => {
    const result = parseCommand('cd /foo | ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBeUndefined();
  });

  it('does not propagate effectiveCwd across separate statements', () => {
    const result = parseCommand('cd /tmp; ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBeUndefined();
  });

  it('resolves relative cd when base is known', () => {
    const result = parseCommand('cd /tmp && cd subdir && ls');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls?.effectiveCwd).toBe('/tmp/subdir');
  });

  it('preserves inner sh -c effectiveCwd over outer chain cwd', () => {
    const result = parseCommand('cd /tmp && bash -c "cd /home && rm -rf foo"');
    const rm = result.commands.find(c => c.command === 'rm');
    expect(rm?.effectiveCwd).toBe('/home');
  });

  it('inherits outer cwd when inner sh -c has no cd', () => {
    const result = parseCommand('cd /tmp && bash -c "rm -rf foo"');
    const rm = result.commands.find(c => c.command === 'rm');
    expect(rm?.effectiveCwd).toBe('/tmp');
  });

  it('preserves multiple inner cwd changes in sh -c', () => {
    const result = parseCommand('cd /tmp && bash -c "cd /home && ls && cd /var && rm -rf foo"');
    const cmds = result.commands.filter(c => c.command !== 'cd' && c.command !== 'bash');
    const ls = cmds.find(c => c.command === 'ls');
    const rm = cmds.find(c => c.command === 'rm');
    expect(ls?.effectiveCwd).toBe('/home');
    expect(rm?.effectiveCwd).toBe('/var');
  });
});

describe('heredoc field', () => {
  it('captures quoted-delimiter heredoc body with quotedDelimiter true', () => {
    const result = parseCommand("python3 <<'EOF'\nprint('hi')\nEOF");
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.quotedDelimiter).toBe(true);
    expect(result.commands[0].heredoc!.content).toBe("print('hi')\n");
  });

  it('captures unquoted-delimiter heredoc body with quotedDelimiter false', () => {
    const result = parseCommand('python3 <<EOF\nprint("hi")\nEOF');
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.quotedDelimiter).toBe(false);
    expect(result.commands[0].heredoc!.content).toBe('print("hi")\n');
  });

  it('captures double-quoted-delimiter heredoc body with quotedDelimiter true', () => {
    const result = parseCommand('cat <<"EOF"\nhello world\nEOF');
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.quotedDelimiter).toBe(true);
    expect(result.commands[0].heredoc!.content).toBe('hello world\n');
  });

  it('sets heredoc absent for commands with no heredoc', () => {
    const result = parseCommand('ls -la');
    expect(result.commands[0].heredoc).toBeUndefined();
  });

  it('sets heredoc absent for empty-body heredoc', () => {
    const result = parseCommand('cat <<EOF\nEOF');
    expect(result.commands[0].heredoc).toBeUndefined();
  });

  it('sets heredoc absent when command has two heredocs', () => {
    const result = parseCommand('paste <<EOF1\nfoo\nEOF1\n <<EOF2\nbar\nEOF2');
    expect(result.commands[0].heredoc).toBeUndefined();
  });

  it('captures <<- heredoc with tabs retained in content', () => {
    const result = parseCommand('python3 <<-EOF\n\tprint("hi")\nEOF');
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.quotedDelimiter).toBe(false);
    expect(result.commands[0].heredoc!.content).toContain('\t');
  });

  it('captures exact content string from <<- heredoc (tabs not stripped)', () => {
    const result = parseCommand('cat <<-EOF\n\thello\nEOF');
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.content).toBe('\thello\n');
  });

  it('keeps heredoc for a single heredoc whose body contains << (bit-shift, not a second heredoc)', () => {
    const result = parseCommand("python3 <<'EOF'\nprint(1 << 4)\nEOF");
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.content).toBe('print(1 << 4)\n');
  });

  it('keeps heredoc for a single heredoc whose body uses << as an operator', () => {
    const result = parseCommand("ruby <<'EOF'\narr << item\nEOF");
    expect(result.commands[0].heredoc).toBeDefined();
    expect(result.commands[0].heredoc!.content).toBe('arr << item\n');
  });
});

describe('walkNode incomplete signal', () => {
  function freshResult(): WalkResult {
    return {
      copies: { used: 0 },
      commands: [],
      hasSubshell: false,
      subshellCommands: [],
      chainAssignments: new Map(),
    };
  }

  it('flags an unknown AST node as incomplete', () => {
    const result = freshResult();
    walkNode({ type: '__FutureNode__' } as any, result as any);
    expect(result.incomplete).toBe(true);
  });

  it('records the offending node type for an unknown node', () => {
    const result = freshResult();
    walkNode({ type: '__FutureNode__' } as any, result as any);
    expect(result.incompleteNodeTypes).toEqual(['__FutureNode__']);
  });

  it('does not flag a TestCommand node as incomplete', () => {
    const result = freshResult();
    walkNode({ type: 'TestCommand' } as any, result as any);
    expect(result.incomplete).toBeFalsy();
  });

  it('leaves incompleteNodeTypes absent for a recognized node', () => {
    const result = freshResult();
    walkNode({ type: 'TestCommand' } as any, result as any);
    expect(result.incompleteNodeTypes).toBeFalsy();
  });

  it('does not flag an ArithmeticCommand node as incomplete', () => {
    const result = freshResult();
    walkNode({ type: 'ArithmeticCommand' } as any, result as any);
    expect(result.incomplete).toBeFalsy();
  });

  it('parseCommand returns incomplete falsy for a normal command', () => {
    const result = parseCommand('ls -la');
    expect(result.incomplete).toBeFalsy();
  });

  it('parseCommand returns incomplete falsy for a test construct [[ -f x ]]', () => {
    const result = parseCommand('[[ -f x ]]');
    expect(result.incomplete).toBeFalsy();
  });

  it('parseCommand returns incomplete falsy for empty input', () => {
    const result = parseCommand('');
    expect(result.incomplete).toBeFalsy();
  });

  it('surfaces a command sub nested inside arithmetic expansion as incomplete', () => {
    const result = parseCommand('echo $(( $(rm -rf ~) ))');
    expect(result.incomplete).toBe(true);
    expect(result.incompleteNodeTypes).toContain('ArithmeticExpansion');
  });

  it('surfaces a backtick command sub nested inside arithmetic expansion as incomplete', () => {
    const result = parseCommand('echo $(( `id` ))');
    expect(result.incomplete).toBe(true);
  });

  it('does not flag a benign arithmetic expansion as incomplete', () => {
    const result = parseCommand('echo $(( 1 + 2 ))');
    expect(result.incomplete).toBeFalsy();
  });

  it('does not flag a benign arithmetic expansion assignment as incomplete', () => {
    const result = parseCommand('x=$(( a * b ))');
    expect(result.incomplete).toBeFalsy();
  });

  it('does not flag an arithmetic for-loop header as incomplete (regression pin, unrelated AST node)', () => {
    const result = parseCommand('for (( i=0; i<3; i++ ))');
    expect(result.incomplete).toBeFalsy();
  });

  it('surfaces a command sub in an arithmetic for-loop header as incomplete', () => {
    const result = parseCommand('for (( i=0; i<$(rm -rf ~/x); i++ )); do echo $i; done');
    expect(result.incomplete).toBe(true);
    expect(result.incompleteNodeTypes).toContain('ArithmeticFor');
  });

  it('surfaces a backtick command sub in an arithmetic for-loop header as incomplete', () => {
    const result = parseCommand('for (( i=`id`; i<3; i++ )); do :; done');
    expect(result.incomplete).toBe(true);
  });

  it('does not flag a nested benign arithmetic expansion in a for-loop header', () => {
    const result = parseCommand('for (( i=$((1+2)); i<9; i++ )); do :; done');
    expect(result.incomplete).toBeFalsy();
  });

  it('does not false-positive on nested benign arithmetic expansions', () => {
    const result = parseCommand('x=$(( $((1+2)) ))');
    expect(result.incomplete).toBeFalsy();
  });

  it('surfaces a command sub nested inside arithmetic expansion within a parameter-expansion default as incomplete', () => {
    const result = parseCommand('echo ${x:-$(( $(rm -rf ~) ))}');
    expect(result.incomplete).toBe(true);
  });
});

describe('sh -c envPrefixes propagation', () => {
  it('propagates BASH_ENV prefix onto inner node command', () => {
    const result = parseCommand('BASH_ENV=/tmp/e sh -c "node y"');
    const node = result.commands.find(c => c.command === 'node');
    expect(node).toBeDefined();
    expect(node!.envPrefixes).toContain('BASH_ENV=/tmp/e');
  });

  it('propagates simple FOO=bar prefix onto inner ls command', () => {
    const result = parseCommand('FOO=bar sh -c "ls"');
    const ls = result.commands.find(c => c.command === 'ls');
    expect(ls).toBeDefined();
    expect(ls!.envPrefixes).toContain('FOO=bar');
  });

  it('propagates BASH_ENV prefix onto every inner command when multiple inner commands are present', () => {
    const result = parseCommand('BASH_ENV=x sh -c "ls; node y"');
    const ls = result.commands.find(c => c.command === 'ls');
    const node = result.commands.find(c => c.command === 'node');
    expect(ls).toBeDefined();
    expect(node).toBeDefined();
    expect(ls!.envPrefixes).toContain('BASH_ENV=x');
    expect(node!.envPrefixes).toContain('BASH_ENV=x');
  });

  it('does not add spurious envPrefixes when the sh -c wrapper has no prefix', () => {
    const result = parseCommand('sh -c "echo hi"');
    const echo = result.commands.find(c => c.command === 'echo');
    expect(echo).toBeDefined();
    expect(echo!.envPrefixes).toHaveLength(0);
  });

  it('propagates LD_PRELOAD prefix onto inner node command via bash -c', () => {
    const result = parseCommand('LD_PRELOAD=/a.so bash -c "node y"');
    const node = result.commands.find(c => c.command === 'node');
    expect(node).toBeDefined();
    expect(node!.envPrefixes).toContain('LD_PRELOAD=/a.so');
  });
});

describe('subshellIndexes', () => {
  it.each([
    ['cd a && echo $(x)', ['x'], [1]],
    ['echo $(x) $(y) && echo $(z)', ['x', 'y', 'z'], [0, 0, 1]],
    ['ls; pwd; echo `x`; date', ['x'], [2]],
  ])('points each substitution at the command that owns it: %s', (cmd, texts, indexes) => {
    const result = parseCommand(cmd);
    expect(result.subshellCommands).toEqual(texts);
    expect(result.subshellIndexes).toEqual(indexes);
  });

  it.each([
    ['cd a; v=$(x)', 1, [1]],
    ['v=$(x)', 0, [0]],
    ['cd a; ls; v=$(x)', 2, [2]],
  ])('gives a trailing assignment substitution the command count: %s', (cmd, count, indexes) => {
    const result = parseCommand(cmd);
    expect(result.commands).toHaveLength(count);
    expect(result.subshellCommands).toEqual(['x']);
    expect(result.subshellIndexes).toEqual(indexes);
  });

  it.each([
    ["ls && sh -c 'cd a && echo $(x)'", ['x'], [2]],
    ["sh -c 'cd a && echo $(x)'", ['x'], [1]],
    ["echo $(x) && bash -c 'cd a && echo $(y)' && echo $(z)", ['x', 'y', 'z'], [0, 2, 3]],
  ])('shifts the indexes of a merged shell -c body: %s', (cmd, texts, indexes) => {
    const result = parseCommand(cmd);
    expect(result.subshellCommands).toEqual(texts);
    expect(result.subshellIndexes).toEqual(indexes);
  });

  it.each([
    ["A=1 sh -c 'v=$(sudo ls)'", ['sh'], ['sudo ls'], [0]],
    ["ls && B=2 bash -c 'v=$(date); w=$(id)'", ['ls', 'bash'], ['date', 'id'], [1, 1]],
  ])('keeps the inner substitutions when only the shell wrapper remains: %s', (cmd, names, texts, indexes) => {
    const result = parseCommand(cmd);
    expect(result.commands.map(c => c.command)).toEqual(names);
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toEqual(texts);
    expect(result.subshellIndexes).toEqual(indexes);
  });

  it('tells apart two owners of the same substitution text', () => {
    const result = parseCommand('echo $(x) && cd a && echo $(x)');
    expect(result.subshellCommands).toEqual(['x', 'x']);
    expect(result.subshellIndexes).toEqual([0, 2]);
  });

  it.each([
    'cd a && echo "$(x)"',
    'cd a && diff <(x) f',
    'cd a && echo ${v:-$(x)}',
  ])('records the owner of a substitution in any position: %s', (cmd) => {
    const result = parseCommand(cmd);
    expect(result.subshellCommands).toEqual(['x']);
    expect(result.subshellIndexes).toEqual([1]);
    expect(result.subshellIndexes).toHaveLength(result.subshellCommands.length);
  });

  it.each([
    ['cd a | echo $(x)', ['cd', 'echo'], ['x'], [1]],
    ['cd a; if true; then echo $(x); else ls $(y); fi', ['cd', 'true', 'echo', 'ls'], ['x', 'y'], [2, 3]],
    ['cd a; for f in b c; do ls; echo $(x); done', ['cd', 'ls', 'echo'], ['x'], [2]],
  ])('records the owner inside a pipeline or compound command: %s', (cmd, names, texts, indexes) => {
    const result = parseCommand(cmd);
    expect(result.commands.map(c => c.command)).toEqual(names);
    expect(result.subshellCommands).toEqual(texts);
    expect(result.subshellIndexes).toEqual(indexes);
  });

  it.each([
    ['cd a && { ls; } > "$(x)"', ['cd', 'ls']],
    ['cd a && { ls; pwd; } < "$(x)"', ['cd', 'ls', 'pwd']],
    ['cd a && (ls; pwd) > "$(x)"', ['cd', 'ls', 'pwd']],
    ['cd a && for f in b c; do ls; pwd; done >> "$(x)"', ['cd', 'ls', 'pwd']],
    ['cd a && while read l; do ls; done <<< "$(x)"', ['cd', 'read', 'ls']],
    ['cd a || { ls; pwd; } > "$(x)"', ['cd', 'ls', 'pwd']],
    ['cd a && ls || (pwd; date) >> "$(x)"', ['cd', 'ls', 'pwd', 'date']],
  ])('never gives a compound redirect substitution an index before its owner: %s', (cmd, names) => {
    const result = parseCommand(cmd);
    expect(result.commands.map(c => c.command)).toEqual(names);
    expect(result.subshellCommands).toEqual(['x']);
    expect(result.subshellIndexes).toHaveLength(1);
    expect(result.subshellIndexes![0]).toBeGreaterThanOrEqual(names.length - 1);
    expect(result.subshellIndexes![0]).toBeLessThanOrEqual(names.length);
  });

  it('indexes every redirect substitution of a compound without moving an earlier owner', () => {
    const result = parseCommand('echo $(w) && cd a && { ls; pwd; } < "$(x)" > "$(y)"');
    expect([...result.subshellCommands].sort()).toEqual(['w', 'x', 'y']);
    expect(result.subshellIndexes).toHaveLength(3);
    const indexOf = (text: string) => result.subshellIndexes![result.subshellCommands.indexOf(text)];
    expect(indexOf('w')).toBe(0);
    expect(indexOf('x')).toBeGreaterThanOrEqual(3);
    expect(indexOf('y')).toBeGreaterThanOrEqual(3);
  });

  it('shifts the indexes of a merged body when the shell has an env prefix', () => {
    const result = parseCommand("ls && A=1 sh -c 'cd a && echo $(x)'");
    expect(result.commands.map(c => c.command)).toEqual(['ls', 'cd', 'echo']);
    expect(result.subshellCommands).toEqual(['x']);
    expect(result.subshellIndexes).toEqual([2]);
  });

  it('keeps the incomplete signal when only the shell wrapper remains', () => {
    const result = parseCommand("A=1 sh -c 'v=$(( $(sudo ls) ))'");
    expect(result.commands.map(c => c.command)).toEqual(['sh']);
    expect(result.incomplete).toBe(true);
    expect(result.incompleteNodeTypes).toEqual(['ArithmeticExpansion']);
  });

  it('keeps the quoted backtick commands when only the shell wrapper remains', () => {
    const result = parseCommand("A=1 sh -c 'v=\"`date`\"'");
    expect(result.commands.map(c => c.command)).toEqual(['sh']);
    expect(result.subshellCommands).toEqual(['date']);
    expect(result.subshellIndexes).toEqual([0]);
    expect(result.quotedBacktickCommands).toEqual(['date']);
  });

  it.each(['', 'cd a && ls', "echo '$(x)'", "A=1 sh -c 'v=1'"])('records no owner without a substitution: "%s"', (cmd) => {
    const result = parseCommand(cmd);
    expect(result.hasSubshell).toBe(false);
    expect(result.subshellCommands).toEqual([]);
    expect(result.subshellIndexes ?? []).toEqual([]);
  });
});

describe('probeShellText', () => {
  it.each([
    ['warden probe 5 sh -c "cd a && ls"', 'cd a && ls'],
    ["warden probe 30 bash -c 'v=$(sudo ls)'", 'v=$(sudo ls)'],
  ])('returns the -c string of %s', (cmd, text) => {
    expect(probeShellText(parseCommand(cmd).commands[0])).toBe(text);
  });

  it.each([
    'warden probe 5 zsh -c "ls"',
    'warden probe 5 /bin/sh -c "ls"',
    'warden probe 5 bash -lc "ls"',
    'warden probe 5 bash --norc -c "ls"',
    'warden probe 86400 sh -c "ls"',
  ])('accepts every shell and -c form a direct call accepts: %s', (cmd) => {
    expect(probeShellText(parseCommand(cmd).commands[0])).toBe('ls');
  });

  it.each(['0', 'abc', '86401'])('returns undefined for the invalid duration %s', (seconds) => {
    expect(probeShellText(parseCommand(`warden probe ${seconds} sh -c "ls"`).commands[0])).toBeUndefined();
  });

  it.each([
    'warden probe 5',
    'warden probe 5 sleep 3',
    'warden probe 5 sh script.sh',
    'warden probe 5 sh -c',
    'warden probe 5 python3 -c "ls"',
    'warden probe 5 notsh -c "ls"',
    'warden probes 5 sh -c "ls"',
    'warden eval sh -c "ls"',
    'mywarden probe 5 sh -c "ls"',
    'echo warden probe 5 sh -c "ls"',
    'ls',
  ])('returns undefined for %s', (cmd) => {
    expect(probeShellText(parseCommand(cmd).commands[0])).toBeUndefined();
  });
});

describe('records input redirect targets', () => {
  it('lists the < target of a command', () => {
    expect(parseCommand('sort < input.txt').commands[0].readRedirects).toEqual(['input.txt']);
    expect(parseCommand('wc -l < /etc/hosts').commands[0].readRedirects).toEqual(['/etc/hosts']);
  });

  it('lists a < target whose name is only known at run time', () => {
    const name = `gen-${process.pid}-${Date.now().toString(36)}.txt`;
    expect(parseCommand(`sort < ${name}`).commands[0].readRedirects).toEqual([name]);
  });

  it('lists a < target that carries an explicit file descriptor', () => {
    expect(parseCommand('cat 3< fd.txt').commands[0].readRedirects).toEqual(['fd.txt']);
    expect(parseCommand('cat 0< fd.txt').commands[0].readRedirects).toEqual(['fd.txt']);
  });

  it('keeps a quoted < target with a space whole', () => {
    expect(parseCommand('sort < "my file.txt"').commands[0].readRedirects).toEqual(['my file.txt']);
  });

  it('lists every < target in source order', () => {
    const result = parseCommand('cat < first.txt < second.txt');
    expect(result.commands[0].readRedirects).toEqual(['first.txt', 'second.txt']);
    expect(parseCommand('cat < z.txt < a.txt').commands[0].readRedirects).toEqual(['z.txt', 'a.txt']);
    expect(parseCommand('cat < a < a').commands[0].readRedirects).toEqual(['a', 'a']);
  });

  it('lists a <> target in both readRedirects and writeRedirects', () => {
    const cmd = parseCommand('cat <> rw.txt').commands[0];
    expect(cmd.readRedirects).toEqual(['rw.txt']);
    expect(cmd.writeRedirects).toEqual(['rw.txt']);
  });

  it('keeps read and write targets apart on the same command', () => {
    const cmd = parseCommand('sort < in.txt > out.txt').commands[0];
    expect(cmd.readRedirects).toEqual(['in.txt']);
    expect(cmd.writeRedirects).toEqual(['out.txt']);
  });

  it('leaves readRedirects absent when the command has only write redirects', () => {
    const cmd = parseCommand('echo hi > out.txt').commands[0];
    expect(cmd.readRedirects).toBeUndefined();
    expect(cmd.writeRedirects).toEqual(['out.txt']);
  });

  it('leaves readRedirects absent when the command has no redirects', () => {
    expect(parseCommand('ls -la').commands[0].readRedirects).toBeUndefined();
    expect(parseCommand('').commands).toHaveLength(0);
  });

  it('does not treat heredoc, herestring or fd duplication as read targets', () => {
    expect(parseCommand('cat <<EOF\nin.txt\nEOF').commands[0].readRedirects).toBeUndefined();
    expect(parseCommand('cat <<< in.txt').commands[0].readRedirects).toBeUndefined();
    expect(parseCommand('cat <&3').commands[0].readRedirects).toBeUndefined();
  });

  it('lists a < target file named like a digit or dash', () => {
    expect(parseCommand('cat < 3').commands[0].readRedirects).toEqual(['3']);
    expect(parseCommand('cat < -').commands[0].readRedirects).toEqual(['-']);
  });

  it('records a < target attached to a compound command', () => {
    const result = parseCommand('while read l; do echo $l; done < loop.txt');
    expect(result.commands.some(c => c.readRedirects?.includes('loop.txt'))).toBe(true);
  });

  it('assigns each pipeline stage only its own read targets', () => {
    const result = parseCommand('sort < a.txt | uniq | grep x < b.txt');
    expect(result.commands.map(c => c.command)).toEqual(['sort', 'uniq', 'grep']);
    expect(result.commands[0].readRedirects).toEqual(['a.txt']);
    expect(result.commands[1].readRedirects).toBeUndefined();
    expect(result.commands[2].readRedirects).toEqual(['b.txt']);
  });

  it('records the read target of a command inside sh -c', () => {
    const result = parseCommand('sh -c "sort < inner.txt"');
    const sort = result.commands.find(c => c.command === 'sort');
    expect(sort).toBeDefined();
    expect(sort!.readRedirects).toEqual(['inner.txt']);
  });

  it('records the read target of a shell running a script file', () => {
    const result = parseCommand('bash script.sh < in.txt');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('script.sh');
    expect(result.commands[0].readRedirects).toEqual(['in.txt']);
  });

  it('records readRedirects for a bare input redirect with no command', () => {
    const result = parseCommand('< a.txt');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].command).toBe('');
    expect(result.commands[0].readRedirects).toEqual(['a.txt']);
  });

  it('records readRedirects for a bare fd-numbered input redirect with no command', () => {
    const result = parseCommand('0< a.txt');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].readRedirects).toEqual(['a.txt']);
  });

  it('records readRedirects alongside writeRedirects on a bare mixed redirect with no command', () => {
    const result = parseCommand('< in.txt > out.txt');
    expect(result.commands).toHaveLength(1);
    expect(result.commands[0].readRedirects).toEqual(['in.txt']);
    expect(result.commands[0].writeRedirects).toEqual(['out.txt']);
  });

  it('extracts the command text inside $(< f) as a subshell command for recursive parsing', () => {
    const result = parseCommand('echo $(< a.txt)');
    expect(result.hasSubshell).toBe(true);
    expect(result.subshellCommands).toEqual(['< a.txt']);
  });

  it('does not treat a herestring operand as a readRedirects target (preserved)', () => {
    expect(parseCommand('cat <<< in.txt').commands[0].readRedirects).toBeUndefined();
  });
});

describe('refuses_nesting_past_the_depth_cap', () => {
  function brace(depth: number): string {
    return `${'{'.repeat(depth)}:${'}'.repeat(depth)}`;
  }

  // Nests sudo literally inside `depth` levels of `{ ...; }` brace groups
  // (not chained after them) - brace-group bodies ARE recursed into for
  // command extraction (unlike subshell `(...)` bodies), so this is a
  // faithful probe of whether nesting depth alone can hide sudo from the
  // always-deny rule.
  function sudoNestedInBraces(depth: number): string {
    let cmd = 'sudo rm -rf /';
    for (let i = 0; i < depth; i++) cmd = `{ ${cmd}; }`;
    return cmd;
  }

  let sandboxHome: string;

  beforeEach(() => {
    sandboxHome = mkdtempSync(join(tmpdir(), 'warden-depth-cap-'));
  });

  afterEach(() => {
    rmSync(sandboxHome, { recursive: true, force: true });
  });

  function runHook(command: string): { decision: string | undefined; reason: string | undefined; exitCode: number } {
    const input = JSON.stringify({
      session_id: 'test-depth-cap',
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      cwd: sandboxHome,
      permission_mode: 'default',
    });
    const env = {
      ...process.env,
      HOME: sandboxHome,
      USERPROFILE: sandboxHome,
      WARDEN_YOLO: '',
      WARDEN_UNATTENDED: '',
      CLAUDE_UNATTENDED: '',
    };
    let stdout = '';
    let exitCode = 0;
    try {
      stdout = execFileSync(process.execPath, [resolve(__dirname, '../../dist/index.cjs')], {
        input,
        env,
        encoding: 'utf-8',
        timeout: 10000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      stdout = err.stdout ?? '';
      exitCode = err.status ?? 1;
    }
    let decision: string | undefined;
    let reason: string | undefined;
    try {
      const output = JSON.parse(stdout)?.hookSpecificOutput;
      decision = output?.permissionDecision;
      reason = output?.permissionDecisionReason;
    } catch {
      decision = undefined;
    }
    return { decision, reason, exitCode };
  }

  it('depth 150, sudo literally inside the nesting, is denied end-to-end at the hook level', () => {
    const { decision, exitCode } = runHook(sudoNestedInBraces(150));
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('depth 200 (boundary: not too-deep), sudo literally inside the nesting, is still denied', () => {
    const { decision, exitCode } = runHook(sudoNestedInBraces(200));
    expect(decision).toBe('deny');
    expect(exitCode).toBe(2);
  }, 10000);

  it('depth 201 (boundary: too-deep), sudo unreachable, asks as unparseable rather than allowing', () => {
    const { decision, reason, exitCode } = runHook(sudoNestedInBraces(201));
    expect(decision).toBe('ask');
    expect(reason).toContain('unparseable command');
    expect(exitCode).toBe(0);
  }, 10000);

  it('returns a too-deep parse-error result past MAX_NESTING_DEPTH (200)', () => {
    const result = parseCommand(brace(500));
    expect(result.parseError).toBe(true);
    expect(result.tooDeep).toBe(true);
    expect(result.commands).toEqual([]);
  });

  it('marks a RangeError thrown by parse/walkNode as too-deep too, even below the depth cap', async () => {
    // The scan can be bypassed (quoted or case closers, nested if), so a
    // RangeError that reaches parseCommand by any other means must still be
    // treated as too-deep - exercised here on a short, well-under-the-cap
    // input via a mocked unbash that throws RangeError, independent of the
    // (){}[]-counting scan.
    vi.resetModules();
    vi.doMock('unbash', () => ({
      parse: () => {
        throw new RangeError('Maximum call stack size exceeded');
      },
    }));
    const { parseCommand: parseCommandWithThrowingParse } = await import('../parser');
    const result = parseCommandWithThrowingParse('echo hi');
    expect(result.parseError).toBe(true);
    expect(result.tooDeep).toBe(true);
    vi.doUnmock('unbash');
    vi.resetModules();
  });

  it('marks a RangeError thrown while walking the parsed statements (not from parse itself) as too-deep', async () => {
    // Distinct from the test above: there parse() itself throws. Here parse()
    // succeeds and returns an AST, but the `for (const stmt of ast.commands)
    // walkNode(...)` loop throws RangeError while iterating - exercising the
    // parser's second, separate catch site around that loop.
    vi.resetModules();
    vi.doMock('unbash', () => ({
      parse: () => ({
        get commands(): never {
          throw new RangeError('Maximum call stack size exceeded');
        },
      }),
    }));
    const { parseCommand: parseCommandWithThrowingWalk } = await import('../parser');
    const result = parseCommandWithThrowingWalk('echo hi');
    expect(result.parseError).toBe(true);
    expect(result.tooDeep).toBe(true);
    vi.doUnmock('unbash');
    vi.resetModules();
  });
});
