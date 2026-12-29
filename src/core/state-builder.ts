import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TavernStore } from '../shared/storage.js';
import { scanStCatalog } from '../shared/st-importer.js';
import { collectAllLoreEntriesAnnotated } from '../shared/lore-engine.js';
import {
  estimateArcContextTokens,
  SIX_DIM_ARCHIVE_TEMPLATE,
} from '../shared/prompt-engine.js';
import {
  discoverAllCampaignSessions,
  resolveTranscriptPath,
  type CampaignTimelineSummary,
} from '../shared/telemetry.js';
import {
  buildBranchTreeSummaries,
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  syncDiscoveredBranchesFromBrain,
} from '../shared/branch-engine.js';
import { preBindConversationToCampaign } from '../shared/session-binder.js';
import { listAvailableExtensions } from '../shared/extensions.js';
import { validateDataDirectory } from '../shared/data-guard.js';
import {
  resolveAllowedImageDomains,
  resolveEffectiveCustomCss,
} from '../shared/css-engine.js';
import { getHostThemePluginStatus } from '../shared/host-theme-plugin.js';
import {
  collectBranchCgGallery,
  expandEnvSecret,
  resolveCampaignCgPolicy,
} from '../shared/cg-engine.js';
import {
  AGY_TAVERN_VERSION,
  type CampaignBranch,
  type CampaignMeta,
  type CharacterCardData,
  type DataIntegrityIssue,
  type HookRuntimeState,
  type RpMode,
  type SelectiveLogic,
  type StoryTurn,
  type TriggeredLoreRecord,
  type WorldbookData,
} from '../shared/types.js';
import { parseFloorCoordString, type FloorCoord } from '../shared/recall.js';
import {
  branchHudFile,
  branchPanelsDir,
  panelMarkdownFilename,
  readBranchStateWorkspace,
} from '../shared/branch-workspace.js';
import {
  extractMarkdownHeadings,
  readPersistedPanelsFromVars,
  resolvePanelDisplayMode,
} from '../shared/panel-ledger.js';
import {
  computeHudChangedKeys,
  readLiveHudFromVars,
  renderHudTemplate,
} from '../shared/hud-state.js';
import {
  resolveAgySidecarConversation,
  type UiSessionContext,
} from './session-context.js';

const ST_CATALOG_TTL_MS = 15_000;
const DATA_WARNINGS_TTL_MS = 5_000;
const BRAIN_SYNC_TTL_MS = 8_000;
const CAMPAIGN_SESSIONS_TTL_MS = 10_000;
const PENDING_COMMIT_TTL_MS = 8_000;

export const DEFAULT_BRAIN_ROOT_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');

export interface AppEngineRuntime {
  readonly store: TavernStore;
  readonly brainRootDir: string;
  cachedCatalog: { at: number; value: ReturnType<typeof scanStCatalog> } | null;
  cachedDataWarnings: { at: number; value: DataIntegrityIssue[] } | null;
  readonly lastBrainSyncByCamp: Map<string, number>;
  readonly cachedSessionsByCamp: Map<
    string,
    { at: number; value: ReturnType<typeof discoverAllCampaignSessions> }
  >;
  readonly cachedAvatarsByCard: Map<string, { sig: string; dataUrl: string | null }>;
  readonly pendingCommitsByConv: Map<string, Array<{ turnId: string; at: number }>>;
  stateMutationNonce: number;
}

export function createAppEngineRuntime(
  store: TavernStore,
  opts?: { brainRootDir?: string },
): AppEngineRuntime {
  return {
    store,
    brainRootDir: opts?.brainRootDir || DEFAULT_BRAIN_ROOT_DIR,
    cachedCatalog: null,
    cachedDataWarnings: null,
    lastBrainSyncByCamp: new Map(),
    cachedSessionsByCamp: new Map(),
    cachedAvatarsByCard: new Map(),
    pendingCommitsByConv: new Map(),
    stateMutationNonce: 1,
  };
}

export function bumpStateMutationNonce(rt: AppEngineRuntime): void {
  rt.stateMutationNonce += 1;
}

export function invalidateDataWarningsCache(rt: AppEngineRuntime): void {
  rt.cachedDataWarnings = null;
  rt.cachedSessionsByCamp.clear();
  bumpStateMutationNonce(rt);
}

