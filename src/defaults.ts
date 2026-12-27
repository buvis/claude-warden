import { homedir } from 'os';
import { join } from 'path';
import { DANGEROUS_EXEC_ENV_PATTERN } from './env-danger';
import { SHELL_INTERPRETERS } from './shells';
import type { WardenConfig, CommandRule, ArgPattern } from './types';

// --- Shared patterns for Node.js ecosystem ---

const SAFE_DEV_TOOLS = [
  'jest', 'vitest', 'tsc', 'tsgo', 'eslint', 'prettier', 'mkdirp', 'concurrently',
  'turbo', 'next', 'nuxt', 'vite', 'astro', 'playwright', 'cypress',
  'mocha', 'nyc', 'c8', 'ts-jest', 'tsup', 'esbuild', 'rollup', 'webpack',
  'prisma', 'drizzle-kit', 'typeorm', 'knex', 'sequelize-cli',
  'tailwindcss', 'postcss', 'autoprefixer', 'lint-staged', 'husky',
  'changeset', 'semantic-release', 'lerna', 'nx',
  'create-react-app', 'create-next-app', 'create-vite', 'degit',
  'storybook', 'wrangler', 'netlify', 'vercel', 'json', 'biome',
];

const SCRIPT_RUNNERS = ['nodemon'];

const REGISTRY_OPS = ['publish', 'unpublish', 'deprecate', 'owner', 'access', 'token', 'adduser', 'login', 'logout'];

const SAFE_PKG_MANAGER_CMDS = [
  'install', 'add', 'remove', 'uninstall', 'update', 'upgrade', 'outdated',
  'ls', 'list', 'run', 'test', 'start', 'build', 'init', 'create',
  'info', 'view', 'show', 'why', 'pack', 'cache', 'config', 'get', 'set',
  'version', 'help', 'exec', 'dedupe', 'prune', 'audit', 'completion', 'whoami',
  // Common script aliases (run implicitly by npm/pnpm/yarn/bun)
  'typecheck', 'type-check', 'lint', 'format', 'check', 'check-types',
  'test:unit', 'test:e2e', 'test:watch', 'lint:fix',
];

const PERSISTENCE_FILE_ARG =
  '(\\S*(\\.bashrc|\\.zshrc|\\.profile|\\.bash_profile|\\.zprofile)|\\S*\\.ssh/authorized_keys|\\S*\\.config/fish/config\\.fish)';

const VERSION_HELP_FLAGS: ArgPattern = {
  match: { anyArgMatches: ['^--(version|help)$', '^-[vh]$'] },
  decision: 'allow',
  description: 'Version/help flags',
};

function anyArgMatchesPattern(items: string[]): string {
  return `^(${items.join('|')})$`;
}

function safeDevToolsPattern(): ArgPattern {
  return {
    match: { anyArgMatches: [anyArgMatchesPattern(SAFE_DEV_TOOLS)] },
    decision: 'allow',
    description: 'Well-known dev tools',
  };
}

function scriptRunnersPattern(): ArgPattern {
  return {
    match: { anyArgMatches: [anyArgMatchesPattern(SCRIPT_RUNNERS)] },
    decision: 'ask',
    reason: 'runs arbitrary code',
  };
}

function registryOpsPattern(): ArgPattern {
  return {
    match: { anyArgMatches: [anyArgMatchesPattern(REGISTRY_OPS)] },
    decision: 'ask',
    reason: 'modifies package registry',
  };
}

function pkgManagerRule(command: string, extraSafeCmds: string[] = []): CommandRule {
  const safeCmds = [...SAFE_PKG_MANAGER_CMDS, ...extraSafeCmds];
  return {
    command,
    default: 'ask',
    argPatterns: [
      registryOpsPattern(),
      {
        match: { anyArgMatches: [anyArgMatchesPattern(safeCmds)] },
        decision: 'allow',
        description: `Standard ${command} commands`,
      },
      safeDevToolsPattern(),
      VERSION_HELP_FLAGS,
    ],
  };
}

function pkgRunnerRule(command: string): CommandRule {
  return {
    command,
    default: 'ask',
    argPatterns: [
      safeDevToolsPattern(),
      scriptRunnersPattern(),
      VERSION_HELP_FLAGS,
    ],
  };
}

/**
 * Stub rule for a transparent command-runner (command/env/time/timeout/nohup/nice/watch).
 * No argPatterns: the real judgment happens in trySubcommandRunner's evaluateRunnerCommand
 * (PRD 00023), which runs before this rule in RESOLVE_LAYERS. This stub's own 'ask' default
 * is reached only when that evaluator returns null (no inner command present) - it exists so
 * collectMergedRule is non-null for these names, closing the AUTO_ALLOW_LAYERS bypass via
 * chainResolvedBinary/localBinary that a bare alwaysAllow removal would otherwise reopen.
 */
