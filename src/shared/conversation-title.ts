import fs from 'node:fs';
import path from 'node:path';
import type { TavernStore } from './storage.js';
import type { CampaignBranch, CampaignMeta } from './types.js';

export interface PendingConversationTitleEntry {
  conversationId: string;
  title: string;
  requestedAt: string;
  attempts: number;
}

export interface ConversationTitleApiOptions {
  lsAddress?: string;
  csrfToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface AntigravityConversationMeta {
  id: string;
  parentConversationId?: string;
  rootConversationId?: string;
  projectId?: string;
  tags?: string[];
  title?: string;
}

const MAX_PENDING_AGE_MS = 10 * 60 * 1000;
const MAX_PENDING_ATTEMPTS = 5;

export function isAntigravityConversationId(conversationId?: string): conversationId is string {
  const cid = String(conversationId || '').trim();
  if (!cid) return false;
  if (cid === 'default') return false;
  if (cid.startsWith('codex:')) return false;
  return true;
}

/**
 * Format the display title for an Antigravity conversation bound to a campaign/branch:
 * - Main branch: `<campaign.name>`
 * - Fork branch: `<campaign.name> · <branch.label>` (unless label already starts with campaign name)
 */
export function formatCampaignConversationTitle(
  campaign: Pick<CampaignMeta, 'name'>,
  branch?: Pick<CampaignBranch, 'kind' | 'label'> | null,
): string {
  const campName = String(campaign.name || '').trim();
  if (!campName) return '';
  if (branch && branch.kind === 'fork') {
    const label = String(branch.label || '').trim();
    if (label) {
      if (label === campName || label.startsWith(campName)) {
        return label;
      }
      return `${campName} · ${label}`;
    }
  }
  return campName;
}

function getPendingQueuePath(store: TavernStore): string {
  return path.join(store.dataDir, 'runtime', 'pending-conversation-titles.json');
}

function readPendingQueue(store: TavernStore): Record<string, PendingConversationTitleEntry> {
  const fp = getPendingQueuePath(store);
  if (!fs.existsSync(fp)) return {};
  try {
    const raw = fs.readFileSync(fp, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PendingConversationTitleEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const obj = v as Record<string, unknown>;
      const cid = typeof obj.conversationId === 'string' ? obj.conversationId.trim() : k.trim();
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      if (!isAntigravityConversationId(cid) || !title) continue;
      out[cid] = {
        conversationId: cid,
        title,
        requestedAt:
          typeof obj.requestedAt === 'string' && obj.requestedAt.trim()
            ? obj.requestedAt
            : new Date().toISOString(),
        attempts:
          typeof obj.attempts === 'number' && Number.isFinite(obj.attempts) && obj.attempts >= 0
            ? Math.floor(obj.attempts)
            : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingQueue(
  store: TavernStore,
  queue: Record<string, PendingConversationTitleEntry>,
): void {
  const fp = getPendingQueuePath(store);
  const entries = Object.keys(queue);
  if (entries.length === 0) {
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // ignore cleanup race
    }
    return;
  }
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(queue, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
  } catch {
    // non-fatal best-effort queue write
  }
}

export function listPendingConversationTitleUpdates(
  store: TavernStore,
): PendingConversationTitleEntry[] {
  return Object.values(readPendingQueue(store));
}

export function enqueueConversationTitleUpdate(
  store: TavernStore,
  conversationId: string | undefined,
  title: string,
): boolean {
  if (!isAntigravityConversationId(conversationId)) return false;
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) return false;
  const queue = readPendingQueue(store);
  queue[conversationId] = {
    conversationId,
    title: cleanTitle,
    requestedAt: new Date().toISOString(),
    attempts: 0,
  };
  writePendingQueue(store, queue);
  return true;
}

export function clearPendingConversationTitleUpdate(
  store: TavernStore,
  conversationId: string,
): void {
  const queue = readPendingQueue(store);
  if (!(conversationId in queue)) return;
  delete queue[conversationId];
  writePendingQueue(store, queue);
}

function readLsEnv(opts?: ConversationTitleApiOptions): { lsAddress: string; csrfToken: string } {
  const inVitest = process.env.VITEST === 'true' || process.env.NODE_ENV === 'test';
  const lsAddress = (
    opts?.lsAddress ?? (inVitest ? '' : process.env.ANTIGRAVITY_LS_ADDRESS ?? '')
  ).trim();
  const csrfToken = (
    opts?.csrfToken ?? (inVitest ? '' : process.env.ANTIGRAVITY_CSRF_TOKEN ?? '')
  ).trim();
  return { lsAddress, csrfToken };
}

export function hasConversationServiceEnv(opts?: ConversationTitleApiOptions): boolean {
  const { lsAddress, csrfToken } = readLsEnv(opts);
  return Boolean(lsAddress && csrfToken);
}

function parseConversationMetaObject(
  raw: unknown,
  fallbackId = '',
): AntigravityConversationMeta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const conv =
    (root.conversation && typeof root.conversation === 'object' && !Array.isArray(root.conversation)
      ? (root.conversation as Record<string, unknown>)
      : root.response && typeof root.response === 'object' && !Array.isArray(root.response)
        ? (root.response as Record<string, unknown>)
        : root);
  const meta =
    (conv.metadata && typeof conv.metadata === 'object' && !Array.isArray(conv.metadata)
      ? (conv.metadata as Record<string, unknown>)
      : conv.conversationMetadata &&
          typeof conv.conversationMetadata === 'object' &&
          !Array.isArray(conv.conversationMetadata)
        ? ((conv.conversationMetadata as Record<string, unknown>).metadata as
            | Record<string, unknown>
            | undefined) || (conv.conversationMetadata as Record<string, unknown>)
        : {});
  const annotations =
    conv.annotations && typeof conv.annotations === 'object' && !Array.isArray(conv.annotations)
      ? (conv.annotations as Record<string, unknown>)
      : {};

  const id =
    (typeof conv.id === 'string' && conv.id.trim()) ||
    (typeof conv.conversationId === 'string' && conv.conversationId.trim()) ||
    fallbackId;
  if (!id) return null;

  const parentConversationId =
    (typeof meta.parentConversationId === 'string' && meta.parentConversationId.trim()) ||
    (typeof meta.parent_conversation_id === 'string' && meta.parent_conversation_id.trim()) ||
    undefined;
  const rootConversationId =
    (typeof meta.rootConversationId === 'string' && meta.rootConversationId.trim()) ||
    (typeof meta.root_conversation_id === 'string' && meta.root_conversation_id.trim()) ||
    undefined;
  const projectId =
    (typeof meta.projectId === 'string' && meta.projectId.trim()) ||
    (typeof meta.project_id === 'string' && meta.project_id.trim()) ||
    undefined;
  const title =
    (typeof annotations.title === 'string' && annotations.title.trim()) || undefined;
  const tags = Array.isArray(meta.tags)
    ? meta.tags.map((t) => String(t).trim()).filter(Boolean)
    : undefined;

  return {
    id,
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(rootConversationId ? { rootConversationId } : {}),
    ...(projectId ? { projectId } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(title ? { title } : {}),
  };
}

/**
 * Call Antigravity's documented `ConversationService/GetConversation` HTTP+JSON RPC
 * to read host-authenticated immutable conversation metadata (`parentConversationId`,
 * `rootConversationId`, `projectId`, `tags`) without inspecting transcript text.
 */
export async function getAntigravityConversationMeta(
  conversationId: string,
  opts?: ConversationTitleApiOptions,
): Promise<AntigravityConversationMeta | null> {
  if (!isAntigravityConversationId(conversationId)) return null;
  const { lsAddress, csrfToken } = readLsEnv(opts);
  if (!lsAddress || !csrfToken) return null;
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const baseUrl = /^https?:\/\//i.test(lsAddress)
    ? lsAddress.replace(/\/+$/, '')
    : `http://${lsAddress}`;
  const url = `${baseUrl}/product.v1.ConversationService/GetConversation`;
  const timeoutMs = opts?.timeoutMs ?? 1500;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({ conversationId }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return parseConversationMetaObject(data, conversationId);
  } catch {
    return null;
  }
}

/**
 * Call Antigravity's documented `ConversationService/ListConversations` HTTP+JSON RPC
 * filtered by `parentConversationId` to discover interactive child forks directly from
 * the host without scanning `brain/*` transcripts on disk.
 */
export async function listAntigravityChildConversations(
  parentConversationId: string,
  opts?: ConversationTitleApiOptions,
): Promise<AntigravityConversationMeta[] | null> {
  if (!isAntigravityConversationId(parentConversationId)) return null;
  const { lsAddress, csrfToken } = readLsEnv(opts);
  if (!lsAddress || !csrfToken) return null;
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const baseUrl = /^https?:\/\//i.test(lsAddress)
    ? lsAddress.replace(/\/+$/, '')
    : `http://${lsAddress}`;
  const url = `${baseUrl}/product.v1.ConversationService/ListConversations`;
  const timeoutMs = opts?.timeoutMs ?? 1500;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        parentConversationId,
        pageSize: 100,
        includeArchived: false,
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    const list = Array.isArray(data?.conversations) ? data.conversations : [];
    const out: AntigravityConversationMeta[] = [];
    for (const item of list) {
      const parsed = parseConversationMetaObject(item);
      if (parsed) out.push(parsed);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Call Antigravity's documented `ConversationService/UpdateConversation` HTTP+JSON RPC
 * to set `annotations.title` for a local conversation.
 */
export async function updateAntigravityConversationTitle(
  conversationId: string,
  title: string,
  opts?: ConversationTitleApiOptions,
): Promise<{ ok: boolean; status?: number; reason?: string }> {
  if (!isAntigravityConversationId(conversationId)) {
    return { ok: false, reason: 'invalid_conversation_id' };
  }
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return { ok: false, reason: 'empty_title' };
  }
  const { lsAddress, csrfToken } = readLsEnv(opts);
  if (!lsAddress || !csrfToken) {
    return { ok: false, reason: 'missing_env' };
  }
  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, reason: 'no_fetch' };
  }

  const baseUrl = /^https?:\/\//i.test(lsAddress) ? lsAddress.replace(/\/+$/, '') : `http://${lsAddress}`;
  const url = `${baseUrl}/product.v1.ConversationService/UpdateConversation`;
  const timeoutMs = opts?.timeoutMs ?? 3000;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify({
        conversationId,
        annotations: { title: cleanTitle },
      }),
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
    });
    if (res.ok) {
      return { ok: true, status: res.status };
    }
    return { ok: false, status: res.status, reason: `http_${res.status}` };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Immediately update the Antigravity conversation title when `ANTIGRAVITY_LS_ADDRESS`
 * and `ANTIGRAVITY_CSRF_TOKEN` are available in the current process; otherwise queue it
 * for the live Sidecar process to drain.
 */
export async function requestConversationTitleSync(
  store: TavernStore,
  conversationId: string | undefined,
  title: string,
  opts?: ConversationTitleApiOptions,
): Promise<{ applied: boolean; queued: boolean; reason?: string }> {
  if (!isAntigravityConversationId(conversationId)) {
    return { applied: false, queued: false, reason: 'invalid_conversation_id' };
  }
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    return { applied: false, queued: false, reason: 'empty_title' };
  }

