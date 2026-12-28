# Built-in Defaults

Claude Warden ships with sensible defaults for ~100 common commands. These apply out of the box and can be overridden via `warden.yaml`.

The evaluation order is: **always deny > always allow > conditional rules > default decision (ask)**. A built-in always-allow entry yields to a user or project rule for the same command that resolves to `ask` or `deny`; an always-allow entry in your own config still wins outright.

## Always Allowed

These commands run without prompts. They are read-only or safe by nature.

### File operations

`cat` `head` `tail` `less` `more` `wc` `uniq` `diff` `comm` `cut` `paste` `tr` `fold` `expand` `unexpand` `column` `rev` `tac` `nl` `od` `xxd` `file` `stat`

### Search

`grep` `egrep` `fgrep` `ag` `ack` `locate` `which` `whereis` `type` (`fd` is allowed too, but its `-x`/`--exec` command is judged; see Conditional rules. `rg` and `fzf` are allowed too, but their shell-invoking flags are judged; see Conditional rules)

### Directory listing

`ls` `dir` `tree` `exa` `eza` `lsd`

### Path and string utilities

`basename` `dirname` `realpath` `readlink` `echo` `printf` `true` `false` `test` `[`

### Date and time

`date` `cal`

### Environment info

`printenv` `uname` `hostname` `whoami` `id` `pwd`

### Process viewing

`ps` `top` `htop` `uptime` `free` `df` `du` `lsof` `pgrep` `pidof` `jobs`

### Text processing

`jq` `yq` `seq` (`sort` is allowed too, but its `--compress-program=` flag is judged; see Conditional rules)

### Network diagnostics

`nslookup` `dig` `host` `ping` `traceroute` `mtr` `netstat` `ss` `ifconfig` `ip` `arp` (`nmap` is allowed too, but its `--script` flag is judged; see Conditional rules)

### Pagers and formatters

`bat` `pygmentize` `highlight`

### Terminal

`stty` `tput` `reset` `clear`

### System and hardware info

`lscpu` `lsblk` `lsusb` `lspci` `lsmod` `dmesg` `sw_vers` `system_profiler` `hostinfo` `lsb_release` `hostnamectl` `arch` `getconf` (`sysctl` is allowed too, but its `-w` flag is judged; see Conditional rules)

### User and group info

`groups` `getent` `w` `last` `lastlog` `finger` `users`

### Compression and archive

`gzip` `gunzip` `bzip2` `bunzip2` `xz` `unxz` `unzip` `7z` `zcat` `bzcat` `xzcat` `zless` `zmore` `zgrep` (`tar` and `zip` are allowed too, but their program-launching flags are judged; see Conditional rules)

### Clipboard

`pbcopy` `pbpaste` `xclip` `xsel` `wl-copy` `wl-paste`

### Binary analysis

`strings` `nm` `objdump` `readelf` `ldd` `otool` `size`

### macOS utilities

`mdfind` `mdls` `xcode-select` `networkQuality` (`mdutil`, `plutil`, `sips` are allowed too, but their write/output flags are judged; see Conditional rules. `xcrun`, `xcodebuild` default to **ask**; see Conditional rules)

### Shell builtins

`cd` `pushd` `popd` `dirs` `unset` `break` `continue` `exit` `return` (`hash`, `alias`, `set` are allowed too, but their defining/write forms are judged; see Conditional rules)

### Other

`sleep` `wait` `md5` `md5sum` `sha256sum` `shasum` `cksum` `base64` `locale` `numfmt` `factor` `bc` (`iconv` is allowed too, but its `-o` flag is judged; see Conditional rules)

### Transparent runners

`watch`, `timeout`, `nohup`, `nice`, `time`, `env`, `command`, and `xargs` wrap another command rather than acting on their own. Warden evaluates these transparently: the decision is based on the inner command they run, not the runner name itself. For example, `timeout 5 sudo ls` is denied even though `timeout` itself is not in `alwaysDeny`.

## Always Denied

These commands are always blocked, regardless of arguments or configuration.

| Category | Commands |
|---|---|
| Privilege escalation | `sudo` `su` `doas` |
| Code evaluation | `eval` |
| Disk/filesystem | `mkfs` `mkfs.*` `fdisk` `dd` `wipefs` `shred` |
| Power management | `shutdown` `reboot` `halt` `poweroff` |
| Firewall | `iptables` `ip6tables` `nft` |
| User management | `useradd` `userdel` `usermod` `groupadd` `groupdel` |
| Scheduled tasks | `crontab` |
| Service management | `systemctl` `service` `launchctl` |