export function statSigSafe(fp: string): string {
  try {
    const st = fs.statSync(fp);
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

export function statMtimeMsSafe(fp: string): number {
  try {
    return Math.trunc(fs.statSync(fp).mtimeMs);
  } catch {
    return 0;
  }
}

export function getCardAvatarSig(store: TavernStore, card: CharacterCardData): string {
  const fp = store.resolveCardAvatarFilePath(card);
  if (!fp) return '';
  const mt = statMtimeMsSafe(fp);
  return mt > 0 ? `${path.basename(fp)}:${mt}` : '';
}

function getAssetTreeMtimeSig(rootDir: string, depth = 0): number {
  let maxMtime = statMtimeMsSafe(rootDir);
  if (depth >= 3 || !fs.existsSync(rootDir)) return maxMtime;
  try {
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(rootDir, entry.name);
      if (entry.isDirectory()) {
        const sub = getAssetTreeMtimeSig(full, depth + 1);
        if (sub > maxMtime) maxMtime = sub;
      } else {
        const mt = statMtimeMsSafe(full);
        if (mt > maxMtime) maxMtime = mt;
      }
    }
  } catch {
    // ignore transient filesystem errors
  }
  return maxMtime;
}

export function getCachedCardAvatarDataUrl(
  rt: AppEngineRuntime,
  card: CharacterCardData,
): string | null {
  const sig = getCardAvatarSig(rt.store, card);
  if (!sig) return null;
  const hit = rt.cachedAvatarsByCard.get(card.id);
  if (hit && hit.sig === sig) return hit.dataUrl;
  const dataUrl = rt.store.getCardAvatarDataUrl(card);
  rt.cachedAvatarsByCard.set(card.id, { sig, dataUrl });
  return dataUrl;
}

export function toClientTurn(t: StoryTurn): StoryTurn {
  if (!t.varsSnapshot && t.amendPrefix === undefined && t.amendJoiner === undefined) {
    return t;
  }
  const { varsSnapshot: _vs, amendPrefix: _ap, amendJoiner: _aj, ...rest } = t;
  return rest;
}

export function toFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))) return Number(raw);
  return undefined;
}

export function parseFloorsArg(raw: unknown): FloorCoord[] {
  if (typeof raw === 'string') {
    return parseFloorCoordString(raw);
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return [Math.floor(raw)];
  }
  if (!Array.isArray(raw)) return [];
  const coords: FloorCoord[] = [];
  for (const item of raw) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      coords.push(Math.floor(item));
    } else if (typeof item === 'string') {
      coords.push(...parseFloorCoordString(item));
    } else if (Array.isArray(item) && item.length >= 2) {
      const a = Number(item[0]);
      const b = Number(item[1]);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        coords.push([Math.floor(a), Math.floor(b)]);
      }
    } else if (Array.isArray(item) && item.length === 1) {
      const a = Number(item[0]);
      if (Number.isFinite(a)) {
        coords.push(Math.floor(a));
      }
    }
  }
  return coords;
}

export function parseStringList(raw: unknown, fallback: string[] = []): string[] {
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return fallback;
}

export function parseSelectiveLogicValue(raw: unknown): SelectiveLogic | undefined {
  if (raw === 'and_any' || raw === 'not_all' || raw === 'not_any' || raw === 'and_all') {
    return raw;
  }
  return undefined;
}

export function resolveTriggeredLore(
  hookState: HookRuntimeState,
  activeCampaign: CampaignMeta | null,
  activeTimelineId: string | null,
  activeCard: CharacterCardData | null,
  activeWorldbooks: WorldbookData[],
  activeArcNumber?: number,
): TriggeredLoreRecord[] {
  let targetEntry = activeTimelineId ? hookState.conversations[activeTimelineId] : undefined;
  if (!targetEntry && activeCampaign) {
    const targetArc = activeArcNumber ?? activeCampaign.arcNumber;
    const matching = Object.values(hookState.conversations).filter(
      (entry) => entry.campaignId === activeCampaign.id && entry.arcNumber === targetArc,
    );
    matching.sort((a, b) => (b.lastInjectedAt || '').localeCompare(a.lastInjectedAt || ''));
    targetEntry = matching[0];
  }
  if (!targetEntry) return [];
  if (Array.isArray(targetEntry.triggeredLoreLog) && targetEntry.triggeredLoreLog.length > 0) {
    return targetEntry.triggeredLoreLog;
  }
  const uids = targetEntry.injectedLoreUids || {};
  const keys = Object.keys(uids);
  if (keys.length === 0) return [];
  const annotated = collectAllLoreEntriesAnnotated(activeCard, activeWorldbooks);
  const byKey = new Map(annotated.map((item) => [item.key, item]));
  const records: TriggeredLoreRecord[] = [];
  for (const [key, turnNum] of Object.entries(uids)) {
    const found = byKey.get(key);
    if (!found) continue;
    records.push({
      key,
      comment: found.entry.comment || key,
      source: found.source,
      constant: Boolean(found.entry.constant || turnNum === 0),
      matchedKeys: [],
      turnNum,
      recursionDepth: 0,
    });
  }
  return records;
}

export function recordPendingCommit(rt: AppEngineRuntime, convId: string, turnId: string): void {
  if (!convId || !turnId) return;
  const now = Date.now();
  const list = (rt.pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS && x.turnId !== turnId,
  );
  list.push({ turnId, at: now });
  rt.pendingCommitsByConv.set(convId, list);
}

export function getPendingCommitIds(rt: AppEngineRuntime, convId: string): string[] {
  const now = Date.now();
  const list = (rt.pendingCommitsByConv.get(convId) || []).filter(
    (x) => now - x.at < PENDING_COMMIT_TTL_MS,
  );
  if (list.length === 0) rt.pendingCommitsByConv.delete(convId);
  else rt.pendingCommitsByConv.set(convId, list);
  return list.map((x) => x.turnId);
}

export function getDataWarnings(rt: AppEngineRuntime, forceRefresh = false): DataIntegrityIssue[] {
  const now = Date.now();
  if (!forceRefresh && rt.cachedDataWarnings && now - rt.cachedDataWarnings.at < DATA_WARNINGS_TTL_MS) {
    return rt.cachedDataWarnings.value;
  }
  const value = validateDataDirectory(rt.store.dataDir);
  rt.cachedDataWarnings = { at: now, value };
  return value;
}

