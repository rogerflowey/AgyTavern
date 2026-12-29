import fs from 'node:fs';
import path from 'node:path';
import type { TavernStore } from './storage.js';
import type { CampaignBranch, CampaignMeta, CharacterCardData, PresetProfile } from './types.js';
import type { HookInjectStep } from './session-binder.js';
import { preBindConversationToCampaign } from './session-binder.js';
import {
  formatBranchLabel,
  getBranchAncestryTurns,
  parseTranscriptHeaderMeta,
  registerForkBranchFromParent,
} from './branch-engine.js';
import { listAvailableExtensions } from './extensions.js';
import { substituteBasicMacros, estimateArcContextTokens } from './prompt-engine.js';
import { parseFloorCoordString, recallFloorsHybrid } from './recall.js';
import {
  exportCampaignBundle,
  exportCampaignToMarkdown,
  exportCampaignToNovel,
  exportCampaignToStChatJsonl,
  exportPresetToNativeJson,
  toStV2CardPayload,
} from './export-import.js';
import { readTranscriptTelemetry } from './telemetry.js';
import {
  applyLockTokensToClearance,
  applyUnlockTokensToClearance,
  BRANCH_CLEARANCE_VAR_KEY,
  discoverReferenceGateVaults,
  readBranchClearanceFromVars,
  type BranchClearanceState,
} from './reference-gate.js';
import {
  enqueueConversationTitleUpdate,
  formatCampaignConversationTitle,
} from './conversation-title.js';

export const RP_SUBCOMMANDS = new Set([
  'help',
  '?',
  'cards',
  'list',
  'new',
  'fork',
  'title',
  'rename',
  'status',
  'preset',
  'presets',
  'wb',
  'worldbook',
  'worldbooks',
  'ext',
  'extensions',
  'note',
  'vars',
  'var',
  'clearance',
  'cl',
  'gate',
  'unlock',
  'lock',
  'persona',
  'personas',
  'greeting',
  'g',
  'star',
  'unstar',
  'find',
  'search',
  'export',
]);

export interface RpSubcommandContext {
  store: TavernStore;
  conversationId?: string;
  transcriptPath?: string;
  eligibility: { eligible: boolean; reason?: string };
  existingBound: { campaign: CampaignMeta; branch: CampaignBranch } | null;
}

export interface RpSubcommandResult {
  handled: boolean;
  userMarkdown: string;
  systemMessage?: string;
}

function resolveItemBySelector<T extends { id: string; name: string }>(
  list: T[],
  rawSelector: string,
): T | null {
  const q = rawSelector.trim();
  if (!q) return null;
  // 1-based numeric index
  if (/^\d+$/.test(q)) {
    const idx = Number(q) - 1;
    if (idx >= 0 && idx < list.length) return list[idx];
  }
  const lower = q.toLowerCase();
  // Exact id or exact name
  const exact = list.find(
    (item) => item.id.toLowerCase() === lower || item.name.toLowerCase() === lower,
  );
  if (exact) return exact;
  // Partial substring match (unique or first match)
  const partial = list.find(
    (item) => item.id.toLowerCase().includes(lower) || item.name.toLowerCase().includes(lower),
  );
  return partial || null;
}

function formatGreetingPreview(
  card: CharacterCardData | null,
  greetingIndex: number,
  userName: string,
): string {
  if (!card) return '';
  let raw = card.firstMessage || '';
  if (greetingIndex > 0 && Array.isArray(card.alternateGreetings)) {
    const alt = card.alternateGreetings[greetingIndex - 1];
    if (typeof alt === 'string' && alt.trim()) raw = alt;
  }
  return substituteBasicMacros(raw.trim(), {
    user: userName || 'User',
    char: card.name || 'Character',
  });
}

function writeExportLocal(
  dataDir: string,
  filename: string,
  content: string,
): { savedPath: string; bytes: number } {
  const exportsDir = path.join(dataDir, 'exports');
  fs.mkdirSync(exportsDir, { recursive: true });
  let safeBase =
    path.basename(filename).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'export.txt';
  const ext = path.extname(safeBase);
  const stem = ext ? safeBase.slice(0, -ext.length) : safeBase;
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(stem)) {
    safeBase = `${stem}_export${ext}`;
  }
  const target = path.join(exportsDir, safeBase);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, target);
  return { savedPath: target, bytes: Buffer.byteLength(content, 'utf8') };
}

/**
 * Format compact numbered card picker appended to bare `/rp` when unbound & eligible,
 * so Web / Mobile / CLI users without the Sidecar panel can immediately pick a card and start.
 */
export function formatQuickCardsSnippet(store: TavernStore, maxItems = 10): string {
  const cards = store.listCards();
  if (cards.length === 0) {
    return '暂无角色卡。请先在桌面端导入角色卡，或将角色卡放入 `data/cards/`。';
  }
  const lines = cards.slice(0, maxItems).map((c, idx) => {
    const gCount = 1 + (c.alternateGreetings?.length || 0);
    const gBadge = gCount > 1 ? ` · ${gCount} 个开场白` : '';
    const tagBadge = c.tags?.length ? ` · ${c.tags.slice(0, 3).join('/')}` : '';
    return `${idx + 1}. **${c.name}**（\`${c.id}\`${gBadge}${tagBadge}）`;
  });
  if (cards.length > maxItems) {
    lines.push(`…共 ${cards.length} 张，发 \`/rp cards\` 查看全部`);
  }
  return [
    '**网页端 / 命令行快捷开局**：',
    ...lines,
    '',
    '- 开新局：`/rp new <编号或卡名>`（加 `ooc` 先筹备，加开场白序号如 `/rp new 1 2`）',
    '- 查看全部命令：`/rp help`',
  ].join('\n');
}

export function formatRpHelpMarkdown(): string {
  return [
    '### ✦ AgyTavern `/rp` 命令速查（本地执行，不消耗模型）',
    '',
    '**开局与浏览**',
    '- `/rp` — 对齐侧边栏；空白对话同步会话并提示快捷命令',
    '- `/rp cards` — 查看全部角色卡列表',
    '- `/rp new <编号或卡名> [ooc] [开场白序号]` — 在当前空白对话选卡开新局（例：`/rp new 1`、`/rp new 1 ooc`）',
    '- `/rp fork [剧目编号或ID]` — 在离线/无侧栏环境下，手动将当前已分叉对话显式接管为新分支',
    '- `/rp greeting [序号]` — 查看或切换开场白（开演前有效）',
    '- `/sessions` / `/sessions all` — 列出分支并生成 `conversation://` 跳转链接',
    '',
    '**剧目状态与模式**',
    '- `/rp status` — 查看当前剧目、分支、楼层、Token、预设、世界书、扩展与变量',
    '- `/rp title <新标题>`（或 `/rp rename <新标题>`）— 修改当前对话标题（并同步剧目/分支名）',
    '- `/ooc <内容>` / `/ooc on` / `/ooc off` / `/theater` — 单轮或持久切换 OOC / 剧场模式',
    '- `/rp note <内容>` / `/rp note clear` — 设置或清空导演注释（Author\'s Note）',
    '- `/rp persona` / `/rp persona use <编号或名称>` / `/rp persona set <名字> | <简介>` — 查看或切换玩家人设',
    '',
    '**预设、世界书与扩展**',
    '- `/rp preset` — 查看预设列表及当前预设的模块开关',
    '- `/rp preset use <编号或名称>` — 切换预设',
    '- `/rp preset toggle <模块编号或名称>` — 开关模块（支持 `on` / `off` / `toggle`）',
    '- `/rp wb` / `/rp wb on|off <编号或名称>` — 查看与挂卸世界书',
    '- `/rp ext` / `/rp ext on|off <ID或编号>` — 查看与挂卸扩展（如 `dice`）',
    '',
    '**变量、密级门禁、标星、检索与导出**',
    '- `/rp vars` / `/rp vars set <键>=<值>` / `/rp vars del <键>` — 查看与修改当前分支变量',
    '- `/rp clearance` / `/rp clearance <级数>` / `/rp clearance mode ask|deny` — 查看或调整当前分支参考资料密级与门禁模式',
    '- `/rp unlock <档案ID|路径|clN>` / `/rp lock <档案ID|路径|clN|all>` — 为当前分支单条或按级解封 / 重新锁定密卷（自动随 Fork / Revert 回滚）',
    '- `/rp star [楼层] [批注]` / `/rp unstar [楼层]` — 给楼层标星或取消标星',
    '- `/rp find <关键词|楼层范围|starred>` — 检索历史楼层（例：`/rp find 1-5`、`/rp find 钥匙`、`/rp find starred`）',
    '- `/rp export [md|novel-html|novel-md|novel-txt|jsonl|bundle|preset|card]` — 导出到 `data/exports/`',
  ].join('\n');
}