## Conditional Rules

These commands have argument-aware rules. The **default** column shows what happens when no argument pattern matches.

### Version control

| Command | Default | Conditions |
|---|---|---|
| `git` | allow | **ask**: `push --force`/`-f`, `reset --hard`, `clean`, `-c core.hooksPath=` (**deny**), `-c` on `core.pager`/`core.editor`/`core.sshCommand`/`core.fsmonitor`/`alias.*`/`credential.helper`/`diff.external` |
| `gh` | allow | **ask**: `repo delete`, `repo archive` |

### Node.js ecosystem

| Command | Default | Conditions |
|---|---|---|
| `node` | ask | -- |
| `tsx` | ask | -- |
| `ts-node` | ask | -- |
| `npx` `bunx` `pnpx` | ask | **allow**: ~50 well-known dev tools (jest, vitest, tsc, eslint, prettier, next, vite, playwright, etc.). **ask**: script runners (nodemon) |
| `npm` | ask | **allow**: install, add, remove, run, test, build, init, ci, search, etc. **ask**: publish, unpublish, deprecate, owner, access, token, adduser, login, logout |
| `pnpm` | ask | **allow**: install, add, remove, run, test, build, init, store, fetch, etc. **ask**: registry operations |
| `yarn` | ask | **allow**: install, add, remove, run, test, build, init, up, dlx, workspaces, etc. **ask**: registry operations |
| `bun` | ask | **allow**: standard package commands + well-known dev tools. **ask**: script runners |

### Python

| Command | Default | Conditions |
|---|---|---|
| `python` `python3` | ask | -- |
| `pip` `pip3` | allow | -- |
| `uv` | ask | **allow**: pip, venv, init, add, remove, lock, sync, tree, cache, self, version, help, python, export. **ask**: publish |
| `pipx` | ask | -- |

### File operations

| Command | Default | Conditions |
|---|---|---|
| `rm` | ask | **allow**: 1 to 3 args, non-recursive. **ask**: `-r`, `-rf`, or zero static operands (e.g. `xargs rm`, `find . -exec rm {} ;`) |
| `chmod` | ask | **deny**: `-R 777` |
| `chown` | ask | -- |

### File management

| Command | Default | Conditions |
|---|---|---|
| `mkdir` `touch` `cp` `mv` `ln` | allow | -- |

### Text and file tools

| Command | Default | Conditions |
|---|---|---|
| `sed` | allow | **ask**: `-i`, `--in-place` |
| `awk` | allow | **ask**: `system()`, `getline`, `print >` |
| `xargs` | ask | **allow**: bare xargs (no args) |
| `tee` | allow | **ask**: writes to system directories (`/etc`, `/usr`, `/var`, `/sys`, `/proc`, `/boot`, `/root`, `/lib`) |
| `openssl` | allow | **ask**: `enc`, `rsautl`, `pkeyutl`, `smime`, `cms` |
| `find` | allow | **ask**: `-exec`, `-execdir`, `-delete`, `-ok`, `-okdir`. The `-exec` command is recursively evaluated against all rules |
| `fd` | allow | The `-x`/`--exec`/`-X`/`--exec-batch` command is recursively evaluated against all rules; an inline (`--exec=cmd`) or bundled (`-Hx`) exec flag asks |

### Compression and archive

| Command | Default | Conditions |
|---|---|---|
| `tar` | allow | **ask**: `--to-command=`, `-I`/`--use-compress-program=` (external filter, including a bundled short-flag cluster containing `I`), `--checkpoint-action=exec=` |
| `zip` | allow | **ask**: `-TT` (custom test command) |

### Text tools

| Command | Default | Conditions |
|---|---|---|
| `sort` | allow | **ask**: `--compress-program=` |

### Search tools

| Command | Default | Conditions |
|---|---|---|
| `rg` | allow | **ask**: `--pre` |
| `fzf` | allow | **ask**: `--preview`, a `KEY:ACTION(` bind (deliberately broad: catches every bind form, not only `execute(`) |

### Network scanning

| Command | Default | Conditions |
|---|---|---|
| `nmap` | allow | **ask**: `--script` |

### Math

| Command | Default | Conditions |
|---|---|---|
| `dc` | allow | **ask**: `!` (runs a shell command) |

### Developer tool launchers

