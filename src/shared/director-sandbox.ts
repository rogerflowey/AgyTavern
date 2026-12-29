import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  branchHistoryDir,
  branchStateDir,
  resolveLoreMetadataFromFilePath,
} from './branch-workspace.js';
import {
  evaluateReferenceGate,
  hasLockedContentUnderDirectory,
  readBranchClearanceFromVars,
  type BranchClearanceState,
  type ReferenceGateEvaluation,
} from './reference-gate.js';
import { isPathInside, type TavernStore } from './storage.js';
import type { CampaignBranch, CampaignMeta } from './types.js';

export type NativeFileToolKind = 'read' | 'write' | 'search';

export interface ParsedNativeFileToolCall {
  toolName: string;
  kind: NativeFileToolKind;
  rawPath: string;
}

export interface DirectorSandboxDecision {
  decision: 'allow' | 'deny' | 'force_ask';
  reason?: string;
  resolvedPath?: string;
  gateEvaluation?: ReferenceGateEvaluation;
}

const READ_TOOLS = new Set(['read_file', 'view_file']);
const WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
]);
const SEARCH_TOOLS = new Set(['grep_search', 'find_by_name', 'list_dir']);

/** Workshop-only MCP tools blocked inside bound story director conversations */
export const DIRECTOR_BLOCKED_MCP_TOOLS = new Set([
  'rp_inspect_campaign_index',
  'rp_validate_data',
  'rp_cg_studio',
]);

const ALLOWED_WRITE_EXT_RE = /\.(?:md|txt|json|html|yaml|yml)$/i;
const SAFE_CONV_ID_RE = /^[A-Za-z0-9_-]{6,128}$/;
const OWN_STEP_OUTPUT_REL_RE = /^\d+\/output\.txt$/;

function collectAllowedPluginSkillDirs(store: TavernStore): string[] {
  const rawCandidates = [
    path.join(store.rootDir, 'plugin', 'skills'),
    path.join(store.rootDir, '.plugin-dist', 'agy-tavern', 'skills'),
    path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-tavern', 'skills'),
  ];
  const entryScript = process.argv[1];
  if (entryScript) {
    try {
      const realScript = realPathOrResolved(entryScript);
      const pluginRootCandidate = path.resolve(path.dirname(realScript), '..', '..');
      if (
        fs.existsSync(path.join(pluginRootCandidate, 'agents', 'rp-director.md')) ||
        fs.existsSync(path.join(pluginRootCandidate, 'plugin.json')) ||
        fs.existsSync(path.join(pluginRootCandidate, '.claude-plugin'))
      ) {
        rawCandidates.push(path.join(pluginRootCandidate, 'skills'));
      }
    } catch {
      // ignore invalid argv[1]
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of rawCandidates) {
    if (!fs.existsSync(dir)) continue;
    const real = realPathOrResolved(dir);
    if (!seen.has(real)) {
      seen.add(real);
      out.push(real);
    }
  }
  return out;
}

function isAllowedPluginSkillRead(store: TavernStore, realTarget: string): boolean {
  if (!/\.md$/i.test(realTarget)) return false;
  for (const skillDir of collectAllowedPluginSkillDirs(store)) {
    if (
      isPathInside(skillDir, realTarget) &&
      !hasHiddenPathSegmentRelative(skillDir, realTarget)
    ) {
      return true;
    }
  }
  return false;
}

function isAllowedOwnStepOutputRead(
  realTarget: string,
  conversationId?: string,
  transcriptPath?: string,
): boolean {
  const convId = (conversationId || '').trim();
  if (!convId || !SAFE_CONV_ID_RE.test(convId)) return false;

  const candidateStepsDirs: string[] = [];
  if (transcriptPath && transcriptPath.trim()) {
    try {
      const realTr = realPathOrResolved(transcriptPath);
      const logsDir = path.dirname(realTr);
      const sysGenDir = path.dirname(logsDir);
      const convBrainDir = path.dirname(sysGenDir);
      if (
        path.basename(logsDir) === 'logs' &&
        path.basename(sysGenDir) === '.system_generated' &&
        path.basename(convBrainDir) === convId
      ) {
        candidateStepsDirs.push(path.join(sysGenDir, 'steps'));
      }
    } catch {
      // ignore invalid transcriptPath
    }
  }
  const home = os.homedir();
  candidateStepsDirs.push(
    path.join(home, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'steps'),
    path.join(home, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'steps'),
  );

  for (const dir of candidateStepsDirs) {
    const realStepsDir = realPathOrResolved(dir);
    if (!isPathInside(realStepsDir, realTarget)) continue;
    const rel = path.relative(realStepsDir, realTarget).split(path.sep).join('/');
    if (OWN_STEP_OUTPUT_REL_RE.test(rel)) {
      return true;
    }
  }
  return false;
}

function parseArgsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return {};
}

