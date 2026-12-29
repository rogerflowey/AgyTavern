import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sanitizeId } from '../shared/storage.js';
import {
  parseCharacterCardFile,
  parseStPresetFile,
  parseWorldbookFile,
  resolveSafeStFile,
} from '../shared/st-importer.js';
import { getBranchAncestryTurns } from '../shared/branch-engine.js';
import {
  syncBranchHistoryProjection,
  writeBranchStateWorkspaceFromVars,
} from '../shared/branch-workspace.js';
import {
  PERSISTED_PANELS_VAR_KEY,
  readPersistedPanelsFromVars,
  resolvePanelDisplayMode,
  sortPersistedPanels,
} from '../shared/panel-ledger.js';
import {
  applyHudPatch,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  normalizeHudPatchInput,
  readLiveHudFromVars,
} from '../shared/hud-state.js';
import {
  enqueueConversationTitleUpdate,
  formatCampaignConversationTitle,
} from '../shared/conversation-title.js';
import { extractOocExcerptsFromTranscript } from '../shared/telemetry.js';
import { listAvailableExtensions } from '../shared/extensions.js';
import { parseFloorCoordString, recallFloorsHybrid } from '../shared/recall.js';
import {
  embedCardJsonIntoPng,
  exportCampaignBundle,
  exportCampaignToMarkdown,
  exportCampaignToNovel,
  exportCampaignToStChatJsonl,
  exportPresetToNativeJson,
  exportPresetToStJson,
  exportWorldbookToStJson,
  importCampaignBundle,
  importParsedStChatIntoStore,
  parseStChatJsonl,
  parseUploadedBase64Asset,
  saveImportedPreset,
  toStV2CardPayload,
  type UploadedAssetHintKind,
} from '../shared/export-import.js';
import {
  normalizeCustomCssBundleInput,
  normalizeOriginPattern,
  normalizeThemePreset,
} from '../shared/css-engine.js';
import {
  installOrSyncHostThemePlugin,
  uninstallHostThemePlugin,
} from '../shared/host-theme-plugin.js';
import { applySafeUpdate, checkForUpdates } from '../shared/updater.js';
import {
  attachCgToFloor,
  buildArtStudioDiscussionPrompt,
  buildArtStudioTaskPrompt,
  deleteCgFromFloor,
  generateWithExternalCgProvider,
  markCgJobStatus,
  normalizeAspectRatio,
  queueOrPendingCgOnFloor,
  readCgMediaFile,
  resolveCampaignCgPolicy,
  resolveReferenceImagePaths,
} from '../shared/cg-engine.js';
import {
  AGY_TAVERN_VERSION,
  type CampaignMeta,
  type CgMode,
  type CgProviderKind,
  type CharacterCardData,
  type CustomCssBundle,
  type LorebookEntry,
  type PostExtractTagRule,
  type PostRegexRule,
  type PreRule,
  type PresetModule,
  type PresetProfile,
  type PresetQuickAction,
  type RpMode,
  type StoryTurn,
} from '../shared/types.js';
import type { UiSessionContext } from './session-context.js';
import {
  buildStatePayload,
  bumpStateMutationNonce,
  computeQuickStateVersion,
  getBindableForegroundConversation,
  getCachedCardAvatarDataUrl,
  invalidateDataWarningsCache,
  parseSelectiveLogicValue,
  parseStringList,
  resolveCampaignAndBranchForApp,
  resolveCampaignOrThrowForApp,
  toFiniteNumber,
  trySilentBindForegroundConversation,
  type AppEngineRuntime,
} from './state-builder.js';

const DEFAULT_PERSONA_ROLE_PROMPT = [
  '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
  '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
  '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
].join('\n');

const DEFAULT_THEATER_CONTRACT = [
  '【正文模式输出契约】',
  '- 直接在主对话框逐字流式输出纯净自然排版的主剧情正文，严禁输出 `<game>` / `<options>` / `<comment>` 等旧 XML 外壳标签。',
  '- 正文写完后在同一响应内调用 `rp_commit_turn` 提交元数据（无需重复传入 `game`），按需填写 `options` / `comment` / `tags` / `panels` / `status`。',
  '- 请把构思与推演留在原生内部思考块内，不要在正文中输出显式思考标签。',
].join('\n');

const DEFAULT_CHAT_CONTRACT = [
  '【聊天 / OOC 模式输出契约】',
  '- 当前为 OOC 自由讨论模式（用于商量剧情走向、设定调整、节奏控制或复盘）。请直接自然对话交流，不要推进剧情或调用 `rp_commit_turn`。',
].join('\n');

export interface UiDispatchResult {
  [key: string]: unknown;
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
}

function writeExportFileToDisk(
  dataDir: string,
  rawFilename: string,
  data: string | Buffer,
): { savedPath: string; savedFileUri: string } {
  const exportsDir = path.join(dataDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  let safeBase =
    path.basename(rawFilename).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'export.dat';
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) {
    safeBase = `${stem}_export${ext}`;
  }
  const targetPath = path.join(exportsDir, safeBase);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  if (typeof data === 'string') {
    fs.writeFileSync(tmpPath, data, 'utf8');
  } else {
    fs.writeFileSync(tmpPath, data);
  }
  fs.renameSync(tmpPath, targetPath);
  return {
    savedPath: targetPath,
    savedFileUri: pathToFileURL(targetPath).href,
  };
}

export interface UiDispatchSidecarOps {
  dispatchArtStudioMessage?: (params: {
    campaign: CampaignMeta;
    storyConversationId?: string;
    prompt: string;
    model?: string;
  }) => Promise<{ conversationId: string; created: boolean }>;
}