export function getStCatalog(rt: AppEngineRuntime, forceRefresh = false): ReturnType<typeof scanStCatalog> {
  const now = Date.now();
  if (!forceRefresh && rt.cachedCatalog && now - rt.cachedCatalog.at < ST_CATALOG_TTL_MS) {
    return rt.cachedCatalog.value;
  }
  const value = scanStCatalog();
  rt.cachedCatalog = { at: now, value };
  return value;
}

/**
 * Pure disk-mtime/size state fingerprint so independent OS processes (Sidecar, MCP Server,
 * Lifecycle Hooks) immediately observe each other's writes without cross-process IPC.
 */
export function computeQuickStateVersion(
  rt: AppEngineRuntime,
  opts: {
    reqCampId?: string;
    reqBranchId?: string;
    standby?: boolean;
    sessionCtx: UiSessionContext;
  },
): string {
  const { store } = rt;
  const { reqCampId, reqBranchId, standby = false, sessionCtx } = opts;
  const cfg = store.getConfig();
  const dataDir = store.dataDir;

  let effCampId = '';
  let effBranchId = reqBranchId || '';
  let sidecarConvId = '';
  if (sessionCtx.host === 'agy-sidecar') {
    sidecarConvId = (sessionCtx.conversationId || '').trim();
  }

  if (reqCampId && reqCampId !== '__none__') {
    effCampId = reqCampId.trim();
  } else if (!standby && reqCampId !== '__none__' && sessionCtx.host === 'global') {
    effCampId = (cfg.activeCampaignId || '').trim();
  } else if (sessionCtx.host === 'agy-sidecar' && sidecarConvId && reqCampId !== '__none__') {
    const hookState = store.getHookState();
    const bound = resolveAgySidecarConversation(store, sidecarConvId, hookState, {
      parentConversationId: sessionCtx.parentConversationId,
      rootConversationId: sessionCtx.rootConversationId,
      hostParentChecked: sessionCtx.hostParentChecked,
      brainRootOverride: rt.brainRootDir,
    });
    if (bound?.campaign) {
      effCampId = bound.campaign.id;
      if (!effBranchId && bound.branch) effBranchId = bound.branch.id;
    }
  }

  const campDir = effCampId ? path.join(dataDir, 'campaigns', effCampId) : '';
  const camp = campDir ? store.getCampaign(effCampId) : null;
  const br = camp
    ? (effBranchId ? store.getBranch(camp.id, effBranchId) : null) ||
      store.getActiveBranch(camp.id)
    : null;
  const resolvedBranchId = br?.id || effBranchId || '';

  const parts = [
    String(rt.stateMutationNonce),
    sessionCtx.host,
    sidecarConvId,
    standby ? 'standby' : 'active',
    effCampId,
    resolvedBranchId,
    statSigSafe(path.join(dataDir, 'config.json')),
    statSigSafe(path.join(dataDir, 'runtime', 'cg-secrets.json')),
    statSigSafe(path.join(dataDir, 'runtime', 'conversations')),
    statSigSafe(path.join(dataDir, 'runtime', 'active-turn.json')),
    statSigSafe(path.join(dataDir, 'taste-anchors.md')),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'cards'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'worldbooks'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'presets'))),
    String(getAssetTreeMtimeSig(path.join(dataDir, 'extensions'))),
    statSigSafe(path.join(dataDir, 'personas')),
    statSigSafe(path.join(dataDir, 'campaigns')),
    campDir ? statSigSafe(campDir) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'meta.json')) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'branches.json')) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'taste-anchors.md')) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'visual-notes.md')) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'cg')) : '0:0',
    campDir ? statSigSafe(path.join(campDir, 'vars.json')) : '0:0',
    statSigSafe(rt.brainRootDir),
    String(Math.floor(Date.now() / 60_000)),
  ];

  // For AGY Sidecar conversations, track transcript & per-conversation runtime changes
  if (sidecarConvId) {
    const convTp = resolveTranscriptPath(undefined, sidecarConvId);
    if (convTp) {
      parts.push(statSigSafe(convTp));
      parts.push(statSigSafe(path.join(path.dirname(convTp), 'transcript_full.jsonl')));
    }
    const convTurnFp = path.join(dataDir, 'runtime', 'conv-turns', `${sidecarConvId}.json`);
    const convStateFp = path.join(dataDir, 'runtime', 'conversations', `${sidecarConvId}.json`);
    parts.push(statSigSafe(convTurnFp));
    parts.push(statSigSafe(convStateFp));
  }

  if (campDir && camp) {
    const effArc = br?.arcNumber || camp.arcNumber || 1;
    const turnsDir = path.join(campDir, 'turns');
    const arcFile = path.join(turnsDir, `arc-${effArc}.jsonl`);
    parts.push(statSigSafe(turnsDir));
    parts.push(statSigSafe(arcFile));
    if (br) {
      parts.push(statSigSafe(path.join(campDir, 'branches', br.id, 'vars.json')));
      parts.push(statSigSafe(path.join(campDir, 'branches', br.id, 'state', 'hud.json')));
      parts.push(String(getAssetTreeMtimeSig(path.join(campDir, 'branches', br.id, 'state', 'panels'))));
      const brTp = resolveTranscriptPath(br.transcriptPath, br.conversationId);
      if (brTp) {
        parts.push(statSigSafe(brTp));
        parts.push(statSigSafe(path.join(path.dirname(brTp), 'transcript_full.jsonl')));
      }
    }
  }

  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

