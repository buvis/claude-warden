# Plan for master
- [ ] Resume PRD 00101 rework (waiting for Autocodex recovery in buvis/home)
  The Autocodex driver and adapter live in `buvis/home` (`~/.buvis`, work tree `~`), under `.config/autocodex/`. Continue in a session that can write to that repository.
  Add a supported way to register a fresh cycle 1 review against `f5e14b5`. Require the normal provider receipts and preserve the original review. Check that the adapter accepts the registered review before resuming.
  Keep the current `src/suggest.ts` diff and queued tasks 5–7. See [the provenance recovery report](../autopilot/reports/00101-correct-deny-advice-per-cause-v1-provenance-recovery.md) for the verified model evidence and the boundary error.
