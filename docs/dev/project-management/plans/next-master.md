# Plan for master

Scope: drain the PRD backlog of claude-warden on master, and close the custody entries of its stalled PRDs.

- [x] Finish PRD 00101 with Claude in the running `/autopilot:run-autopilot` session
  Claude replaces Autocodex for this PRD (decided 2026-12-22). No work in `buvis/home` is needed.
  Keep the existing cycle 1 review and the `src/suggest.ts` diff. Tasks 5-7 were open at the start.
  Ready when 00101 has left `prds/wip/`, or the session says it hands off. Then exit that session.
- [x] Run `autoclaude` to drain the backlog (00102-00131, without the parked 00116)
  Start it in the repo root, only after the interactive session has exited.
  The backlog was reviewed and fixed: [report](../audit-results/backlog-review-2026-12-22.md).
- [x] Run `autoclaude` to drain the backlog (00178-00189) (waiting for session t2d3)
  Wait check: `test -f docs/dev/project-management/autopilot/state.json`
  Session t2d3 checks the triage result first, then starts it in the repo root.
  Triage: [report](../reviews/triage-2026-12-27/report.md). Backlog review, GO: [report](../audit-results/backlog-review-2026-12-27.md).
  Order: the `man`, formatter and rsync changes are on local `master` (`0371441`), and their sessions report that they are done. PRD 00184 was rewritten and checked again.
  Before the start: the worktree `~/git/src/worktrees/claude-warden/feature-local-rsync` is gone. The Codex session of the rsync change removes it.
  The staged deletion of `autopilot/state.json` is the clean-up of the last loop, and holds nothing back. The same content is in `autopilot/reports/202612132258-state-final.json`.
  00116 and the note 00177 stay in `prds/hold/`.
  Result 2026-12-28 (batch 202612271912): 00179 is done. 00178, 00186 and 00189 stopped at the review cap, with their commits on master. 00180-00185, 00187 and 00188 failed in design twice, without code. The loop also made the triage stubs 00190-00207.
>>> - [ ] Decide: how to go on with the parked security PRDs (waiting for the user)
  Wait check: ask: the user chose one of the three options below
  Why: 11 of 12 PRDs did not converge. Each repair of a bypass showed the next one, and the product check found 28 more ([report](../audit-results/agoge-2026-12-28.md), do not publish it).
  Nothing starts before 2027-01-03 10:00 (weekly Claude limit).
  Option 1 (recommended): treat warden as a filter for mistakes, and the sandbox as the protection. Repair what is worse than v0.14.3 and the simple faults, and close the rest as known limits.
  Option 2: write smaller PRDs from the open design blockers, and run the loop again.
  Option 3: allow only commands that warden understands completely, and ask for all others.
  Also useful in each option: judge `python3.12`, `python3.15` and similar names like `python3`. Today they are unknown commands, and reviews in other repositories stopped on them three times on 2026-12-28.
  Needed in each option before a release: product check findings 2 (`man`) and 6 (hook timeout), and finding R2 of PRD 00189. They are new since v0.14.3.
- [ ] Close the custody entries of PRDs 00110 and 00113 (waiting for PRDs 00178 and 00179)
  Wait check: `ls docs/dev/project-management/prds/done/00178-* docs/dev/project-management/prds/done/00179-*`
  Why: both entries keep master unpublished. 00178 and 00179 repair the critical faults behind them.
  Only when 00178 and 00179 are in `prds/done/` and their fixes are on master.
  Check: `autopilot/critical-on-master` names neither PRD.
  `autopilot custody resolve --prd 00110-bound-private-path-cd-chain-cost-v1 --choice accept`
  `autopilot custody resolve --prd 00113-deny-fatal-errors-when-unattended-v1 --choice accept`