function extractPathFromArgs(args: Record<string, unknown>, kind: NativeFileToolKind): string {
  const candidates =
    kind === 'search'
      ? ['SearchPath', 'SearchDirectory', 'DirectoryPath', 'Path', 'AbsolutePath', 'path', 'dir']
      : ['Path', 'TargetFile', 'AbsolutePath', 'file_path', 'path'];

  for (const key of candidates) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  // Case-insensitive fallback
  const lowerMap = new Map(Object.entries(args).map(([k, v]) => [k.toLowerCase(), v]));
  for (const key of candidates) {
    const val = lowerMap.get(key.toLowerCase());
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

/**
 * Identify native Antigravity file/search tool calls from `PreToolUse` payloads.
 */
export function extractNativeFileToolCall(toolCall?: {
  name?: string;
  args?: unknown;
}): ParsedNativeFileToolCall | null {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const rawName = toolCall.name.trim().toLowerCase().replace(/^cortex_step_type_/, '');
  let kind: NativeFileToolKind | null = null;
  if (READ_TOOLS.has(rawName)) kind = 'read';
  else if (WRITE_TOOLS.has(rawName)) kind = 'write';
  else if (SEARCH_TOOLS.has(rawName)) kind = 'search';
  if (!kind) return null;

  const args = parseArgsObject(toolCall.args);
  const rawPath = extractPathFromArgs(args, kind);
  return { toolName: rawName, kind, rawPath };
}

/**
 * Resolve a target path through all existing symlinks cleanly even when leaf files or
 * subdirectories do not exist yet (e.g. `write_file` creating a new file in `state/`).
 */
export function resolvePathFollowingSymlinks(targetPath: string, baseDir?: string): string {
  const abs = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(baseDir || process.cwd(), targetPath);

  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }

  const trailing: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(path.basename(cur));
    cur = parent;
  }
  const realAncestor = fs.realpathSync(cur);
  return path.join(realAncestor, ...trailing);
}

function realPathOrResolved(p: string): string {
  try {
    if (fs.existsSync(p)) return fs.realpathSync(p);
  } catch {
    // fallback below
  }
  return resolvePathFollowingSymlinks(p);
}

function hasHiddenPathSegmentRelative(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath).split(path.sep).join('/');
  if (!rel || rel === '.') return false;
  return rel.split('/').some((seg) => seg.startsWith('.'));
}

/**
 * Evaluate whether a bound RP director conversation is permitted to execute a native
 * file read/write/search tool on `call.rawPath`.
 *
 * Security & spoiler invariants:
 * - Writes are STRICTLY jailed to `campaigns/<id>/branches/<branchId>/state/**` (text files only).
 * - Reads are restricted to THIS campaign's mounted assets (`worldbooks/<active>/entries`,
 *   `cards/<cardId>/lore` + card prose `.md`, `references/`, mounted extension `prompt.md`,
 *   campaign `visual-notes.md`, and THIS branch's `history/` + `state/` + `archive.md`).
 * - Blocks `runtime/` (including `cg-secrets.json`), `config.json`, other campaigns,
 *   other branches, raw `turns/arc-*.jsonl`, dotfiles, and symlink escapes.
 * - Enforces `.gate.json` reference clearance gates on `read_file` and denies recursive
 *   directory search/listing over locked vaults.
 */
