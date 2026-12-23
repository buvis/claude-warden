import { appendFileSync, statSync, renameSync, openSync, closeSync, unlinkSync } from 'fs';
import type { WardenConfig, HookInput, EvalResult, CommandEvalDetail } from './types';

const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_CMD_LENGTH = 500;
const MAX_DETAILS = 50;
const MAX_DETAIL_ARGS = 10;
const MAX_DETAIL_ARG_LENGTH = 100;
const MAX_REASON_LENGTH = 2000;
const MAX_DETAIL_COMMAND_LENGTH = 500;
const MAX_DETAIL_MATCHED_RULE_LENGTH = 200;
const STALE_LOCK_MS = 10 * 1000;
const EEXIST = 'EEXIST';

export interface PrivateAuditEntry {
  sid: string;
  host: 'claude' | 'codex' | 'copilot';
  tool: string; // tool_name, or 'bash' for Copilot
  call: string | null; // tool_use_id, or null
  decision: 'ask' | 'deny';
}

export function logDecision(
  config: WardenConfig,
  input: HookInput,
  result: EvalResult,
  elapsedMs: number,
  yoloActive: boolean,
): void {
  if (!config.audit) return;
  if (!config.auditAllowDecisions && result.decision === 'allow') return;

  const cmd = input.tool_input?.command;
  // result.details always carries the per-command classification, even when
  // the top-level entry wipes `details` on an allow decision below - so the
  // project-cli classification and resolved path are read from it directly,
  // as additive top-level fields independent of that wipe.
  const projectCliDetail = result.details.find(d => d.matchedRule === 'project-cli');
  const bounded = result.decision !== 'allow' ? boundDetails(result.details) : { details: [], truncated: 0 };
  const entry = {
    ts: new Date().toISOString(),
    sid: input.session_id.slice(0, 12),
    cmd: typeof cmd === 'string' ? cmd.slice(0, MAX_CMD_LENGTH) : '',
    decision: result.decision,
    reason:
      typeof result.reason === 'string' ? result.reason.slice(0, MAX_REASON_LENGTH) : result.reason,
    details: bounded.details,
    yolo: yoloActive,
    elapsed_ms: elapsedMs,
    ...(bounded.truncated > 0 ? { details_truncated: bounded.truncated } : {}),
    ...(projectCliDetail ? { classification: 'project-cli', path: projectCliDetail.realPath } : {}),
  };

  try {
    rotateIfNeeded(config.auditPath);
    appendFileSync(config.auditPath, JSON.stringify(entry) + '\n');
  } catch {
    // Audit logging must never crash the hook
  }
}

/** One JSONL line `{ ts, sid, host, tool, call, decision, reason: 'private-path' }`. Same rotation/error-swallow as logDecision. */
export function logPrivateDecision(config: WardenConfig, entry: PrivateAuditEntry): void {
  if (!config.audit) return;

  const line = {
    ts: new Date().toISOString(),
    sid: entry.sid,
    host: entry.host,
    tool: entry.tool,
    call: entry.call,
    decision: entry.decision,
    reason: 'private-path',
  };

  try {
    rotateIfNeeded(config.auditPath);
    appendFileSync(config.auditPath, JSON.stringify(line) + '\n');
  } catch {
    // Audit logging must never crash the hook
  }
}

/** Filters out allow details, caps args/reason length per detail, and caps
 *  the total count at MAX_DETAILS, keeping deny details ahead of ask details
 *  when cutting. Returns the bounded list plus how many were dropped. */
function boundDetails(details: CommandEvalDetail[]): { details: CommandEvalDetail[]; truncated: number } {
  const nonAllow = details.filter(d => d.decision !== 'allow');
  const deny = nonAllow.filter(d => d.decision === 'deny');
  const ask = nonAllow.filter(d => d.decision !== 'deny');
  const ordered = [...deny, ...ask];
  const kept = ordered.slice(0, MAX_DETAILS).map(d => ({
    ...d,
    command: d.command.slice(0, MAX_DETAIL_COMMAND_LENGTH),
    args: d.args.slice(0, MAX_DETAIL_ARGS).map(a => a.slice(0, MAX_DETAIL_ARG_LENGTH)),
    reason: typeof d.reason === 'string' ? d.reason.slice(0, MAX_REASON_LENGTH) : d.reason,
    ...(typeof d.matchedRule === 'string' ? { matchedRule: d.matchedRule.slice(0, MAX_DETAIL_MATCHED_RULE_LENGTH) } : {}),
  }));
  return { details: kept, truncated: ordered.length - kept.length };
}

export function rotateIfNeeded(logPath: string): void {
  const lockPath = logPath + '.lock';
  const takeoverPath = lockPath + '.takeover';
  let lockFd: number | null = null;
  let takeoverFd: number | null = null;
  try {
    try {
      lockFd = openSync(lockPath, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== EEXIST) throw err;
      // Stale-lock takeover must be atomic: two hooks can both see the same
      // stale lock, so only the one that wins this second `wx` file may
      // unlink and recreate it - the loser returns without rotating.
      try {
        takeoverFd = openSync(takeoverPath, 'wx');
      } catch (takeoverErr) {
        if ((takeoverErr as NodeJS.ErrnoException).code === EEXIST) return;
        throw takeoverErr;
      }
      if (Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
        unlinkSync(lockPath);
        lockFd = openSync(lockPath, 'wx');
      } else {
        // Another hook holds the lock - never wait, never rotate.
        return;
      }
    }
    const stat = statSync(logPath);
    if (stat.size >= MAX_LOG_SIZE) {
      renameSync(logPath, logPath + '.1');
    }
  } catch {
    // Audit rotation must never fail the hook, never wait on the lock.
  } finally {
    if (takeoverFd !== null) {
      try {
        closeSync(takeoverFd);
        unlinkSync(takeoverPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
    if (lockFd !== null) {
      try {
        closeSync(lockFd);
        unlinkSync(lockPath);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}