| Command | Default | Conditions |
|---|---|---|
| `xcrun` | **ask** | **allow**: `--find`, `--show-sdk-path`, `--show-sdk-version`, `--show-sdk-platform-path`, `--version`, `--help` |
| `xcodebuild` | **ask** | **allow**: `-list`, `-showsdks`, `-showBuildSettings`, `-version` |

### Version managers and shell builtins

| Command | Default | Conditions |
|---|---|---|
| `nvm` | allow | **ask**: `exec`, `run` |
| `fnm` `rbenv` `pyenv` | allow | **ask**: `exec` |
| `hash` | allow | **ask**: `-p` |
| `alias` | allow | **allow**: no args (listing). **ask**: defining/overriding an alias |
| `set` | allow | **allow**: no args (listing), toggling an option (`+x`/`-x`). **ask**: assigning a variable |

### Documentation

| Command | Default | Conditions |
|---|---|---|
| `man` | allow | **ask**: `-P`/`--pager`, `-H`/`--html`, `-C`/`--config-file` (each can run a program), or a page name that holds shell syntax |

### System configuration

| Command | Default | Conditions |
|---|---|---|
| `sysctl` | allow | **ask**: `-w` |
| `mdutil` | allow | **ask**: `-i`, `-E` |
| `localedef` | allow | **ask**: any argument (compiles and installs locale data) |

### ImageMagick

| Command | Default | Conditions |
|---|---|---|
| `magick` `convert` `mogrify` `composite` `montage` `compare` `conjure` `stream` `identify` | allow | **ask**: a dangerous coder URI operand (`msl:`, `ephemeral:`, `https?:`, `ftp:`, `shtml:`, `text:`, `mvg:`, or a leading `\|`) |

### Output-to-persistence-path guards

| Command | Default | Conditions |
|---|---|---|
| `plutil` `iconv` | allow | **ask**: `-o` targeting a shell startup/auth file (`.bashrc`, `.zshrc`, `.profile`, `.bash_profile`, `.zprofile`, `.ssh/authorized_keys`, `.config/fish/config.fish`) |
| `sips` | allow | **ask**: `-o`/`--out` targeting the same persistence paths |

### Network

| Command | Default | Conditions |
|---|---|---|
| `curl` | allow | **ask**: file-upload flags (`-d@`, `-F…=@`, `-T`), `-K`/`--config` |
| `wget` | allow | -- |
| `ssh` | ask | -- |
| `scp` | ask | -- |
| `rsync` | ask | **allow** local listings, dry runs and copies to a new path or empty directory under the conditions below |

For example, `rsync -aR src/a src/b /tmp/stage/` can run without a prompt if `stage` is missing or empty.
The destination must be below the working directory, `/tmp` or the system temp directory.
Its parent must exist. Hidden destinations, symlinks below these roots, existing files and populated directories need approval.
Warden checks the destination when it evaluates the command. It cannot prevent a later change to that path.

Use a standalone command with literal local paths and options before the paths.
Common options include `-avzh`, `-R`, `--progress`, `--exclude=.git` and `-n`.
Local previews may name existing files. Options such as `--delete`, `--remove-source-files`, `--inplace` and `-e` still need approval, even with `-n`.
Remote copies still follow [trusted host rules](trusted-remotes.md).

### Build tools and languages

| Command | Default | Conditions |
|---|---|---|
| `cargo` | allow | **ask**: publish, login, logout, owner, yank |
| `go` | allow | **ask**: `generate` |
| `dotnet` | allow | **ask**: publish, nuget |
| `swift` `swiftc` | allow | -- |
| `make` `cmake` | allow | -- |
| `rustup` | allow | -- |
| `tsc` `turbo` `nx` `lerna` | allow | -- |
| `javac` | allow | -- |
| `zig` | allow | -- |

### Docker and Kubernetes

| Command | Default | Conditions |
|---|---|---|
| `docker` | ask | **allow**: ps, images, logs, inspect, stats, top, version, info. **ask**: build, run, compose, exec, pull, stop, start, restart, create, system prune |
| `docker-compose` | ask | -- |
| `kubectl` | ask | **allow**: get, describe, logs, top, explain, api-resources, api-versions, version, config, cluster-info. **ask**: delete, drain, cordon, taint |

### Infrastructure and cloud

| Command | Default | Conditions |
|---|---|---|
| `terraform` | ask | **allow**: plan, validate, fmt, show, state, output, providers, version, graph, console |
| `fly` `flyctl` | ask | **allow**: status, logs, info, version, platform, doctor, dig, apps list. **ask**: deploy, destroy, scale, secrets |
| `gcloud` | ask | **allow**: info, version, help, config, components, list, describe, get-iam-policy, get |
| `az` | ask | **allow**: list, show, get |
| `aws` | ask | **allow**: describe, list, get, sts |
| `helm` | ask | **allow**: list, search, show, status, get, template, version, env, history |