export async function handleUiDispatch(
  rt: AppEngineRuntime,
  params: {
    action: string;
    payload?: Record<string, unknown>;
    sessionCtx: UiSessionContext;
    sidecarOps?: UiDispatchSidecarOps;
  },
): Promise<UiDispatchResult> {
  const { store } = rt;
  const { sessionCtx } = params;
  const args = (
    params.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)
      ? params.payload
      : {}
  ) as Record<string, unknown>;
  const rawAction = String(params.action || '').trim();
  const action =
    rawAction === 'archive_ops' && args.action === 'save_taste' ? 'save_taste' : rawAction;
  const isAgySidecar = sessionCtx.host === 'agy-sidecar';

  const buildState = (
    opts: Omit<Parameters<typeof buildStatePayload>[1], 'sessionCtx'> = {},
  ) => buildStatePayload(rt, { ...opts, sessionCtx });

  switch (action) {
    case 'get_state': {
      const reqCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
      const reqBranchId = typeof args.branchId === 'string' ? args.branchId.trim() : undefined;
      const explicitNone = reqCampId === '__none__';
      const standby = Boolean(args.standby) || explicitNone;
      const forceRefresh = Boolean(args.forceRefresh);
      const sinceVersion = typeof args.sinceVersion === 'string' ? args.sinceVersion.trim() : '';

      if (!forceRefresh && sinceVersion) {
        const curVer = computeQuickStateVersion(rt, {
          reqCampId: explicitNone ? '__none__' : reqCampId,
          reqBranchId: explicitNone ? undefined : reqBranchId,
          standby,
          sessionCtx,
        });
        if (curVer === sinceVersion) {
          return {
            content: [{ type: 'text', text: 'unchanged' }],
            structuredContent: { unchanged: true, stateVersion: curVer },
          };
        }
      }

      const state = buildState({
        forceCatalogRefresh: forceRefresh,
        campaignId: reqCampId || undefined,
        branchId: reqBranchId || undefined,
        omitCardListAvatars: args.omitCardListAvatars !== false,
        standby,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: state,
      };
    }

    case 'get_avatars': {
      const requestedIds = Array.isArray(args.cardIds)
        ? new Set(args.cardIds.map((x) => String(x || '').trim()).filter(Boolean))
        : null;
      const avatars: Record<string, string | null> = {};
      for (const c of store.listCards()) {
        if (requestedIds && !requestedIds.has(c.id)) continue;
        avatars[c.id] = getCachedCardAvatarDataUrl(rt, c);
      }
      return {
        content: [{ type: 'text', text: `avatars:${Object.keys(avatars).length}` }],
        structuredContent: { avatars },
      };
    }

    // Backwards-compatible no-op for any cached legacy turn-bar iframe during upgrade
    case 'focus_from_turn': {
      return { content: [{ type: 'text', text: 'noop' }] };
    }

    case 'update_campaign': {
      const subAction = String(args.action || 'update');
      let modeSwitchToast: string | undefined;

      if (subAction === 'sync_host_themes') {
        const op = String(args.op || 'install');
        if (op === 'uninstall') {
          uninstallHostThemePlugin();
        } else {
          installOrSyncHostThemePlugin({ bundleVersion: AGY_TAVERN_VERSION });
          if (args.followHost === true) {
            store.saveConfig({ themePreset: 'auto' });
          }
        }
      } else if (subAction === 'update_ui_config') {
        const widthPx = toFiniteNumber(args.readerWidthPx);
        store.saveConfig({
          ...(typeof args.fontSizePx === 'number' && Number.isFinite(args.fontSizePx)
            ? { fontSizePx: args.fontSizePx }
            : {}),
          ...(typeof args.lineHeight === 'number' && Number.isFinite(args.lineHeight)
            ? { lineHeight: args.lineHeight }
            : {}),
          ...(widthPx !== undefined
            ? { readerWidthPx: Math.max(560, Math.min(1100, Math.round(widthPx))) }
            : {}),
          ...(typeof args.showCommentByDefault === 'boolean'
            ? { showCommentByDefault: args.showCommentByDefault }
            : {}),
          ...(typeof args.showStatusBadge === 'boolean'
            ? { showStatusBadge: args.showStatusBadge }
            : {}),
          ...(args.outputMode === 'chat_inline' || args.outputMode === 'side_panel'
            ? { outputMode: args.outputMode }
            : {}),
          ...(typeof args.showLoreTriggerNotice === 'boolean'
            ? { showLoreTriggerNotice: args.showLoreTriggerNotice }
            : {}),
          ...(typeof args.hideHookNotices === 'boolean'
            ? { hideHookNotices: args.hideHookNotices }
            : {}),
          ...(typeof args.stopContinuationLimit === 'number' &&
          Number.isFinite(args.stopContinuationLimit)
            ? {
                stopContinuationLimit: Math.max(
                  0,
                  Math.min(20, Math.round(args.stopContinuationLimit)),
                ),
              }
            : {}),
          ...(args.branchSortOrder === 'recent' ||
          args.branchSortOrder === 'tree' ||
          args.branchSortOrder === 'floors'
            ? { branchSortOrder: args.branchSortOrder }
            : {}),
          ...(args.cardSortOrder === 'recent' ||
          args.cardSortOrder === 'name' ||
          args.cardSortOrder === 'imported'
            ? { cardSortOrder: args.cardSortOrder }
            : {}),
          ...('themePreset' in args
            ? { themePreset: normalizeThemePreset(args.themePreset) }
            : {}),
          ...('customCss' in args
            ? { customCss: normalizeCustomCssBundleInput(args.customCss) }
            : {}),
          ...(typeof args.customCssSafeMode === 'boolean'
            ? { customCssSafeMode: args.customCssSafeMode }
            : {}),
          ...(typeof args.allowPresetCss === 'boolean'
            ? { allowPresetCss: args.allowPresetCss }
            : {}),
          ...(typeof args.allowCardCss === 'boolean'
            ? { allowCardCss: args.allowCardCss }
            : {}),
          ...('allowedImageDomains' in args && Array.isArray(args.allowedImageDomains)
            ? {
                allowedImageDomains: Array.from(
                  new Set(
                    args.allowedImageDomains
                      .map((x) => normalizeOriginPattern(String(x || '')))
                      .filter((x): x is string => Boolean(x)),
                  ),
                ),
              }
            : {}),
          ...(typeof args.autoCheckUpdates === 'boolean'
            ? { autoCheckUpdates: args.autoCheckUpdates }
            : {}),
        });
      } else if (subAction === 'switch' && typeof args.campaignId === 'string') {
        const target = store.getCampaign(args.campaignId);
        if (!target) throw new Error(`Campaign not found: ${args.campaignId}`);
        const initialMode: RpMode | undefined =
          args.initialMode === 'chat' || args.initialMode === 'theater'
            ? args.initialMode
            : undefined;
        if (!isAgySidecar) {
          store.saveConfig({ activeCampaignId: target.id });
        }
        const bindRes =
          args.bindToForeground === true
            ? trySilentBindForegroundConversation(
                rt,
                target.id,
                {
                  initialMode,
                  cleanupEphemeralPrev: true,
                },
                sessionCtx,
              )
            : { silentBound: false, reason: undefined };
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: target.id,
          ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
        });
        let bindToast: string | undefined;
        if (bindRes.silentBound) {
          bindToast =
            initialMode === 'chat'
              ? `✦ 已绑定「${target.name}」并进入 OOC 筹备模式，在左侧直接开聊即可`
              : `✦ 当前对话已绑定「${target.name}」，在左侧发消息即可开始`;
        } else if (args.bindToForeground === true) {
          bindToast =
            bindRes.reason === 'campaign_already_bound'
              ? `⚠️「${target.name}」已绑定到原有对话，无法在此重新启动；已切换为只读浏览，请回到原对话继续。`
              : '⚠️ 当前对话无法绑定，请先在空白对话中发送 /rp；已切换为只读浏览。';
        }
        return {
          content: [{ type: 'text', text: `switched:${target.id}` }],
          structuredContent: {
            ...state,
            silentBound: bindRes.silentBound,
            ...(bindRes.silentBound ? { focusTab: 'reader' } : {}),
            ...(bindToast ? { toast: bindToast } : {}),
          },
        };
      } else if (subAction === 'create') {
        const fg = getBindableForegroundConversation(rt, sessionCtx);
        if (!fg) {
          throw new Error(
            '没有可绑定的空白对话：请先在左侧新建空白对话（Agent 选 rp-director）并发送 /rp，再选卡开局。',
          );
        }
        const cardId = String(args.cardId || '');
        const card = store.getCard(cardId);
        if (!card) throw new Error('请先选择有效的角色卡');
        const prevCamp = store.getConfig().activeCampaignId
          ? store.getCampaign(store.getConfig().activeCampaignId)
          : null;
        const initialMode: RpMode = args.initialMode === 'chat' ? 'chat' : 'theater';
        let created = store.createCampaign({
          name: String(args.name || card.name),
          cardId: card.id,
          presetId:
            typeof args.presetId === 'string'
              ? args.presetId
              : prevCamp?.presetId || undefined,
          userName:
            typeof args.userName === 'string' ? args.userName : prevCamp?.userName || 'User',
          userPersona:
            typeof args.userPersona === 'string'
              ? args.userPersona
              : prevCamp?.userPersona || '',
          activeWorldbookIds: Array.isArray(args.activeWorldbookIds)
            ? args.activeWorldbookIds.map(String)
            : [],
          ...(Array.isArray(args.activeExtensionIds)
            ? { activeExtensionIds: args.activeExtensionIds.map(String) }
            : {}),
        });
        if (prevCamp || initialMode === 'chat') {
          created = store.saveCampaign({
            ...created,
            mode: initialMode,
            ...(prevCamp
              ? { keepTailTurns: prevCamp.keepTailTurns, warnTokenK: prevCamp.warnTokenK }
              : {}),
            ...(prevCamp?.personaId ? { personaId: prevCamp.personaId } : {}),
          });
        }
        const bindRes = trySilentBindForegroundConversation(
          rt,
          created.id,
          {
            initialMode,
            cleanupEphemeralPrev: true,
          },
          sessionCtx,
        );
        if (!bindRes.silentBound) {
          store.deleteCampaign(created.id);
          throw new Error(
            '当前对话无法绑定（可能已有发言或不是空白对话）：请新建空白对话并发送 /rp 后再开新局。',
          );
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: created.id,
          ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: `created:${created.id}` }],
          structuredContent: {
            ...state,
            silentBound: true,
            focusTab: 'reader',
            toast:
              initialMode === 'chat'
                ? `✦ 已新开「${created.name}」并进入 OOC 筹备模式，在左侧直接聊设定即可`
                : `✦ 已新开「${created.name}」，在左侧发出第一句行动即可开演`,
          },
        };
      } else if (subAction === 'new_run') {
        const fg = getBindableForegroundConversation(rt, sessionCtx);
        if (!fg) {
          throw new Error(
            '没有可绑定的空白对话：请先在左侧新建空白对话（Agent 选 rp-director）并发送 /rp，再开新局。',
          );
        }
        const { campaign: prev } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const card = store.getCard(prev.cardId);
        const baseName = card?.name || prev.name.replace(/\s+#\d+$/, '');
        const sameCardCount = store.listCampaigns().filter((c) => c.cardId === prev.cardId).length;
        const initialMode: RpMode = args.initialMode === 'chat' ? 'chat' : 'theater';
        const created = store.createCampaign({
          name: `${baseName} #${sameCardCount + 1}`,
          cardId: prev.cardId,
          presetId: prev.presetId,
          userName: prev.userName,
          userPersona: prev.userPersona,
          activeWorldbookIds: [...prev.activeWorldbookIds],
          activeExtensionIds: [...(prev.activeExtensionIds || [])],
        });
        store.saveCampaign({
          ...created,
          mode: initialMode,
          greetingIndex: prev.greetingIndex,
          keepTailTurns: prev.keepTailTurns,
          warnTokenK: prev.warnTokenK,
          authorsNote: prev.authorsNote,
          ...(prev.personaId ? { personaId: prev.personaId } : {}),
          ...(prev.loreScanDepth !== undefined ? { loreScanDepth: prev.loreScanDepth } : {}),
          ...(prev.loreInjectionMode ? { loreInjectionMode: prev.loreInjectionMode } : {}),
          ...(prev.loreMaxRecursion !== undefined
            ? { loreMaxRecursion: prev.loreMaxRecursion }
            : {}),
          ...(prev.injectTasteAnchors !== undefined
            ? { injectTasteAnchors: prev.injectTasteAnchors }
            : {}),
        });
        const bindRes = trySilentBindForegroundConversation(
          rt,
          created.id,
          {
            initialMode,
            cleanupEphemeralPrev: true,
          },
          sessionCtx,
        );
        if (!bindRes.silentBound) {
          store.deleteCampaign(created.id);
          throw new Error(
            '当前对话无法绑定（可能已有发言或不是空白对话）：请新建空白对话并发送 /rp 后再开新局。',
          );
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: created.id,
          ...(bindRes.branch?.id ? { branchId: bindRes.branch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: `created:${created.id}` }],
          structuredContent: {
            ...state,
            silentBound: true,
            focusTab: 'reader',
            toast: `✦ 已新开「${created.name}」，在左侧发消息即可开始`,
          },
        };
      } else if (subAction === 'delete_campaign') {
        const targetId = String(args.campaignId || '').trim();
        if (!targetId) throw new Error('campaignId 不能为空');
        store.deleteCampaign(targetId);
      } else if (subAction === 'rename_campaign') {
        const targetId =
          (typeof args.campaignId === 'string' && args.campaignId.trim()) ||
          store.getConfig().activeCampaignId ||
          '';
        const nextName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!targetId) throw new Error('campaignId 不能为空');
        if (!nextName) throw new Error('剧目名称不能为空');
        const target = store.getCampaign(targetId);
        if (!target) throw new Error(`未找到剧目：${targetId}`);
        const updatedCamp = store.saveCampaign({ ...target, name: nextName });
        for (const br of store.listBranches(target.id)) {
          if (br.conversationId) {
            enqueueConversationTitleUpdate(
              store,
              br.conversationId,
              formatCampaignConversationTitle(updatedCamp, br),
            );
          }
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: target.id });
        return {
          content: [{ type: 'text', text: `renamed_campaign:${target.id}` }],
          structuredContent: { ...state, toast: `已重命名剧目为「${nextName}」` },
        };
      } else if (subAction === 'switch_timeline') {
        const { campaign: camp } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const timelineId = typeof args.timelineId === 'string' ? args.timelineId.trim() : '';
        const matchedBranch = timelineId
          ? store.findBranchByConversation(camp.id, timelineId)
          : null;
        store.saveCampaign({
          ...camp,
          ...(matchedBranch ? { activeBranchId: matchedBranch.id } : {}),
          pinnedTimelineId: timelineId || undefined,
        });
      } else if (subAction === 'switch_branch') {
        const { campaign: camp } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const branchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
        const target = branchId ? store.getBranch(camp.id, branchId) : null;
        if (!target || target.id !== branchId) {
          throw new Error(`未找到分支：${branchId}`);
        }
        if (!isAgySidecar) {
          store.saveCampaign({
            ...camp,
            activeBranchId: target.id,
            pinnedTimelineId: undefined,
          });
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: target.id });
        return {
          content: [{ type: 'text', text: `switched_branch:${target.id}` }],
          structuredContent: {
            ...state,
            toast: `已切换至分支「${target.label}」`,
          },
        };
      } else if (subAction === 'rename_branch') {
        const { campaign: camp } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const branchId = typeof args.branchId === 'string' ? args.branchId.trim() : '';
        const nextLabel = typeof args.label === 'string' ? args.label.trim() : '';
        const target = branchId ? store.getBranch(camp.id, branchId) : null;
        if (!target || target.id !== branchId) {
          throw new Error(`未找到分支：${branchId}`);
        }
        if (!nextLabel) throw new Error('分支名称不能为空');
        const updatedBranch = store.saveBranch(camp.id, { ...target, label: nextLabel });
        if (updatedBranch.conversationId) {
          enqueueConversationTitleUpdate(
            store,
            updatedBranch.conversationId,
            formatCampaignConversationTitle(camp, updatedBranch),
          );
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: target.id });
        return {
          content: [{ type: 'text', text: `renamed_branch:${target.id}` }],
          structuredContent: {
            ...state,
            toast: `已重命名分支为「${nextLabel}」`,
          },
        };
      } else if (subAction === 'switch_preset') {
        const presetId = String(args.presetId || '').trim();
        const preset = presetId ? store.getPreset(presetId) : null;
        if (!preset) throw new Error(`未找到预设：${presetId}`);
        store.saveConfig({ activePresetId: preset.id });
        const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
        if (camp) {
          store.saveCampaign({ ...camp, presetId: preset.id });
        }
      } else if (subAction === 'delete_preset') {
        const presetId = String(args.presetId || '').trim();
        if (!presetId) throw new Error('presetId 不能为空');
        store.deletePreset(presetId);
      } else if (subAction === 'save_sheet') {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const rawKey = String(args.key || '').trim();
        const title = String(args.title || '').trim();
        const content = String(args.content || '').replace(/\r\n/g, '\n').trim();
        if (!title) throw new Error('档案标题不能为空');
        if (!content) throw new Error('档案内容不能为空');
        const key = sanitizeId(rawKey || title, 'sheet');
        const display: 'inline' | 'sheet' = args.display === 'inline' ? 'inline' : 'sheet';
        const category =
          typeof args.category === 'string' && args.category.trim()
            ? args.category.trim()
            : undefined;
        const orderNum = toFiniteNumber(args.order);
        const prevVars = store.getCampaignVars(camp.id, activeBranch?.id);
        const existing = readPersistedPanelsFromVars(prevVars);
        const prevRec = existing.find((p) => p.key === key);
        const anc = activeBranch
          ? getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch })
          : null;
        const curHead = anc ? anc.currentArcTurns[anc.currentArcTurns.length - 1] : undefined;
        const nextRec = {
          key,
          title,
          content,
          display,
          collapsible: args.collapsible !== false,
          defaultCollapsed:
            typeof args.defaultCollapsed === 'boolean'
              ? args.defaultCollapsed
              : prevRec?.defaultCollapsed ?? false,
          ...(category ? { category } : {}),
          ...(orderNum !== undefined ? { order: orderNum } : {}),
          ...(prevRec?.priority ? { priority: prevRec.priority } : {}),
          ...(curHead ? { updatedFloor: curHead.floor } : prevRec?.updatedFloor !== undefined ? { updatedFloor: prevRec.updatedFloor } : {}),
        };
        const nextPanels = sortPersistedPanels([
          ...existing.filter((p) => p.key !== key),
          nextRec,
        ]);
        const nextVars = store.mergeCampaignVars(
          camp.id,
          { [PERSISTED_PANELS_VAR_KEY]: nextPanels },
          activeBranch?.id,
        );
        if (activeBranch) {
          try {
            writeBranchStateWorkspaceFromVars(store, camp.id, activeBranch.id, nextVars);
          } catch {
            // non-fatal workspace sync
          }
          if (curHead) {
            const liveHud = readLiveHudFromVars(nextVars);
            const persistedKeySet = new Set([
              ...existing.map((p) => p.key),
              ...nextPanels.map((p) => p.key),
            ]);
            const ephemeral = (curHead.panels || []).filter(
              (p) => !p.key || !persistedKeySet.has(p.key),
            );
            const inlinePanels = interpolatePanelsWithHud(
              [
                ...nextPanels
                  .filter((p) => resolvePanelDisplayMode(p) === 'inline')
                  .map((p) => ({
                    key: p.key,
                    title: p.title,
                    content: p.content,
                    display: 'inline' as const,
                    collapsible: p.collapsible,
                    defaultCollapsed: p.defaultCollapsed,
                  })),
                ...ephemeral,
              ],
              liveHud,
              { floor: curHead.floor, arc: curHead.arc },
            );
            store.updateTurnContent(camp.id, curHead.id, {
              panels: inlinePanels,
              varsSnapshot: { ...nextVars },
            });
            store.saveBranch(camp.id, {
              ...activeBranch,
              lastSyncedHeadTurnId: curHead.id,
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          } else {
            store.saveBranch(camp.id, {
              ...activeBranch,
              initialVars: { ...nextVars },
              lastSyncedHeadTurnId: '__root__',
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          }
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: camp.id,
          ...(activeBranch?.id ? { branchId: activeBranch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: `saved_sheet:${key}` }],
          structuredContent: {
            ...state,
            toast: `已保存档案「${title}」`,
          },
        };
      } else if (subAction === 'delete_sheet') {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const key = String(args.key || '').trim();
        if (!key) throw new Error('档案 key 不能为空');
        const prevVars = store.getCampaignVars(camp.id, activeBranch?.id);
        const existing = readPersistedPanelsFromVars(prevVars);
        const removed = existing.find((p) => p.key === key);
        const nextPanels = existing.filter((p) => p.key !== key);
        const nextVars = store.mergeCampaignVars(
          camp.id,
          { [PERSISTED_PANELS_VAR_KEY]: nextPanels.length > 0 ? nextPanels : null },
          activeBranch?.id,
        );
        if (activeBranch) {
          try {
            writeBranchStateWorkspaceFromVars(store, camp.id, activeBranch.id, nextVars);
          } catch {
            // non-fatal workspace sync
          }
          const anc = getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch });
          const curHead = anc.currentArcTurns[anc.currentArcTurns.length - 1];
          if (curHead) {
            const nextTurnPanels = (curHead.panels || []).filter((p) => p.key !== key);
            store.updateTurnContent(camp.id, curHead.id, {
              panels: nextTurnPanels,
              varsSnapshot: { ...nextVars },
            });
            store.saveBranch(camp.id, {
              ...activeBranch,
              lastSyncedHeadTurnId: curHead.id,
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          } else {
            store.saveBranch(camp.id, {
              ...activeBranch,
              initialVars: { ...nextVars },
              lastSyncedHeadTurnId: '__root__',
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          }
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: camp.id,
          ...(activeBranch?.id ? { branchId: activeBranch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: `deleted_sheet:${key}` }],
          structuredContent: {
            ...state,
            toast: `已删除档案「${removed?.title || key}」`,
          },
        };
      } else if (subAction === 'save_hud') {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const prevVars = store.getCampaignVars(camp.id, activeBranch?.id);
        let nextHud: Record<string, unknown>;
        if (args.patch !== undefined) {
          const parsed = normalizeHudPatchInput(args.patch);
          nextHud = parsed.hasInput
            ? applyHudPatch(readLiveHudFromVars(prevVars), parsed.patch).nextHud
            : readLiveHudFromVars(prevVars);
        } else {
          if (!args.hud || typeof args.hud !== 'object' || Array.isArray(args.hud)) {
            throw new Error('hud 必须是 JSON 对象（{ ... }）');
          }
          nextHud = readLiveHudFromVars({ [LIVE_HUD_VAR_KEY]: args.hud });
        }
        const nextVars = store.mergeCampaignVars(
          camp.id,
          { [LIVE_HUD_VAR_KEY]: Object.keys(nextHud).length > 0 ? nextHud : null },
          activeBranch?.id,
        );
        if (activeBranch) {
          try {
            writeBranchStateWorkspaceFromVars(store, camp.id, activeBranch.id, nextVars);
          } catch {
            // non-fatal workspace sync
          }
          const anc = getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch });
          const curHead = anc.currentArcTurns[anc.currentArcTurns.length - 1];
          if (curHead) {
            const persisted = readPersistedPanelsFromVars(nextVars);
            const persistedKeySet = new Set(persisted.map((p) => p.key));
            const ephemeral = (curHead.panels || []).filter(
              (p) => !p.key || !persistedKeySet.has(p.key),
            );
            const inlinePanels = interpolatePanelsWithHud(
              [
                ...persisted
                  .filter((p) => resolvePanelDisplayMode(p) === 'inline')
                  .map((p) => ({
                    key: p.key,
                    title: p.title,
                    content: p.content,
                    display: 'inline' as const,
                    collapsible: p.collapsible,
                    defaultCollapsed: p.defaultCollapsed,
                  })),
                ...ephemeral,
              ],
              nextHud,
              { floor: curHead.floor, arc: curHead.arc },
            );
            store.updateTurnContent(camp.id, curHead.id, {
              hud: nextHud,
              panels: inlinePanels,
              varsSnapshot: { ...nextVars },
            });
            store.saveBranch(camp.id, {
              ...activeBranch,
              lastSyncedHeadTurnId: curHead.id,
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          } else {
            store.saveBranch(camp.id, {
              ...activeBranch,
              initialVars: { ...nextVars },
              lastSyncedHeadTurnId: '__root__',
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          }
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: camp.id,
          ...(activeBranch?.id ? { branchId: activeBranch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: 'saved_hud' }],
          structuredContent: {
            ...state,
            toast: '已更新实时状态数据（hud.json）',
          },
        };
      } else if (subAction === 'update_vars') {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const nextVars =
          args.vars && typeof args.vars === 'object' && !Array.isArray(args.vars)
            ? (args.vars as Record<string, unknown>)
            : {};
        store.saveCampaignVars(camp.id, nextVars, activeBranch?.id);
        if (activeBranch) {
          try {
            writeBranchStateWorkspaceFromVars(store, camp.id, activeBranch.id, nextVars);
          } catch {
            // non-fatal workspace sync
          }
          const anc = getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch });
          const curHead = anc.currentArcTurns[anc.currentArcTurns.length - 1];
          if (curHead) {
            store.updateTurnContent(camp.id, curHead.id, { varsSnapshot: { ...nextVars } });
            store.saveBranch(camp.id, {
              ...activeBranch,
              lastSyncedHeadTurnId: curHead.id,
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          } else {
            store.saveBranch(camp.id, {
              ...activeBranch,
              initialVars: { ...nextVars },
              lastSyncedHeadTurnId: '__root__',
              lastVarsWriteUserTurns: undefined,
              lastVarsWriteAt: undefined,
            });
          }
        }
      } else if (subAction === 'toggle_module') {
        const cfg = store.getConfig();
        const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
        const presetId =
          (typeof args.presetId === 'string' && args.presetId) ||
          camp?.presetId ||
          cfg.activePresetId;
        const preset = presetId ? store.getPreset(presetId) : null;
        if (!preset) throw new Error('未找到预设');
        const modId = String(args.moduleId || '');
        const nextEnabled = Boolean(args.moduleEnabled);
        const targetMod = preset.modules.find((m) => m.id === modId);
        const radioGroup = targetMod?.radioGroup;
        preset.modules = preset.modules.map((m) => {
          if (m.id === modId) return { ...m, enabled: nextEnabled };
          if (nextEnabled && radioGroup && m.radioGroup === radioGroup) {
            return { ...m, enabled: false };
          }
          return m;
        });
        store.savePreset(preset);
      } else if (subAction === 'toggle_lore_entry') {
        const targetKind = String(args.targetKind || '');
        const targetId = String(args.targetId || '');
        const uid = String(args.uid || '');
        const enabled = Boolean(args.enabled);
        if (targetKind === 'worldbook') {
          const wb = store.getWorldbook(targetId);
          if (!wb) throw new Error('未找到世界书');
          wb.entries = wb.entries.map((e) => (e.uid === uid ? { ...e, enabled } : e));
          store.saveWorldbook(wb);
        } else if (targetKind === 'card') {
          const card = store.getCard(targetId);
          if (!card) throw new Error('未找到角色卡');
          card.embeddedLorebook = (card.embeddedLorebook || []).map((e) =>
            e.uid === uid ? { ...e, enabled } : e,
          );
          store.saveCard(card);
        } else {
          throw new Error(`Unsupported targetKind: ${targetKind}`);
        }
      } else if (subAction === 'toggle_worldbook') {
        const { campaign: camp } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const wbId = String(args.worldbookId || '').trim();
        if (!wbId) throw new Error('worldbookId 不能为空');
        const attach = Boolean(args.attached);
        const nextIds = attach
          ? Array.from(new Set([...camp.activeWorldbookIds, wbId]))
          : camp.activeWorldbookIds.filter((id) => id !== wbId);
        store.saveCampaign({
          ...camp,
          activeWorldbookIds: nextIds,
        });
      } else if (subAction === 'toggle_extension') {
        const { campaign: camp } = resolveCampaignOrThrowForApp(store, args, sessionCtx);
        const extId = String(args.extensionId || '').trim();
        if (!extId) throw new Error('extensionId 不能为空');
        const attach = Boolean(args.attached);
        const prevIds = Array.isArray(camp.activeExtensionIds) ? camp.activeExtensionIds : [];
        const nextIds = attach
          ? Array.from(new Set([...prevIds, extId]))
          : prevIds.filter((id) => id !== extId);
        store.saveCampaign({
          ...camp,
          activeExtensionIds: nextIds,
        });
        invalidateDataWarningsCache(rt);
        const extMeta = listAvailableExtensions(store).find((e) => e.id === extId);
        const extLabel = extMeta ? extMeta.name : extId;
        const state = buildState({ campaignId: camp.id });
        return {
          content: [{ type: 'text', text: `extension:${extId}:${attach ? 'on' : 'off'}` }],
          structuredContent: {
            ...state,
            toast: attach
              ? `已为当前剧目启用扩展「${extLabel}」（命令立即可用，部分规则需新开对话后生效）`
              : `已为当前剧目停用扩展「${extLabel}」`,
          },
        };
      } else if (subAction === 'toggle_default_extension') {
        const extId = String(args.extensionId || '').trim();
        if (!extId) throw new Error('extensionId 不能为空');
        const enabled = Boolean(args.enabled);
        const cfg = store.getConfig();
        const prevDefaults = Array.isArray(cfg.defaultExtensionIds) ? cfg.defaultExtensionIds : [];
        const nextDefaults = enabled
          ? Array.from(new Set([...prevDefaults, extId]))
          : prevDefaults.filter((id) => id !== extId);
        store.saveConfig({ defaultExtensionIds: nextDefaults });
        invalidateDataWarningsCache(rt);
        const extMeta = listAvailableExtensions(store).find((e) => e.id === extId);
        const extLabel = extMeta ? extMeta.name : extId;
        const state = buildState();
        return {
          content: [{ type: 'text', text: `default_extension:${extId}:${enabled ? 'on' : 'off'}` }],
          structuredContent: {
            ...state,
            toast: enabled
              ? `已将「${extLabel}」设为新剧目默认启用`
              : `已取消「${extLabel}」的新剧目默认启用`,
          },
        };
      } else if (subAction === 'delete_worldbook') {
        const wbId = String(args.worldbookId || '').trim();
        if (!wbId) throw new Error('worldbookId 不能为空');
        store.deleteWorldbook(wbId);
      } else if (subAction === 'apply_persona') {
        const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const personaId = String(args.personaId || '').trim();
        const persona = personaId ? store.getPersona(personaId) : null;
        if (!persona) throw new Error(`未找到用户人设：${personaId}`);
        store.saveCampaign({
          ...camp,
          personaId: persona.id,
          userName: persona.name,
          userPersona: persona.description,
        });
        invalidateDataWarningsCache(rt);
        const state = buildState({
          campaignId: camp.id,
          ...(activeBranch?.id ? { branchId: activeBranch.id } : {}),
        });
        return {
          content: [{ type: 'text', text: `applied_persona:${persona.id}` }],
          structuredContent: {
            ...state,
            toast: `已应用玩家人设「${persona.name}」`,
          },
        };
      } else {
        const { campaign: camp } = resolveCampaignOrThrowForApp(
          store,
          args,
          sessionCtx,
        );
        const scanDepth = toFiniteNumber(args.loreScanDepth);
        const maxRecursion = toFiniteNumber(args.loreMaxRecursion);
        store.saveCampaign({
          ...camp,
          ...(typeof args.mode === 'string' &&
          (args.mode === 'theater' || args.mode === 'chat')
            ? { mode: args.mode }
            : {}),
          ...(typeof args.presetId === 'string' ? { presetId: args.presetId } : {}),
          ...(Array.isArray(args.activeWorldbookIds)
            ? { activeWorldbookIds: args.activeWorldbookIds.map(String) }
            : {}),
          ...(Array.isArray(args.activeExtensionIds)
            ? { activeExtensionIds: args.activeExtensionIds.map(String) }
            : {}),
          ...(typeof args.personaId === 'string'
            ? { personaId: args.personaId.trim() || undefined }
            : {}),
          ...(typeof args.userName === 'string' ? { userName: args.userName } : {}),
          ...(typeof args.userPersona === 'string' ? { userPersona: args.userPersona } : {}),
          ...(typeof args.greetingIndex === 'number' ? { greetingIndex: args.greetingIndex } : {}),
          ...(typeof args.keepTailTurns === 'number' ? { keepTailTurns: args.keepTailTurns } : {}),
          ...(typeof args.warnTokenK === 'number' ? { warnTokenK: args.warnTokenK } : {}),
          ...(scanDepth !== undefined
            ? { loreScanDepth: Math.max(0, Math.min(20, Math.round(scanDepth))) }
            : {}),
          ...(args.loreInjectionMode === 'auto' || args.loreInjectionMode === 'pointer'
            ? { loreInjectionMode: args.loreInjectionMode }
            : {}),
          ...(maxRecursion !== undefined
            ? { loreMaxRecursion: Math.max(0, Math.min(5, Math.round(maxRecursion))) }
            : {}),
          ...(typeof args.injectTasteAnchors === 'boolean'
            ? { injectTasteAnchors: args.injectTasteAnchors }
            : {}),
          ...(typeof args.authorsNote === 'string' ? { authorsNote: args.authorsNote } : {}),
        });
      }

      invalidateDataWarningsCache(rt);
      const preserveView =
        subAction !== 'switch' &&
        subAction !== 'create' &&
        subAction !== 'new_run' &&
        subAction !== 'delete_campaign';
      const viewCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
      const state = buildState(
        preserveView
          ? {
              campaignId: viewCampId,
              branchId: typeof args.branchId === 'string' ? args.branchId.trim() : undefined,
              ...((subAction === 'update_ui_config' || subAction === 'sync_host_themes') &&
              !viewCampId
                ? { standby: true }
                : {}),
            }
          : { standby: subAction === 'delete_campaign' },
      );
      return {
        content: [{ type: 'text', text: 'updated' }],
        structuredContent: modeSwitchToast ? { ...state, toast: modeSwitchToast } : state,
      };
    }

    case 'import_st': {
      const kind = String(args.kind);
      const relPath = String(args.relPath || '');
      const fullPath = resolveSafeStFile(relPath);
      const rawViewCampId =
        typeof args.campaignId === 'string' && args.campaignId.trim() !== '__none__'
          ? args.campaignId.trim()
          : '';
      const viewCampId = rawViewCampId && store.getCampaign(rawViewCampId) ? rawViewCampId : '';
      const viewBranchId =
        viewCampId && typeof args.branchId === 'string' ? args.branchId.trim() : '';
      const isStandbyCall = args.standby === true && !viewCampId;
      let importedMessage = '';
      let focusTab: 'reader' | undefined;
      let createdCampId: string | undefined;
      if (kind === 'card') {
        const parsedCard = parseCharacterCardFile(fullPath);
        const existingSameId = store.getCard(parsedCard.id);
        if (
          existingSameId &&
          existingSameId.sourcePath &&
          existingSameId.sourcePath !== fullPath &&
          existingSameId.name !== parsedCard.name
        ) {
          parsedCard.id = store.ensureUniqueCardId(parsedCard.name);
        } else if (
          existingSameId &&
          !fullPath.toLowerCase().endsWith('.png') &&
          existingSameId.avatarFile
        ) {
          parsedCard.avatarFile = existingSameId.avatarFile;
        }
        const card = store.saveCard(parsedCard);
        if (fullPath.toLowerCase().endsWith('.png')) {
          store.saveCardAvatar(card.id, fs.readFileSync(fullPath));
          rt.cachedAvatarsByCard.delete(card.id);
        }
        importedMessage = `已导入角色卡「${card.name}」（在新对话发 /rp 即可开局）`;
      } else if (kind === 'worldbook') {
        const wb = store.saveWorldbook(parseWorldbookFile(fullPath));
        importedMessage = `已导入世界书：${wb.name}（${wb.entries.length} 条）`;
        if (!isStandbyCall) {
          const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
          if (camp && !camp.activeWorldbookIds.includes(wb.id)) {
            store.saveCampaign({
              ...camp,
              activeWorldbookIds: [...camp.activeWorldbookIds, wb.id],
            });
          }
        }
      } else if (kind === 'preset') {
        const preset = store.savePreset(parseStPresetFile(fullPath));
        store.saveConfig({ activePresetId: preset.id });
        if (!isStandbyCall) {
          const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
        }
        importedMessage = `已导入并激活预设：${preset.name}（${preset.modules.length} 个可开关模块）`;
      } else if (kind === 'chat') {
        const rawText = fs.readFileSync(fullPath, 'utf8');
        const parsedChat = parseStChatJsonl(rawText, path.basename(fullPath, path.extname(fullPath)));
        const res = importParsedStChatIntoStore(store, parsedChat);
        createdCampId = res.campaign.id;
        focusTab = 'reader';
        importedMessage = `已导入酒馆对话「${res.campaign.name}」（共 ${res.turnCount} 楼，已载入最近 ${res.tailCount} 轮上下文）`;
      } else {
        throw new Error(`Unsupported import kind: ${kind}`);
      }
      invalidateDataWarningsCache(rt);
      const state = buildState({
        forceCatalogRefresh: true,
        ...(createdCampId
          ? { campaignId: createdCampId }
          : viewCampId
            ? { campaignId: viewCampId, ...(viewBranchId ? { branchId: viewBranchId } : {}) }
            : { standby: true }),
      });
      return {
        content: [{ type: 'text', text: importedMessage }],
        structuredContent: {
          ...state,
          ...(focusTab ? { focusTab } : {}),
          toast: importedMessage,
        },
      };
    }

    case 'toggle_floor_meta': {
      const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
        store,
        args,
        sessionCtx,
      );
      const floor = Number(args.floor);
      const turnId = typeof args.turnId === 'string' ? args.turnId : undefined;
      store.updateTurnMeta(
        camp.id,
        floor,
        {
          ...(typeof args.starred === 'boolean' ? { starred: args.starred } : {}),
          ...(typeof args.starNote === 'string' ? { starNote: args.starNote } : {}),
          ...(typeof args.folded === 'boolean' ? { folded: args.folded } : {}),
        },
        turnId,
      );
      if (activeBranch) {
        try {
          const anc = getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch });
          const oocExcerpts = activeBranch.conversationId
            ? extractOocExcerptsFromTranscript(
                activeBranch.transcriptPath,
                activeBranch.conversationId,
                40,
              )
            : [];
          syncBranchHistoryProjection({
            store,
            campaign: camp,
            branch: activeBranch,
            allAncestryTurns: anc.allAncestryTurns,
            oocExcerpts,
          });
        } catch {
          // non-fatal history sync
        }
      }
      invalidateDataWarningsCache(rt);
      const state = buildState({ campaignId: camp.id, branchId: activeBranch?.id });
      return { content: [{ type: 'text', text: 'ok' }], structuredContent: state };
    }

    case 'inspect_asset': {
      const kind = String(args.kind || '');
      const cfg = store.getConfig();
      const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
      const id = typeof args.id === 'string' ? args.id : '';

      if (kind === 'card') {
        const cardId = id || camp?.cardId || '';
        const card = cardId ? store.getCard(cardId) : null;
        if (!card) throw new Error('未找到角色卡');
        const avatarDataUrl = store.getCardAvatarDataUrl(card);
        return {
          content: [{ type: 'text', text: `card:${card.id}` }],
          structuredContent: {
            assetKind: 'card',
            asset: { ...card, avatarDataUrl },
            avatarDataUrl,
          },
        };
      }
      if (kind === 'worldbook') {
        const wb = id ? store.getWorldbook(id) : null;
        if (!wb) throw new Error('未找到世界书');
        return {
          content: [{ type: 'text', text: `worldbook:${wb.id}` }],
          structuredContent: { assetKind: 'worldbook', asset: wb },
        };
      }
      if (kind === 'preset') {
        const presetId = id || camp?.presetId || cfg.activePresetId || '';
        const preset = presetId ? store.getPreset(presetId) : null;
        if (!preset) throw new Error('未找到预设');
        return {
          content: [{ type: 'text', text: `preset:${preset.id}` }],
          structuredContent: { assetKind: 'preset', asset: preset },
        };
      }
      throw new Error(`Unsupported inspect kind: ${kind}`);
    }

    case 'save_taste': {
      const rawScope = String(args.scope || 'campaign').trim();
      const scope =
        rawScope === 'global' ||
        rawScope === 'card' ||
        rawScope === 'card_preset' ||
        rawScope === 'campaign'
          ? rawScope
          : 'campaign';
      const markdown = String(args.markdown ?? '');
      const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(
        store,
        args,
        sessionCtx,
      );
      const cfg = store.getConfig();
      if (scope === 'global') {
        store.saveGlobalTasteAnchors(markdown);
      } else if (scope === 'card') {
        const targetCardId = String(args.cardId || camp?.cardId || '').trim();
        if (!targetCardId) throw new Error('当前剧目未绑定角色卡');
        store.saveCardTasteAnchors(targetCardId, markdown);
      } else if (scope === 'card_preset') {
        const targetCardId = String(args.cardId || camp?.cardId || '').trim();
        const targetPresetId = String(
          args.presetId || camp?.presetId || cfg.activePresetId || '',
        ).trim();
        if (!targetCardId) throw new Error('当前剧目未绑定角色卡');
        if (!targetPresetId) throw new Error('未指定目标预设');
        store.saveCardPresetTasteAnchors(targetCardId, targetPresetId, markdown);
      } else {
        if (!camp) throw new Error('尚无激活剧目');
        store.saveCampaignTasteAnchors(camp.id, markdown);
      }
      bumpStateMutationNonce(rt);
      invalidateDataWarningsCache(rt);
      const state = buildState({ campaignId: camp?.id, branchId: activeBranch?.id });
      const toast =
        scope === 'global'
          ? '已保存全局口味锚点'
          : scope === 'card'
            ? '已保存角色卡口味锚点'
            : scope === 'card_preset'
              ? '已保存「角色卡 × 预设」口味锚点'
              : '已保存本剧目口味锚点';
      return {
        content: [{ type: 'text', text: `saved_taste:${scope}` }],
        structuredContent: { ...state, toast },
      };
    }

    case 'search_floors': {
      const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(
        store,
        args,
        sessionCtx,
      );
      if (!camp) {
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { turns: [], total: 0, hasMore: false, usedQuery: '' },
        };
      }

      const ancestry = activeBranch
        ? getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch })
        : null;
      let pool: StoryTurn[] =
        args.includeCurrentArc === true
          ? [...(ancestry?.allAncestryTurns || [])]
          : [...(ancestry?.priorArcTurns || [])];

      const targetArc = toFiniteNumber(args.arc);
      if (targetArc !== undefined) {
        const arcNum = Math.floor(targetArc);
        pool = pool.filter((t) => t.arc === arcNum);
      }
      if (args.starredOnly === true) {
        pool = pool.filter((t) => Boolean(t.starred));
      }

      const rawLimit = toFiniteNumber(args.limit);
      const limit = Math.max(1, Math.min(200, rawLimit !== undefined ? Math.floor(rawLimit) : 50));
      const rawOffset = toFiniteNumber(args.offset);
      const offset = Math.max(0, rawOffset !== undefined ? Math.floor(rawOffset) : 0);
      const q = typeof args.query === 'string' ? args.query.trim() : '';

      if (q) {
        const coords = parseFloorCoordString(q);
        const res =
          coords.length > 0
            ? recallFloorsHybrid(pool, { floors: coords, limit: 100, maxChars: 200_000 })
            : recallFloorsHybrid(pool, {
                query: q,
                contextWindow: 0,
                limit: 100,
                maxChars: 200_000,
              });
        const slice = res.hits.slice(offset, offset + limit);
        const total = res.hits.length;
        const hasMore = offset + slice.length < total;
        return {
          content: [{ type: 'text', text: `matched:${total}` }],
          structuredContent: {
            turns: slice.map((h) => h.turn),
            total,
            hasMore,
            usedQuery: q,
          },
        };
      }

      pool.sort(
        (a, b) => b.arc - a.arc || b.floor - a.floor || b.timestamp.localeCompare(a.timestamp),
      );
      const turns = pool.slice(offset, offset + limit);
      const total = pool.length;
      const hasMore = offset + turns.length < total;
      return {
        content: [{ type: 'text', text: `listed:${total}` }],
        structuredContent: {
          turns,
          total,
          hasMore,
          usedQuery: '',
        },
      };
    }

    case 'manage_asset': {
      const kind = String(args.kind || '');
      const op = String(args.op || '');
      const idArg = typeof args.id === 'string' ? args.id.trim() : '';
      const data =
        args.data && typeof args.data === 'object' && !Array.isArray(args.data)
          ? (args.data as Record<string, unknown>)
          : {};
      let toast = '';

      if (kind === 'card') {
        if (op === 'save') {
          const cardId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          const existing = cardId ? store.getCard(cardId) : null;
          const name = typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
          if (!name) throw new Error('角色卡名称不能为空');
          const alternateGreetings = Array.isArray(data.alternateGreetings)
            ? data.alternateGreetings.map(String).filter((s) => s.trim().length > 0)
            : existing?.alternateGreetings || [];
          const tags = 'tags' in data ? parseStringList(data.tags) : existing?.tags || [];
          const nextCard: CharacterCardData = {
            id: existing ? existing.id : cardId || sanitizeId(name, 'card'),
            name,
            description:
              typeof data.description === 'string'
                ? data.description
                : existing?.description || '',
            personality:
              typeof data.personality === 'string'
                ? data.personality
                : existing?.personality || '',
            scenario:
              typeof data.scenario === 'string' ? data.scenario : existing?.scenario || '',
            firstMessage:
              typeof data.firstMessage === 'string'
                ? data.firstMessage
                : existing?.firstMessage || '',
            alternateGreetings,
            messageExample:
              typeof data.messageExample === 'string'
                ? data.messageExample
                : existing?.messageExample || '',
            systemPrompt:
              typeof data.systemPrompt === 'string'
                ? data.systemPrompt
                : existing?.systemPrompt || '',
            postHistoryInstructions:
              typeof data.postHistoryInstructions === 'string'
                ? data.postHistoryInstructions
                : existing?.postHistoryInstructions || '',
            creatorNotes:
              typeof data.creatorNotes === 'string'
                ? data.creatorNotes
                : existing?.creatorNotes || '',
            tags,
            ...(existing?.embeddedLorebook
              ? { embeddedLorebook: existing.embeddedLorebook }
              : {}),
            ...(existing?.avatarFile ? { avatarFile: existing.avatarFile } : {}),
            ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
            ...(existing?.stMeta ? { stMeta: existing.stMeta } : {}),
            ...('postRegex' in data && Array.isArray(data.postRegex)
              ? { postRegex: data.postRegex as PostRegexRule[] }
              : existing?.postRegex
                ? { postRegex: existing.postRegex }
                : {}),
            ...('customCss' in data
              ? data.customCss &&
                typeof data.customCss === 'object' &&
                !Array.isArray(data.customCss)
                ? { customCss: data.customCss as CustomCssBundle }
                : {}
              : existing?.customCss
                ? { customCss: existing.customCss }
                : {}),
            importedAt: existing?.importedAt || new Date().toISOString(),
          };
          const saved = store.saveCard(nextCard);
          if (typeof data.avatarBase64 === 'string' && data.avatarBase64.trim()) {
            const cleanB64 = data.avatarBase64
              .trim()
              .replace(/^data:[^,]*;base64,/i, '')
              .replace(/\s+/g, '');
            const avatarBuf = Buffer.from(cleanB64, 'base64');
            if (avatarBuf.length > 0 && avatarBuf.length <= 16 * 1024 * 1024) {
              store.saveCardAvatar(saved.id, avatarBuf);
              rt.cachedAvatarsByCard.delete(saved.id);
            }
          }
          toast = existing
            ? `已保存角色卡「${saved.name}」`
            : `已新建角色卡「${saved.name}」（在新对话发 /rp 即可开局）`;
        } else if (op === 'delete') {
          const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          if (!targetId) throw new Error('删除角色卡时 id 不能为空');
          const cascadeMode =
            data.cascadeCampaigns === 'all' || args.cascadeCampaigns === 'all' ? 'all' : 'empty';
          const res = store.deleteCardWithCleanup(targetId, { cascadeCampaigns: cascadeMode });
          if (!res.removed) throw new Error(`未找到角色卡：${targetId}`);
          rt.cachedAvatarsByCard.delete(sanitizeId(targetId, 'card'));
          rt.cachedAvatarsByCard.delete(targetId);
          if (cascadeMode === 'all' && res.deletedCampaignIds.length > 0) {
            toast = `已彻底删除角色卡及关联的 ${res.deletedCampaignIds.length} 个剧目存档`;
          } else if (res.deletedCampaignIds.length > 0 && res.detachedCampaignIds.length > 0) {
            toast = `已删除角色卡（清理了 ${res.deletedCampaignIds.length} 个空剧目；${res.detachedCampaignIds.length} 个有剧情的存档已保留并与该卡解绑）`;
          } else if (res.deletedCampaignIds.length > 0) {
            toast = `已删除角色卡，并清理了 ${res.deletedCampaignIds.length} 个未开玩的空剧目`;
          } else if (res.detachedCampaignIds.length > 0) {
            toast = `已删除角色卡（${res.detachedCampaignIds.length} 个有剧情的存档已保留并与该卡解绑）`;
          } else {
            toast = '已删除角色卡';
          }
        } else {
          throw new Error(`Unsupported op for card: ${op}`);
        }
      } else if (kind === 'worldbook') {
        if (op === 'save') {
          const wbId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          const existing = wbId ? store.getWorldbook(wbId) : null;
          const name = typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
          if (!name) throw new Error('世界书名称不能为空');
          const saved = store.saveWorldbook({
            id: existing ? existing.id : wbId || sanitizeId(name, 'wb'),
            name,
            ...('description' in data
              ? typeof data.description === 'string' && data.description.trim()
                ? { description: data.description.trim() }
                : {}
              : existing?.description
                ? { description: existing.description }
                : {}),
            ...(existing?.stMeta ? { stMeta: existing.stMeta } : {}),
            ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
            importedAt: existing?.importedAt || new Date().toISOString(),
            entries: existing ? existing.entries : [],
          });
          toast = existing ? `已保存世界书「${saved.name}」` : `已新建世界书「${saved.name}」`;
        } else if (op === 'delete') {
          const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          if (!targetId) throw new Error('删除世界书时 id 不能为空');
          store.deleteWorldbook(targetId);
          toast = '已删除世界书';
        } else {
          throw new Error(`Unsupported op for worldbook: ${op}`);
        }
      } else if (kind === 'lore_entry') {
        const targetKind = String(args.targetKind || data.targetKind || '');
        const targetId = String(args.targetId || data.targetId || '').trim();
        if ((targetKind !== 'card' && targetKind !== 'worldbook') || !targetId) {
          throw new Error('操作世界书词条需要有效的 targetKind ("card" | "worldbook") 和 targetId');
        }

        let entries: LorebookEntry[];
        const targetCard = targetKind === 'card' ? store.getCard(targetId) : null;
        const targetWb = targetKind === 'worldbook' ? store.getWorldbook(targetId) : null;
        if (targetKind === 'card') {
          if (!targetCard) throw new Error(`未找到角色卡：${targetId}`);
          entries = [...(targetCard.embeddedLorebook || [])];
        } else {
          if (!targetWb) throw new Error(`未找到世界书：${targetId}`);
          entries = [...targetWb.entries];
        }

        const persistEntries = (nextEntries: LorebookEntry[]) => {
          if (targetKind === 'card' && targetCard) {
            store.saveCard({ ...targetCard, embeddedLorebook: nextEntries });
          } else if (targetWb) {
            store.saveWorldbook({ ...targetWb, entries: nextEntries });
          }
        };

        if (op === 'save') {
          const rawUid = idArg || (typeof data.uid === 'string' ? data.uid.trim() : '');
          const existingIdx = rawUid ? entries.findIndex((e) => e.uid === rawUid) : -1;
          const existing = existingIdx >= 0 ? entries[existingIdx] : null;
          const uid = existing
            ? existing.uid
            : rawUid || `entry_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;

          const selectiveLogic =
            'selectiveLogic' in data
              ? parseSelectiveLogicValue(data.selectiveLogic)
              : existing?.selectiveLogic;
          const caseSensitive =
            'caseSensitive' in data
              ? typeof data.caseSensitive === 'boolean'
                ? data.caseSensitive
                : undefined
              : existing?.caseSensitive;
          const matchWholeWords =
            'matchWholeWords' in data
              ? typeof data.matchWholeWords === 'boolean'
                ? data.matchWholeWords
                : undefined
              : existing?.matchWholeWords;
          const rawScanDepth = toFiniteNumber(data.scanDepth);
          const scanDepth =
            'scanDepth' in data
              ? rawScanDepth !== undefined && rawScanDepth >= 0
                ? Math.floor(rawScanDepth)
                : undefined
              : existing?.scanDepth;
          const preventRecursion =
            'preventRecursion' in data
              ? typeof data.preventRecursion === 'boolean'
                ? data.preventRecursion
                : undefined
              : existing?.preventRecursion;
          const excludeRecursion =
            'excludeRecursion' in data
              ? typeof data.excludeRecursion === 'boolean'
                ? data.excludeRecursion
                : undefined
              : existing?.excludeRecursion;

          const rawOrder = toFiniteNumber(data.order);
          const rawDepth = toFiniteNumber(data.depth);
          const nextPos: LorebookEntry['position'] =
            data.position === 'before_char' ||
            data.position === 'after_char' ||
            data.position === 'in_chat'
              ? data.position
              : existing?.position ?? 'in_chat';

          const nextEntry: LorebookEntry = {
            uid,
            comment:
              typeof data.comment === 'string'
                ? data.comment.trim() || '未命名词条'
                : existing?.comment || '未命名词条',
            content: typeof data.content === 'string' ? data.content : existing?.content || '',
            keys: 'keys' in data ? parseStringList(data.keys) : existing?.keys || [],
            secondaryKeys:
              'secondaryKeys' in data
                ? parseStringList(data.secondaryKeys)
                : existing?.secondaryKeys || [],
            constant:
              typeof data.constant === 'boolean' ? data.constant : existing?.constant ?? false,
            enabled: typeof data.enabled === 'boolean' ? data.enabled : existing?.enabled ?? true,
            selective:
              typeof data.selective === 'boolean' ? data.selective : existing?.selective ?? false,
            ...(selectiveLogic !== undefined ? { selectiveLogic } : {}),
            ...(caseSensitive !== undefined ? { caseSensitive } : {}),
            ...(matchWholeWords !== undefined ? { matchWholeWords } : {}),
            ...(scanDepth !== undefined ? { scanDepth } : {}),
            ...(preventRecursion !== undefined ? { preventRecursion } : {}),
            ...(excludeRecursion !== undefined ? { excludeRecursion } : {}),
            order: rawOrder !== undefined ? rawOrder : existing?.order ?? 100,
            position: nextPos,
            depth: rawDepth !== undefined ? Math.max(0, Math.floor(rawDepth)) : existing?.depth ?? 4,
            useRegex:
              typeof data.useRegex === 'boolean' ? data.useRegex : existing?.useRegex ?? false,
            ...(existing?.stExtra ? { stExtra: existing.stExtra } : {}),
          };

          if (existingIdx >= 0) {
            entries[existingIdx] = nextEntry;
          } else {
            entries.push(nextEntry);
          }
          persistEntries(entries);
          toast = existing
            ? `已更新词条「${nextEntry.comment}」`
            : `已新增词条「${nextEntry.comment}」`;
        } else if (op === 'delete') {
          const targetUid = idArg || (typeof data.uid === 'string' ? data.uid.trim() : '');
          if (!targetUid) throw new Error('删除词条时 id 不能为空');
          persistEntries(entries.filter((e) => e.uid !== targetUid));
          toast = '已删除世界书词条';
        } else {
          throw new Error(`Unsupported op for lore_entry: ${op}`);
        }
      } else if (kind === 'preset') {
        if (op === 'save') {
          const presetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          const existing = presetId ? store.getPreset(presetId) : null;
          const name = typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
          if (!name) throw new Error('预设名称不能为空');

          const nextPreset: PresetProfile = {
            id: existing ? existing.id : presetId || sanitizeId(name, 'preset'),
            name,
            ...(existing?.sourcePath ? { sourcePath: existing.sourcePath } : {}),
            importedAt: existing?.importedAt || new Date().toISOString(),
            personaRolePrompt:
              typeof data.personaRolePrompt === 'string'
                ? data.personaRolePrompt
                : existing?.personaRolePrompt ?? DEFAULT_PERSONA_ROLE_PROMPT,
            modules: existing ? existing.modules : [],
            outputContractTheater:
              typeof data.outputContractTheater === 'string'
                ? data.outputContractTheater
                : existing?.outputContractTheater ?? DEFAULT_THEATER_CONTRACT,
            outputContractChat:
              typeof data.outputContractChat === 'string'
                ? data.outputContractChat
                : existing?.outputContractChat ?? DEFAULT_CHAT_CONTRACT,
            ...('quickActions' in data && Array.isArray(data.quickActions)
              ? { quickActions: data.quickActions as PresetQuickAction[] }
              : existing?.quickActions
                ? { quickActions: existing.quickActions }
                : {}),
            ...('preRules' in data && Array.isArray(data.preRules)
              ? { preRules: data.preRules as PreRule[] }
              : existing?.preRules
                ? { preRules: existing.preRules }
                : {}),
            ...('postExtractTags' in data && Array.isArray(data.postExtractTags)
              ? { postExtractTags: data.postExtractTags as PostExtractTagRule[] }
              : existing?.postExtractTags
                ? { postExtractTags: existing.postExtractTags }
                : {}),
            ...('postRegex' in data && Array.isArray(data.postRegex)
              ? { postRegex: data.postRegex as PostRegexRule[] }
              : existing?.postRegex
                ? { postRegex: existing.postRegex }
                : {}),
            ...('processorFile' in data
              ? typeof data.processorFile === 'string' && data.processorFile.trim()
                ? { processorFile: path.basename(data.processorFile.trim()) }
                : {}
              : existing?.processorFile
                ? { processorFile: existing.processorFile }
                : {}),
            ...('customCss' in data
              ? data.customCss &&
                typeof data.customCss === 'object' &&
                !Array.isArray(data.customCss)
                ? { customCss: data.customCss as CustomCssBundle }
                : {}
              : existing?.customCss
                ? { customCss: existing.customCss }
                : {}),
          };

          if ('commentLabel' in data) {
            const v = typeof data.commentLabel === 'string' ? data.commentLabel.trim() : '';
            if (v) nextPreset.commentLabel = v;
          } else if (existing?.commentLabel) {
            nextPreset.commentLabel = existing.commentLabel;
          }

          if ('compactionTemplate' in data) {
            const v =
              typeof data.compactionTemplate === 'string' ? data.compactionTemplate.trim() : '';
            if (v) nextPreset.compactionTemplate = v;
          } else if (existing?.compactionTemplate) {
            nextPreset.compactionTemplate = existing.compactionTemplate;
          }

          const saved = store.savePreset(nextPreset);
          toast = existing ? `已保存预设「${saved.name}」` : `已新建预设「${saved.name}」`;
        } else if (op === 'delete') {
          const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          if (!targetId) throw new Error('删除预设时 id 不能为空');
          store.deletePreset(targetId);
          toast = '已删除预设';
        } else {
          throw new Error(`Unsupported op for preset: ${op}`);
        }
      } else if (kind === 'preset_module') {
        const targetId = String(args.targetId || data.targetId || data.presetId || '').trim();
        const preset = targetId ? store.getPreset(targetId) : null;
        if (!preset) throw new Error(`未找到目标预设：${targetId}`);

        if (op === 'save') {
          const rawModId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          const existingIdx = rawModId ? preset.modules.findIndex((m) => m.id === rawModId) : -1;
          const existing = existingIdx >= 0 ? preset.modules[existingIdx] : null;
          const modName =
            typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
          if (!modName) throw new Error('模块名称不能为空');

          let modId = existing ? existing.id : sanitizeId(rawModId || modName, 'mod');
          if (!existing) {
            const used = new Set(preset.modules.map((m) => m.id));
            let suffix = 2;
            while (used.has(modId)) {
              modId = `${sanitizeId(rawModId || modName, 'mod')}_${suffix++}`;
            }
          }

          const radioGroup =
            'radioGroup' in data
              ? typeof data.radioGroup === 'string'
                ? data.radioGroup.trim()
                : ''
              : existing?.radioGroup || '';

          const nextMod: PresetModule = {
            id: modId,
            name: modName,
            category:
              typeof data.category === 'string' && data.category.trim()
                ? data.category.trim()
                : existing?.category || '通用规则',
            content: typeof data.content === 'string' ? data.content : existing?.content || '',
            enabled: typeof data.enabled === 'boolean' ? data.enabled : existing?.enabled ?? true,
            placement:
              data.placement === 'tail' || data.placement === 'system'
                ? data.placement
                : existing?.placement ?? 'system',
            ...(radioGroup ? { radioGroup } : {}),
          };

          const nextModules = [...preset.modules];
          if (existingIdx >= 0) {
            nextModules[existingIdx] = nextMod;
          } else {
            nextModules.push(nextMod);
          }
          if (nextMod.enabled && nextMod.radioGroup) {
            for (let i = 0; i < nextModules.length; i++) {
              if (
                nextModules[i].id !== nextMod.id &&
                nextModules[i].radioGroup === nextMod.radioGroup
              ) {
                nextModules[i] = { ...nextModules[i], enabled: false };
              }
            }
          }
          store.savePreset({ ...preset, modules: nextModules });
          toast = existing
            ? `已更新预设模块「${nextMod.name}」`
            : `已新增预设模块「${nextMod.name}」`;
        } else if (op === 'delete') {
          const modId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          if (!modId) throw new Error('删除预设模块时 id 不能为空');
          store.savePreset({
            ...preset,
            modules: preset.modules.filter((m) => m.id !== modId),
          });
          toast = '已删除预设模块';
        } else {
          throw new Error(`Unsupported op for preset_module: ${op}`);
        }
      } else if (kind === 'persona') {
        if (op === 'save') {
          const personaId =
            idArg || (typeof data.id === 'string' ? data.id.trim() : '') || undefined;
          const existing = personaId ? store.getPersona(personaId) : null;
          const name = typeof data.name === 'string' ? data.name.trim() : existing?.name || '';
          if (!name) throw new Error('玩家人设名称不能为空');
          const description =
            typeof data.description === 'string' ? data.description : existing?.description || '';
          const saved = store.savePersona({
            ...(personaId ? { id: personaId } : {}),
            name,
            description,
          });
          toast = existing
            ? `已保存玩家人设「${saved.name}」`
            : `已新建玩家人设「${saved.name}」`;
        } else if (op === 'delete') {
          const targetId = idArg || (typeof data.id === 'string' ? data.id.trim() : '');
          if (!targetId) throw new Error('删除玩家人设时 id 不能为空');
          store.deletePersona(targetId);
          toast = '已删除玩家人设';
        } else {
          throw new Error(`Unsupported op for persona: ${op}`);
        }
      } else {
        throw new Error(`Unsupported manage_asset kind: ${kind}`);
      }

      invalidateDataWarningsCache(rt);
      const rawViewCampId =
        typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
      const viewCampId =
        rawViewCampId && store.getCampaign(rawViewCampId) ? rawViewCampId : undefined;
      const viewCampDeleted = Boolean(rawViewCampId && !viewCampId);
      const viewBranchId =
        viewCampId && typeof args.branchId === 'string' ? args.branchId.trim() : undefined;
      const state = buildState({
        ...(viewCampId ? { campaignId: viewCampId } : {}),
        ...(viewBranchId ? { branchId: viewBranchId } : {}),
        ...(!viewCampId && (args.standby || viewCampDeleted) ? { standby: true } : {}),
      });
      return {
        content: [{ type: 'text', text: toast || 'ok' }],
        structuredContent: { ...state, toast },
      };
    }

    case 'upload_asset': {
      const filename = String(args.filename || 'upload').trim() || 'upload';
      const base64Content = String(args.base64Content || '');
      const rawHint = typeof args.hintKind === 'string' ? args.hintKind : 'auto';
      const hintKind: UploadedAssetHintKind =
        rawHint === 'card' ||
        rawHint === 'worldbook' ||
        rawHint === 'preset' ||
        rawHint === 'chat' ||
        rawHint === 'bundle'
          ? rawHint
          : 'auto';

      const rawViewCampId =
        typeof args.campaignId === 'string' && args.campaignId.trim() !== '__none__'
          ? args.campaignId.trim()
          : '';
      const viewCampId = rawViewCampId && store.getCampaign(rawViewCampId) ? rawViewCampId : '';
      const viewBranchId =
        viewCampId && typeof args.branchId === 'string' ? args.branchId.trim() : '';
      const isStandbyCall = args.standby === true && !viewCampId;

      const parsed = parseUploadedBase64Asset({ filename, base64Content, hintKind });
      let toast = '';
      let focusTab: 'reader' | undefined;
      let createdCampId: string | undefined;

      if (parsed.kind === 'card') {
        const existingSameId = store.getCard(parsed.card.id);
        if (existingSameId && existingSameId.name !== parsed.card.name) {
          parsed.card.id = store.ensureUniqueCardId(parsed.card.name);
        } else if (existingSameId && !parsed.pngBuffer && existingSameId.avatarFile) {
          parsed.card.avatarFile = existingSameId.avatarFile;
        }
        const card = store.saveCard(parsed.card);
        if (parsed.pngBuffer) {
          store.saveCardAvatar(card.id, parsed.pngBuffer);
          rt.cachedAvatarsByCard.delete(card.id);
        }
        toast = `已导入角色卡「${card.name}」（在新对话发 /rp 即可开局）`;
      } else if (parsed.kind === 'worldbook') {
        const wb = store.saveWorldbook(parsed.worldbook);
        toast = `已导入世界书：${wb.name}（${wb.entries.length} 条）`;
        if (!isStandbyCall) {
          const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
          if (camp && !camp.activeWorldbookIds.includes(wb.id)) {
            store.saveCampaign({
              ...camp,
              activeWorldbookIds: [...camp.activeWorldbookIds, wb.id],
            });
          }
        }
      } else if (parsed.kind === 'chat') {
        const res = importParsedStChatIntoStore(store, parsed.chat, {
          ...(typeof args.cardId === 'string' && args.cardId.trim()
            ? { cardId: args.cardId.trim() }
            : {}),
        });
        createdCampId = res.campaign.id;
        focusTab = 'reader';
        toast = `已导入酒馆对话「${res.campaign.name}」（共 ${res.turnCount} 楼，已载入最近 ${res.tailCount} 轮上下文）`;
      } else if (parsed.kind === 'bundle') {
        const res = importCampaignBundle(store, parsed.bundle);
        createdCampId = res.campaign.id;
        focusTab = 'reader';
        toast = `已导入剧目备份包「${res.campaign.name}」（共 ${res.turnCount} 楼）`;
        if (res.warnings.length > 0) {
          toast += `；提示：${res.warnings.join('；')}`;
        }
      } else {
        const savedRes = saveImportedPreset(store, parsed.preset, {
          processorCode: parsed.processorCode,
        });
        const preset = savedRes.preset;
        store.saveConfig({ activePresetId: preset.id });
        if (!isStandbyCall) {
          const { campaign: camp } = resolveCampaignAndBranchForApp(store, args, sessionCtx);
          if (camp) {
            store.saveCampaign({ ...camp, presetId: preset.id });
          }
        }
        const allWarnings = [...(parsed.warnings || []), ...savedRes.warnings];
        const procSuffix = savedRes.restoredProcessorFile
          ? `，含伴生脚本 ${savedRes.restoredProcessorFile}`
          : '';
        toast = `已导入并激活预设：${preset.name}（${preset.modules.length} 个可开关模块${procSuffix}）`;
        if (allWarnings.length > 0) {
          toast += `；提示：${allWarnings.join('；')}`;
        }
      }

      invalidateDataWarningsCache(rt);
      const state = buildState({
        forceCatalogRefresh: true,
        ...(createdCampId
          ? { campaignId: createdCampId }
          : viewCampId
            ? { campaignId: viewCampId, ...(viewBranchId ? { branchId: viewBranchId } : {}) }
            : { standby: true }),
      });
      return {
        content: [{ type: 'text', text: toast }],
        structuredContent: {
          ...state,
          ...(focusTab ? { focusTab } : {}),
          toast,
        },
      };
    }

    case 'export_asset': {
      const kind = String(args.kind || '');
      const { campaign: camp, branch: activeBranch } = resolveCampaignAndBranchForApp(
        store,
        args,
        sessionCtx,
      );
      const persistToDisk = isAgySidecar && args.copyOnly !== true;

      const finishExport = (
        payload: Record<string, unknown>,
        filename: string,
        rawData: string | Buffer,
      ): UiDispatchResult => {
        const diskMeta = persistToDisk
          ? writeExportFileToDisk(store.dataDir, filename, rawData)
          : {};
        return {
          content: [{ type: 'text', text: `exported:${filename}` }],
          structuredContent: {
            ...payload,
            filename,
            ...diskMeta,
          },
        };
      };

      const getCampaignTurns = () => {
        if (!camp) throw new Error('尚无激活的剧目可导出');
        const ancestry = activeBranch
          ? getBranchAncestryTurns({ store, campaign: camp, branch: activeBranch })
          : null;
        return ancestry?.allAncestryTurns || [];
      };

      if (kind === 'campaign_markdown') {
        if (!camp) throw new Error('尚无激活的剧目可导出');
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const turns = getCampaignTurns();
        const archive = store.getArchive(camp.id, activeBranch?.id);
        const { filename, markdown } = exportCampaignToMarkdown({
          campaign: camp,
          card,
          turns,
          archive,
          branchLabel: activeBranch?.label,
          ...(typeof args.includeComments === 'boolean'
            ? { includeComments: args.includeComments }
            : {}),
          ...(typeof args.includeOoc === 'boolean' ? { includeOoc: args.includeOoc } : {}),
          ...(typeof args.includeArchive === 'boolean'
            ? { includeArchive: args.includeArchive }
            : {}),
        });
        return finishExport(
          {
            kind: 'campaign_markdown',
            mimeType: 'text/markdown;charset=utf-8',
            content: markdown,
          },
          filename,
          markdown,
        );
      }

      if (kind === 'novel_txt' || kind === 'novel_md' || kind === 'novel_html') {
        if (!camp) throw new Error('尚无激活的剧目可导出');
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const turns = getCampaignTurns();
        const format = kind === 'novel_txt' ? 'txt' : kind === 'novel_md' ? 'md' : 'html';
        const chapterSize = toFiniteNumber(args.chapterSize);
        const novel = exportCampaignToNovel({
          campaign: camp,
          card,
          turns,
          format,
          includeUserActions: args.includeUserActions === true,
          includeGreeting: args.includeGreeting !== false,
          ...(chapterSize !== undefined ? { chapterSize } : {}),
        });
        return finishExport(
          {
            kind,
            mimeType: novel.mimeType,
            content: novel.content,
          },
          novel.filename,
          novel.content,
        );
      }

      if (kind === 'st_chat_jsonl') {
        if (!camp) throw new Error('尚无激活的剧目可导出');
        const card = camp.cardId ? store.getCard(camp.cardId) : null;
        const turns = getCampaignTurns();
        const jsonl = exportCampaignToStChatJsonl({
          campaign: camp,
          card,
          turns,
          includeOoc: args.includeOoc === true,
        });
        const safeName = (camp.name || 'chat').replace(/[\\/:*?"<>|]/g, '_').trim() || 'chat';
        const filename = `${safeName}.jsonl`;
        return finishExport(
          {
            kind: 'st_chat_jsonl',
            mimeType: 'application/x-ndjson;charset=utf-8',
            content: jsonl,
          },
          filename,
          jsonl,
        );
      }

      if (kind === 'campaign_bundle') {
        if (!camp) throw new Error('尚无激活的剧目可导出');
        const bundle = exportCampaignBundle(store, camp.id);
        const safeName =
          (camp.name || 'campaign').replace(/[\\/:*?"<>|]/g, '_').trim() || 'campaign';
        const filename = `${safeName}.agytavern-bundle.json`;
        const content = JSON.stringify(bundle, null, 2) + '\n';
        return finishExport(
          {
            kind: 'campaign_bundle',
            mimeType: 'application/json;charset=utf-8',
            content,
          },
          filename,
          content,
        );
      }

      if (kind === 'card_png' || kind === 'card_json') {
        const targetCardId =
          (typeof args.cardId === 'string' && args.cardId.trim()) || camp?.cardId || '';
        const card = targetCardId ? store.getCard(targetCardId) : null;
        if (!card) throw new Error('未找到可导出的角色卡');
        if (kind === 'card_json') {
          const filename = `${sanitizeId(card.name, 'card')}.card.json`;
          const content = JSON.stringify(toStV2CardPayload(card), null, 2) + '\n';
          return finishExport(
            {
              kind: 'card_json',
              mimeType: 'application/json;charset=utf-8',
              content,
            },
            filename,
            content,
          );
        }
        const basePng = store.getCardAvatarBuffer(card);
        const pngBuf = embedCardJsonIntoPng(basePng, card);
        const filename = `${sanitizeId(card.name, 'card')}.png`;
        return finishExport(
          {
            kind: 'card_png',
            mimeType: 'image/png',
            base64Content: pngBuf.toString('base64'),
          },
          filename,
          pngBuf,
        );
      }

      if (kind === 'worldbook_json') {
        const targetWbId = typeof args.worldbookId === 'string' ? args.worldbookId.trim() : '';
        const wb = targetWbId ? store.getWorldbook(targetWbId) : null;
        if (!wb) throw new Error('未找到可导出的世界书');
        const filename = `${sanitizeId(wb.name, 'worldbook')}.worldbook.json`;
        const content = JSON.stringify(exportWorldbookToStJson(wb), null, 2) + '\n';
        return finishExport(
          {
            kind: 'worldbook_json',
            mimeType: 'application/json;charset=utf-8',
            content,
          },
          filename,
          content,
        );
      }

      if (kind === 'preset_native_json' || kind === 'preset_st_json') {
        const cfg = store.getConfig();
        const targetPresetId =
          (typeof args.presetId === 'string' && args.presetId.trim()) ||
          camp?.presetId ||
          cfg.activePresetId ||
          '';
        const preset = targetPresetId ? store.getPreset(targetPresetId) : null;
        if (!preset) throw new Error('未找到可导出的预设');
        const obj =
          kind === 'preset_st_json'
            ? exportPresetToStJson(preset)
            : exportPresetToNativeJson(preset, { store });
        const suffix = kind === 'preset_st_json' ? 'st-preset' : 'agytavern-preset';
        const filename = `${sanitizeId(preset.name, 'preset')}.${suffix}.json`;
        const content = JSON.stringify(obj, null, 2) + '\n';
        return finishExport(
          {
            kind,
            mimeType: 'application/json;charset=utf-8',
            content,
          },
          filename,
          content,
        );
      }

      throw new Error(`Unsupported export kind: ${kind}`);
    }

    case 'get_cg_media': {
      const campaignId = typeof args.campaignId === 'string' ? args.campaignId.trim() : '';
      const file = typeof args.file === 'string' ? args.file.trim() : '';
      if (!campaignId || !file) {
        throw new Error('get_cg_media 需要提供 campaignId 与 file');
      }
      const media = readCgMediaFile(store, campaignId, file);
      if (!media) {
        throw new Error(`未找到 CG 图片：${file}`);
      }
      const dataUrl = `data:${media.mimeType};base64,${media.buffer.toString('base64')}`;
      return {
        content: [{ type: 'text', text: `cg_media:${file}` }],
        structuredContent: { campaignId, file, mimeType: media.mimeType, dataUrl },
      };
    }

    case 'cg_action': {
      const subAction = typeof args.action === 'string' ? args.action.trim() : '';

      if (subAction === 'save_config') {
        const patch: Record<string, unknown> = {};
        if (args.defaultMode === 'off' || args.defaultMode === 'suggest' || args.defaultMode === 'auto') {
          patch.cgDefaultMode = args.defaultMode;
        }
        if (
          args.defaultProvider === 'host-native' ||
          args.defaultProvider === 'openai-compat' ||
          args.defaultProvider === 'gemini-api'
        ) {
          patch.cgDefaultProvider = args.defaultProvider;
        }
        const cooldown = toFiniteNumber(args.cooldownFloors);
        if (cooldown !== undefined) {
          patch.cgCooldownFloors = Math.max(1, Math.min(50, Math.floor(cooldown)));
        }
        if (typeof args.styleNote === 'string') patch.cgStyleNote = args.styleNote.trim();
        if (typeof args.artModel === 'string' && args.artModel.trim()) {
          patch.cgArtModel = args.artModel.trim();
        }
        if (typeof args.openaiBaseUrl === 'string') patch.cgOpenAiBaseUrl = args.openaiBaseUrl.trim();
        if (typeof args.openaiModel === 'string') patch.cgOpenAiModel = args.openaiModel.trim();
        if (typeof args.geminiBaseUrl === 'string') patch.cgGeminiBaseUrl = args.geminiBaseUrl.trim();
        if (typeof args.geminiModel === 'string') patch.cgGeminiModel = args.geminiModel.trim();

        if (Object.keys(patch).length > 0) {
          store.saveConfig(patch);
        }
        const secretPatch: { openaiApiKey?: string; geminiApiKey?: string } = {};
        if (args.clearOpenAiKey === true) secretPatch.openaiApiKey = '';
        else if (typeof args.openaiApiKey === 'string' && args.openaiApiKey.trim()) {
          secretPatch.openaiApiKey = args.openaiApiKey.trim();
        }
        if (args.clearGeminiKey === true) secretPatch.geminiApiKey = '';
        else if (typeof args.geminiApiKey === 'string' && args.geminiApiKey.trim()) {
          secretPatch.geminiApiKey = args.geminiApiKey.trim();
        }
        if (Object.keys(secretPatch).length > 0) {
          store.saveCgSecrets(secretPatch);
        }
        invalidateDataWarningsCache(rt);
        const viewCampId = typeof args.campaignId === 'string' ? args.campaignId.trim() : undefined;
        const state = buildState(
          viewCampId
            ? {
                campaignId: viewCampId,
                branchId: typeof args.branchId === 'string' ? args.branchId.trim() : undefined,
              }
            : { standby: true },
        );
        return {
          content: [{ type: 'text', text: 'cg_config_saved' }],
          structuredContent: { ...state, toast: '✅ 已保存场景 CG 与绘图接口配置' },
        };
      }

      const { campaign: camp, branch: activeBranch } = resolveCampaignOrThrowForApp(
        store,
        args,
        sessionCtx,
      );
      const effBranchId = activeBranch?.id || camp.activeBranchId || '';

      if (subAction === 'save_campaign_cg') {
        const next: CampaignMeta = { ...camp };
        if (args.modeOverride === '' || args.modeOverride === null) {
          delete next.cgMode;
        } else if (
          args.modeOverride === 'off' ||
          args.modeOverride === 'suggest' ||
          args.modeOverride === 'auto'
        ) {
          next.cgMode = args.modeOverride as CgMode;
        }
        if (args.providerOverride === '' || args.providerOverride === null) {
          delete next.cgProvider;
        } else if (
          args.providerOverride === 'host-native' ||
          args.providerOverride === 'openai-compat' ||
          args.providerOverride === 'gemini-api'
        ) {
          next.cgProvider = args.providerOverride as CgProviderKind;
        }
        const cooldown = toFiniteNumber(args.cooldownFloors);
        if (cooldown !== undefined) {
          next.cgCooldownFloors = Math.max(1, Math.min(50, Math.floor(cooldown)));
        }
        if (typeof args.styleNote === 'string') {
          next.cgStyleNote = args.styleNote.trim() || undefined;
        }
        if (typeof args.useCardAvatarRef === 'boolean') {
          next.cgUseCardAvatarRef = args.useCardAvatarRef;
        }
        if (args.unbindArtStudio === true) {
          delete next.artConversationId;
        }
        store.saveCampaign(next);
        if (typeof args.visualNotes === 'string') {
          store.saveCampaignVisualNotes(camp.id, args.visualNotes);
        }
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });
        return {
          content: [{ type: 'text', text: 'campaign_cg_saved' }],
          structuredContent: { ...state, toast: '✅ 已保存本局 CG 与美术室设置' },
        };
      }

      if (subAction === 'pin_ref') {
        const file = typeof args.file === 'string' ? args.file.trim() : '';
        if (!file || !readCgMediaFile(store, camp.id, file)) {
          throw new Error('未找到要钉选的 CG 文件');
        }
        const floor = toFiniteNumber(args.floor);
        const caption = typeof args.caption === 'string' ? args.caption.trim() : undefined;
        store.saveCampaign({
          ...camp,
          cgPinnedRefAsset: {
            file,
            ...(caption ? { caption } : {}),
            ...(floor !== undefined ? { floor: Math.floor(floor) } : {}),
          },
        });
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });
        return {
          content: [{ type: 'text', text: 'cg_ref_pinned' }],
          structuredContent: { ...state, toast: '📌 已设为本局参考图（生成时可勾选使用）' },
        };
      }

      if (subAction === 'unpin_ref') {
        store.saveCampaign({ ...camp, cgPinnedRefAsset: undefined });
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });
        return {
          content: [{ type: 'text', text: 'cg_ref_unpinned' }],
          structuredContent: { ...state, toast: '已取消本局参考图' },
        };
      }

      if (subAction === 'delete_cg') {
        const floor = toFiniteNumber(args.floor);
        const assetId = typeof args.assetId === 'string' ? args.assetId.trim() : '';
        if (floor === undefined || !assetId) {
          throw new Error('删除 CG 需要 floor 与 assetId');
        }
        deleteCgFromFloor(store, camp.id, Math.floor(floor), assetId, effBranchId);
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });
        return {
          content: [{ type: 'text', text: 'cg_deleted' }],
          structuredContent: { ...state, toast: '已删除该张 CG' },
        };
      }

      if (subAction === 'open_art_studio') {
        const visualNotes = store.getCampaignVisualNotes(camp.id);
        const discussionPrompt = buildArtStudioDiscussionPrompt({
          campaign: camp,
          branchId: effBranchId,
          visualNotes,
        });
        if (camp.artConversationId && args.recreate !== true) {
          const state = buildState({ campaignId: camp.id, branchId: effBranchId });
          return {
            content: [{ type: 'text', text: `art_studio:${camp.artConversationId}` }],
            structuredContent: {
              ...state,
              artConversationId: camp.artConversationId,
              openArtStudio: true,
            },
          };
        }
        if (isAgySidecar && params.sidecarOps?.dispatchArtStudioMessage) {
          const policy = resolveCampaignCgPolicy(store.getConfig(), camp);
          const storyConvId =
            activeBranch?.conversationId ||
            (sessionCtx.host === 'agy-sidecar' ? sessionCtx.conversationId : undefined);
          const dispatched = await params.sidecarOps.dispatchArtStudioMessage({
            campaign: camp,
            storyConversationId: storyConvId,
            prompt: discussionPrompt,
            model: policy.artModel,
          });
          store.saveCampaign({ ...camp, artConversationId: dispatched.conversationId });
          invalidateDataWarningsCache(rt);
          const state = buildState({ campaignId: camp.id, branchId: effBranchId });
          return {
            content: [{ type: 'text', text: `art_studio:${dispatched.conversationId}` }],
            structuredContent: {
              ...state,
              artConversationId: dispatched.conversationId,
              openArtStudio: true,
              toast: '🎨 已创建本局专属美术室，正在跳转…',
            },
          };
        }
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });
        return {
          content: [{ type: 'text', text: 'art_studio_copy' }],
          structuredContent: {
            ...state,
            copyPrompt: discussionPrompt,
            toast: '已生成美术室开场指令，粘贴到新对话即可作为本局美术室',
          },
        };
      }

      if (subAction === 'generate') {
        const floor = toFiniteNumber(args.floor);
        if (floor === undefined || floor < 1) {
          throw new Error('请指定有效的目标楼层');
        }
        const floorNum = Math.floor(floor);
        const policy = resolveCampaignCgPolicy(store.getConfig(), camp);
        const rawProv = typeof args.provider === 'string' ? args.provider.trim() : '';
        const provider: CgProviderKind =
          rawProv === 'host-native' || rawProv === 'openai-compat' || rawProv === 'gemini-api'
            ? rawProv
            : policy.provider;
        const promptText = typeof args.prompt === 'string' ? args.prompt.trim() : '';
        const sourceSnippet = typeof args.sourceSnippet === 'string' ? args.sourceSnippet.trim() : '';
        const caption = typeof args.caption === 'string' ? args.caption.trim() : '';
        const aspectRatio = normalizeAspectRatio(
          typeof args.aspectRatio === 'string' ? args.aspectRatio : '16:9',
        );
        const useCardAvatarRef = args.useCardAvatarRef === true;
        const usePinnedRef = args.usePinnedRef === true;
        const openArtStudio = args.openArtStudio === true;

        const refs = resolveReferenceImagePaths(store, camp, {
          useCardAvatarRef,
          usePinnedRef,
        });

        if (provider === 'host-native') {
          const visualNotes = store.getCampaignVisualNotes(camp.id);
          const taskPrompt = buildArtStudioTaskPrompt({
            campaign: camp,
            branchId: effBranchId,
            floor: floorNum,
            brief: promptText || undefined,
            sourceSnippet: sourceSnippet || undefined,
            caption: caption || undefined,
            aspectRatio,
            styleNote: policy.styleNote || undefined,
            visualNotes: visualNotes || undefined,
            referenceImages: refs,
            isFirstMessage: !camp.artConversationId,
          });

          if (isAgySidecar && params.sidecarOps?.dispatchArtStudioMessage) {
            const pendingAsset = queueOrPendingCgOnFloor(store, {
              campaignId: camp.id,
              branchId: effBranchId,
              floor: floorNum,
              status: 'pending',
              provider: 'host-native',
              prompt: promptText || sourceSnippet || undefined,
              caption: caption || undefined,
              aspectRatio,
              sourceSnippet: sourceSnippet || undefined,
              useCardAvatarRef,
              usePinnedRef,
            });
            try {
              const storyConvId =
                activeBranch?.conversationId ||
                (sessionCtx.host === 'agy-sidecar' ? sessionCtx.conversationId : undefined);
              const dispatched = await params.sidecarOps.dispatchArtStudioMessage({
                campaign: camp,
                storyConversationId: storyConvId,
                prompt: taskPrompt,
                model: policy.artModel,
              });
              if (dispatched.conversationId && dispatched.conversationId !== camp.artConversationId) {
                store.saveCampaign({ ...camp, artConversationId: dispatched.conversationId });
              }
              invalidateDataWarningsCache(rt);
              const state = buildState({ campaignId: camp.id, branchId: effBranchId });
              return {
                content: [{ type: 'text', text: `cg_dispatched:${pendingAsset.id}` }],
                structuredContent: {
                  ...state,
                  artConversationId: dispatched.conversationId,
                  openArtStudio,
                  pendingAssetId: pendingAsset.id,
                  toast: openArtStudio
                    ? '🎨 已交给美术室并跳转，可在美术室对话里继续精修'
                    : '🎨 美术室正在后台绘制，完成后自动显示',
                },
              };
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              markCgJobStatus(store, {
                campaignId: camp.id,
                branchId: effBranchId,
                floor: floorNum,
                assetId: pendingAsset.id,
                status: 'failed',
                error: msg,
              });
              invalidateDataWarningsCache(rt);
              const state = buildState({ campaignId: camp.id, branchId: effBranchId });
              return {
                content: [{ type: 'text', text: `cg_dispatch_failed:${msg}` }],
                structuredContent: {
                  ...state,
                  copyPrompt: taskPrompt,
                  toast: `发送到美术室失败，已生成可复制的指令：${msg}`,
                },
              };
            }
          }

          // Global view fallback: return a crisp self-contained task prompt to paste into the parallel Art Studio conversation
          const state = buildState({ campaignId: camp.id, branchId: effBranchId });
          return {
            content: [{ type: 'text', text: 'cg_copy_prompt' }],
            structuredContent: {
              ...state,
              copyPrompt: taskPrompt,
              toast: '📋 已复制绘图指令，粘贴到美术室对话即可生成，图片会自动挂回本楼',
            },
          };
        }

        // External image provider (openai-compat / gemini-api): direct async generation without touching any chat LLM!
        const finalPrompt = [policy.styleNote, promptText || sourceSnippet]
          .filter(Boolean)
          .join('\n\n')
          .trim();
        if (!finalPrompt) {
          throw new Error('请填写要绘制的画面描述或划选剧情片段');
        }
        const pendingAsset = queueOrPendingCgOnFloor(store, {
          campaignId: camp.id,
          branchId: effBranchId,
          floor: floorNum,
          status: 'pending',
          provider,
          prompt: finalPrompt,
          caption: caption || undefined,
          aspectRatio,
          sourceSnippet: sourceSnippet || undefined,
          useCardAvatarRef,
          usePinnedRef,
        });
        invalidateDataWarningsCache(rt);
        const state = buildState({ campaignId: camp.id, branchId: effBranchId });

        void generateWithExternalCgProvider(store, {
          provider,
          prompt: finalPrompt,
          aspectRatio,
          referenceImages: refs,
        })
          .then((img) => {
            attachCgToFloor(store, {
              campaignId: camp.id,
              branchId: effBranchId,
              floor: floorNum,
              imageBuffer: img.buffer,
              caption: caption || undefined,
              prompt: img.revisedPrompt || finalPrompt,
              provider,
              aspectRatio,
              replaceAssetId: pendingAsset.id,
            });
            bumpStateMutationNonce(rt);
          })
          .catch((err) => {
            markCgJobStatus(store, {
              campaignId: camp.id,
              branchId: effBranchId,
              floor: floorNum,
              assetId: pendingAsset.id,
              status: 'failed',
              error: err instanceof Error ? err.message : String(err),
            });
            bumpStateMutationNonce(rt);
          });

        return {
          content: [{ type: 'text', text: `cg_external_started:${pendingAsset.id}` }],
          structuredContent: {
            ...state,
            pendingAssetId: pendingAsset.id,
            toast: `🎨 已提交 ${provider} 后台生成，完成后自动显示`,
          },
        };
      }

      throw new Error(`Unsupported cg_action: ${subAction}`);
    }

    case 'check_update': {
      const updateInfo = await checkForUpdates({
        currentVersion: AGY_TAVERN_VERSION,
        rootDir: store.rootDir,
        cacheDir: store.dataDir,
        force: Boolean(args.force),
      });
      return {
        content: [{ type: 'text', text: `update:${updateInfo.status}:${updateInfo.latestVersion}` }],
        structuredContent: { updateInfo },
      };
    }

    case 'apply_update': {
      const releaseZipUrl =
        typeof args.downloadZipUrl === 'string' ? args.downloadZipUrl.trim() : undefined;
      const result = await applySafeUpdate({
        rootDir: store.rootDir,
        releaseZipUrl,
      });
      return {
        content: [{ type: 'text', text: result.message }],
        structuredContent: { updateResult: result },
      };
    }

    default:
      throw new Error(`Unknown UI dispatch action: ${action}`);
  }
}
