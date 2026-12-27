import fs from 'node:fs';
import path from 'node:path';
import type { StoryPanel } from './types.js';

/**
 * Lightweight file-based coordination between parallel `edit_file`/`write_file` calls
 * (running inside Antigravity's native tool runner + PreToolUse/PostToolUse hooks)
 * and `rp_commit_turn` (running inside the separate MCP server process):
 *
 * 1. **In-flight write barrier**:
 *    - `PreToolUse` registers an active marker right before a native write into `state/`.
 *    - `PostToolUse` clears that marker as soon as the write completes (or errors).
 *    - `rp_commit_turn` briefly awaits any active write marker for the same `(campaignId, branchId)`
 *      (up to `maxWaitMs`, typically ~25ms) so parallel `[edit_file, rp_commit_turn]` calls read
 *      the freshly written `state/` files on the very first attempt — keeping TurnBar UI fresh too!
 *
 * 2. **Same-turn recent commit registry (PostToolUse retroactive re-sync)**:
 *    - `PreInvocation` (on `invocationNum === 0`, start of each user turn) clears `convId`'s entry.
 *    - `rp_commit_turn` records the committed turn ID & its one-off ephemeral panels under `convId`.
 *    - If a native write to `state/` finishes *after* `rp_commit_turn` already committed during the
 *      same user turn (reverse parallel scheduling, or an afterthought edit before the turn ends),
 *      `PostToolUse` sees the same-turn commit and retroactively re-syncs `state/` onto that turn
 *      (`vars.json`, `StoryTurn.panels` with `{{hud.*}}` interpolation, `varsSnapshot`, `history/`).
 */

const INFLIGHT_DIR_NAME = '.state-write-inflight';
const RECENT_COMMITS_DIR_NAME = '.recent-turn-commits';
const DEFAULT_INFLIGHT_TTL_MS = 2500;
const DEFAULT_RECENT_COMMIT_TTL_MS = 10 * 60 * 1000;

export interface StateWriteInflightEntry {
  token: string;
  campaignId: string;
  branchId: string;
  conversationId: string;
  targetPath?: string;
  createdAtMs: number;
}

export interface RecentTurnCommitRecord {
  conversationId: string;
  campaignId: string;
  branchId: string;
  turnId: string;
  floor: number;
  arcNumber: number;
  committedAtMs: number;
  /** One-off ephemeral panels submitted directly to `rp_commit_turn.panels` (non-persisted) */
  ephemeralPanels: StoryPanel[];
}

function safeFileKey(raw: string): string {
  return String(raw || '')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .slice(0, 120) || 'default';
}

function inflightDir(dataDir: string): string {
  return path.join(dataDir, '.runtime', INFLIGHT_DIR_NAME);
}

function recentCommitsDir(dataDir: string): string {
  return path.join(dataDir, '.runtime', RECENT_COMMITS_DIR_NAME);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonSafe<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function makeStateWriteToken(toolCallId?: string, targetPath?: string): string {
  if (toolCallId && toolCallId.trim()) {
    return `tc_${safeFileKey(toolCallId.trim())}`;
  }
  const stem = targetPath ? safeFileKey(path.basename(targetPath)) : 'write';
  return `wr_${stem}_${process.pid}_${Date.now()}`;
}

export function registerInflightStateWrite(
  dataDir: string,
  entry: Omit<StateWriteInflightEntry, 'createdAtMs'> & { createdAtMs?: number },
): void {
  const dir = inflightDir(dataDir);
  const record: StateWriteInflightEntry = {
    ...entry,
    createdAtMs: entry.createdAtMs ?? Date.now(),
  };
  const filePath = path.join(dir, `${safeFileKey(record.token)}.json`);
  try {
    writeJsonAtomic(filePath, record);
  } catch {
    // non-fatal coordination failure
  }
}

export function clearInflightStateWrite(
  dataDir: string,
  opts: {
    token?: string;
    campaignId?: string;
    branchId?: string;
    conversationId?: string;
    targetPath?: string;
  },
): void {
  const dir = inflightDir(dataDir);
  if (!fs.existsSync(dir)) return;

  if (opts.token) {
    try {
      fs.rmSync(path.join(dir, `${safeFileKey(opts.token)}.json`), { force: true });
      return;
    } catch {
      // fall through to scan
    }
  }

  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const fp = path.join(dir, name);
      const rec = readJsonSafe<StateWriteInflightEntry>(fp);
      if (!rec) {
        fs.rmSync(fp, { force: true });
        continue;
      }
      const matchesBranch =
        (!opts.campaignId || rec.campaignId === opts.campaignId) &&
        (!opts.branchId || rec.branchId === opts.branchId);
      const matchesConv = !opts.conversationId || rec.conversationId === opts.conversationId;
      const matchesPath = !opts.targetPath || rec.targetPath === opts.targetPath;
      if (matchesBranch && matchesConv && matchesPath) {
        fs.rmSync(fp, { force: true });
      }
    }
  } catch {
    // ignore
  }
}

