# PRD 00101 provenance recovery

On 2026-12-18, I matched the uncommitted `src/suggest.ts` change to Claude session `4740db06-e3be-4d0d-ac27-ba23975b2e58`. The assistant's Edit at line 152 names `claude-sonnet-5`. The tool result at line 154 confirms success for tool call `toolu_013XWo2F9qsEfrgsrp5QsRef`. Applying that single replacement to the committed file in memory produced an exact byte match with the working copy (SHA-256 `82194685d436f3244511062f8c7a081fb60357214ede8923b4112fe95d1a1098`). The edit overlaps queued tasks 6 and 7. Task 5 was marked in progress at line 104. These records establish the source of the partial edit and do not establish a completed attempt for any queued task.

Claude session `00c84fe7-24aa-4d84-b7fc-1120384fcced` records the successful commits for completed tasks 1–4. In each pair, the assistant's commit call names `claude-sonnet-5`, and the matching tool result reports the commit below.

| Task | Commit | Call line | Result line | Call line SHA-256 |
|---|---|---:|---:|---|
| 1 | `54ae709` | 739 | 742 | `46ddcb5adc6e9763e92278b1401a3225e7c6fc118c1bd3b148b49bf39e15ad42` |
| 2 | `e80c0ad` | 862 | 865 | `cf9cffe57a72de86d021e5f39d13c3dd6b7cf470c52f24f1239e793db5af85b6` |
| 3 | `4c00bd1` | 1028 | 1031 | `a590af076573bb71a16dc9e967203bff4200334d8a157130914ff4c7be868d10` |
| 4 | `f5e14b5` | 1100 | 1103 | `d093bddae125fc5a9c2caa8b2d4e71d9715471310668c4cb1b7f8133e34c77fc` |

Both source logs are stored as `<session-id>.jsonl` under `~/.claude/projects/-Users-bob-git-src-github-com-buvis-claude-warden/`. The raw Edit line SHA-256 is `df0bd90cce82f12624d151db5a9abc26416fe57065259324161edb324cde4092`. Hashes exclude the line ending.

Autocodex's review boundary returned `review has no recorded cycle artifact`. The cycle 1 review file exists and names its reviewed head as `f5e14b5`. It predates the Autocodex provider receipts. The installed Resume procedure would skip that existing review and start queued rework. Autocodex would then check the old cycle at the rework handoff. Recovery requires a supported way to obtain and register a fresh cycle 1 review on the original reviewed head while preserving the existing review and queued work.