  if (hasConversationServiceEnv(opts)) {
    const res = await updateAntigravityConversationTitle(conversationId, cleanTitle, opts);
    if (res.ok) {
      clearPendingConversationTitleUpdate(store, conversationId);
      return { applied: true, queued: false };
    }
    // Permanent 4xx client error (e.g. deleted conversation) -> do not queue forever
    if (res.status && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      return { applied: false, queued: false, reason: res.reason };
    }
  }

  enqueueConversationTitleUpdate(store, conversationId, cleanTitle);
  return { applied: false, queued: true, reason: 'queued_for_sidecar' };
}

/**
 * Drain queued conversation title updates (invoked by the live Sidecar immediately after
 * UI dispatches and on its periodic background timer, or opportunistically by hooks).
 */
export async function drainPendingConversationTitleUpdates(
  store: TavernStore,
  opts?: ConversationTitleApiOptions,
): Promise<{ processed: number; succeeded: number; remaining: number }> {
  if (!hasConversationServiceEnv(opts)) {
    const existing = readPendingQueue(store);
    return { processed: 0, succeeded: 0, remaining: Object.keys(existing).length };
  }

  const queue = readPendingQueue(store);
  const entries = Object.values(queue);
  if (entries.length === 0) {
    return { processed: 0, succeeded: 0, remaining: 0 };
  }

  const now = Date.now();
  let processed = 0;
  let succeeded = 0;
  const nextQueue: Record<string, PendingConversationTitleEntry> = {};

  for (const entry of entries) {
    const ageMs = now - Date.parse(entry.requestedAt || '');
    if ((Number.isFinite(ageMs) && ageMs > MAX_PENDING_AGE_MS) || entry.attempts >= MAX_PENDING_ATTEMPTS) {
      continue;
    }
    processed += 1;
    const res = await updateAntigravityConversationTitle(entry.conversationId, entry.title, opts);
    if (res.ok) {
      succeeded += 1;
      continue;
    }
    if (res.status && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      // Permanent error (e.g. conversation deleted) -> drop
      continue;
    }
    const nextAttempts = entry.attempts + 1;
    if (nextAttempts < MAX_PENDING_ATTEMPTS) {
      nextQueue[entry.conversationId] = { ...entry, attempts: nextAttempts };
    }
  }

  // Re-read before saving so concurrent enqueues arriving during HTTP awaits are preserved!
  const latest = readPendingQueue(store);
  const merged: Record<string, PendingConversationTitleEntry> = { ...nextQueue };
  for (const [cid, latestEntry] of Object.entries(latest)) {
    const original = queue[cid];
    if (!original || latestEntry.requestedAt !== original.requestedAt || latestEntry.title !== original.title) {
      merged[cid] = latestEntry;
    }
  }
  writePendingQueue(store, merged);
  return { processed, succeeded, remaining: Object.keys(merged).length };
}
