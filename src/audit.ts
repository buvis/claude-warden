import { appendFileSync, statSync, renameSync } from 'fs';
import type { WardenConfig, HookInput, EvalResult } from './types';

const MAX_LOG_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_CMD_LENGTH = 500;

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
  const entry = {
    ts: new Date().toISOString(),
    sid: input.session_id.slice(0, 12),
    cmd: typeof cmd === 'string' ? cmd.slice(0, MAX_CMD_LENGTH) : '',
    decision: result.decision,
    reason: result.reason,
    details: result.decision !== 'allow' ? result.details : [],
    yolo: yoloActive,
    elapsed_ms: elapsedMs,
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

function rotateIfNeeded(logPath: string): void {
  try {
    const stat = statSync(logPath);
    if (stat.size >= MAX_LOG_SIZE) {
      renameSync(logPath, logPath + '.1');
    }
  } catch {
    // File doesn't exist yet - nothing to rotate
  }
}
