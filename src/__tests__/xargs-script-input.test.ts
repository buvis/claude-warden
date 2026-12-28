import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseCommand } from '../parser';
import { evaluate } from '../evaluator';
import { DEFAULT_CONFIG } from '../defaults';

const XARGS_REASON = 'xargs can change the script with its input';

let cwd: string;

beforeAll(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'warden-xargs-')));
  writeFileSync(join(cwd, 'safe.py'), 'print(1)\n');
  writeFileSync(join(cwd, 'safe.js'), 'console.log(1)\n');
  writeFileSync(join(cwd, 'safe.pl'), 'print 1;\n');
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function judge(command: string, config = structuredClone(DEFAULT_CONFIG)) {
  return evaluate(parseCommand(command), config, 0, cwd);
}

function reasons(result: ReturnType<typeof judge>) {
  return [result.reason, ...result.details.map((d) => d.reason)].join('\n');
}

function repeated(word: string, count: number) {
  return `xargs echo ${Array(count).fill(word).join(' ')}`;
}

describe('input of xargs that can change the script of an interpreter', () => {
  it.each([
    'echo --require=./evil.js | xargs node -e "console.log(1)"',
    'xargs -a list.txt perl -e "print 1;"',
    'xargs perl -ne "print"',
    'xargs perl safe.pl',
    'xargs perl -n safe.pl',
    'xargs -I{} perl -n safe.pl {}',
    'xargs --replace env python3 -c "print({})"',
    'xargs --eof -I{} python3 -c "print({})"',
    'xargs --max-lines -I{} python3 -c "print({})"',
    'xargs -I% python3 -c "print(%)"',
    repeated('node', 9),
    'xargs env node -e "console.log(1)"',
    'xargs timeout 5 /usr/bin/node -e "console.log(1)"',
    'xargs npx tsx -e "console.log(1)"',
    'xargs npx -p node tsx -e "console.log(1)"',
    'xargs env A=/usr/bin/python3 node -e "console.log(1)"',
    'xargs node --test safe.js',
    'xargs ruby -v',
    'xargs -I{} python3 -c "print({})"',
    'xargs --replace={} python3 -c "print({})"',
    'xargs -I {} python3 -c "print({})"',
    'xargs -I{} -I% python3 -c "print(%)"',
    'xargs -I{} /usr/bin/python3 -c "print({})"',
    'xargs ts-node -e "console.log(1)"',
  ])('asks and names the xargs input: %s', (cmd) => {
    const result = judge(cmd);
    expect(result.decision).toBe('ask');
    expect(reasons(result)).toContain(XARGS_REASON);
  });

  it.each([
    'xargs -Iecho env echo safe.py',
    'xargs perl -e',
    'xargs node -e',
    'xargs python3 -c',
    'xargs -I safe python3 safe.py',
    'xargs -I{} python3 -W {} -c "print(1)"',
    'xargs -I{} python3 {}',
    'xargs -I% python3 -m %',
  ])('asks: %s', (cmd) => {
    expect(judge(cmd).decision).toBe('ask');
  });

  it.each([
    ['perl', 'xargs perl -e'],
    ['node', 'xargs node -e'],
    ['python3', 'xargs python3 -c'],
  ])('asks for a missing inline text also when the user always allows %s', (name, cmd) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.layers.unshift({ alwaysAllow: [name], alwaysDeny: [], rules: [] });
    const result = judge(cmd, config);
    expect(result.decision).toBe('ask');
    expect(reasons(result)).toContain(XARGS_REASON);
  });

  it.each([
    'xargs python3 -c "print(1)"',
    'xargs python3 -c "print({})"',
    'xargs -I{} python3 -c "print(1)" {}',
    'xargs python3 safe.py',
    'xargs node safe.js',
    'xargs -I{} python3 safe.py {}',
    `xargs sh -c 'node -e "console.log(1)"'`,
    'xargs -n1 echo',
    'xargs -I% echo %',
    'xargs --max-lines echo a',
    'xargs --max-lines=2 echo a',
    repeated('python3', 8),
  ])('allows input that cannot change the script: %s', (cmd) => {
    expect(judge(cmd).decision).toBe('allow');
  });

  it.each([
    'echo --require=./evil.js | xargs node -e "console.log(1)"',
    'xargs --replace env node -e "console.log(1)"',
  ])('keeps the deny of a user rule for the inner command: %s', (cmd) => {
    const config = structuredClone(DEFAULT_CONFIG);
    config.layers.unshift({
      alwaysAllow: [],
      alwaysDeny: [],
      rules: [{ command: 'node', default: 'deny' }],
    });
    expect(judge(cmd, config).decision).toBe('deny');
  });

  it('asks in less than 1 second for 20000 words with an interpreter name', () => {
    const command = repeated('node', 20000);
    const start = performance.now();
    const result = judge(command);
    const elapsed = performance.now() - start;
    expect(result.decision).toBe('ask');
    expect(elapsed).toBeLessThan(1000);
  });
});