export function evaluateDirectorFileAccess(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  call: ParsedNativeFileToolCall;
  cwd?: string;
  clearance?: BranchClearanceState | null;
  conversationId?: string;
  transcriptPath?: string;
}): DirectorSandboxDecision {
  const { store, campaign, branch, call, cwd, conversationId, transcriptPath } = params;

  if (!call.rawPath || call.rawPath.includes('\0')) {
    return {
      decision: 'deny',
      reason: '文件路径无效或为空；请传入当前剧目工作区内的绝对路径。',
    };
  }

  let realTarget: string;
  try {
    realTarget = resolvePathFollowingSymlinks(call.rawPath, cwd);
  } catch {
    return {
      decision: 'deny',
      reason: `无法解析目标路径：${call.rawPath}`,
    };
  }

  // Strictly scoped read-only system exceptions outside `data/`:
  // 1) AgyTavern's own plugin `skills/**/*.md` (e.g. host auto-attached `/ooc` SKILL.md)
  // 2) This conversation's OWN host-truncated tool output `.system_generated/steps/<N>/output.txt`
  if (call.kind === 'read') {
    if (
      isAllowedPluginSkillRead(store, realTarget) ||
      isAllowedOwnStepOutputRead(realTarget, conversationId || branch.conversationId, transcriptPath || branch.transcriptPath)
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  const realDataDir = realPathOrResolved(store.dataDir);
  if (!isPathInside(realDataDir, realTarget)) {
    return {
      decision: 'deny',
      reason: `rp-director 仅允许访问 AgyTavern 当前剧目数据目录内已授权的路径（已拦截越界路径：${call.rawPath}）。`,
    };
  }

  const realStateDir = realPathOrResolved(branchStateDir(store, campaign.id, branch.id));

  // ---- Write / Edit policy: STRICTLY current branch `state/**` only ----
  if (call.kind === 'write') {
    if (!isPathInside(realStateDir, realTarget) || path.resolve(realTarget) === path.resolve(realStateDir)) {
      return {
        decision: 'deny',
        reason: `rp-director 仅允许修改当前分支状态目录 \`${realStateDir}\` 下的文件（如 \`director-notes.md\` 或 \`panels/<key>.md\`）；角色卡、世界书、参考资料、历史投影与底层存档均为只读。`,
      };
    }
    if (hasHiddenPathSegmentRelative(realStateDir, realTarget)) {
      return {
        decision: 'deny',
        reason: '禁止在分支状态目录下写入隐藏文件（以 `.` 开头）。',
      };
    }
    if (!ALLOWED_WRITE_EXT_RE.test(realTarget)) {
      return {
        decision: 'deny',
        reason: '分支状态目录仅支持写入文本类文件（.md / .txt / .json / .html / .yaml / .yml）。',
      };
    }
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // ---- Read / Search policy: strictly scoped to current campaign + active branch ----
  const realRefsDir = realPathOrResolved(path.join(store.dataDir, 'references'));
  const realHistoryDir = realPathOrResolved(branchHistoryDir(store, campaign.id, branch.id));
  const realBranchDir = realPathOrResolved(store.branchDir(campaign.id, branch.id));

  // 1. Current branch `state/**` and `history/**` and `archive.md`
  if (
    isPathInside(realStateDir, realTarget) &&
    !hasHiddenPathSegmentRelative(realStateDir, realTarget)
  ) {
    return { decision: 'allow', resolvedPath: realTarget };
  }
  if (
    isPathInside(realHistoryDir, realTarget) &&
    !hasHiddenPathSegmentRelative(realHistoryDir, realTarget)
  ) {
    return { decision: 'allow', resolvedPath: realTarget };
  }
  if (call.kind === 'read' && path.resolve(realTarget) === path.resolve(path.join(realBranchDir, 'archive.md'))) {
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // 2. Current campaign `visual-notes.md` (read-only)
  const realVisualNotes = realPathOrResolved(store.campaignVisualNotesPath(campaign.id));
  if (call.kind === 'read' && path.resolve(realTarget) === path.resolve(realVisualNotes)) {
    return { decision: 'allow', resolvedPath: realTarget };
  }

  // 3. References directory (`data/references/**`) with declarative `.gate.json` clearance gate
  if (isPathInside(realRefsDir, realTarget)) {
    if (hasHiddenPathSegmentRelative(realRefsDir, realTarget)) {
      return {
        decision: 'deny',
        reason: '禁止访问参考资料目录中的隐藏文件或 .git / .gate.json 元数据。',
      };
    }
    const effectiveClearance =
      params.clearance ??
      readBranchClearanceFromVars(store.getCampaignVars(campaign.id, branch.id));

    if (call.kind === 'search') {
      let isTargetFile = false;
      try {
        isTargetFile = fs.existsSync(realTarget) && fs.statSync(realTarget).isFile();
      } catch {
        isTargetFile = false;
      }
      if (isTargetFile) {
        const gateEval = evaluateReferenceGate({
          refsDir: realRefsDir,
          targetPath: realTarget,
          clearance: effectiveClearance,
        });
        if (!gateEval.allowed) {
          return {
            decision: 'deny',
            reason: gateEval.reason,
            resolvedPath: realTarget,
            gateEvaluation: gateEval,
          };
        }
        return { decision: 'allow', resolvedPath: realTarget, gateEvaluation: gateEval };
      }
      const lockedCheck = hasLockedContentUnderDirectory({
        refsDir: realRefsDir,
        targetDir: realTarget,
        clearance: effectiveClearance,
      });
      if (lockedCheck.blocked) {
        return {
          decision: 'deny',
          reason: lockedCheck.reason,
        };
      }
      return { decision: 'allow', resolvedPath: realTarget };
    }

    const gateEval = evaluateReferenceGate({
      refsDir: realRefsDir,
      targetPath: realTarget,
      clearance: effectiveClearance,
    });
    if (!gateEval.allowed) {
      return {
        decision: gateEval.action,
        reason: gateEval.reason,
        resolvedPath: realTarget,
        gateEvaluation: gateEval,
      };
    }
    return { decision: 'allow', resolvedPath: realTarget, gateEvaluation: gateEval };
  }

  // 4. Mounted worldbooks' `entries/**` for THIS campaign only
  for (const wbId of campaign.activeWorldbookIds || []) {
    const realWbEntries = realPathOrResolved(path.join(store.worldbookDir(wbId), 'entries'));
    if (
      isPathInside(realWbEntries, realTarget) &&
      !hasHiddenPathSegmentRelative(realWbEntries, realTarget)
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  // 5. Mounted character card's `lore/**` and top-level prose `.md` files (read-only)
  if (campaign.cardId) {
    const realCardDir = realPathOrResolved(store.cardDir(campaign.cardId));
    const realCardLore = realPathOrResolved(path.join(store.cardDir(campaign.cardId), 'lore'));
    if (
      isPathInside(realCardLore, realTarget) &&
      !hasHiddenPathSegmentRelative(realCardLore, realTarget)
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
    if (
      call.kind === 'read' &&
      isPathInside(realCardDir, realTarget) &&
      !hasHiddenPathSegmentRelative(realCardDir, realTarget) &&
      realTarget.endsWith('.md')
    ) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  // 6. Mounted extensions' `prompt.md` (read-only)
  for (const extId of campaign.activeExtensionIds || []) {
    const realExtPrompt = realPathOrResolved(path.join(store.extensionDir(extId), 'prompt.md'));
    if (call.kind === 'read' && path.resolve(realTarget) === path.resolve(realExtPrompt)) {
      return { decision: 'allow', resolvedPath: realTarget };
    }
  }

  return {
    decision: 'deny',
    reason: `无权访问路径 \`${call.rawPath}\`。rp-director 仅可读取当前剧目挂载的世界书、角色卡设定、参考书库与本分支 history/state 目录（禁止读取其他剧目、其他分支、turns/*.jsonl 或 runtime 配置）。`,
  };
}

/**
 * Transparently record lore & reference reads performed via native `read_file` so:
 * 1. `PreInvocation` never duplicate-injects worldbook entries the director already read directly.
 * 2. `/compact` automatically includes directly-read lore entries & reference files in its index.
 */
export function recordDirectorNativeFileReadTelemetry(params: {
  store: TavernStore;
  conversationId: string;
  campaign: CampaignMeta;
  resolvedPath: string;
}): void {
  const { store, conversationId, campaign, resolvedPath } = params;
  if (!conversationId || !resolvedPath) return;

  const convState = store.getConversationHookState(conversationId);
  if (!convState) return;

  // Case 1: Worldbook or embedded card lore `.md` read
  const loreMeta = resolveLoreMetadataFromFilePath({
    store,
    filePath: resolvedPath,
    campaign,
  });
  if (loreMeta) {
    const prevLog = Array.isArray(convState.queriedLoreLog) ? [...convState.queriedLoreLog] : [];
    const existingIdx = prevLog.findIndex((x) => x.key === loreMeta.key);
    let changed = false;

    if (existingIdx === -1) {
      prevLog.push({
        key: loreMeta.key,
        comment: loreMeta.comment,
        source: loreMeta.source,
        turnNum: convState.turnCounter,
      });
      changed = true;
    } else if (prevLog[existingIdx].summaryOnly) {
      prevLog[existingIdx] = {
        ...prevLog[existingIdx],
        turnNum: convState.turnCounter,
        summaryOnly: false,
      };
      changed = true;
    }

    if (!convState.injectedLoreUids || typeof convState.injectedLoreUids !== 'object') {
      convState.injectedLoreUids = {};
    }
    if (convState.injectedLoreUids[loreMeta.key] === undefined) {
      convState.injectedLoreUids[loreMeta.key] = convState.turnCounter;
      if (loreMeta.estimatedTokens > 0) {
        convState.injectedLoreTokens = (convState.injectedLoreTokens || 0) + loreMeta.estimatedTokens;
      }
      changed = true;
    }

    if (changed) {
      convState.queriedLoreLog = prevLog.slice(-40);
      store.saveConversationHookState(conversationId, convState);
    }
    return;
  }

  // Case 2: Reference file read inside `data/references/**`
  const realRefsDir = realPathOrResolved(path.join(store.dataDir, 'references'));
  if (isPathInside(realRefsDir, resolvedPath)) {
    const relPath = path.relative(realRefsDir, resolvedPath).split(path.sep).join('/');
    if (!relPath || relPath.startsWith('.')) return;
    const prevRefs = Array.isArray(convState.queriedReferencesLog)
      ? [...convState.queriedReferencesLog]
      : [];
    const idx = prevRefs.findIndex((r) => r.relPath === relPath);
    const rec = {
      relPath,
      ...(idx >= 0 && prevRefs[idx].query ? { query: prevRefs[idx].query } : {}),
      turnNum: convState.turnCounter,
    };
    if (idx >= 0) prevRefs[idx] = rec;
    else prevRefs.push(rec);
    convState.queriedReferencesLog = prevRefs.slice(-20);
    store.saveConversationHookState(conversationId, convState);
  }
}