export function getBindableForegroundConversation(
  rt: AppEngineRuntime,
  sessionCtx: UiSessionContext,
): {
  conversationId: string;
  transcriptPath?: string;
} | null {
  const { store } = rt;
  if (sessionCtx.host === 'agy-sidecar') {
    const convId = (sessionCtx.conversationId || '').trim();
    if (!convId) return null;
    const resolved = resolveAgySidecarConversation(store, convId, store.getHookState(), {
      parentConversationId: sessionCtx.parentConversationId,
      rootConversationId: sessionCtx.rootConversationId,
      hostParentChecked: sessionCtx.hostParentChecked,
      brainRootOverride: rt.brainRootDir,
    });
    if (!resolved || !resolved.bindable) return null;
    return {
      conversationId: resolved.conversationId,
      transcriptPath: resolved.transcriptPath,
    };
  }
  return null;
}

export function trySilentBindForegroundConversation(
  rt: AppEngineRuntime,
  targetCampId: string,
  opts: { initialMode?: RpMode; cleanupEphemeralPrev?: boolean } | undefined,
  sessionCtx: UiSessionContext,
): {
  silentBound: boolean;
  reason?: string;
  boundConversationId?: string;
  reboundFromCampaignId?: string;
  campaign?: CampaignMeta;
  branch?: CampaignBranch;
} {
  const { store } = rt;
  const camp = store.getCampaign(targetCampId);
  if (!camp) return { silentBound: false, reason: 'campaign_not_found' };

  const fg = getBindableForegroundConversation(rt, sessionCtx);
  if (!fg) {
    const hasConv =
      sessionCtx.host === 'agy-sidecar' ? Boolean(sessionCtx.conversationId?.trim()) : false;
    return { silentBound: false, reason: hasConv ? 'not_bindable' : 'no_conversation' };
  }

  const res = preBindConversationToCampaign({
    store,
    conversationId: fg.conversationId,
    transcriptPath: fg.transcriptPath,
    campaignId: camp.id,
    cleanupEphemeralPrev: opts?.cleanupEphemeralPrev,
  });
  if (!res.ok) {
    return {
      silentBound: false,
      reason: res.reason,
      boundConversationId: res.boundConversationId,
    };
  }
  let boundCamp = res.campaign;
  if (opts?.initialMode && boundCamp.mode !== opts.initialMode) {
    boundCamp = store.saveCampaign({ ...boundCamp, mode: opts.initialMode });
  }
  return {
    silentBound: true,
    campaign: boundCamp,
    branch: res.branch,
    reboundFromCampaignId: res.reboundFromCampaignId,
  };
}

export function resolveCampaignAndBranchForApp(
  store: TavernStore,
  args: Record<string, unknown>,
  sessionCtx?: UiSessionContext,
): {
  campaign: CampaignMeta | null;
  branch: CampaignBranch | null;
} {
  const cfg = store.getConfig();
  const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
  const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';

  if (!reqCampId && sessionCtx?.host === 'agy-sidecar' && sessionCtx.conversationId) {
    const resolved = resolveAgySidecarConversation(
      store,
      sessionCtx.conversationId,
      store.getHookState(),
      {
        parentConversationId: sessionCtx.parentConversationId,
        rootConversationId: sessionCtx.rootConversationId,
        hostParentChecked: sessionCtx.hostParentChecked,
      },
    );
    if (resolved?.campaign) {
      return {
        campaign: resolved.campaign,
        branch:
          (reqBranchId ? store.getBranch(resolved.campaign.id, reqBranchId) : null) ||
          resolved.branch ||
          store.getActiveBranch(resolved.campaign.id),
      };
    }
  }

  const campaign =
    (reqCampId && reqCampId !== '__none__' ? store.getCampaign(reqCampId) : null) ||
    (cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null) ||
    store.listCampaigns()[0] ||
    null;
  if (!campaign) return { campaign: null, branch: null };
  const branch =
    (reqBranchId ? store.getBranch(campaign.id, reqBranchId) : null) ||
    store.getActiveBranch(campaign.id);
  return { campaign, branch };
}

export function resolveCampaignOrThrowForApp(
  store: TavernStore,
  args: Record<string, unknown>,
  sessionCtx?: UiSessionContext,
): {
  campaign: CampaignMeta;
  branch: CampaignBranch | null;
} {
  const { campaign, branch } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
  if (!campaign) {
    throw new Error('尚无激活的剧目（Campaign），请先在 AgyTavern 侧边栏导入角色卡并创建剧目。');
  }
  return { campaign, branch };
}

