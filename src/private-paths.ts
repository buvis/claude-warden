import { realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';

export interface PrivateCommandRule {
  command: string;
  allowSubcommands?: string[];
  valueFlags?: string[];
}

export interface PrivatePathsConfig {
  roots: string[];           // home-expanded, lexical absolute form
  rootsReal: string[];       // realpathLenient() of each root, same order/index
  commands: PrivateCommandRule[];
}

const HOME_PREFIX = /^(~|\$HOME|\$\{HOME\})\//;

function expandHome(root: string, home: string | undefined): string {
  if (!home) return root;
  if (root === '~') return home;
  return root.replace(HOME_PREFIX, `${home}/`);
}

// Real path of the deepest existing ancestor, plus the missing tail.
function realpathLenient(p: string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(head), ...tail);
    } catch {
      const parent = dirname(head);
      if (parent === head) return p;
      tail.unshift(basename(head));
      head = parent;
    }
  }
}

/** Parse `raw.privatePaths`; returns the config plus any warnings (empty roots/commands is a no-op config). */
export function parsePrivatePaths(
  raw: unknown,
  env: NodeJS.ProcessEnv,
): { config: PrivatePathsConfig; warnings: string[] } {
  const config: PrivatePathsConfig = { roots: [], rootsReal: [], commands: [] };
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object') return { config, warnings };
  const obj = raw as Record<string, unknown>;

  const roots = Array.isArray(obj.roots) ? obj.roots : [];
  roots.forEach((entry, i) => {
    if (typeof entry !== 'string') {
      warnings.push(`privatePaths.roots[${i}]: root is not a string, skipping`);
      return;
    }
    const expanded = expandHome(entry, env.HOME);
    if (!isAbsolute(expanded)) {
      warnings.push(`privatePaths.roots[${i}]: root ${JSON.stringify(entry)} is not absolute, skipping`);
      return;
    }
    const root = resolve(expanded);
    config.roots.push(root);
    config.rootsReal.push(realpathLenient(root));
  });

  const commands = Array.isArray(obj.commands) ? obj.commands : [];
  for (const entry of commands) {
    if (!entry || typeof entry !== 'object') continue;
    const rule = entry as Record<string, unknown>;
    if (typeof rule.command !== 'string' || rule.command === '') continue;
    config.commands.push({
      command: rule.command,
      allowSubcommands: Array.isArray(rule.allowSubcommands) ? rule.allowSubcommands : [],
      valueFlags: Array.isArray(rule.valueFlags) ? rule.valueFlags : [],
    });
  }

  return { config, warnings };
}