function transparentRunnerRule(command: string): CommandRule {
  return { command, default: 'ask' };
}

export const DEFAULT_TEMP_SCRIPT_DIR = '/tmp';

export function buildDefaultSessionGuidance(tempScriptDir: string): string {
  return [
    'Claude Warden is active. It filters Bash commands against safety rules and may ask or deny.',
    '',
    '- For JSON in shell pipelines, prefer `jq` (auto-allowed) over `python3 -c` / `node -e`.',
    `- For multi-line logic, save a temp script under \`${tempScriptDir}/\` (e.g. \`${tempScriptDir}/warden-task.sh\`) or add a \`package.json\` script rather than inline \`bash -c\` / \`node -e\`. Avoid polluting the repo with throwaway scripts.`,
    '- Use `warden probe 10 <command> [args...]` for a single foreground process that can be discarded. It stops only its direct child. Avoid wrappers, package scripts, daemons and persistent services. If the CLI is unavailable, use the timeout of the calling tool.',
    '- When Warden denies or asks, read the reason - it often names the preferred alternative.',
    '- To permanently allow a specific command, run `/warden:allow <cmd>`. To temporarily bypass filtering, `/warden:yolo`.',
  ].join('\n');
}

export const DEFAULT_SESSION_GUIDANCE = buildDefaultSessionGuidance(DEFAULT_TEMP_SCRIPT_DIR);

