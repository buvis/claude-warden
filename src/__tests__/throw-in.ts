import { writeFileSync } from 'fs';
import { join } from 'path';

// The hook is one bundle, so no module export can be mocked. A --require
// preload rewrites the bundle source as Node compiles it, inserting a
// throw at the top of the named function.
export function throwIn(bundlePath: string, fnName: string, dir: string): NodeJS.ProcessEnv {
  const preload = join(dir, `throw-${fnName}.cjs`);
  writeFileSync(preload, [
    "const Module = require('module');",
    'const orig = Module.prototype._compile;',
    'Module.prototype._compile = function (content, filename) {',
    `  if (filename === ${JSON.stringify(bundlePath)}) {`,
    `    const at = content.indexOf(${JSON.stringify(`function ${fnName}(`)});`,
    `    if (at === -1) throw new Error('throw-sim: ${fnName} not found in bundle');`,
    "    const brace = content.indexOf('{', at) + 1;",
    `    content = content.slice(0, brace) + 'throw new Error("simulated ${fnName} failure");' + content.slice(brace);`,
    '  }',
    '  return orig.call(this, content, filename);',
    '};',
  ].join('\n'));
  return { NODE_OPTIONS: `--require ${preload}` };
}
