# Plan for master

Scope: drain the PRD backlog of claude-warden on master, and close the custody entries of its stalled PRDs.

- [x] Finish PRD 00101 with Claude in the running `/autopilot:run-autopilot` session
  Claude replaces Autocodex for this PRD (decided 2026-12-22). No work in `buvis/home` is needed.
  Keep the existing cycle 1 review and the `src/suggest.ts` diff. Tasks 5-7 were open at the start.
  Ready when 00101 has left `prds/wip/`, or the session says it hands off. Then exit that session.
- [x] Run `autoclaude` to drain the backlog (00102-00131, without the parked 00116)
  Start it in the repo root, only after the interactive session has exited.
  The backlog was reviewed and fixed: [report](../audit-results/backlog-review-2026-12-22.md).
>>> - [ ] Run `autoclaude` to drain the backlog (00178-00189) (waiting for session t2d3)
  Wait check: `test -f docs/dev/project-management/autopilot/state.json`
  Session t2d3 checks the triage result first, then starts it in the repo root.
  Triage: [report](../reviews/triage-2026-12-27/report.md). Backlog review, GO: [report](../audit-results/backlog-review-2026-12-27.md).
  Order: the `man`, formatter and rsync changes are on local `master` (`0371441`), and their sessions report that they are done. PRD 00184 was rewritten and checked again.
  Before the start: the worktree `~/git/src/worktrees/claude-warden/feature-local-rsync` is gone. The Codex session of the rsync change removes it.
  The staged deletion of `autopilot/state.json` is the clean-up of the last loop, and holds nothing back. The same content is in `autopilot/reports/202612132258-state-final.json`.
  00116 and the note 00177 stay in `prds/hold/`.
- [ ] Close the custody entries of PRDs 00110 and 00113 (waiting for PRDs 00178 and 00179)
  Wait check: `ls docs/dev/project-management/prds/done/00178-* docs/dev/project-management/prds/done/00179-*`
  Why: both entries keep master unpublished. 00178 and 00179 repair the critical faults behind them.
  Only when 00178 and 00179 are in `prds/done/` and their fixes are on master.
  Check: `autopilot/critical-on-master` names neither PRD.
  `autopilot custody resolve --prd 00110-bound-private-path-cd-chain-cost-v1 --choice accept`
  `autopilot custody resolve --prd 00113-deny-fatal-errors-when-unattended-v1 --choice accept`