export const DEFAULT_CONFIG: WardenConfig = {
  defaultDecision: 'ask',
  projectCliDefault: 'ask',
  askOnSubshell: true,
  notifyOnAsk: true,
  notifyOnDeny: true,
  audit: true,
  auditPath: join(homedir(), '.claude', 'warden-audit.jsonl'),
  // Stays false by design (PRD 00011): this flag is global, so true would log every
  // allow across all ~100 always-allow commands (every ls/cat/grep), adding hot-path I/O
  // and churning the 5MB rotation. The script-allow safety hole is closed by the scanner's
  // positive safe-shape gate, not by logging; users who want allow-path visibility opt in
  // with one line. See docs/guide/defaults.md "Script content scanning".
  auditAllowDecisions: false,
  trustedRemotes: [],
  targetPolicies: [],

  layers: [{
    builtin: true,
    alwaysAllow: [
      // Read-only file operations
      'cat', 'head', 'tail', 'less', 'more', 'wc', 'uniq',
      'diff', 'comm', 'cut', 'paste', 'tr', 'fold', 'expand', 'unexpand',
      'column', 'rev', 'tac', 'nl', 'od', 'xxd', 'file', 'stat',
      // Search/find
      // fd is not here: its -x/--exec runs commands (judged in subcommand-runner).
      'grep', 'egrep', 'fgrep', 'ag', 'ack',
      'locate', 'which', 'whereis', 'type',
      // Directory listing
      'ls', 'dir', 'tree', 'exa', 'eza', 'lsd',
      // Path/string utilities
      'basename', 'dirname', 'realpath', 'readlink',
      'echo', 'printf', 'true', 'false', 'test', '[',
      // Date/time
      'date', 'cal',
      // Environment info
      'printenv', 'uname', 'hostname', 'whoami', 'id', 'pwd',
      // Process viewing (read-only)
      'ps', 'top', 'htop', 'uptime', 'free', 'df', 'du', 'lsof',
      // Text processing
      'jq', 'yq', 'seq',
      // Network diagnostics (read-only)
      'nslookup', 'dig', 'host', 'ping', 'traceroute', 'mtr',
      'netstat', 'ss', 'ifconfig', 'ip', 'arp',
      // Pagers and formatters
      'bat', 'pygmentize', 'highlight',
      // Terminal
      'stty', 'tput', 'reset', 'clear',
      // System/hardware info
      'lscpu', 'lsblk', 'lsusb', 'lspci', 'lsmod', 'dmesg',
      'sw_vers', 'system_profiler', 'hostinfo',
      'lsb_release', 'hostnamectl', 'arch', 'getconf',
      // User/group info
      'groups', 'getent', 'w', 'last', 'lastlog', 'finger', 'users',
      // Process info
      'pgrep', 'pidof', 'jobs',
      // Compression/archive
      'gzip', 'gunzip', 'bzip2', 'bunzip2', 'xz', 'unxz',
      'unzip', '7z', 'zcat', 'bzcat', 'xzcat',
      'zless', 'zmore', 'zgrep',
      // Clipboard
      'pbcopy', 'pbpaste', 'xclip', 'xsel', 'wl-copy', 'wl-paste',
      // Binary analysis
      'strings', 'nm', 'objdump', 'readelf', 'ldd', 'otool', 'size',
      // macOS utilities (read-only)
      'mdfind', 'mdls',
      'xcode-select',
      'networkQuality',
      // Misc safe
      'cd', 'pushd', 'popd', 'dirs', 'unset',
      'sleep', 'wait',
      // Control-flow builtins: they only end a loop, a function or the shell itself
      'break', 'continue', 'exit', 'return',
      'md5', 'md5sum', 'sha256sum', 'shasum', 'cksum',
      'base64',
      'locale',
      'numfmt', 'factor', 'bc',
    ],

    alwaysDeny: [
      'sudo', 'su', 'doas',
      'eval',
      'mkfs', 'mkfs.*', 'fdisk', 'dd',
      'shutdown', 'reboot', 'halt', 'poweroff',
      'iptables', 'ip6tables', 'nft',
      'useradd', 'userdel', 'usermod', 'groupadd', 'groupdel',
      'crontab',
      'systemctl', 'service', 'launchctl',
      'wipefs', 'shred',
    ],

    rules: [
      // --- CLI tools ---
      {
        command: 'claude',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^--(version|help)$', '^-[vh]$'] }, decision: 'allow', description: 'Version/help flags' },
          { match: { argsMatch: ['^plugin(s)?\\s+(list|help|validate|marketplace\\s+(list|help))\\b'] }, decision: 'allow', description: 'Read-only plugin commands' },
        ],
      },

      // --- Shell builtins ---
      {
        command: 'export',
        default: 'allow',
        argPatterns: [
          {
            match: { anyArgMatches: [DANGEROUS_EXEC_ENV_PATTERN] },
            decision: 'ask',
            description: 'Env vars that control library loading or command execution',
          },
          {
            match: { anyArgMatches: [
              '^PATH=.*\\$(PATH|\\{PATH\\})',
            ]},
            decision: 'allow',
            description: 'PATH extension (preserves existing PATH)',
          },
          {
            // Excludes the PATH-preserving form above by negative lookahead —
            // under most-restrictive-wins merge, an overlapping broad pattern
            // must not out-rank a narrower allow for the SAME invocation.
            match: { anyArgMatches: [
              '^PATH=(?!.*\\$(PATH|\\{PATH\\}))',
            ]},
            decision: 'ask',
            description: 'PATH replacement (drops existing PATH)',
          },
        ],
      },

      // --- Shell sourcing ---
      ...['source', '.'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [
          {
            match: { anyArgMatches: [
              '(\\.bashrc|\\.zshrc|\\.profile|\\.bash_profile|\\.zprofile|\\.shrc)$',
              'nvm\\.sh$',
              '\\.envrc$',
              '\\.env$',
            ]},
            decision: 'allow',
            description: 'Common shell config and env files',
          },
          {
            match: { noArgs: true },
            decision: 'deny',
            reason: 'missing file argument',
          },
        ],
      })),

      // --- Shell interpreters ---
      ...[...SHELL_INTERPRETERS].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^--(version|help)$'] }, decision: 'allow', description: 'Version/help flags' },
        ],
      })),

      // --- Node.js ecosystem ---
      { command: 'node', default: 'ask' },
      { command: 'tsx', default: 'ask' },
      { command: 'ts-node', default: 'ask' },
      // npx / bunx - package runners
      pkgRunnerRule('npx'),
      pkgRunnerRule('bunx'),
      pkgRunnerRule('pnpx'),
      // Transparent command-runners (PRD 00023) - judged by their inner command via
      // trySubcommandRunner, which runs before this rule's own default is ever reached.
      // The stub exists so collectMergedRule is non-null, which stops chainResolvedBinary/
      // localBinary from auto-allowing these names before the specialized evaluator runs.
      transparentRunnerRule('command'),
      transparentRunnerRule('env'),
      transparentRunnerRule('time'),
      transparentRunnerRule('timeout'),
      transparentRunnerRule('warden'),
      transparentRunnerRule('nohup'),
      transparentRunnerRule('nice'),
      transparentRunnerRule('watch'),
      // npm / pnpm / yarn - package managers
      pkgManagerRule('npm', ['ci', 'search', 'explain', 'prefix', 'root', 'fund', 'doctor', 'diff', 'pkg', 'query', 'shrinkwrap']),
      pkgManagerRule('pnpm', ['store', 'fetch', 'doctor', 'patch', '--filter', '-F', '--recursive', '-r', '--workspace-root', '-w']),
      pkgManagerRule('yarn', ['up', 'dlx', 'workspaces']),
      // bun - runtime + package manager
      {
        command: 'bun',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: [anyArgMatchesPattern([...SAFE_PKG_MANAGER_CMDS, 'ci', 'pm', 'x', 'link', 'unlink'])], }, decision: 'allow', description: 'Standard bun commands' },
          safeDevToolsPattern(),
          scriptRunnersPattern(),
          VERSION_HELP_FLAGS,
        ],
      },

      // --- Python ---
      ...['python', 'python3'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
      })),
      { command: 'pip', default: 'allow' },
      { command: 'pip3', default: 'allow' },
      {
        command: 'uv',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^publish$'] }, decision: 'ask', reason: 'publishes to PyPI' },
          { match: { anyArgMatches: [anyArgMatchesPattern([
            'pip', 'venv', 'init', 'add', 'remove', 'lock', 'sync', 'tree',
            'cache', 'self', 'version', 'help', 'python', 'export',
          ])] }, decision: 'allow', description: 'Safe uv subcommands' },
          VERSION_HELP_FLAGS,
        ],
      },
      { command: 'pipx', default: 'ask' },

      // --- Git ---
      {
        command: 'git',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^--no-verify$'] }, decision: 'deny', reason: '--no-verify bypasses git hooks' },
          { match: { argsMatch: ['^commit(\\s.+)?\\s-n(\\s|$)', '^commit(\\s.+)?\\s-n[a-zA-Z]'] }, decision: 'deny', reason: '-n on git commit bypasses hooks' },
          { match: { argsMatch: ['(^|\\s)-c\\s+core\\.hooksPath\\s*='] }, decision: 'deny', reason: 'overriding core.hooksPath bypasses git hooks' },
          { match: { argsMatch: [
            '(^|\\s)-c\\s*(core\\.(pager|editor|sshCommand|fsmonitor)|alias\\.[^\\s=]+|credential\\.helper|diff\\.external)\\s*=',
            '(^|\\s)--config-env\\s*=?\\s*(core\\.(pager|editor|sshCommand|fsmonitor)|alias\\.[^\\s=]+|credential\\.helper|diff\\.external)\\s*=',
          ] }, decision: 'ask', reason: '-c sets a config key that can run a program' },
          { match: { argsMatch: ['push\\s+--force', 'push\\s+-f\\b'] }, decision: 'ask', reason: 'force push overwrites remote history' },
          { match: { argsMatch: ['reset\\s+--hard'] }, decision: 'ask', reason: 'hard reset discards uncommitted changes' },
          { match: { anyArgMatches: ['^clean$'] }, decision: 'ask', reason: 'removes untracked files' },
        ],
      },
      {
        command: 'gh',
        default: 'allow',
        argPatterns: [
          { match: { argsMatch: ['repo\\s+delete', 'repo\\s+archive'] }, decision: 'ask', reason: 'destructive repo operation' },
        ],
      },

      // --- Build tools ---
      { command: 'make', default: 'allow' },
      { command: 'cmake', default: 'allow' },
      {
        command: 'cargo',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^(publish|login|logout|owner|yank)$'] }, decision: 'ask', reason: 'Registry modification' },
        ],
      },
      {
        command: 'go',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^generate$'] }, decision: 'ask', reason: 'runs arbitrary commands' },
        ],
      },
      { command: 'rustup', default: 'allow' },
      { command: 'tsc', default: 'allow' },
      { command: 'tsgo', default: 'allow' },
      { command: 'turbo', default: 'allow' },
      { command: 'nx', default: 'allow' },
      { command: 'lerna', default: 'allow' },

      // --- Docker ---
      {
        command: 'docker',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^(ps|images|logs|inspect|stats|top|version|info)$'] }, decision: 'allow', description: 'Read-only docker commands' },
          { match: { anyArgMatches: ['^(build|run|compose|exec|pull|stop|start|restart|create)$'] }, decision: 'ask', reason: 'modifies Docker state' },
          { match: { anyArgMatches: ['^(system\\s+prune|container\\s+prune|image\\s+prune)$'] }, decision: 'ask', reason: 'prunes Docker resources' },
        ],
      },
      { command: 'docker-compose', default: 'ask' },
      {
        command: 'kubectl',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^(get|describe|logs|top|explain|api-resources|api-versions|version|config|cluster-info)$'] }, decision: 'allow', description: 'Read-only kubectl commands' },
          { match: { anyArgMatches: ['^(delete|drain|cordon|taint)$'] }, decision: 'ask', reason: 'destructive cluster operation' },
          VERSION_HELP_FLAGS,
        ],
      },

      // --- Potentially dangerous text/file tools ---
      // `find` is handled specially in the evaluator (recursive -exec evaluation)
      {
        command: 'sed',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^-i$', '^-i\\b', '^--in-place'] }, decision: 'ask', reason: 'modifies files in place' },
        ],
      },
      {
        command: 'awk',
        default: 'allow',
        argPatterns: [
          { match: { argsMatch: ['system\\s*\\(', '\\|\\s*getline', 'print\\s*>'] }, decision: 'ask', reason: 'awk system() or file output' },
        ],
      },
      {
        command: 'xargs',
        default: 'ask',
        argPatterns: [
          { match: { noArgs: true }, decision: 'allow', description: 'xargs with no args runs echo (safe)' },
        ],
      },
      {
        command: 'tee',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^/(etc|usr|var|sys|proc|boot|root|lib)'] }, decision: 'ask', reason: 'writes to system directory' },
        ],
      },
      {
        command: 'openssl',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^(enc|rsautl|pkeyutl|smime|cms)$'] }, decision: 'ask', reason: 'encryption/signing' },
        ],
      },

      // --- File operations ---
      {
        command: 'rm',
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^-[^\\s]*r[^\\s]*f$|^-[^\\s]*f[^\\s]*r$'] }, decision: 'ask', reason: 'recursive force delete' },
          { match: { anyArgMatches: ['^-[^\\s]*r'] }, decision: 'ask', reason: 'Recursive delete' },
          { match: { argCount: { min: 1, max: 3 }, not: false }, decision: 'allow', description: 'Deleting a small number of non-recursive files' },
        ],
      },
      { command: 'mkdir', default: 'allow' },
      { command: 'touch', default: 'allow' },
      { command: 'mktemp', default: 'allow' },
      { command: 'cp', default: 'allow' },
      { command: 'mv', default: 'allow' },
      { command: 'ln', default: 'allow' },
      {
        command: 'chmod',
        default: 'ask',
        argPatterns: [
          { match: { argsMatch: ['-R\\s+777'] }, decision: 'deny', reason: 'recursive world-writable permissions' },
        ],
      },
      { command: 'chown', default: 'ask' },

      // --- Compression/archive ---
      {
        command: 'zip',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^-TT.'] }, decision: 'ask', reason: 'runs a custom test command' },
          { match: { argsMatch: ['(^|\\s)-TT\\s+\\S'] }, decision: 'ask', reason: 'runs a custom test command' },
        ],
      },
      {
        command: 'tar',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^--to-command=', '^-[a-zA-Z]*I[a-zA-Z]*', '^--use-compress-program='] }, decision: 'ask', reason: 'runs an external program' },
          { match: { argsMatch: ['(^|\\s)-[a-zA-Z]*I[a-zA-Z]*(\\s|$)', '(^|\\s)--use-compress-program\\s+\\S', '(^|\\s)--to-command\\s+\\S'] }, decision: 'ask', reason: 'runs an external program' },
          { match: { anyArgMatches: ['^--checkpoint-action=exec='] }, decision: 'ask', reason: 'runs a program at checkpoints' },
          { match: { argsMatch: ['(^|\\s)--checkpoint-action\\s+exec='] }, decision: 'ask', reason: 'runs a program at checkpoints' },
        ],
      },

      // --- Text processing ---
      {
        command: 'rg',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^--pre='] }, decision: 'ask', reason: 'runs a preprocessor command' },
          { match: { argsMatch: ['(^|\\s)--pre\\s+\\S'] }, decision: 'ask', reason: 'runs a preprocessor command' },
        ],
      },
      {
        command: 'fzf',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: [':[a-z-]*[([{<~]', '^--preview='] }, decision: 'ask', reason: 'binds a shell command' },
          { match: { argsMatch: ['(^|\\s)--preview\\s+\\S'] }, decision: 'ask', reason: 'binds a shell command' },
        ],
      },
      {
        command: 'sort',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^--compress-program='] }, decision: 'ask', reason: 'runs an external compressor' },
          { match: { argsMatch: ['(^|\\s)--compress-program\\s+\\S'] }, decision: 'ask', reason: 'runs an external compressor' },
          { match: { argsMatch: [`-o\\s+${PERSISTENCE_FILE_ARG}`] }, decision: 'ask', reason: 'writes output to a shell startup/auth file' },
        ],
      },

      // --- Math ---
      {
        command: 'dc',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['!'] }, decision: 'ask', reason: 'dc ! runs a shell command' },
          { match: { argsMatch: ['!'] }, decision: 'ask', reason: 'dc ! runs a shell command' },
        ],
      },

      // --- Version managers ---
      ...[
        { cmd: 'nvm', verbs: ['exec', 'run'] },
        { cmd: 'fnm', verbs: ['exec'] },
        { cmd: 'rbenv', verbs: ['exec'] },
        { cmd: 'pyenv', verbs: ['exec'] },
      ].map(({ cmd, verbs }): CommandRule => ({
        command: cmd,
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: [anyArgMatchesPattern(verbs)] }, decision: 'ask', reason: 'exec/run executes another program' },
        ],
      })),

      // --- Shell builtins ---
      { command: 'hash', default: 'allow', argPatterns: [
        { match: { anyArgMatches: ['^-p$'] }, decision: 'ask', reason: 'rewrites command name resolution' },
      ] },
      { command: 'alias', default: 'allow', argPatterns: [
        { match: { noArgs: true }, decision: 'allow', description: 'Listing aliases' },
        { match: { argCount: { min: 1 } }, decision: 'ask', reason: 'defines or overrides an alias' },
      ] },
      { command: 'set', default: 'allow', argPatterns: [
        { match: { noArgs: true }, decision: 'allow', description: 'Listing shell variables' },
        { match: { anyArgMatches: ['^[+-][a-zA-Z]+$'] }, decision: 'allow', description: 'Toggling shell options' },
        { match: { anyArgMatches: ['^[A-Za-z_][A-Za-z0-9_]*='] }, decision: 'ask', reason: 'sets a variable, possibly PATH or a function' },
      ] },

      // --- Output-to-arbitrary-path persistence guards ---
      // Single source for the persistence-file operand shape, reused below instead
      // of repeating the path list at every -o/--out call site.
      ...['plutil', 'iconv'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'allow',
        argPatterns: [
          { match: { argsMatch: [`-o\\s+${PERSISTENCE_FILE_ARG}`] }, decision: 'ask', reason: 'writes output to a shell startup/auth file' },
        ],
      })),
      {
        command: 'sips',
        default: 'allow',
        argPatterns: [
          { match: { argsMatch: [`(-o|--out)\\s+${PERSISTENCE_FILE_ARG}`] }, decision: 'ask', reason: 'writes output to a shell startup/auth file' },
        ],
      },

      // --- ImageMagick ---
      ...['magick', 'convert', 'mogrify', 'composite', 'montage', 'compare', 'conjure', 'stream', 'identify'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^(msl|ephemeral|https?|ftp|shtml|text|mvg):', '^\\|'] }, decision: 'ask', reason: 'coder reads a URL/pipe/script source' },
        ],
      })),

      // --- Documentation ---
      { command: 'man', default: 'allow', argPatterns: [
        // -P/--pager, -H/--html (browser) and -C/--config-file, glued, bundled or abbreviated
        { match: { anyArgMatches: ['^-[a-zA-Z]*[PHC]', '^--(pag|ht|co)'] }, decision: 'ask', reason: 'runs a custom pager, browser or config file' },
        // The macOS man script passes the page path through eval
        { match: { anyArgMatches: ['["`]|\\$\\('] }, decision: 'ask', reason: 'page name holds shell syntax' },
      ] },

      // --- System info/config ---
      { command: 'sysctl', default: 'allow', argPatterns: [
        { match: { anyArgMatches: ['^-w$'] }, decision: 'ask', reason: 'writes kernel parameters' },
      ] },
      { command: 'mdutil', default: 'allow', argPatterns: [
        { match: { anyArgMatches: ['^-i$', '^-E$'] }, decision: 'ask', reason: 'changes or erases the Spotlight index' },
      ] },
      { command: 'localedef', default: 'allow', argPatterns: [
        { match: { argCount: { min: 1 } }, decision: 'ask', reason: 'compiles and installs locale data' },
      ] },

      // --- Developer tool launchers ---
      {
        // anyArgMatches tests every argument independently of position, so
        // `xcrun ./x --version` matched the version flag even though ./x is the
        // program actually being run. argsMatch anchors to the first argument.
        command: 'xcrun',
        default: 'ask',
        argPatterns: [
          { match: { argsMatch: [
            '^--(find|show-sdk-path|show-sdk-version|show-sdk-platform-path|version)(\\s|$)',
            '^(-h|--help)(\\s|$)',
          ] }, decision: 'allow', description: 'Read-only xcrun queries' },
        ],
      },
      {
        command: 'xcodebuild',
        default: 'ask',
        argPatterns: [
          { match: { argsMatch: ['^-(list|showsdks|showBuildSettings|version)(\\s|$)'] }, decision: 'allow', description: 'Read-only xcodebuild queries' },
        ],
      },

      // --- Network ---
      {
        command: 'nmap',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: ['^--script='] }, decision: 'ask', reason: 'NSE scripts can run commands' },
          { match: { argsMatch: ['(^|\\s)--script\\s+\\S'] }, decision: 'ask', reason: 'NSE scripts can run commands' },
          { match: { anyArgMatches: [`^-o[A-Z]${PERSISTENCE_FILE_ARG}`] }, decision: 'ask', reason: 'writes output to a shell startup/auth file' },
          { match: { argsMatch: [`-o[A-Z]\\s+${PERSISTENCE_FILE_ARG}`] }, decision: 'ask', reason: 'writes output to a shell startup/auth file' },
        ],
      },
      {
        command: 'curl',
        default: 'allow',
        argPatterns: [
          { match: { anyArgMatches: [
            '^-d@', '^--data(-binary|-raw|-urlencode)?=@', '^--data-urlencode=.*@',
            '^-F.*=@', '^--form(-string)?=.*=@',
            '^-T$', '^-T\\S', '^--upload-file$',
            '^-K.', '^--config=', '^--json=@',
          ] }, decision: 'ask', reason: 'reads a local file to send' },
          { match: { argsMatch: [
            // Bundled short-flag clusters (e.g. `-sd @file`, `-sF name=@file`) -
            // require an `@` marker so an unrelated cluster (e.g. `-XPUT url`) never matches.
            '(^|\\s)-[a-zA-Z]*d[a-zA-Z]*\\s+@', '(^|\\s)--data(-binary|-raw|-urlencode)?\\s+\\S*@',
            '(^|\\s)-[a-zA-Z]*F[a-zA-Z]*\\s+\\S*=@', '(^|\\s)--form(-string)?\\s+\\S*=@',
            '(^|\\s)(-T|--upload-file)\\s+\\S',
            '(^|\\s)-[a-zA-Z]*K\\s+\\S', '(^|\\s)--config\\s+\\S',
            '(^|\\s)--json\\s+@',
          ] }, decision: 'ask', reason: 'reads a local file to send' },
        ],
      },
      { command: 'wget', default: 'allow' },
      { command: 'ssh', default: 'ask' },
      { command: 'scp', default: 'ask' },
      { command: 'rsync', default: 'ask' },

      // --- Package managers ---
      { command: 'brew', default: 'allow' },
      { command: 'apt', default: 'ask' },
      { command: 'apt-get', default: 'ask' },
      { command: 'yum', default: 'ask' },
      { command: 'dnf', default: 'ask' },
      { command: 'pacman', default: 'ask' },

      // --- Terraform / IaC ---
      { command: 'terraform', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(plan|validate|fmt|show|state|output|providers|version|graph|console)$'] }, decision: 'allow', description: 'Read-only terraform commands' },
      ]},

      // --- macOS open ---
      { command: 'open', default: 'ask' },

      // --- Text editors ---
      ...['vi', 'vim', 'nvim', 'nano', 'emacs'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [VERSION_HELP_FLAGS],
      })),

      // --- Scripting languages ---
      // perl/python/node/ruby/php have custom evaluators in script-eval.ts that handle
      // inline code (-c/-e/-r) and file scanning via script-scanner.ts.
      { command: 'perl', default: 'ask' },

      // --- Java ecosystem ---
      { command: 'java', default: 'ask', argPatterns: [VERSION_HELP_FLAGS] },
      { command: 'javac', default: 'allow' },

      // --- Swift / Zig / Dotnet ---
      { command: 'swift', default: 'allow', argPatterns: [
        { match: { anyArgMatches: ['^(build|test|run|package)$'] }, decision: 'allow' },
      ]},
      { command: 'swiftc', default: 'allow' },
      { command: 'zig', default: 'allow' },
      { command: 'dotnet', default: 'allow', argPatterns: [
        { match: { anyArgMatches: ['^(publish|nuget)$'] }, decision: 'ask', reason: 'publishes package' },
      ]},

      // --- Database CLIs ---
      ...['psql', 'mysql', 'mariadb', 'sqlite3', 'redis-cli', 'mongosh'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [VERSION_HELP_FLAGS],
      })),

      // --- Cloud CLIs ---
      { command: 'gcloud', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(info|version|help|topic|components|feedback|survey)$'] }, decision: 'allow', description: 'Info/meta commands' },
        { match: { anyArgMatches: ['^config$'] }, decision: 'allow', description: 'Config subcommands' },
        { match: { anyArgMatches: ['^(list|describe|get|get-iam-policy|browse|tail|read|show|search|lookup|check)$'] }, decision: 'allow', description: 'Read-only verbs' },
        { match: { anyArgMatches: ['^(list|get|describe|show|print|read|search|lookup|check)-[a-z][a-z0-9-]*$'] }, decision: 'allow', description: 'Read-only verb-noun (list-enabled, get-value, print-access-token, etc.)' },
        VERSION_HELP_FLAGS,
      ]},
      { command: 'az', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(list|show|get|search|check)$'] }, decision: 'allow', description: 'Read-only verbs' },
        { match: { anyArgMatches: ['^(list|show|get|search|check)-[a-z][a-z0-9-]*$'] }, decision: 'allow', description: 'Read-only verb-noun' },
        { match: { anyArgMatches: ['^(version|help|account|feedback)$'] }, decision: 'allow', description: 'Info/meta commands' },
        VERSION_HELP_FLAGS,
      ]},
      { command: 'aws', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(describe|list|get|sts|help|search|lookup|check)$'] }, decision: 'allow', description: 'Read-only verbs' },
        { match: { anyArgMatches: ['^(describe|list|get|search|lookup|check)-[a-z][a-z0-9-]*$'] }, decision: 'allow', description: 'Read-only verb-noun' },
        VERSION_HELP_FLAGS,
      ]},

      // --- Composio CLI ---
      // Auth is persistent in ~/.composio/, so most discovery/inspection is safe.
      // `execute` is allowed only for slugs whose verb matches a read pattern
      // (GET/LIST/SEARCH/FETCH/READ/COUNT/RETRIEVE/FIND/VIEW/SHOW/DESCRIBE/CHECK).
      // Everything else (link, listen, proxy, run, mutating execute) falls through to ask.
      { command: 'composio', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(search|whoami|apps|connections|triggers|list|ls|tools|dev)$'] }, decision: 'allow', description: 'Read-only composio subcommands' },
        { match: { anyArgMatches: ['^--(get-schema|dry-run)$'] }, decision: 'allow', description: 'Schema inspection / dry-run flags' },
        { match: { argsMatch: ['^execute\\s+([A-Z0-9]+_)*(GET|LIST|SEARCH|FETCH|READ|COUNT|RETRIEVE|FIND|VIEW|SHOW|DESCRIBE|CHECK)(_[A-Z0-9_]+)?(\\s|$)'] }, decision: 'allow', description: 'Read-only execute (GET/LIST/SEARCH/...)' },
        { match: { argsMatch: ['^execute\\s+\\S*COMPOSIO_SEARCH_TOOLS\\b'] }, decision: 'allow', description: 'Tool discovery slug' },
        VERSION_HELP_FLAGS,
      ]},

      // --- Helm ---
      { command: 'helm', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(list|search|show|status|get|template|version|env|history)$'] }, decision: 'allow', description: 'Read-only helm commands' },
        VERSION_HELP_FLAGS,
      ]},

      // --- Fly.io ---
      ...['fly', 'flyctl'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^(status|logs|info|version|platform|doctor|dig)$'] }, decision: 'allow', description: 'Read-only fly commands' },
          { match: { argsMatch: ['^apps\\s+list'] }, decision: 'allow', description: 'List fly apps' },
          { match: { anyArgMatches: ['^(deploy|destroy|scale|secrets)$'] }, decision: 'ask', reason: 'Destructive fly operation' },
          VERSION_HELP_FLAGS,
        ],
      })),

      // --- Screen/tmux ---
      ...['screen', 'tmux'].map((cmd): CommandRule => ({
        command: cmd,
        default: 'ask',
        argPatterns: [
          { match: { anyArgMatches: ['^(list-sessions|ls|list)$'] }, decision: 'allow', description: 'List sessions' },
          VERSION_HELP_FLAGS,
        ],
      })),

      // --- GPG ---
      { command: 'gpg', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(--verify|--list-keys|--list-secret-keys|--fingerprint)$'] }, decision: 'allow', description: 'Read-only gpg' },
        VERSION_HELP_FLAGS,
      ]},

      // --- macOS-specific ---
      { command: 'defaults', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(read|read-type|find|domains)$'] }, decision: 'allow', description: 'Read-only defaults operations' },
      ]},
      { command: 'diskutil', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(list|info|apfs|cs|appleRAID)$'] }, decision: 'allow', description: 'Read-only diskutil' },
      ]},
      { command: 'codesign', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^(-vv|--verify|--display|-d)$'] }, decision: 'allow', description: 'Verify codesign' },
      ]},
      { command: 'networksetup', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^-(get|list|show)'] }, decision: 'allow', description: 'Read-only network configuration queries' },
      ]},
      { command: 'scutil', default: 'ask', argPatterns: [
        { match: { anyArgMatches: ['^--get$', '^--dns$', '^--proxy$', '^--nwi$'] }, decision: 'allow', description: 'Read-only system configuration queries' },
      ]},
      { command: 'osascript', default: 'ask' },
      { command: 'say', default: 'ask' },

      // --- Process management ---
      { command: 'kill', default: 'ask' },
      { command: 'killall', default: 'ask' },
      { command: 'pkill', default: 'ask' },
      { command: 'renice', default: 'ask' },
    ],
  }],
};