export function buildStatePayload(
  rt: AppEngineRuntime,
  opts: {
    forceCatalogRefresh?: boolean;
    extraPendingTurnId?: string;
    campaignId?: string;
    branchId?: string;
    omitCardListAvatars?: boolean;
    standby?: boolean;
    sessionCtx: UiSessionContext;
  },
) {
  const { store } = rt;
  const { sessionCtx } = opts;
  const config = store.getConfig();
  const campaigns = store.listCampaigns();
  const rawReqCamp = opts.campaignId?.trim() || '';
  const explicitNone = rawReqCamp === '__none__';
  const reqCampId = explicitNone ? '' : rawReqCamp;
  const reqBranchId = explicitNone ? '' : opts.branchId?.trim() || '';
  const nowMs = Date.now();

  const isAgySidecar = sessionCtx.host === 'agy-sidecar';
  const hookState = store.getHookState();
  const activeTurnCtx = store.getActiveTurnContext();

  const resolvedAgy = isAgySidecar
    ? resolveAgySidecarConversation(store, sessionCtx.conversationId, hookState, {
        parentConversationId: sessionCtx.parentConversationId,
        rootConversationId: sessionCtx.rootConversationId,
        hostParentChecked: sessionCtx.hostParentChecked,
        brainRootOverride: rt.brainRootDir,
      })
    : null;

  let activeCampaign: CampaignMeta | null = null;
  let autoDetectedBranchId: string | undefined;

  if (explicitNone) {
    activeCampaign = null;
  } else if (reqCampId) {
    activeCampaign = store.getCampaign(reqCampId) || null;
  } else if (isAgySidecar) {
    if (resolvedAgy?.campaign) {
      activeCampaign = resolvedAgy.campaign;
      autoDetectedBranchId = resolvedAgy.branch?.id;
    } else {
      // Unbound AGY conversation or empty 0-message draft -> stay cleanly in Standby Lobby!
      activeCampaign = null;
    }
  } else if (!opts.standby) {
    activeCampaign =
      (config.activeCampaignId ? store.getCampaign(config.activeCampaignId) : null) ||
      campaigns[0] ||
      null;
  }

  const cards = store.listCards();
  const worldbooks = store.listWorldbooks();
  let presets = store.listPresets();
  if (presets.length === 0) {
    store.ensureDefaultPreset();
    presets = store.listPresets();
  }
  const activeCard = activeCampaign?.cardId ? store.getCard(activeCampaign.cardId) : null;
  const activePreset =
    (activeCampaign?.presetId ? store.getPreset(activeCampaign.presetId) : null) ||
    (config.activePresetId ? store.getPreset(config.activePresetId) : null) ||
    presets[0] ||
    null;

  const arcNumbers = activeCampaign ? store.listArcNumbers(activeCampaign.id) : [];

  // Ensure branch DAG exists & sync any freshly Forked conversations from brain/ (debounced per campaign)
  if (activeCampaign) {
    const lastSyncAt = rt.lastBrainSyncByCamp.get(activeCampaign.id) || 0;
    const shouldSyncBrain =
      Boolean(opts.forceCatalogRefresh) || nowMs - lastSyncAt >= BRAIN_SYNC_TTL_MS;
    if (shouldSyncBrain) {
      rt.lastBrainSyncByCamp.set(activeCampaign.id, nowMs);
      syncDiscoveredBranchesFromBrain(store, activeCampaign, hookState, rt.brainRootDir);
      activeCampaign = store.getCampaign(activeCampaign.id) || activeCampaign;
    }
  }

  // Pick branch: explicit reqBranchId > exact conversation branch > campaign active branch
  let activeBranch: CampaignBranch | null = null;
  if (activeCampaign) {
    if (reqBranchId) {
      const requested = store.getBranch(activeCampaign.id, reqBranchId);
      if (requested && requested.id === reqBranchId) {
        activeBranch = requested;
      }
    }
    if (!activeBranch && autoDetectedBranchId) {
      const fromAuto = store.getBranch(activeCampaign.id, autoDetectedBranchId);
      if (fromAuto && fromAuto.id === autoDetectedBranchId) {
        activeBranch = fromAuto;
      }
    }
    if (!activeBranch) {
      activeBranch = store.getActiveBranch(activeCampaign.id);
    }
  }

  const branches = activeCampaign
    ? buildBranchTreeSummaries({
        store,
        campaign: activeCampaign,
        hookState,
        activeBranchId: activeBranch?.id,
        getPendingIds: (convId) => getPendingCommitIds(rt, convId),
      })
    : [];

  const pendingForActive = activeBranch?.conversationId
    ? getPendingCommitIds(rt, activeBranch.conversationId)
    : [];
  if (opts.extraPendingTurnId && !pendingForActive.includes(opts.extraPendingTurnId)) {
    pendingForActive.push(opts.extraPendingTurnId);
  }

  const ancestry =
    activeCampaign && activeBranch
      ? getBranchAncestryTurns({
          store,
          campaign: activeCampaign,
          branch: activeBranch,
          pendingTurnIds: pendingForActive,
        })
      : null;

  const priorArcTurns = ancestry ? ancestry.priorArcTurns : [];
  const currentArcTurns = ancestry ? ancestry.currentArcTurns : [];
  if (activeCampaign && activeBranch && ancestry) {
    const reconciled = reconcileBranchVarsOnRevert({
      store,
      campaign: activeCampaign,
      branch: activeBranch,
      currentArcTurns,
      priorArcTurns,
      liveTelemetry: ancestry.liveTelemetry,
      mode: 'poll',
    });
    activeBranch = reconciled.branch;
  }

  const storedArcTurnCount =
    activeCampaign && activeBranch
      ? store.readArcTurns(activeCampaign.id, activeBranch.arcNumber).length
      : 0;

  const archive = activeCampaign ? store.getArchive(activeCampaign.id, activeBranch?.id) : '';
  const archiveDraft = activeCampaign
    ? store.getArchiveDraft(activeCampaign.id, activeBranch?.id)
    : '';
  const archiveSnapshots = activeCampaign
    ? store.listArchiveSnapshots(activeCampaign.id, activeBranch?.id)
    : [];
  const handoffTail = activeCampaign
    ? store.getHandoffTail(activeCampaign.id, activeBranch?.id)
    : [];
  const personas = store.listPersonas();

  const tasteCardId = activeCard?.id || '';
  const tastePresetId = activePreset?.id || '';
  const cardPresetEntries = tasteCardId ? store.listCardPresetTasteAnchors(tasteCardId) : [];
  const cardPresetMap: Record<string, string> = Object.fromEntries(
    cardPresetEntries.map((item) => [item.presetId, item.content]),
  );
  const tasteAnchors = {
    global: store.getGlobalTasteAnchors(),
    card: tasteCardId ? store.getCardTasteAnchors(tasteCardId) : '',
    cardPreset: tasteCardId && tastePresetId ? cardPresetMap[tastePresetId] || '' : '',
    campaign: activeCampaign ? store.getCampaignTasteAnchors(activeCampaign.id) : '',
    ...(tasteCardId ? { cardId: tasteCardId, cardName: activeCard?.name || tasteCardId } : {}),
    ...(tastePresetId
      ? { presetId: tastePresetId, presetName: activePreset?.name || tastePresetId }
      : {}),
    cardPresetMap,
  };

  const staticChars =
    (activeCard?.description.length || 0) +
    (activeCard?.personality.length || 0) +
    (activeCard?.scenario.length || 0) +
    archive.length +
    4000;
  const liveTelemetry = ancestry?.liveTelemetry || null;

  const activeTimelineId =
    activeBranch?.conversationId || ancestry?.liveTelemetry?.conversationId || null;
  const activeWorldbooks = activeCampaign
    ? activeCampaign.activeWorldbookIds
        .map((id) => worldbooks.find((w) => w.id === id))
        .filter((w): w is WorldbookData => Boolean(w))
    : [];
  const triggeredLore = resolveTriggeredLore(
    hookState,
    activeCampaign,
    activeTimelineId,
    activeCard,
    activeWorldbooks,
    activeBranch?.arcNumber,
  );

  let campaignSessions: ReturnType<typeof discoverAllCampaignSessions> = [];
  if (activeCampaign) {
    const cachedSess = rt.cachedSessionsByCamp.get(activeCampaign.id);
    if (
      !opts.forceCatalogRefresh &&
      cachedSess &&
      nowMs - cachedSess.at < CAMPAIGN_SESSIONS_TTL_MS
    ) {
      campaignSessions = cachedSess.value;
    } else {
      campaignSessions = discoverAllCampaignSessions(activeCampaign, store, hookState);
      rt.cachedSessionsByCamp.set(activeCampaign.id, { at: nowMs, value: campaignSessions });
    }
  }

  const timelines: CampaignTimelineSummary[] = activeBranch
    ? branches
        .filter((b) => b.arcNumber === activeBranch.arcNumber && b.conversationId)
        .map((b) => ({
          conversationId: b.conversationId!,
          transcriptPath: '',
          mtimeMs: Date.parse(b.lastActiveAt) || Date.now(),
          committedCount: b.turnCount,
          totalUserTurns: b.totalUserTurns,
          lastFloor: b.lastFloor,
          isActive: b.id === activeBranch.id,
        }))
    : [];

  const fallbackEstimatedTokens = activeCampaign
    ? estimateArcContextTokens(staticChars, currentArcTurns, handoffTail)
    : 0;
  const estimatedArcTokens =
    liveTelemetry && liveTelemetry.realContextTokens > 0
      ? liveTelemetry.realContextTokens
      : fallbackEstimatedTokens;

  const latestHookActivityByCamp = new Map<string, string>();
  for (const convMeta of Object.values(hookState.conversations || {})) {
    if (!convMeta?.campaignId || !convMeta.lastInjectedAt) continue;
    const prev = latestHookActivityByCamp.get(convMeta.campaignId) || '';
    if (convMeta.lastInjectedAt > prev) {
      latestHookActivityByCamp.set(convMeta.campaignId, convMeta.lastInjectedAt);
    }
  }
  const enrichedCampaigns = campaigns.map((c) => {
    let latest = c.updatedAt || c.createdAt || '';
    const hookTs = latestHookActivityByCamp.get(c.id);
    if (hookTs && hookTs > latest) latest = hookTs;
    const brList = store.listBranches(c.id);
    let boundConversationId: string | undefined;
    for (const br of brList) {
      const brTs = br.updatedAt || br.createdAt || '';
      if (brTs && brTs > latest) latest = brTs;
      if (br.conversationId && (!boundConversationId || br.id === c.activeBranchId)) {
        boundConversationId = br.conversationId;
      }
    }
    if (activeCampaign && c.id === activeCampaign.id) {
      for (const b of branches) {
        if (b.lastActiveAt && b.lastActiveAt > latest) latest = b.lastActiveAt;
      }
    }
    return {
      ...c,
      turnCount: store.countCampaignTurns(c.id),
      hasBoundConversation: Boolean(boundConversationId),
      ...(boundConversationId ? { boundConversationId } : {}),
      lastActiveAt: latest || c.updatedAt,
    };
  });

  const foregroundConversation =
    isAgySidecar && resolvedAgy
      ? {
          conversationId: resolvedAgy.conversationId,
          campaignId: resolvedAgy.campaign?.id || '',
          ...(resolvedAgy.branch?.id ? { branchId: resolvedAgy.branch.id } : {}),
          bindable: resolvedAgy.bindable,
          sessionInjected: resolvedAgy.sessionInjected,
          ...(resolvedAgy.isArtStudio ? { isArtStudio: true } : {}),
        }
      : null;

  const cgSecrets = store.getCgSecrets();
  const effectiveCgPolicy = resolveCampaignCgPolicy(config, activeCampaign);
  const allVisibleTurns = [...priorArcTurns, ...currentArcTurns];
  const cgGallery = activeCampaign
    ? collectBranchCgGallery(allVisibleTurns, activeCampaign.cgPinnedRefAsset?.file)
    : [];
  const storyConversationId =
    activeBranch?.conversationId ||
    branches.find((b) => b.conversationId)?.conversationId ||
    undefined;

  const branchVars = activeCampaign
    ? store.getCampaignVars(activeCampaign.id, activeBranch?.id)
    : {};
  const diskState =
    activeCampaign && activeBranch
      ? readBranchStateWorkspace(store, activeCampaign.id, activeBranch.id)
      : null;
  const varsPersistedPanels = readPersistedPanelsFromVars(branchVars);
  const varsUpdatedFloorByKey = new Map(
    varsPersistedPanels.map((p) => [p.key, p.updatedFloor]),
  );
  const effectivePersistedPanels =
    diskState && diskState.initialized
      ? diskState.panels.map((p) => ({
          ...p,
          ...(varsUpdatedFloorByKey.get(p.key) !== undefined
            ? { updatedFloor: varsUpdatedFloorByKey.get(p.key) }
            : {}),
        }))
      : varsPersistedPanels;
  const liveHud =
    diskState && diskState.initialized && diskState.hud !== undefined
      ? diskState.hud
      : readLiveHudFromVars(branchVars);
  const latestTurn = allVisibleTurns[allVisibleTurns.length - 1];
  const prevTurn =
    allVisibleTurns.length >= 2 ? allVisibleTurns[allVisibleTurns.length - 2] : undefined;
  const prevHudForRender = prevTurn?.hud ?? {};
  const hudChangedKeys = computeHudChangedKeys(prevHudForRender, liveHud);
  const renderCtx = {
    prevHud: prevHudForRender,
    changedKeys: hudChangedKeys,
    floor: latestTurn?.floor ?? 0,
    arc: activeBranch?.arcNumber ?? activeCampaign?.arcNumber ?? 1,
  };
  const panelsDirPath =
    activeCampaign && activeBranch
      ? branchPanelsDir(store, activeCampaign.id, activeBranch.id)
      : undefined;
  const hudFilePath =
    activeCampaign && activeBranch
      ? branchHudFile(store, activeCampaign.id, activeBranch.id)
      : undefined;
  const renderedSheets = effectivePersistedPanels.map((p) => {
    const titleRes = renderHudTemplate(p.title, liveHud, renderCtx);
    const contentRes = renderHudTemplate(p.content, liveHud, renderCtx);
    const renderedContent = contentRes.output;
    const renderError = titleRes.error || contentRes.error;
    return {
      key: p.key,
      title: titleRes.output,
      rawTitle: p.title,
      display: resolvePanelDisplayMode(p),
      ...(p.category ? { category: p.category } : {}),
      ...(typeof p.order === 'number' ? { order: p.order } : {}),
      collapsible: p.collapsible !== false,
      defaultCollapsed: Boolean(p.defaultCollapsed),
      renderedContent,
      rawContent: p.content,
      headings: extractMarkdownHeadings(renderedContent),
      charCount: p.content.length,
      ...(typeof p.updatedFloor === 'number' ? { updatedFloor: p.updatedFloor } : {}),
      ...(renderError ? { renderError } : {}),
      ...(panelsDirPath ? { filePath: path.join(panelsDirPath, panelMarkdownFilename(p.key)) } : {}),
    };
  });

  return {
    config,
    ...(isAgySidecar ? { agySidecar: true } : {}),
    ...(resolvedAgy?.isArtStudio ? { isArtStudioConversation: true } : {}),
    cgStatus: {
      defaultMode: config.cgDefaultMode || 'off',
      defaultProvider: config.cgDefaultProvider || 'host-native',
      cooldownFloors: config.cgCooldownFloors ?? 4,
      styleNote: config.cgStyleNote || '',
      artModel: config.cgArtModel || 'flash',
      openaiBaseUrl: config.cgOpenAiBaseUrl || '',
      openaiModel: config.cgOpenAiModel || '',
      geminiBaseUrl: config.cgGeminiBaseUrl || '',
      geminiModel: config.cgGeminiModel || '',
      hasOpenAiKey: Boolean(expandEnvSecret(cgSecrets.openaiApiKey)),
      hasGeminiKey: Boolean(expandEnvSecret(cgSecrets.geminiApiKey)),
    },
    campaignCg: activeCampaign
      ? {
          effectiveMode: effectiveCgPolicy.mode,
          effectiveProvider: effectiveCgPolicy.provider,
          modeOverride: activeCampaign.cgMode || '',
          providerOverride: activeCampaign.cgProvider || '',
          cooldownFloors: effectiveCgPolicy.cooldownFloors,
          styleNote: activeCampaign.cgStyleNote ?? '',
          useCardAvatarRef: Boolean(activeCampaign.cgUseCardAvatarRef),
          hasCardAvatar: Boolean(activeCard && store.cardAvatarFilePath(activeCard.id)),
          pinnedRefAsset: activeCampaign.cgPinnedRefAsset || null,
          artConversationId: activeCampaign.artConversationId || '',
          storyConversationId: storyConversationId || '',
          visualNotes: store.getCampaignVisualNotes(activeCampaign.id),
        }
      : null,
    cgGallery,
    campaigns: enrichedCampaigns,
    activeCampaign,
    activeBranch: activeBranch
      ? {
          id: activeBranch.id,
          label: activeBranch.label,
          arcNumber: activeBranch.arcNumber,
          kind: activeBranch.kind,
          parentBranchId: activeBranch.parentBranchId,
          forkedFromFloor: activeBranch.forkedFromFloor,
          conversationId: activeBranch.conversationId,
          compactionCount: activeBranch.compactionCount,
        }
      : null,
    branches,
    liveTurnEvent: activeTurnCtx
      ? {
          campaignId: activeTurnCtx.campaignId,
          branchId: activeTurnCtx.branchId,
          conversationId: activeTurnCtx.conversationId,
          updatedAt: activeTurnCtx.updatedAt,
        }
      : null,
    foregroundConversation,
    activeCard: activeCard
      ? {
          id: activeCard.id,
          name: activeCard.name,
          firstMessage: activeCard.firstMessage,
          alternateGreetings: activeCard.alternateGreetings,
          avatarKey: getCardAvatarSig(store, activeCard),
          avatarDataUrl:
            opts.omitCardListAvatars === false ? getCachedCardAvatarDataUrl(rt, activeCard) : undefined,
        }
      : null,
    activePreset,
    cards: cards.map((c) => ({
      id: c.id,
      name: c.name,
      tags: c.tags,
      embeddedLoreCount: c.embeddedLorebook?.length || 0,
      greetingsCount: 1 + (c.alternateGreetings?.length || 0),
      avatarKey: getCardAvatarSig(store, c),
      avatarDataUrl:
        opts.omitCardListAvatars === false ? getCachedCardAvatarDataUrl(rt, c) : undefined,
      importedAt: c.importedAt,
    })),
    worldbooks: worldbooks.map((w) => ({
      id: w.id,
      name: w.name,
      entryCount: w.entries.length,
    })),
    extensions: listAvailableExtensions(store),
    presets,
    personas,
    arcNumbers,
    priorArcTurns: priorArcTurns.slice(-150).map(toClientTurn),
    currentArcTurns: currentArcTurns.map(toClientTurn),
    storedArcTurnCount,
    timelines,
    campaignSessions,
    activeTimelineId,
    totalFloorCount: priorArcTurns.length + currentArcTurns.length,
    archivedTotalCount: priorArcTurns.length,
    archivedTurnsPreview: [],
    archive,
    archiveDraft,
    archiveSnapshots,
    handoffTail,
    estimatedArcTokens,
    liveTelemetry,
    triggeredLore,
    tasteAnchors,
    dataWarnings: getDataWarnings(rt, Boolean(opts.forceCatalogRefresh)),
    campaignVars: branchVars,
    liveHud,
    sheets: renderedSheets,
    ...(hudFilePath ? { hudFilePath } : {}),
    sixDimTemplate: activePreset?.compactionTemplate?.trim() || SIX_DIM_ARCHIVE_TEMPLATE,
    stCatalog: getStCatalog(rt, Boolean(opts.forceCatalogRefresh)),
    serverVersion: AGY_TAVERN_VERSION,
    stateVersion: computeQuickStateVersion(rt, {
      reqCampId: activeCampaign?.id || (explicitNone ? '__none__' : undefined),
      reqBranchId: activeBranch?.id,
      standby: Boolean((opts.standby || explicitNone) && !activeCampaign),
      sessionCtx,
    }),
    resolvedCss: resolveEffectiveCustomCss({
      config,
      preset: activePreset,
      card: activeCard,
      target: 'sidebar',
    }),
    effectiveAllowedImageDomains: resolveAllowedImageDomains(config.allowedImageDomains),
    hostThemePlugin: getHostThemePluginStatus({ bundleVersion: AGY_TAVERN_VERSION }),
  };
}