function parseValueLiteral(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function resolveActivePresetForContext(
  store: TavernStore,
  campaign: CampaignMeta | null,
): PresetProfile | null {
  const cfg = store.getConfig();
  const id = campaign?.presetId || cfg.activePresetId;
  if (id) {
    const found = store.getPreset(id);
    if (found) return found;
  }
  const all = store.listPresets();
  return all[0] || store.ensureDefaultPreset();
}

export function isRpSubcommandInput(rpArgRaw: string): boolean {
  const trimmed = rpArgRaw.trim();
  if (!trimmed) return false;
  const firstTok = trimmed.split(/\s+/)[0].toLowerCase();
  return RP_SUBCOMMANDS.has(firstTok);
}

/**
 * Execute a zero-token `/rp <subcommand> [args...]` locally inside PreInvocation.
 * Returns `{ handled: true, userMarkdown }` when the first token matches a known subcommand.
 */
export function executeRpSubcommand(
  rpArgRaw: string,
  ctx: RpSubcommandContext,
): RpSubcommandResult {
  const trimmed = rpArgRaw.trim();
  if (!trimmed) return { handled: false, userMarkdown: '' };

  const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/);
  if (!match) return { handled: false, userMarkdown: '' };
  const sub = match[1].toLowerCase();
  const rest = (match[2] || '').trim();
  if (!RP_SUBCOMMANDS.has(sub)) return { handled: false, userMarkdown: '' };

  const { store, existingBound, eligibility } = ctx;
  const camp = existingBound?.campaign || null;
  const branch = existingBound?.branch || null;

  // 1. /rp help
  if (sub === 'help' || sub === '?') {
    return { handled: true, userMarkdown: formatRpHelpMarkdown() };
  }

  // 2b. /rp fork [campaignIdOrIndex] — explicit manual fork takeover for offline/no-sidecar chats
  if (sub === 'fork') {
    const convId = (ctx.conversationId || '').trim();
    if (!convId) {
      return {
        handled: true,
        userMarkdown: '⚠️ 无法获取当前对话 ID，请在有效的 Antigravity 对话中执行 `/rp fork`。',
      };
    }
    if (camp && branch) {
      return {
        handled: true,
        userMarkdown: `ℹ️ 当前对话已绑定至剧目 **${camp.name}**（${formatBranchLabel(branch.label, branch.arcNumber, camp.arcNumber > 1 || branch.arcNumber > 1)}），无需重复接管。`,
      };
    }
    const allCamps = store.listCampaigns();
    if (allCamps.length === 0) {
      return {
        handled: true,
        userMarkdown: '⚠️ 当前工作区尚无任何剧目，请先用 `/rp new <角色卡>` 开局。',
      };
    }
    let targetCamp: CampaignMeta | null = null;
    let targetBranch: CampaignBranch | null = null;
    if (rest) {
      const idx = /^\d+$/.test(rest) ? Number(rest) - 1 : -1;
      targetCamp =
        (idx >= 0 && idx < allCamps.length ? allCamps[idx] : null) ||
        allCamps.find((c) => c.id === rest) ||
        allCamps.find((c) => c.name === rest) ||
        allCamps.find((c) => c.name.toLowerCase().includes(rest.toLowerCase())) ||
        null;
    } else if (ctx.transcriptPath) {
      const header = parseTranscriptHeaderMeta(ctx.transcriptPath);
      if (header) {
        targetCamp =
          (header.campaignId ? allCamps.find((c) => c.id === header.campaignId) : null) ||
          allCamps.find((c) => c.name === header.campaignName) ||
          null;
        if (targetCamp && header.branchId) {
          targetBranch = store.getBranch(targetCamp.id, header.branchId);
        }
      }
    }
    if (!targetCamp) {
      const list = allCamps
        .slice(0, 12)
        .map((c, i) => `${i + 1}. **${c.name}**（\`${c.id}\`）`)
        .join('\n');
      return {
        handled: true,
        userMarkdown: `请指定要接管为新分支的目标剧目（例：\`/rp fork 1\`）：\n\n${list}`,
      };
    }
    const parentBranch = targetBranch || store.getActiveBranch(targetCamp.id);
    if (!parentBranch) {
      return {
        handled: true,
        userMarkdown: `⚠️ 剧目 **${targetCamp.name}** 尚无可用父分支节点。`,
      };
    }
    const { branch: forkedBranch } = registerForkBranchFromParent({
      store,
      campaign: targetCamp,
      parentBranch,
      conversationId: convId,
      transcriptPath: ctx.transcriptPath,
    });
    enqueueConversationTitleUpdate(
      store,
      convId,
      formatCampaignConversationTitle(targetCamp, forkedBranch),
    );
    return {
      handled: true,
      userMarkdown: `🌿 **已显式接管为新分支** — 剧目：**${targetCamp.name}**（${formatBranchLabel(forkedBranch.label, forkedBranch.arcNumber, targetCamp.arcNumber > 1 || forkedBranch.arcNumber > 1)}，独立保存本分支楼层、变量与状态）。`,
    };
  }

  // 2. /rp cards | list
  if (sub === 'cards' || sub === 'list') {
    const cards = store.listCards();
    if (cards.length === 0) {
      return {
        handled: true,
        userMarkdown: '当前尚无角色卡。请导入角色卡后再使用 `/rp new <编号或卡名>` 开局。',
      };
    }
    const lines = [
      `### 🎭 角色卡列表（共 ${cards.length} 张）`,
      '',
      ...cards.map((c, idx) => {
        const gCount = 1 + (c.alternateGreetings?.length || 0);
        const loreCount = c.embeddedLorebook?.length || 0;
        const metaParts = [
          `\`${c.id}\``,
          `${gCount} 个开场白`,
          loreCount > 0 ? `${loreCount} 条内置世界书` : '',
          c.tags?.length ? c.tags.slice(0, 4).join(' / ') : '',
        ].filter(Boolean);
        return `${idx + 1}. **${c.name}**（${metaParts.join(' · ')}）`;
      }),
      '',
      '发送 `/rp new <编号或卡名>` 在空白对话中开新局（加 `ooc` 先以 OOC 筹备模式启动，如 `/rp new 1 ooc`）。',
    ];
    return { handled: true, userMarkdown: lines.join('\n') };
  }

  // 3. /rp new <cardSelector> [ooc] [greetingIdx]
  if (sub === 'new') {
    if (!rest) {
      return {
        handled: true,
        userMarkdown: [
          '用法：`/rp new <编号或卡名> [ooc] [开场白序号]`',
          '',
          formatQuickCardsSnippet(store, 12),
        ].join('\n'),
      };
    }

    const convId = (ctx.conversationId || 'default').trim();
    const convHookState = store.getConversationHookState(convId);
    const canRebindPreTurn1 = Boolean(existingBound && convHookState?.sessionInjected === false);

    if (existingBound && !canRebindPreTurn1) {
      return {
        handled: true,
        userMarkdown: `⚠️ **当前对话已绑定剧目「${existingBound.campaign.name}」**（${existingBound.branch.label}）。如需开新局，请先新建一条空白对话再发送 \`/rp new ${rest}\`。`,
      };
    }
    if (!existingBound && !eligibility.eligible) {
      return {
        handled: true,
        userMarkdown:
          '⚠️ **仅支持在全新空白对话中开新局** — 当前对话已有其他聊天记录，请先新建空白对话，切到 `rp-director` 后发送 `/rp new <编号或卡名>`。',
      };
    }

    // Parse trailing flags (`ooc` / `chat`, optional greeting index `g=2` or trailing single digit when >=2 tokens)
    const tokens = rest.split(/\s+/).filter(Boolean);
    let initialMode: 'theater' | 'chat' = 'theater';
    let greetingIndex = 0;
    const selectorTokens: string[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i > 0 && /^(?:ooc|chat|筹备|--ooc)$/i.test(tok)) {
        initialMode = 'chat';
        continue;
      }
      const gMatch = tok.match(/^(?:g=|greeting=|#)(\d+)$/i);
      if (i > 0 && gMatch) {
        greetingIndex = Math.max(0, Number(gMatch[1]));
        continue;
      }
      if (i > 0 && i === tokens.length - 1 && /^\d+$/.test(tok) && selectorTokens.length > 0) {
        greetingIndex = Math.max(0, Number(tok));
        continue;
      }
      selectorTokens.push(tok);
    }

    const cards = store.listCards();
    const card = resolveItemBySelector(cards, selectorTokens.join(' '));
    if (!card) {
      return {
        handled: true,
        userMarkdown: `⚠️ 未找到匹配「${selectorTokens.join(' ')}」的角色卡。\n\n${formatQuickCardsSnippet(store, 10)}`,
      };
    }

    const maxGreetingIdx = card.alternateGreetings?.length || 0;
    const safeGreetingIdx = Math.min(greetingIndex, maxGreetingIdx);
    const cfg = store.getConfig();
    const prevCamp = cfg.activeCampaignId ? store.getCampaign(cfg.activeCampaignId) : null;
    const sameCardCount = store.listCampaigns().filter((c) => c.cardId === card.id).length;
    const campName = sameCardCount > 0 ? `${card.name} #${sameCardCount + 1}` : card.name;

    let created = store.createCampaign({
      name: campName,
      cardId: card.id,
      presetId: prevCamp?.presetId || cfg.activePresetId || undefined,
      userName: prevCamp?.userName || 'User',
      userPersona: prevCamp?.userPersona || '',
      activeWorldbookIds: [],
    });
    created = store.saveCampaign({
      ...created,
      mode: initialMode,
      greetingIndex: safeGreetingIdx,
      ...(prevCamp
        ? { keepTailTurns: prevCamp.keepTailTurns, warnTokenK: prevCamp.warnTokenK }
        : {}),
      ...(prevCamp?.personaId ? { personaId: prevCamp.personaId } : {}),
    });

    const boundRes = preBindConversationToCampaign({
      store,
      conversationId: convId,
      transcriptPath: ctx.transcriptPath,
      campaignId: created.id,
      cleanupEphemeralPrev: true,
    });
    if (!boundRes.ok) {
      store.deleteCampaign(created.id);
      return {
        handled: true,
        userMarkdown: `⚠️ 绑定新剧目失败（原因：${boundRes.reason}）。请新建空白对话后重试。`,
      };
    }

    const activePreset = resolveActivePresetForContext(store, created);
    const extNames = (created.activeExtensionIds || [])
      .map((id) => listAvailableExtensions(store).find((e) => e.id === id)?.name || id)
      .filter(Boolean);
    const greetingText = formatGreetingPreview(card, safeGreetingIdx, created.userName);
    const altTotal = card.alternateGreetings?.length || 0;
    const modeLabel = initialMode === 'chat' ? '💬 OOC 筹备模式' : '🎭 剧场模式';

    const lines = [
      `✦ **已新开并绑定剧目「${created.name}」**（${modeLabel}）`,
      `- **角色卡**：${card.name}${altTotal > 0 ? `（开场白 #${safeGreetingIdx}，共 ${altTotal + 1} 个，发 \`/rp greeting\` 可切换）` : ''}`,
      `- **预设**：${activePreset ? activePreset.name : '未设置'}${extNames.length > 0 ? ` · **扩展**：${extNames.join('、')}` : ''}`,
      `- **玩家**：${created.userName}${created.userPersona ? '（已带人设）' : ''}`,
      '',
      initialMode === 'chat'
        ? '> 当前为 **OOC 筹备模式**，可直接讨论设定，发 `/ooc off` 开始正文。开演前还可随时用 `/rp preset`、`/rp wb`、`/rp ext`、`/rp persona` 调整配置。'
        : '> 直接发送你的第一句行动即可开演（首轮自动注入完整人设、预设与世界书）；开演前也可随时用 `/rp preset`、`/rp wb`、`/rp ext`、`/rp greeting` 调整配置。',
    ];
    if (greetingText) {
      lines.push('', '---', '', `### #0 开场白`, '', greetingText);
    }
    return { handled: true, userMarkdown: lines.join('\n') };
  }

  // 3.5. /rp title | rename <新标题>
  if (sub === 'title' || sub === 'rename') {
    const nextTitle = rest.trim();
    if (!nextTitle) {
      const curTitle = camp ? formatCampaignConversationTitle(camp, branch) : '（未绑定剧目）';
      return {
        handled: true,
        userMarkdown: `当前标题：**${curTitle}**\n\n用法：\`/rp title <新标题>\`（绑定剧目时同步更新剧目/分支名与左侧对话标题）`,
      };
    }

    if (camp && branch) {
      if (branch.kind === 'fork') {
        const updatedBranch = store.saveBranch(camp.id, { ...branch, label: nextTitle });
        const appliedTitle = formatCampaignConversationTitle(camp, updatedBranch);
        const targetConvId = updatedBranch.conversationId || ctx.conversationId;
        if (targetConvId) {
          enqueueConversationTitleUpdate(store, targetConvId, appliedTitle);
        }
        return {
          handled: true,
          userMarkdown: `✦ 已重命名分支并同步对话标题：**${appliedTitle}**`,
        };
      }
      const updatedCamp = store.saveCampaign({ ...camp, name: nextTitle });
      const seenConvs = new Set<string>();
      for (const br of store.listBranches(camp.id)) {
        if (br.conversationId) {
          seenConvs.add(br.conversationId);
          enqueueConversationTitleUpdate(
            store,
            br.conversationId,
            formatCampaignConversationTitle(updatedCamp, br),
          );
        }
      }
      if (ctx.conversationId && !seenConvs.has(ctx.conversationId)) {
        enqueueConversationTitleUpdate(store, ctx.conversationId, nextTitle);
      }
      return {
        handled: true,
        userMarkdown: `✦ 已重命名剧目并同步对话标题：**${nextTitle}**`,
      };
    }

    if (!ctx.conversationId) {
      return {
        handled: true,
        userMarkdown: '⚠️ 未检测到当前对话 ID，无法修改对话标题。',
      };
    }
    enqueueConversationTitleUpdate(store, ctx.conversationId, nextTitle);
    return {
      handled: true,
      userMarkdown: `✦ 已请求更新当前对话标题：**${nextTitle}**`,
    };
  }

  // 4. /rp preset | presets
  if (sub === 'preset' || sub === 'presets') {
    const presets = store.listPresets();
    if (presets.length === 0) store.ensureDefaultPreset();
    const allPresets = store.listPresets();
    const activePreset = resolveActivePresetForContext(store, camp);

    if (!rest) {
      const lines = [
        `### 🧩 预设与模块（当前：${activePreset ? `**${activePreset.name}**` : '无'}）`,
        '',
        '**可用预设**',
        ...allPresets.map((p, idx) => {
          const isCur = activePreset?.id === p.id;
          const onCount = p.modules.filter((m) => m.enabled).length;
          return `${idx + 1}. ${isCur ? '✅ ' : ''}**${p.name}**（\`${p.id}\` · ${onCount}/${p.modules.length} 模块启用）`;
        }),
      ];
      if (activePreset && activePreset.modules.length > 0) {
        lines.push('', `**「${activePreset.name}」模块列表**`);
        activePreset.modules.forEach((m, idx) => {
          const rg = m.radioGroup ? ` · 互斥组:${m.radioGroup}` : '';
          lines.push(`${idx + 1}. [${m.enabled ? '✅' : ' '}] **${m.name}**（${m.category}${rg}）`);
        });
      }
      lines.push(
        '',
        '用法：`/rp preset use <编号或名称>` 切预设 · `/rp preset toggle <模块编号或名称>`（或 `on`/`off`）开关模块',
      );
      return { handled: true, userMarkdown: lines.join('\n') };
    }

    const pMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const op = (pMatch?.[1] || '').toLowerCase();
    const arg = (pMatch?.[2] || '').trim();

    if (op === 'use' || op === 'switch' || op === 'set') {
      const target = resolveItemBySelector(allPresets, arg);
      if (!target) {
        return { handled: true, userMarkdown: `⚠️ 未找到预设「${arg}」。发送 \`/rp preset\` 查看列表。` };
      }
      store.saveConfig({ activePresetId: target.id });
      if (camp) {
        store.saveCampaign({ ...camp, presetId: target.id });
      }
      return {
        handled: true,
        userMarkdown: `✅ 已切换预设为 **${target.name}**（\`${target.id}\`，${target.modules.filter((m) => m.enabled).length}/${target.modules.length} 个模块启用）${camp ? `，已应用到当前剧目「${camp.name}」` : ''}。`,
      };
    }

    if (op === 'toggle' || op === 'on' || op === 'off') {
      if (!activePreset) {
        return { handled: true, userMarkdown: '⚠️ 当前没有可用预设。' };
      }
      const mod = resolveItemBySelector(activePreset.modules, arg);
      if (!mod) {
        return {
          handled: true,
          userMarkdown: `⚠️ 在预设「${activePreset.name}」中未找到模块「${arg}」。发送 \`/rp preset\` 查看模块编号。`,
        };
      }
      const nextEnabled = op === 'on' ? true : op === 'off' ? false : !mod.enabled;
      const radioGroup = mod.radioGroup;
      const disabledSiblings: string[] = [];
      const nextModules = activePreset.modules.map((m) => {
        if (m.id === mod.id) return { ...m, enabled: nextEnabled };
        if (nextEnabled && radioGroup && m.radioGroup === radioGroup && m.enabled) {
          disabledSiblings.push(m.name);
          return { ...m, enabled: false };
        }
        return m;
      });
      store.savePreset({ ...activePreset, modules: nextModules });
      const siblingNote =
        disabledSiblings.length > 0 ? `（互斥组「${radioGroup}」已自动关闭：${disabledSiblings.join('、')}）` : '';
      return {
        handled: true,
        userMarkdown: `✅ 已${nextEnabled ? '开启' : '关闭'}模块 **${mod.name}**${siblingNote}。`,
      };
    }

    // Shorthand: `/rp preset <selector>` switches preset directly
    const directTarget = resolveItemBySelector(allPresets, rest);
    if (directTarget) {
      store.saveConfig({ activePresetId: directTarget.id });
      if (camp) store.saveCampaign({ ...camp, presetId: directTarget.id });
      return {
        handled: true,
        userMarkdown: `✅ 已切换预设为 **${directTarget.name}**（\`${directTarget.id}\`）。`,
      };
    }
    return {
      handled: true,
      userMarkdown: `⚠️ 无法识别 \`/rp preset ${rest}\`。用法：\`/rp preset\`、\`/rp preset use <编号/名称>\`、\`/rp preset toggle <模块编号/名称>\`。`,
    };
  }

  // 5. /rp persona | personas
  if (sub === 'persona' || sub === 'personas') {
    const personas = store.listPersonas();
    if (!rest) {
      const lines = [
        '### 👤 玩家人设',
        camp
          ? `- **当前剧目**：${camp.userName}${camp.userPersona ? ` — ${camp.userPersona.slice(0, 140)}${camp.userPersona.length > 140 ? '…' : ''}` : '（未填写简介）'}`
          : '- 当前对话未绑定剧目',
        '',
        '**人设库**',
        ...(personas.length > 0
          ? personas.map((p, idx) => {
              const cur = camp?.personaId === p.id ? '✅ ' : '';
              const desc = p.description ? ` — ${p.description.slice(0, 60)}${p.description.length > 60 ? '…' : ''}` : '';
              return `${idx + 1}. ${cur}**${p.name}**${desc}`;
            })
          : ['_暂无已保存人设_']),
        '',
        '用法：`/rp persona use <编号或名称>` · `/rp persona set <名字> | <简介>`',
      ];
      return { handled: true, userMarkdown: lines.join('\n') };
    }
    if (!camp) {
      return { handled: true, userMarkdown: '⚠️ 当前对话尚未绑定剧目，请先用 `/rp new <卡名>` 开局。' };
    }
    const pMatch = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const op = (pMatch?.[1] || '').toLowerCase();
    const arg = (pMatch?.[2] || '').trim();
    if (op === 'use' || op === 'apply') {
      const target = resolveItemBySelector(personas, arg);
      if (!target) {
        return { handled: true, userMarkdown: `⚠️ 未找到玩家人设「${arg}」。发送 \`/rp persona\` 查看列表。` };
      }
      store.saveCampaign({
        ...camp,
        personaId: target.id,
        userName: target.name,
        userPersona: target.description,
      });
      return { handled: true, userMarkdown: `✅ 已切换玩家人设为 **${target.name}**。` };
    }
    if (op === 'set') {
      const [rawName, ...restParts] = arg.split(/[|｜]/);
      const nextName = (rawName || '').trim();
      const nextDesc = restParts.join('|').trim();
      if (!nextName) {
        return { handled: true, userMarkdown: '用法：`/rp persona set <名字> | <简介>`' };
      }
      store.saveCampaign({
        ...camp,
        personaId: undefined,
        userName: nextName,
        ...(restParts.length > 0 ? { userPersona: nextDesc } : {}),
      });
      return {
        handled: true,
        userMarkdown: `✅ 已更新本局玩家为 **${nextName}**${restParts.length > 0 ? `（简介已更新，${nextDesc.length} 字）` : ''}。`,
      };
    }
    const direct = resolveItemBySelector(personas, rest);
    if (direct) {
      store.saveCampaign({
        ...camp,
        personaId: direct.id,
        userName: direct.name,
        userPersona: direct.description,
      });
      return { handled: true, userMarkdown: `✅ 已切换玩家人设为 **${direct.name}**。` };
    }
    return {
      handled: true,
      userMarkdown: '用法：`/rp persona` · `/rp persona use <编号或名称>` · `/rp persona set <名字> | <简介>`',
    };
  }

  // ---- Commands below require an active bound campaign ----
  if (!camp || !branch) {
    return {
      handled: true,
      userMarkdown: `⚠️ 当前对话尚未绑定剧目，无法执行 \`/rp ${sub}\`。请先在空白对话发送 \`/rp\` 或 \`/rp new <编号或卡名>\` 开局。`,
    };
  }

  // 6. /rp status
  if (sub === 'status') {
    const card = camp.cardId ? store.getCard(camp.cardId) : null;
    const preset = resolveActivePresetForContext(store, camp);
    const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
    const allTurns = ancestry.allAncestryTurns;
    const tel = readTranscriptTelemetry(
      ctx.transcriptPath || branch.transcriptPath,
      ctx.conversationId || branch.conversationId,
    );
    const archive = store.getArchive(camp.id, branch.id);
    const tail = store.getHandoffTail(camp.id, branch.id);
    const staticChars =
      (card?.description.length || 0) +
      (card?.personality.length || 0) +
      (card?.scenario.length || 0) +
      archive.length +
      4000;
    const estTokens =
      tel && tel.realContextTokens > 0
        ? tel.realContextTokens
        : estimateArcContextTokens(staticChars, ancestry.currentArcTurns, tail);
    const estK = estTokens >= 100000 ? `${Math.round(estTokens / 1000)}k` : `${(estTokens / 1000).toFixed(1)}k`;
    const cacheStr = tel?.cacheHitRatePct != null ? ` · 缓存 ${tel.cacheHitRatePct}%` : '';

    const wbs = camp.activeWorldbookIds
      .map((id) => store.getWorldbook(id)?.name || id)
      .filter(Boolean);
    const exts = (camp.activeExtensionIds || [])
      .map((id) => listAvailableExtensions(store).find((e) => e.id === id)?.name || id)
      .filter(Boolean);
    const vars = store.getCampaignVars(camp.id, branch.id);
    const varKeys = Object.keys(vars);
    const branchLabel = formatBranchLabel(
      branch.label,
      branch.arcNumber,
      camp.arcNumber > 1 || branch.arcNumber > 1,
    );

    const lines = [
      `### 📊 剧目状态：**${camp.name}**`,
      `- **分支 / 模式**：${branchLabel} · ${camp.mode === 'chat' ? '💬 持久 OOC' : '🎭 剧场模式'}`,
      `- **角色卡 / 玩家**：${card?.name || camp.cardId || '无'} · 玩家 **${camp.userName}**`,
      `- **楼层 / 上下文**：共 ${allTurns.length} 楼（本段 ${ancestry.currentArcTurns.length} 楼）· ${estK} / ${camp.warnTokenK || 300}k${cacheStr}`,
      `- **预设**：${preset ? `${preset.name}（${preset.modules.filter((m) => m.enabled).length}/${preset.modules.length} 模块启用）` : '未设置'}`,
      `- **世界书**：${wbs.length > 0 ? wbs.join('、') : '未挂载'}`,
      `- **扩展**：${exts.length > 0 ? exts.join('、') : '未挂载'}`,
      `- **导演注释**：${camp.authorsNote?.trim() ? camp.authorsNote.trim().slice(0, 120) : '未设置'}`,
      `- **分支变量**：${varKeys.length > 0 ? varKeys.map((k) => `\`${k}=${JSON.stringify(vars[k])}\``).slice(0, 8).join(' · ') : '空'}`,
    ];
    return { handled: true, userMarkdown: lines.join('\n') };
  }

  // 7. /rp greeting [idx]
  if (sub === 'greeting' || sub === 'g') {
    const card = camp.cardId ? store.getCard(camp.cardId) : null;
    if (!card) {
      return { handled: true, userMarkdown: '⚠️ 当前剧目未绑定有效角色卡。' };
    }
    const total = 1 + (card.alternateGreetings?.length || 0);
    if (!rest) {
      const lines = [`### 📖 开场白列表（当前：#${camp.greetingIndex}，共 ${total} 个）`, ''];
      for (let i = 0; i < total; i++) {
        const preview = formatGreetingPreview(card, i, camp.userName).replace(/\s+/g, ' ').slice(0, 72);
        lines.push(`- ${camp.greetingIndex === i ? '✅ ' : ''}**#${i}**${i === 0 ? '（主开场白）' : `（备选 ${i}）`}：${preview}${preview.length >= 72 ? '…' : ''}`);
      }
      lines.push('', '发送 `/rp greeting <序号>` 切换并预览开场白。');
      return { handled: true, userMarkdown: lines.join('\n') };
    }
    const idx = Number(rest.replace(/^#/, ''));
    if (!Number.isInteger(idx) || idx < 0 || idx >= total) {
      return {
        handled: true,
        userMarkdown: `⚠️ 无效开场白序号「${rest}」，有效范围：\`0\` ~ \`${total - 1}\`。`,
      };
    }
    store.saveCampaign({ ...camp, greetingIndex: idx });
    const text = formatGreetingPreview(card, idx, camp.userName);
    return {
      handled: true,
      userMarkdown: [`✅ 已切换开场白为 **#${idx}**`, '', '---', '', text || '_（该开场白为空）_'].join('\n'),
    };
  }

  // 8. /rp wb | worldbook | worldbooks
  if (sub === 'wb' || sub === 'worldbook' || sub === 'worldbooks') {
    const allWbs = store.listWorldbooks();
    if (!rest) {
      if (allWbs.length === 0) {
        return { handled: true, userMarkdown: '当前尚无世界书。请先导入或创建世界书。' };
      }
      const lines = [
        `### 📚 世界书列表（已挂载 ${camp.activeWorldbookIds.length}/${allWbs.length}）`,
        '',
        ...allWbs.map((w, idx) => {
          const on = camp.activeWorldbookIds.includes(w.id);
          return `${idx + 1}. [${on ? '✅' : ' '}] **${w.name}**（\`${w.id}\` · ${w.entries.length} 条）`;
        }),
        '',
        '用法：`/rp wb on <编号或名称>` · `/rp wb off <编号或名称>` · `/rp wb toggle <编号或名称>`',
      ];
      return { handled: true, userMarkdown: lines.join('\n') };
    }
    const m = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const op = (m?.[1] || '').toLowerCase();
    const arg = (m?.[2] || '').trim();
    let mode: 'on' | 'off' | 'toggle' = 'toggle';
    let selector = rest;
    if (op === 'on' || op === 'add' || op === 'attach') {
      mode = 'on';
      selector = arg;
    } else if (op === 'off' || op === 'rm' || op === 'remove' || op === 'detach') {
      mode = 'off';
      selector = arg;
    } else if (op === 'toggle') {
      mode = 'toggle';
      selector = arg;
    }
    const target = resolveItemBySelector(allWbs, selector);
    if (!target) {
      return { handled: true, userMarkdown: `⚠️ 未找到世界书「${selector}」。发送 \`/rp wb\` 查看列表。` };
    }
    const wasOn = camp.activeWorldbookIds.includes(target.id);
    const nextOn = mode === 'on' ? true : mode === 'off' ? false : !wasOn;
    const nextIds = nextOn
      ? Array.from(new Set([...camp.activeWorldbookIds, target.id]))
      : camp.activeWorldbookIds.filter((id) => id !== target.id);
    store.saveCampaign({ ...camp, activeWorldbookIds: nextIds });
    return {
      handled: true,
      userMarkdown: `✅ 已${nextOn ? '挂载' : '卸载'}世界书 **${target.name}**（${target.entries.length} 条词条）。`,
    };
  }

  // 9. /rp ext | extensions
  if (sub === 'ext' || sub === 'extensions') {
    const allExts = listAvailableExtensions(store);
    const activeIds = Array.isArray(camp.activeExtensionIds) ? camp.activeExtensionIds : [];
    if (!rest) {
      const lines = [
        `### 🔌 扩展列表（已挂载 ${activeIds.length}/${allExts.length}）`,
        '',
        ...allExts.map((e, idx) => {
          const on = activeIds.includes(e.id);
          const cmds = (e.slashCommands || []).map((c) => `/${c.name}`).join(' ');
          return `${idx + 1}. [${on ? '✅' : ' '}] ${e.icon || '🧩'} **${e.name}**（\`${e.id}\`${cmds ? ` · ${cmds}` : ''}）`;
        }),
        '',
        '用法：`/rp ext on dice` · `/rp ext off dice` · `/rp ext toggle <ID或编号>`',
      ];
      return { handled: true, userMarkdown: lines.join('\n') };
    }
    const m = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const op = (m?.[1] || '').toLowerCase();
    const arg = (m?.[2] || '').trim();
    let mode: 'on' | 'off' | 'toggle' = 'toggle';
    let selector = rest;
    if (op === 'on' || op === 'add' || op === 'enable') {
      mode = 'on';
      selector = arg;
    } else if (op === 'off' || op === 'rm' || op === 'disable') {
      mode = 'off';
      selector = arg;
    } else if (op === 'toggle') {
      mode = 'toggle';
      selector = arg;
    }
    const target = resolveItemBySelector(allExts, selector);
    if (!target) {
      return { handled: true, userMarkdown: `⚠️ 未找到扩展「${selector}」。发送 \`/rp ext\` 查看列表。` };
    }
    const wasOn = activeIds.includes(target.id);
    const nextOn = mode === 'on' ? true : mode === 'off' ? false : !wasOn;
    const nextIds = nextOn
      ? Array.from(new Set([...activeIds, target.id]))
      : activeIds.filter((id) => id !== target.id);
    store.saveCampaign({ ...camp, activeExtensionIds: nextIds });
    return {
      handled: true,
      userMarkdown: `✅ 已${nextOn ? '挂载' : '卸载'}扩展 **${target.name}**（\`${target.id}\`）。`,
    };
  }

  // 10. /rp note
  if (sub === 'note') {
    if (!rest) {
      return {
        handled: true,
        userMarkdown: camp.authorsNote?.trim()
          ? `### 📝 当前导演注释（Author's Note）\n\n${camp.authorsNote.trim()}\n\n发 \`/rp note <新内容>\` 覆盖，或 \`/rp note clear\` 清空。`
          : '当前未设置导演注释。发送 `/rp note <内容>` 添加（每轮附加给导演，用于临时调整气氛或禁忌）。',
      };
    }
    if (/^(clear|off|none|清空|删除)$/i.test(rest)) {
      store.saveCampaign({ ...camp, authorsNote: '' });
      return { handled: true, userMarkdown: '✅ 已清空本局导演注释。' };
    }
    store.saveCampaign({ ...camp, authorsNote: rest });
    return { handled: true, userMarkdown: `✅ 已保存导演注释：\n> ${rest}` };
  }

  // 11. /rp vars | var
  if (sub === 'vars' || sub === 'var') {
    const curVars = store.getCampaignVars(camp.id, branch.id);
    if (!rest) {
      const keys = Object.keys(curVars);
      if (keys.length === 0) {
        return {
          handled: true,
          userMarkdown: '当前分支变量为空。用法：`/rp vars set HP=80` · `/rp vars del HP`',
        };
      }
      return {
        handled: true,
        userMarkdown: [
          `### 🧮 当前分支变量（${branch.label}）`,
          '```json',
          JSON.stringify(curVars, null, 2),
          '```',
          '用法：`/rp vars set <键>=<值>` · `/rp vars del <键>`',
        ].join('\n'),
      };
    }

    const syncVarsToHead = (nextVars: Record<string, unknown>) => {
      store.saveCampaignVars(camp.id, nextVars, branch.id);
      const anc = getBranchAncestryTurns({ store, campaign: camp, branch });
      const head = anc.currentArcTurns[anc.currentArcTurns.length - 1];
      if (head) {
        store.updateTurnContent(camp.id, head.id, { varsSnapshot: { ...nextVars } });
        store.saveBranch(camp.id, {
          ...branch,
          lastSyncedHeadTurnId: head.id,
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
      } else {
        store.saveBranch(camp.id, {
          ...branch,
          initialVars: { ...nextVars },
          lastSyncedHeadTurnId: '__root__',
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
      }
    };

    const m = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    const op = (m?.[1] || '').toLowerCase();
    const arg = (m?.[2] || '').trim();
    if (op === 'del' || op === 'rm' || op === 'delete') {
      if (!arg || !(arg in curVars)) {
        return { handled: true, userMarkdown: `⚠️ 变量 \`${arg}\` 不存在。` };
      }
      const nextVars = { ...curVars };
      delete nextVars[arg];
      syncVarsToHead(nextVars);
      return { handled: true, userMarkdown: `✅ 已删除变量 \`${arg}\`。` };
    }

    const kvExpr = op === 'set' ? arg : rest;
    const eqIdx = kvExpr.indexOf('=');
    if (eqIdx <= 0) {
      return {
        handled: true,
        userMarkdown: '用法：`/rp vars set <键>=<值>`（例：`/rp vars set 好感=75`）或 `/rp vars del <键>`',
      };
    }
    const key = kvExpr.slice(0, eqIdx).trim();
    const rawVal = kvExpr.slice(eqIdx + 1).trim();
    const parsedVal = parseValueLiteral(rawVal);
    const nextVars = { ...curVars, [key]: parsedVal };
    syncVarsToHead(nextVars);
    return {
      handled: true,
      userMarkdown: `✅ 已更新变量 \`${key}\` = \`${JSON.stringify(parsedVal)}\`。`,
    };
  }

  // 12. /rp star [floor] [note] & /rp unstar [floor]
  if (sub === 'star' || sub === 'unstar') {
    const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
    const allTurns = ancestry.allAncestryTurns;
    if (allTurns.length === 0) {
      return { handled: true, userMarkdown: '⚠️ 当前分支还没有已归档的楼层。' };
    }
    let targetTurn = allTurns[allTurns.length - 1];
    let starNote = '';
    if (rest) {
      const m = rest.match(/^#?(\d+)(?:\s+([\s\S]*))?$/);
      if (m) {
        const floorNum = Number(m[1]);
        const found = allTurns.find((t) => t.floor === floorNum);
        if (!found) {
          return { handled: true, userMarkdown: `⚠️ 当前分支未找到第 #${floorNum} 楼。` };
        }
        targetTurn = found;
        starNote = (m[2] || '').trim();
      } else {
        starNote = rest;
      }
    }
    if (sub === 'unstar') {
      store.updateTurnMeta(camp.id, targetTurn.floor, { starred: false }, targetTurn.id);
      return { handled: true, userMarkdown: `✅ 已取消第 **#${targetTurn.floor}** 楼的标星。` };
    }
    store.updateTurnMeta(
      camp.id,
      targetTurn.floor,
      { starred: true, ...(starNote ? { starNote } : {}) },
      targetTurn.id,
    );
    return {
      handled: true,
      userMarkdown: `★ 已标星第 **#${targetTurn.floor}** 楼${starNote ? `（批注：${starNote}）` : ''}。`,
    };
  }

  // 13. /rp find | search <query | floor range | starred>
  if (sub === 'find' || sub === 'search') {
    if (!rest) {
      return {
        handled: true,
        userMarkdown:
          '用法：`/rp find <关键词>`、`/rp find 1-5`（楼层范围）或 `/rp find starred`（列出全部标星楼层）。',
      };
    }
    const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
    const pool = ancestry.allAncestryTurns;
    if (/^(starred|star|标星|收藏)$/i.test(rest)) {
      const starred = pool.filter((t) => t.starred);
      if (starred.length === 0) {
        return { handled: true, userMarkdown: '当前分支暂无标星楼层。' };
      }
      const lines = [
        `### ★ 标星楼层（共 ${starred.length} 楼）`,
        '',
        ...starred.map((t) => {
          const snippet = (t.game || '').replace(/\s+/g, ' ').slice(0, 90);
          return `- **#${t.floor}**${t.starNote ? `（${t.starNote}）` : ''}：${snippet}${snippet.length >= 90 ? '…' : ''}`;
        }),
      ];
      return { handled: true, userMarkdown: lines.join('\n') };
    }

    const coords = parseFloorCoordString(rest);
    const res =
      coords.length > 0
        ? recallFloorsHybrid(pool, { floors: coords, limit: 8, summaryOnly: true, maxChars: 2400 })
        : recallFloorsHybrid(pool, {
            query: rest,
            contextWindow: 0,
            limit: 8,
            summaryOnly: true,
            maxChars: 2400,
          });
    return {
      handled: true,
      userMarkdown:
        res.hits.length > 0
          ? `### 🔍 历史检索：\`${rest}\`（命中 ${res.hits.length} 条）\n\n${res.formattedText}`
          : `未在当前分支检索到与「${rest}」匹配的楼层。`,
    };
  }

  // 14. /rp export [format]
  if (sub === 'export') {
    const fmt = (rest || 'md').toLowerCase();
    const card = camp.cardId ? store.getCard(camp.cardId) : null;
    const ancestry = getBranchAncestryTurns({ store, campaign: camp, branch });
    const turns = ancestry.allAncestryTurns;
    const safeName = (camp.name || 'campaign').replace(/[\\/:*?"<>|]/g, '_').trim() || 'campaign';

    let filename = '';
    let content = '';
    if (fmt === 'md' || fmt === 'markdown') {
      const res = exportCampaignToMarkdown({
        campaign: camp,
        card,
        turns,
        archive: store.getArchive(camp.id, branch.id),
        branchLabel: branch.label,
      });
      filename = res.filename;
      content = res.markdown;
    } else if (fmt === 'novel-html' || fmt === 'html') {
      const res = exportCampaignToNovel({ campaign: camp, card, turns, format: 'html' });
      filename = res.filename;
      content = res.content;
    } else if (fmt === 'novel-md') {
      const res = exportCampaignToNovel({ campaign: camp, card, turns, format: 'md' });
      filename = res.filename;
      content = res.content;
    } else if (fmt === 'novel-txt' || fmt === 'txt') {
      const res = exportCampaignToNovel({ campaign: camp, card, turns, format: 'txt' });
      filename = res.filename;
      content = res.content;
    } else if (fmt === 'jsonl' || fmt === 'st-chat') {
      filename = `${safeName}.jsonl`;
      content = exportCampaignToStChatJsonl({ campaign: camp, card, turns });
    } else if (fmt === 'bundle') {
      filename = `${safeName}.agytavern-bundle.json`;
      content = JSON.stringify(exportCampaignBundle(store, camp.id), null, 2) + '\n';
    } else if (fmt === 'preset') {
      const preset = resolveActivePresetForContext(store, camp);
      if (!preset) return { handled: true, userMarkdown: '⚠️ 当前没有可导出的预设。' };
      filename = `${preset.id}.agytavern-preset.json`;
      content = JSON.stringify(exportPresetToNativeJson(preset, { store }), null, 2) + '\n';
    } else if (fmt === 'card') {
      if (!card) return { handled: true, userMarkdown: '⚠️ 当前剧目未绑定角色卡。' };
      filename = `${card.id}.card.json`;
      content = JSON.stringify(toStV2CardPayload(card), null, 2) + '\n';
    } else {
      return {
        handled: true,
        userMarkdown:
          '支持格式：`md`、`novel-html`、`novel-md`、`novel-txt`、`jsonl`、`bundle`、`preset`、`card`。例：`/rp export novel-html`。',
      };
    }

    const written = writeExportLocal(store.dataDir, filename, content);
    return {
      handled: true,
      userMarkdown: `✅ 已导出 **${filename}**（${(written.bytes / 1024).toFixed(1)} KB）至：\n\`${written.savedPath}\`\n\n> 提示：在网页端点任意对话后卡片上的 **⚙ → 检索与导出**，可直接触发浏览器下载到本地。`,
    };
  }

  // 15. /rp clearance | cl | gate | unlock | lock (branch-scoped reference secrecy gate)
  if (
    sub === 'clearance' ||
    sub === 'cl' ||
    sub === 'gate' ||
    sub === 'unlock' ||
    sub === 'lock'
  ) {
    const curVars = store.getCampaignVars(camp.id, branch.id);
    const curClearance = readBranchClearanceFromVars(curVars);
    const refsDir = path.join(store.dataDir, 'references');

    const saveClearanceToBranch = (nextClearance: BranchClearanceState) => {
      const nextVars = {
        ...curVars,
        [BRANCH_CLEARANCE_VAR_KEY]: nextClearance,
      };
      store.saveCampaignVars(camp.id, nextVars, branch.id);
      const anc = getBranchAncestryTurns({ store, campaign: camp, branch });
      const head = anc.currentArcTurns[anc.currentArcTurns.length - 1];
      if (head) {
        store.updateTurnContent(camp.id, head.id, { varsSnapshot: { ...nextVars } });
        store.saveBranch(camp.id, {
          ...branch,
          lastSyncedHeadTurnId: head.id,
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
      } else {
        store.saveBranch(camp.id, {
          ...branch,
          initialVars: { ...nextVars },
          lastSyncedHeadTurnId: '__root__',
          lastVarsWriteUserTurns: undefined,
          lastVarsWriteAt: undefined,
        });
      }
    };

    if (sub === 'unlock') {
      const tokens = rest.split(/[\s,，]+/).filter(Boolean);
      if (tokens.length === 0) {
        return {
          handled: true,
          userMarkdown:
            '用法：`/rp unlock <档案ID|路径|clN>`（例：`/rp unlock C5-13`、`/rp unlock cl3`、`/rp unlock tts-classified/cl4/C4-01.md`）',
        };
      }
      const { next, addedLabels } = applyUnlockTokensToClearance(curClearance, tokens);
      saveClearanceToBranch(next);
      return {
        handled: true,
        userMarkdown: `🔓 已为当前分支（${branch.label}）解封：**${addedLabels.join('、')}**\n\n- 当前密级：**CL-${next.level}** · 单独解封：${next.unlocked.length > 0 ? next.unlocked.map((u) => `\`${u}\``).join('、') : '无'}`,
        systemMessage: `[本地密级解封已完成：当前分支密级 CL-${next.level}，已解封 ${addedLabels.join('、')}；请忽略上一条 /rp unlock 命令]`,
      };
    }

    if (sub === 'lock') {
      const tokens = rest.split(/[\s,，]+/).filter(Boolean);
      if (tokens.length === 0) {
        return {
          handled: true,
          userMarkdown:
            '用法：`/rp lock <档案ID|路径|clN|all>`（例：`/rp lock C5-13`、`/rp lock cl4`、`/rp lock all`）',
        };
      }
      const { next, removedLabels } = applyLockTokensToClearance(curClearance, tokens);
      saveClearanceToBranch(next);
      return {
        handled: true,
        userMarkdown:
          removedLabels.length > 0
            ? `🔒 已为当前分支（${branch.label}）重新锁定：**${removedLabels.join('、')}**\n\n- 当前密级：**CL-${next.level}** · 单独解封：${next.unlocked.length > 0 ? next.unlocked.map((u) => `\`${u}\``).join('、') : '无'}`
            : `ℹ️ 当前分支未找到已解封项：${tokens.map((t) => `\`${t}\``).join('、')}。`,
        systemMessage: `[本地密级锁定已完成：当前分支密级 CL-${next.level}；请忽略上一条 /rp lock 命令]`,
      };
    }

    // /rp clearance [level | mode ask|deny | reset]
    if (!rest) {
      const vaults = discoverReferenceGateVaults(refsDir, curClearance);
      const modeText =
        curClearance.mode === 'deny'
          ? '🔒 `deny`（严格硬锁：拦截直读，必须 `/rp unlock` 或 `/rp clearance` 授权）'
          : curClearance.mode === 'ask'
            ? '🛡️ `ask`（弹窗审批：触发宿主 `force_ask` 确认框，允许后自动记入本分支解封）'
            : '跟随各目录 `.gate.json` 默认配置（缺省为 `ask` 弹窗审批）';
      const lines: string[] = [
        `### 🔒 当前分支密级门禁（${branch.label}）`,
        `- **当前密级**：\`CL-${curClearance.level}\``,
        `- **拦截模式**：${modeText}`,
        `- **单条已解封**：${curClearance.unlocked.length > 0 ? curClearance.unlocked.map((u) => `\`${u}\``).join('、') : '无'}`,
      ];
      if (vaults.length > 0) {
        lines.push('', '**已检测到的 `.gate.json` 密级书库**：');
        for (const v of vaults) {
          const warn = v.malformed ? ' ⚠️配置解析失败（已默认全锁）' : '';
          lines.push(
            `- \`${v.relDir}/\` **${v.name}**（默认模式 \`${v.mode}\` · 最高 \`CL-${v.maxClearance}\` · ${v.fileCount - v.lockedCount}/${v.fileCount} 份已解封）${warn}`,
          );
        }
      } else {
        lines.push(
          '',
          '> 提示：在 `data/references/<子目录>/` 放入 `.gate.json` 即可启用分级硬门禁与单条解封。',
        );
      }
      lines.push(
        '',
        '常用命令：`/rp clearance 3` · `/rp clearance mode deny|ask|auto` · `/rp unlock C5-13` · `/rp lock all`',
      );
      return { handled: true, userMarkdown: lines.join('\n') };
    }

    const modeMatch = /^(?:mode|模式)\s+(\S+)$/i.exec(rest);
    if (modeMatch) {
      const rawMode = modeMatch[1].toLowerCase();
      if (rawMode === 'ask' || rawMode === 'deny') {
        const next: BranchClearanceState = { ...curClearance, mode: rawMode };
        saveClearanceToBranch(next);
        return {
          handled: true,
          userMarkdown:
            rawMode === 'deny'
              ? '🔒 已将当前分支密级门禁切换为 **`deny`（严格硬锁）**：未解封档案将直接拒绝，须由玩家发 `/rp unlock` 或 `/rp clearance` 授权。'
              : '🛡️ 已将当前分支密级门禁切换为 **`ask`（弹窗审批）**：导演申请查阅未解封档案时将触发确认弹窗，允许后自动记入本分支解封。',
        };
      }
      if (rawMode === 'auto' || rawMode === 'default' || rawMode === 'clear') {
        const next: BranchClearanceState = {
          level: curClearance.level,
          unlocked: [...curClearance.unlocked],
        };
        saveClearanceToBranch(next);
        return {
          handled: true,
          userMarkdown: '✅ 已恢复为跟随各目录 `.gate.json` 的默认拦截模式。',
        };
      }
      return {
        handled: true,
        userMarkdown: '支持模式：`ask`（弹窗审批）、`deny`（严格硬锁）、`auto`（跟随 `.gate.json` 默认）。',
      };
    }

    if (/^(reset|clear|0|cl0)$/i.test(rest)) {
      const next: BranchClearanceState = {
        level: 0,
        unlocked: [],
        ...(curClearance.mode ? { mode: curClearance.mode } : {}),
      };
      saveClearanceToBranch(next);
      return {
        handled: true,
        userMarkdown: '🔒 已将当前分支密级重置为 **CL-0** 并清空全部单条解封。',
      };
    }

    const lvMatch = /^(?:cl[-_]?|level[-_:]?)?(\d+)$/i.exec(rest);
    if (lvMatch) {
      const lv = Math.max(0, Math.floor(Number(lvMatch[1])));
      const next: BranchClearanceState = { ...curClearance, level: lv };
      saveClearanceToBranch(next);
      return {
        handled: true,
        userMarkdown: `🔓 已将当前分支（${branch.label}）密级设为 **CL-${lv}**（≤ CL-${lv} 档案已可查阅，回退/分叉时自动随楼层快照还原）。`,
      };
    }

    return {
      handled: true,
      userMarkdown:
        '用法：`/rp clearance`（查看）· `/rp clearance <N>`（设密级）· `/rp clearance mode ask|deny|auto` · `/rp unlock <档案ID>` · `/rp lock <档案ID|all>`',
    };
  }

  return { handled: false, userMarkdown: '' };
}

export function wrapRpSubcommandStep(
  res: RpSubcommandResult,
): { injectSteps: HookInjectStep[]; terminationBehavior: string } {
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: res.systemMessage || '',
          metadata: { user_markdown: res.userMarkdown },
        },
      },
    ],
    terminationBehavior: 'terminate',
  };
}