export function listActiveInflightStateWrites(
  dataDir: string,
  campaignId: string,
  branchId: string,
  ttlMs = DEFAULT_INFLIGHT_TTL_MS,
): StateWriteInflightEntry[] {
  const dir = inflightDir(dataDir);
  if (!fs.existsSync(dir)) return [];
  const now = Date.now();
  const active: StateWriteInflightEntry[] = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const fp = path.join(dir, name);
      const rec = readJsonSafe<StateWriteInflightEntry>(fp);
      if (!rec || now - rec.createdAtMs > ttlMs) {
        try {
          fs.rmSync(fp, { force: true });
        } catch {
          // ignore
        }
        continue;
      }
      if (rec.campaignId === campaignId && rec.branchId === branchId) {
        active.push(rec);
      }
    }
  } catch {
    // ignore
  }
  return active;
}

/**
 * Wait briefly (25ms poll ticks) for any in-flight parallel `edit_file`/`write_file`
 * into this branch's `state/` directory to finish before `rp_commit_turn` snapshots it.
 */
export async function waitForInflightStateWrites(
  dataDir: string,
  campaignId: string,
  branchId: string,
  opts?: { maxWaitMs?: number; pollMs?: number; ttlMs?: number },
): Promise<boolean> {
  const maxWaitMs = opts?.maxWaitMs ?? 1500;
  const pollMs = opts?.pollMs ?? 25;
  const ttlMs = opts?.ttlMs ?? DEFAULT_INFLIGHT_TTL_MS;

  if (listActiveInflightStateWrites(dataDir, campaignId, branchId, ttlMs).length === 0) {
    return false;
  }
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    if (listActiveInflightStateWrites(dataDir, campaignId, branchId, ttlMs).length === 0) {
      return true;
    }
  }
  return true;
}

export function recordRecentTurnCommit(
  dataDir: string,
  record: Omit<RecentTurnCommitRecord, 'committedAtMs'> & { committedAtMs?: number },
): void {
  if (!record.conversationId.trim()) return;
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(record.conversationId)}.json`);
  try {
    writeJsonAtomic(fp, {
      ...record,
      committedAtMs: record.committedAtMs ?? Date.now(),
    } satisfies RecentTurnCommitRecord);
  } catch {
    // non-fatal
  }
}

export function readRecentTurnCommit(
  dataDir: string,
  conversationId: string,
  ttlMs = DEFAULT_RECENT_COMMIT_TTL_MS,
): RecentTurnCommitRecord | null {
  if (!conversationId.trim()) return null;
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(conversationId)}.json`);
  const rec = readJsonSafe<RecentTurnCommitRecord>(fp);
  if (!rec) return null;
  if (Date.now() - rec.committedAtMs > ttlMs) {
    try {
      fs.rmSync(fp, { force: true });
    } catch {
      // ignore
    }
    return null;
  }
  return rec;
}

export function clearRecentTurnCommit(dataDir: string, conversationId: string): void {
  if (!conversationId.trim()) return;
  const fp = path.join(recentCommitsDir(dataDir), `${safeFileKey(conversationId)}.json`);
  try {
    fs.rmSync(fp, { force: true });
  } catch {
    // ignore
  }
}
