---
description: Allow a warden-blocked or flagged command by updating warden config
user_invocable: true
---

This command supports two modes:

## Mode 1: With arguments (e.g., `/warden:allow npx clawhub`)

Parse the argument to extract the command and optional sub-command:
- If a single word (e.g., `/warden:allow npx`): allow the entire command (Option A).
- If multiple words (e.g., `/warden:allow npx clawhub`): the first word is the command, the second is the sub-command. Ask the user which option they prefer:

  **Option A - Allow all `<command>`**.

  **Option B - Allow only `<command> <subcommand>`**.

If the command is a wrapper (`timeout`, `env`, `nohup`, `xargs`, `uv run`, `find -exec`), the inner command is what answers. Ask the user for the inner command and use it instead of the wrapper.

Get the YAML from warden. Do not write it yourself.

```bash
# Option A
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.cjs" snippet '<command>'
# Option B
node "${CLAUDE_PLUGIN_ROOT}/dist/cli.cjs" snippet '<command>' '<subcommand>'
```

Pass each word as one single-quoted argument, with each `'` inside it written as `'\''`.

- If Option B exits 1 with the "a built-in rule covers" message, offer the full command only (Option A), and say that it also drops the built-in argument checks.
- On the usage error (also exit 1), report the message and write nothing.

After the user picks an option, apply the printed YAML, including its comment lines (see "Applying the config" below).

## Mode 2: No arguments (e.g., `/warden:allow`)

Look at the most recent warden block or flagged message in the conversation. It should contain one of:
- A YAML snippet showing how to allow the blocked/flagged command,
- Option A / Option B suggestions for allowing the command, or
- A line that says a rule in the project's `.claude/warden.yaml` stops the command

If the message shows both options (Option A for the full command, Option B for a specific sub-command), ask the user which they prefer.

If the message holds a YAML snippet, use it. If it holds only `/warden:allow` options, it holds no YAML: for the chosen or only option, get the YAML from the Mode 1 `snippet` command, and follow the Mode 1 rules for wrappers, refusals and usage errors.

For a project rule line:
- Long line (it also offers `alwaysAllow` of a `trustedProjects` entry): write a `trustedProjects` entry with `alwaysAllow` for that command and project.
- Short line (it only says to change the rule in the project): say that no user entry lifts the block, and write nothing.

## Applying the config

Apply the chosen YAML snippet to `~/.claude/warden.yaml` (user scope). A project
`.claude/warden.yaml` can only make decisions stricter — it cannot add an
allow. For a per-project allow, use the `trustedProjects` hatch in
`~/.claude/warden.yaml` instead:

```yaml
trustedProjects:
  - path: "/path/to/project"
    alwaysAllow:
      - "<command>"
```

Set `path` to the directory the blocked command ran in, not to the project root:
an entry matches that exact directory only. If an entry for that path exists, add
to it, because only the first matching entry is read.

Ask the user whether this allow should apply everywhere (plain `~/.claude/warden.yaml`) or only to the current project (`trustedProjects` entry) if it's not obvious from context.

The write is provisional in both modes until the active configuration confirms it:

1. Before the edit, keep the previous content of `~/.claude/warden.yaml`, or note that the file did not exist.
2. Apply the snippet. If the config file doesn't exist yet, create it with just the snippet content. If it already exists, merge the snippet into the existing config:
   - For `alwaysAllow`: append to the existing array, avoiding duplicates.
   - For `rules`, if no rule exists for the command: add the new rule entry.
   - For an Option A snippet, if a rule for the command already exists: set the snippet's `default` and `override` on that rule. Without this, nothing changes after an earlier Option B.
   - For an Option B snippet, if a rule for the command already exists: only add its `argPatterns` entry (avoid duplicates by checking the `argsMatch` value). Leave the rule's `default`, `override` and other patterns as they are.
3. Check the result. `eval` only judges the command, it runs nothing.
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/dist/cli.cjs" eval '<invocation>'
   ```
   - `<invocation>` is the one command of the blocked line that the snippet is for, not a whole pipeline or chain. In Mode 1 with no such line in the conversation, use `<command> [<subcommand>]`.
   - Pass it as one single-quoted argument, with each `'` inside it written as `'\''`.
   - For a `trustedProjects` entry, run it from the directory in `path`.
4. Decision `allow`: done.
5. Any other decision: restore the previous content (or remove the file you created), so that no change that does nothing stays in the config. Report the decision and the reason `eval` gave. Name the entry that still wins and the edit that would allow the command (for example: remove your own `alwaysDeny` entry). Do not make that edit unless the user asks for it.

If the Mode 2 YAML covers several commands, run the check for each command. When any check fails, restore the whole file and report each result.
