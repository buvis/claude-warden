---
description: Allow a warden-blocked or flagged command by updating warden config
user_invocable: true
---

This command supports two modes:

## Mode 1: With arguments (e.g., `/warden:allow npx clawhub`)

Parse the argument to extract the command and optional sub-command:
- If a single word (e.g., `/warden:allow npx`): allow the entire command.
- If multiple words (e.g., `/warden:allow npx clawhub`): the first word is the command, the second is the sub-command. Ask the user which option they prefer:

  **Option A - Allow all `<command>`**: Adds a rule with `default: allow` for the entire command. First check whether `<command>` has a built-in rule (a `command:` entry in the rules of warden's default config). Rules merge across layers and the most restrictive decision wins, so a plain `default: allow` cannot loosen a built-in rule.

  If `<command>` has a built-in rule, add `override: true` and the warning comment above the rule:
  ```yaml
  rules:
    # override: true also drops the built-in argument checks for this command.
    - command: "<command>"
      default: allow
      override: true
  ```

  If `<command>` has no built-in rule, write `default: allow` with no `override`:
  ```yaml
  rules:
    - command: "<command>"
      default: allow
  ```

  **Option B - Allow only `<command> <subcommand>`**: Adds an argPattern rule that only allows the specific sub-command.

  If `<command>` has no built-in rule, keep the default as `ask`:
  ```yaml
  rules:
    - command: "<command>"
      default: ask
      argPatterns:
        - match:
            argsMatch: ['^<subcommand>( |$)']
          decision: allow
          description: Allow <command> <subcommand>
  ```

  If `<command>` has a built-in rule, leave out `default` entirely. A user `default` is capped against the built-in rule's own argPatterns, so writing `default: ask` here would cap every other built-in allow pattern of that command down to `ask`:
  ```yaml
  rules:
    - command: "<command>"
      argPatterns:
        - match:
            argsMatch: ['^<subcommand>( |$)']
          decision: allow
          description: Allow <command> <subcommand>
  ```

  This has no effect when a built-in `ask` pattern already covers `<subcommand>` (for example `npm publish`, `docker run`, `git push --force`): the built-in `ask` still outranks the generated `allow`. Only `override: true` (Option A) exempts the command from that cap.

After the user picks an option, proceed to apply the YAML snippet (see "Applying the config" below).

## Mode 2: No arguments (e.g., `/warden:allow`)

Look at the most recent warden block or flagged message in the conversation. It should contain either:
- A YAML snippet showing how to allow the blocked/flagged command, or
- Option A / Option B suggestions for allowing the command

If the message shows both options (Option A for the full command, Option B for a specific sub-command), ask the user which they prefer. Otherwise, use the snippet provided.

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

If the config file doesn't exist yet, create it with just the snippet content. If it already exists, merge the snippet into the existing config:
- For `alwaysAllow`: append to the existing array, avoiding duplicates.
- For `rules`: if a rule for the same command already exists, merge `argPatterns` into it (append new patterns, avoid duplicates by checking the `argsMatch` value). If no rule exists for the command, add the new rule entry.

Ask the user whether this allow should apply everywhere (plain `~/.claude/warden.yaml`) or only to the current project (`trustedProjects` entry) if it's not obvious from context.