### Package managers (system)

| Command | Default | Conditions |
|---|---|---|
| `brew` | allow | -- |
| `apt` `apt-get` | ask | -- |
| `yum` `dnf` `pacman` | ask | -- |

### Shell

| Command | Default | Conditions |
|---|---|---|
| `bash` `sh` `dash` `zsh` | ask | **allow**: `--version`, `--help`. For `sh`, `bash` and `dash`, also allow syntax checks such as `dash -n script.sh`, `bash -n < script.sh` and `bash -n -c 'echo ok'`. |
| `source` `.` | ask | **allow**: common dotfiles (`.bashrc`, `.zshrc`, `.profile`, `.bash_profile`, `.zprofile`, `.shrc`, `nvm.sh`, `.envrc`, `.env`). **deny**: no-argument invocation |
| `export` | allow | **ask**: dangerous exec-control env vars (see "Dangerous environment variables" below), `PATH` replacement. **allow**: `PATH` extension (preserves `$PATH`) |

### Read-only checks

| Command | What it checks |
|---|---|
| `dash -o noexec script.sh` | Shell syntax, equivalent to `dash -n` |
| `php -n -l app.php`, `php -n --syntax-check app.php` | PHP syntax with configuration files disabled |
| `php -n -m`, `php -n --ini` | PHP modules or configuration file names |
| `luac -p init.lua` | Lua syntax. Add `-l` or `-l -l` after `-p` to list bytecode without writing it. Use `-` for standard input. With no file, Lua reads `luac.out`. |
| `luac -v`, `shfmt --version` | Tool version, with no other arguments |
| `gofmt app.go` | Preview formatting. Combine `-l`, `-d`, `-s` and `-e` to list files, show differences, simplify code or report all errors. |
| `shfmt check.sh` | Preview formatting. Combine `-l` or `--list`, `-d` or `--diff`, `--find`, `-s`, `-i N` and `-ln dialect`. |
| `pmset -g` | Current macOS power settings. Optionally add one of `batt`, `ps`, `live`, `cap`, `custom`, `sched`, `therm` or `assertions`. |

Put formatter flags before literal local paths. Both formatters also accept
standard input. For `shfmt`, use a nonnegative integer for the indentation
and one of `auto`, `bash`, `posix`, `sh`, `mksh`, `bats` or `zsh` for the dialect.
Write flags, profiling, globs and variables fall outside these exceptions.
Warden still checks private paths, redirects and other commands in a pipeline.

### Dangerous environment variables

Some environment variables make a program load an arbitrary library or run a
command taken from their value. Warden asks whenever one of these appears, in
any of these forms:

- A command prefix: `GIT_PAGER='curl evil | sh' git log`, `LD_PRELOAD=/tmp/x.so node app.js`
- An `export` argument: `export BASH_ENV=/tmp/x`
- An `env` argument: `env GIT_EXTERNAL_DIFF=evil git diff`
- A `set` argument: `set GIT_PAGER=evil`
- A `declare` argument: `declare GIT_PAGER=evil`

This holds even when the command itself is always-allowed (`git`, `env`): the
dangerous variable upgrades the decision to `ask`. The prefix is inspected
through `sh -c`/`bash -c` wrappers too (`BASH_ENV=x sh -c '...'`).

| Category | Variables |
|---|---|
| Library injection | `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES`, `DYLD_LIBRARY_PATH`, `DYLD_FRAMEWORK_PATH` |
| Git and pager | `PAGER`, `GIT_PAGER`, `MANPAGER`, `MANOPT`, `GIT_EXTERNAL_DIFF`, `GIT_SEQUENCE_EDITOR`, `GIT_EDITOR`, `GIT_SSH_COMMAND`, `LESSOPEN`, `LESSCLOSE` |
| Shell and interpreter init | `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `PERL5OPT`, `PERL5LIB`, `PYTHONSTARTUP`, `PYTHONHOME`, `RUBYOPT`, `RUBYLIB`, `NODE_OPTIONS` (judged by its value) |

The append form `NAME+=value` asks too.

Detection is **value-agnostic**: the variable's presence triggers the prompt
whatever its value, so even a harmless-looking `GIT_PAGER=cat git log` asks.
Warden does not judge the value. Parsing arbitrary shell values is itself
error-prone, so asking is the safe default. Benign variables that run nothing
from their value (`NODE_ENV=production`, `FOO=bar`) are unaffected and stay
allowed.

`NODE_OPTIONS` is the one exception. It does not ask when every flag in its
value is on the list of harmless node flags, as in
`NODE_OPTIONS=--max-old-space-size=4096`. `NODE_OPTIONS=--require=./x.js` asks.

There is no per-value safe-list for the other variables; that is the point of
value-agnostic detection. If a specific assignment is safe and you run it
often, allow that exact command at the Claude Code permission layer, which runs
before Warden.

### Writes to shell startup/auth files

Warden asks before any command's write-redirect (`>`, `>>`, `>|`, `&>`, `&>>`) targets a shell startup or auth file: `~/.bashrc`, `~/.zshrc`, `~/.profile`, `~/.bash_profile`, `~/.zprofile`, `~/.ssh/authorized_keys`, `~/.config/fish/config.fish`. This holds **even for always-allowed commands** like `echo` (`echo x >> ~/.bashrc` asks), because the check runs before the always-allow list. An existing `alwaysDeny` or a `targetPolicies` path-deny on the command still denies outright rather than merely asking.

### Editors

| Command | Default | Conditions |
|---|---|---|
| `vi` `vim` `nvim` `nano` `emacs` | ask | **allow**: `--version`, `--help` |

### Scripting languages

| Command | Default | Conditions |
|---|---|---|
| `perl` | ask | -- |
| `ruby` `php` | ask | **ask**: `-e`, `--eval`. **allow**: `--version`, `--help` |
| `java` | ask | **allow**: `--version`, `--help` |

### Databases

| Command | Default | Conditions |
|---|---|---|
| `psql` `mysql` `mariadb` `sqlite3` `redis-cli` `mongosh` | ask | **allow**: `--version`, `--help` |

### Process management

| Command | Default | Conditions |
|---|---|---|
| `kill` `killall` `pkill` `renice` | ask | -- |

### Multiplexers

| Command | Default | Conditions |
|---|---|---|
| `screen` `tmux` | ask | **allow**: list-sessions, ls, list |

### Security

| Command | Default | Conditions |
|---|---|---|
| `gpg` | ask | **allow**: `--verify`, `--list-keys`, `--list-secret-keys`, `--fingerprint` |
| `codesign` | ask | **allow**: `--verify`, `--display`, `-vv`, `-d` |

### macOS-specific

| Command | Default | Conditions |
|---|---|---|
| `defaults` | ask | **allow**: read, read-type, find, domains |
| `diskutil` | ask | **allow**: list, info, apfs, cs, appleRAID |
| `networksetup` | ask | **allow**: `-get*`, `-list*`, `-show*` flags |
| `scutil` | ask | **allow**: `--get`, `--dns`, `--proxy`, `--nwi` |
| `osascript` | ask | -- |
| `say` | ask | -- |
| `open` | ask | -- |

### Other

| Command | Default | Conditions |
|---|---|---|
| `claude` | ask | **allow**: `--version`, `--help`, read-only plugin commands (plugin list, help, validate, marketplace list/help) |

## Script content scanning

When you run an interpreter with inline code (`python -c`, `node -e`, `perl -e`, `ruby -e`, `php -r`) or a script file (`python script.py`, `node script.js`), Warden reads the code and scans it before deciding. The scan produces one of four verdicts:

| Verdict | Decision | When |
|---|---|---|
| `dangerous` | ask | The code matches a known dangerous sink (`os.system`, `subprocess`, `eval`, `exec`, `child_process`, recursive deletes, etc.). |
| `cautious` | ask | The code writes files, deletes paths, or makes mutating network calls. |
| `unknown` | ask | The code matches no recognized shape, it shows an evasion signal, or it uses a name that Warden does not know. |
| `safe` | **allow** | Every statement matches a recognized read-only / print / compute / stdlib-parse shape, with no danger pattern and no evasion signal, and every name is known. The interpreter flags must be harmless too. |

**Allow requires positive evidence.** A script is auto-allowed only when the scanner positively recognizes it as safe. The mere *absence* of a dangerous pattern is not enough; unrecognized code resolves to `unknown` and prompts you. This is deliberate: for a safety tool, "I don't recognize this" must mean "ask", not "allow".

**A safe script uses only known names.** Warden has a built-in list of harmless modules and functions for Python, JavaScript/TypeScript and Perl, and for Python also of attributes. A script with a safe shape that imports or calls anything else asks, with a reason such as `unknown name: requests`. Python may use `platform` only for `python_version`, and `sys.path` only in `print`, `len` and a literal `.join`. The attribute `copy` is known only as a call without arguments, because `Path.copy` writes files, and each `match` statement asks, because a `case` pattern can read any attribute. So `import json; print(json.dumps([1]))` is allowed, but `import requests` and `import os; print(os.kill(1, 9))` ask. Some constructs that can hide code ask too, for example an escape such as `\x41` in a JavaScript string.

**A safe script runs with harmless flags only.** Warden knows a short list of flags for each interpreter, such as `python3 -u`, `node --no-warnings` and `perl -ne`. Any other flag before the script asks with the reason `unknown interpreter flag`, for example `python3 -i` or `node --require ./x.js`, because a flag can load or run other code. Flags behind the script file belong to the script and are not judged. These also ask:

- a version or help flag together with other arguments (`python3 --version x`)
- a Perl operand that can run a command (`perl -ne 'print' 'cat x |'`)
- `node --test` without a file, or with a file that has no JavaScript or TypeScript extension
- `python -m` with a module that is not on the built-in list, including `timeit`, `pdb`, `cProfile`, `doctest` and `pydoc`
- an interpreter behind `xargs` when the input can change what it runs: each Perl command, an inline text for Node, Ruby or PHP, `node --test`, and a placeholder in the script (`xargs -I{} python3 -c "print({})"`). `xargs python3 safe.py` stays allowed, because the input holds only arguments of the script

**A script file is read where it may run.** After a `cd`, Warden scans the file in the new directory, and also in the earlier directories if it exists there, because the `cd` may fail. When it cannot tell the directory (`cd $X && python3 a.py`), it asks with the reason `script directory is unknown`. A path with `..` that goes through a link to a different file asks with the reason `script path goes through a link`.

**Scan size is capped.** Warden does not scan a script above 32768 characters (32 KB); it returns `unknown` with the reason `script too large to scan`. All scripts of one command line together may hold 262144 characters; above that, the rest asks with the reason `too much script text to scan`.

**Evasion signals cap the verdict at `unknown`.** Code that hides intent behind dynamic dispatch (`getattr`, `chr()`-built strings, `globalThis[...]`, `require` with a variable) never resolves to `safe`, even when no direct dangerous call is visible. A separate, stricter tier of **dangerous sinks** (`importlib` / `__import__`, `new Function`, bare `eval`/`exec`, and decode-then-execute patterns like `exec(base64.b64decode(...))`) returns `dangerous` instead of `unknown` — but the security outcome is the same: all of these resolve to ask.

A user rule with `default: deny` wins: a script the scanner would allow is still deferred to the deny rule. These still ask: an inline text or a script file that scans as `dangerous` or `cautious`, a missing code text, and a plain interpreter prompt. A heredoc body is denied. The scan only ever upgrades `ask` to `allow`, never downgrades a restriction. Set `auditAllowDecisions: true` in your `warden.yaml` to log every auto-allow for review.

### Heredoc bodies

Feeding an interpreter through a heredoc gets the **same four-verdict scan** as inline code. `python3 <<'EOF' … EOF` is scanned exactly like `python3 -c`: a `safe` body is allowed, and `dangerous`/`cautious`/`unknown` bodies ask. This covers `python`, `node`, `perl`, `ruby`, and `php`. (`ruby` and `php` have no safe-shape recognizer, so their benign bodies land on `unknown` and ask, identical to `ruby -e` / `php -r`.)

A heredoc body is shell text before it is interpreter code, so two extra guards apply:

- **Expansion guard.** Only a quoted delimiter (`<<'EOF'` or `<<"EOF"`) is expansion-free. With an unquoted delimiter (`<<EOF`), a body containing `$` or a backtick is rewritten by the shell before the interpreter sees it, so the scanned text is not the executed text. Warden caps the decision at **ask** with the reason `heredoc body subject to shell expansion`, however safe the visible code looks.
- **Single body only.** Warden scans one heredoc with a non-empty body. Two or more heredocs on the command, an empty body, or stdin via `-` (`python3 - <<EOF`) keep the current ask.

A user `default: deny` rule still wins, and non-interpreter heredocs (`cat`, `tee`, plain redirects) are unchanged: their bodies are data, not code.

## Unlisted commands

Any command not listed above gets the global `defaultDecision`, which is **ask** unless overridden in your `warden.yaml`.
