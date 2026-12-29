import path from 'node:path';
import type {
  CampaignBranch,
  CampaignMeta,
  CharacterCardData,
  HandoffTailTurn,
  LorebookEntry,
  LoreBudgetDeferredItem,
  OutputMode,
  PresetProfile,
  QueriedLoreRecord,
  QueriedReferenceRecord,
  RpMode,
  StoryTurn,
  TriggeredLoreRecord,
  WorldbookData,
} from './types.js';
import {
  panelMarkdownFilename,
  type DirectorWorkspacePaths,
} from './branch-workspace.js';
import {
  buildWorldbookToc,
  collectAllLoreEntriesAnnotated,
  estimateTextTokens,
  evaluateSelectiveLogic,
  getHandcraftedTocSourceGroups,
  getLoreSourceGroupKey,
  matchesLoreKeyword,
  scanTriggeredLoreWithBudget,
} from './lore-engine.js';
import { CHECKPOINT_REHYDRATION_MARKER } from './telemetry.js';
import {
  formatDirectorNotesForRehydration,
  formatPersistedPanelsForRehydration,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
} from './panel-ledger.js';
import {
  formatHudInlineSummary,
  formatLiveHudForRehydration,
  readLiveHudFromVars,
} from './hud-state.js';
import type {
  ReferenceDeepShelfInfo,
  ReferenceFileInfo,
} from './reference-reader.js';
import {
  discoverReferenceGateVaults,
  readBranchClearanceFromVars,
} from './reference-gate.js';

export const SIX_DIM_ARCHIVE_TEMPLATE = [
  '【世界观基线、OOC 协商共识与 Taste 约束】（长期常驻，只做冲突覆写与增量合并，严禁抽象稀释）',
  '本局定调的世界观规则、主角与配角自由定制的人设边界（含明确删掉的设定）、用户中途确认的剧情方向/保留的延后方案、文风节奏偏好与具体点名的雷点反例。',
  '',
  '【当前场景、衣着与实时状态快照】（每次 compact 覆写为最新实时状态）',
  '当前时间/地点/在场人物、角色衣着与外在细节、身体/精神与特殊状态、当前生效中的关键规则或场景机制。',
  '',
  '【关键道具、契约与规则账本】（动态合并，已失效及时销项）',
  '按条目记录：物品或约定名 → 当前持有者/藏匿位置 → 绑定条件、生效规则、时限与违约后果。',
  '',
  '【角色表里状态、隐性动机与信息差边界】（严禁越界剧透！）',
  '逐个核心角色列出：表面态度与日常人设 / 隐藏动机、真实盘算与心理防线变化 / 信息差边界（明确写清谁知道什么、谁绝不知道什么）。',
  '',
  '【长线暗线与未决伏笔】（动态账本，自动销项）',
  '仅保留尚未回收的悬念、矛盾点、外部变数与玩家要求留权的全局大开关；已揭晓的自动销项并归入年表。',
  '',
  '【分段剧情年表】（分层滚动）',
  '早期压缩段浓缩为每段 100~150 字核心脉络，本次压缩追加 300~500 字具体事件链（只记硬事实、关键对话与因果转折，不写抽象套话；重要节点尽量标注 `[#楼层号]` 路标；若在场景中途触发压缩，需原样保留当前未完动作与对话断点的精确状态）。',
  '',
  '【本段涉及/用到的设定条目与参考资料索引】（防吃书路标，供压缩后精准查回）',
  '列出本段剧情实际涉及、触发或主动查阅过的关键非常驻世界书词条与参考资料：每条标注 `entryKey`（或参考文件路径/检索词）、准确全称与 1 句话剧情锚点（说明它在当前剧情中生效的规则、专名含义或关联线索），压缩后需要细节时即可直接精准查回。',
].join('\n');

const VOLATILE_STATIC_MACROS_RE =
  /\{\{(?:time|date|weekday|isotime|isodate|idle_duration|time_UTC[+-]?\d*)\}\}/gi;

/**
 * Strip per-minute/per-day volatile SillyTavern clock macros from static prefix
 * chunks so prefix caching never silently invalidates across turns or restarts.
 */
export function stripVolatileMacrosForStaticPrefix(text: string): string {
  return String(text || '').replace(VOLATILE_STATIC_MACROS_RE, '');
}

export function substituteBasicMacros(
  text: string,
  vars: { user: string; char: string },
  opts: { stripVolatileClockMacros?: boolean } = {},
): string {
  let out = String(text || '')
    .replace(/\{\{user\}\}/gi, vars.user)
    .replace(/\{\{char\}\}/gi, vars.char);
  if (opts.stripVolatileClockMacros) {
    out = stripVolatileMacrosForStaticPrefix(out);
  }
  return out;
}

export function collectAllLoreEntries(
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): Array<{ key: string; entry: LorebookEntry }> {
  return collectAllLoreEntriesAnnotated(card, worldbooks).map(({ key, entry }) => ({
    key,
    entry,
  }));
}

export function scanTriggeredLore(
  allEntries: Array<{ key: string; entry: LorebookEntry }>,
  scanText: string,
  alreadyInjectedKeys: Set<string>,
): Array<{ key: string; entry: LorebookEntry }> {
  if (!scanText.trim()) return [];
  const triggered: Array<{ key: string; entry: LorebookEntry }> = [];
  for (const item of allEntries) {
    if (!item.entry.enabled || item.entry.constant) continue;
    if (alreadyInjectedKeys.has(item.key)) continue;
    if (item.entry.keys.length === 0) continue;

    const matchOpts = {
      useRegex: item.entry.useRegex,
      caseSensitive: item.entry.caseSensitive,
      matchWholeWords: item.entry.matchWholeWords,
    };
    const primaryHit = item.entry.keys.some((k) => matchesLoreKeyword(scanText, k, matchOpts));
    if (!primaryHit) continue;

    if (!evaluateSelectiveLogic(item.entry, scanText)) continue;
    triggered.push(item);
  }
  return triggered;
}

function splitOversizedLineByUtf8Bytes(line: string, maxBytes: number): string[] {
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) return [line];
  const parts: string[] = [];
  let rest = line;
  while (rest.length > 0) {
    if (Buffer.byteLength(rest, 'utf8') <= maxBytes) {
      parts.push(rest);
      break;
    }
    let lo = 1;
    let hi = rest.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (Buffer.byteLength(rest.slice(0, mid), 'utf8') <= maxBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    let cut = lo;
    if (cut > 1 && rest.charCodeAt(cut - 1) >= 0xd800 && rest.charCodeAt(cut - 1) <= 0xdbff) {
      cut -= 1;
    }
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return parts;
}

/**
 * Split long injected text into byte-safe chunks (<20KB) so Antigravity hook
 * step limits never silently truncate startup lore/tail turns.
 */
export function splitIntoHookChunks(text: string, maxBytes = 18000): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return [clean];

  const paragraphs = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let buf = '';

  const splitTrailingHeadingBlock = (
    chunkText: string,
  ): { head: string; trailingHeading: string } | null => {
    const idx = chunkText.lastIndexOf('\n\n');
    if (idx <= 0) return null;
    const head = chunkText.slice(0, idx).trimEnd();
    const tail = chunkText.slice(idx + 2);
    if (!head || !/^#{1,4}\s+/.test(tail)) return null;
    if (Buffer.byteLength(tail, 'utf8') > 700) return null;
    return { head, trailingHeading: tail };
  };

  for (const para of paragraphs) {
    const candidate = buf ? `${buf}\n\n${para}` : para;
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
      buf = candidate;
    } else {
      let carry = '';
      if (buf) {
        const splitHead = splitTrailingHeadingBlock(buf);
        if (
          splitHead &&
          Buffer.byteLength(`${splitHead.trailingHeading}\n\n${para}`, 'utf8') <= maxBytes
        ) {
          chunks.push(splitHead.head);
          carry = splitHead.trailingHeading;
        } else {
          chunks.push(buf);
        }
      }
      const nextPara = carry ? `${carry}\n\n${para}` : para;
      if (Buffer.byteLength(nextPara, 'utf8') <= maxBytes) {
        buf = nextPara;
      } else {
        // Fallback split by line (and by UTF-8 byte boundary if a single line itself exceeds maxBytes)
        let lineBuf = '';
        for (const line of nextPara.split('\n')) {
          const cand = lineBuf ? `${lineBuf}\n${line}` : line;
          if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
            lineBuf = cand;
          } else {
            if (lineBuf) chunks.push(lineBuf);
            if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
              lineBuf = line;
            } else {
              const hardParts = splitOversizedLineByUtf8Bytes(line, maxBytes);
              for (let i = 0; i < hardParts.length - 1; i += 1) {
                chunks.push(hardParts[i]);
              }
              lineBuf = hardParts[hardParts.length - 1] || '';
            }
          }
        }
        buf = lineBuf;
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

const MAX_PROMPT_VARS_CHARS = 6000;

/**
 * Filter out `_`-prefixed extension internal runtime keys (such as `_dice`)
 * before injecting `vars.json` into SessionStart or post-`/compact` rehydration.
 */
export function filterPromptVisibleCampaignVars(
  campaignVars?: Record<string, unknown>,
): Record<string, unknown> {
  if (!campaignVars || typeof campaignVars !== 'object' || Array.isArray(campaignVars)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(campaignVars)) {
    if (!k.startsWith('_')) {
      out[k] = v;
    }
  }
  return out;
}

const DEFAULT_REHYDRATION_TAIL_TOKEN_BUDGET = 18000;
const DEFAULT_REHYDRATION_FULL_TAIL_TURNS = 3;
const AUTO_LORE_TOC_MIN_ENTRIES = 1;

function formatTailTurnStatusAndTags(t: HandoffTailTurn): string[] {
  const lines: string[] = [];
  const statusBits: string[] = [];
  if (t.status?.timeOfDay) statusBits.push(`时间：${t.status.timeOfDay}`);
  if (t.status?.location) statusBits.push(`地点：${t.status.location}`);
  if (t.status?.mood) statusBits.push(`情绪：${t.status.mood}`);
  if (t.status?.outfit) statusBits.push(`衣着：${t.status.outfit}`);
  if (t.status?.summary) statusBits.push(`概要：${t.status.summary}`);
  if (statusBits.length > 0) {
    lines.push(`- **状态**：${statusBits.join(' · ')}`);
  }
  if (t.tags && Object.keys(t.tags).length > 0) {
    lines.push(
      `- **标签**：${Object.entries(t.tags)
        .map(([k, v]) => `${k}=${v}`)
        .join(' | ')}`,
    );
  }
  if (t.hud && Object.keys(t.hud).length > 0) {
    const hudSummary = formatHudInlineSummary(t.hud);
    if (hudSummary) {
      lines.push(`- **实时状态 (HUD)**：${hudSummary}`);
    }
  }
  return lines;
}

function formatFullTailTurn(t: HandoffTailTurn, userName: string): string {
  const blocks = [
    `### 第 #${t.floor} 楼（第 ${t.arc} 段 · ${t.mode === 'chat' ? 'OOC' : '剧场'}）`,
    ...formatTailTurnStatusAndTags(t),
  ];
  if (t.userMessage) blocks.push(`**${userName}**：${t.userMessage}`);
  if (t.game) blocks.push(`**正文**：\n${t.game}`);
  if (t.comment?.trim()) blocks.push(`**备注**：${t.comment.trim()}`);
  return blocks.join('\n');
}

function formatCompactTailTurn(t: HandoffTailTurn, userName: string): string {
  const blocks = [
    `### 第 #${t.floor} 楼（精简衔接 · 第 ${t.arc} 段 · ${t.mode === 'chat' ? 'OOC' : '剧场'}）`,
    ...formatTailTurnStatusAndTags(t),
  ];
  if (t.userMessage) {
    const cleanUser = t.userMessage.replace(/\s+/g, ' ').trim();
    blocks.push(
      `**${userName}**：${cleanUser.length > 180 ? `${cleanUser.slice(0, 179)}…` : cleanUser}`,
    );
  }
  const gameTrimmed = (t.game || '').trim();
  if (gameTrimmed) {
    if (gameTrimmed.length <= 480) {
      blocks.push(`**正文**：\n${gameTrimmed}`);
    } else {
      const head = gameTrimmed.slice(0, 210).trim();
      const tail = gameTrimmed.slice(-220).trim();
      blocks.push(`**正文摘录**：\n${head}\n……[中段略，共 ${gameTrimmed.length} 字；需完整原句请调 \`rp_recall_floors({ floors: [${t.floor}] })\`]……\n${tail}`);
    }
  }
  if (t.comment?.trim()) {
    const c = t.comment.replace(/\s+/g, ' ').trim();
    blocks.push(`**备注**：${c.length > 120 ? `${c.slice(0, 119)}…` : c}`);
  }
  return blocks.join('\n');
}

/**
 * Assemble tiered handoff tail turns within a token budget:
 * - Tier 1 (newest `fullTailTurns` turns): 100% verbatim prose + status/tags/comment
 * - Tier 2 (older tail turns up to `handoffTail.length`): compact continuity digest
 * Always preserves at least the newest 1 turn verbatim so scene continuity never breaks.
 */
export function formatTieredHandoffTail(params: {
  handoffTail: HandoffTailTurn[];
  userName: string;
  tokenBudget?: number;
  fullTailTurns?: number;
}): {
  sectionText: string;
  includedCount: number;
  fullCount: number;
  compactCount: number;
  droppedCount: number;
} {
  const { handoffTail, userName } = params;
  if (!handoffTail || handoffTail.length === 0) {
    return { sectionText: '', includedCount: 0, fullCount: 0, compactCount: 0, droppedCount: 0 };
  }

  const budget =
    params.tokenBudget === undefined
      ? DEFAULT_REHYDRATION_TAIL_TOKEN_BUDGET
      : params.tokenBudget <= 0
        ? Infinity
        : Math.floor(params.tokenBudget);
  const fullTarget = Math.max(1, Math.floor(params.fullTailTurns ?? DEFAULT_REHYDRATION_FULL_TAIL_TURNS));

  // Walk newest -> oldest, allocating Tier 1 verbatim first, then Tier 2 compact digests
  const selectedRev: Array<{ text: string; tier: 'full' | 'compact' }> = [];
  let usedTokens = 0;

  for (let idx = handoffTail.length - 1; idx >= 0; idx--) {
    const turn = handoffTail[idx];
    const distanceFromNewest = handoffTail.length - 1 - idx;
    const wantsFull = distanceFromNewest < fullTarget;

    if (wantsFull) {
      const fullText = formatFullTailTurn(turn, userName);
      const fullTok = estimateTextTokens(fullText);
      if (selectedRev.length === 0 || usedTokens + fullTok <= budget) {
        selectedRev.push({ text: fullText, tier: 'full' });
        usedTokens += fullTok;
        continue;
      }
      // If a huge Tier-1 turn (other than newest #1) exceeds budget, gracefully degrade it to Tier 2 compact
      const compactText = formatCompactTailTurn(turn, userName);
      const compactTok = estimateTextTokens(compactText);
      if (usedTokens + compactTok <= budget) {
        selectedRev.push({ text: compactText, tier: 'compact' });
        usedTokens += compactTok;
        continue;
      }
      break;
    }

    const compactText = formatCompactTailTurn(turn, userName);
    const compactTok = estimateTextTokens(compactText);
    if (usedTokens + compactTok <= budget) {
      selectedRev.push({ text: compactText, tier: 'compact' });
      usedTokens += compactTok;
    } else {
      break;
    }
  }

  selectedRev.reverse();
  const fullCount = selectedRev.filter((x) => x.tier === 'full').length;
  const compactCount = selectedRev.filter((x) => x.tier === 'compact').length;
  const droppedCount = handoffTail.length - selectedRev.length;

  const headingNote =
    compactCount > 0 || droppedCount > 0
      ? `最近 ${selectedRev.length} 轮（最新 ${fullCount} 轮完整原文${
          compactCount > 0 ? ` + 前 ${compactCount} 轮精简衔接` : ''
        }${droppedCount > 0 ? `，更早 ${droppedCount} 轮由分幕年表/摘要承接` : ''}）`
      : `最近 ${selectedRev.length} 轮，请无缝续写语感与当前场景状态`;

  const body = selectedRev.map((x) => x.text).join('\n\n---\n\n');
  return {
    sectionText: `## 上次压缩保留的尾部原文衔接（${headingNote}）\n${body}`,
    includedCount: selectedRev.length,
    fullCount,
    compactCount,
    droppedCount,
  };
}

const MAX_REF_FILES_PER_GROUP = 60;
const MAX_TOTAL_REF_LINES = 120;

function formatReferenceCatalogSection(params: {
  referenceFiles?: ReferenceFileInfo[];
  referenceDeepShelves?: ReferenceDeepShelfInfo[];
  refsDir?: string;
}): string {
  const files = params.referenceFiles || [];
  const deepShelves = params.referenceDeepShelves || [];
  if (files.length === 0 && deepShelves.length === 0) return '';

  const refsDir = params.refsDir;
  const heading = refsDir
    ? `## 外部参考资料目录（基目录：\`${refsDir}\`；长文件优先 \`grep_search\` 定位行号后按行段 \`read_file\`）`
    : '## 外部参考资料目录（长文件优先 `grep_search` 定位行号后按行段 `read_file`）';

  const formatSizeTag = (sizeBytes: number): string =>
    sizeBytes >= 10 * 1024 ? ` [${Math.round(sizeBytes / 1024)}KB]` : '';

  const groups: Array<{ topDir: string; items: ReferenceFileInfo[] }> = [];
  const groupMap = new Map<string, { topDir: string; items: ReferenceFileInfo[] }>();
  for (const f of files) {
    const slashIdx = f.relPath.indexOf('/');
    const topDir = slashIdx > 0 ? f.relPath.slice(0, slashIdx) : '';
    let grp = groupMap.get(topDir);
    if (!grp) {
      grp = { topDir, items: [] };
      groupMap.set(topDir, grp);
      groups.push(grp);
    }
    grp.items.push(f);
  }

  const deepByTopDir = new Map<string, ReferenceDeepShelfInfo[]>();
  const standaloneDeep: ReferenceDeepShelfInfo[] = [];
  for (const ds of deepShelves) {
    const slashIdx = ds.relDir.indexOf('/');
    const topDir = slashIdx > 0 ? ds.relDir.slice(0, slashIdx) : ds.relDir;
    if (groupMap.has(topDir)) {
      const list = deepByTopDir.get(topDir) || [];
      list.push(ds);
      deepByTopDir.set(topDir, list);
    } else {
      standaloneDeep.push(ds);
    }
  }

  const lines: string[] = [heading];
  let emittedFiles = 0;

  for (const grp of groups) {
    const grpDeep = deepByTopDir.get(grp.topDir) || [];
    const useSubHeading = Boolean(grp.topDir && grp.items.length >= 4);
    const remainingBudget = Math.max(0, MAX_TOTAL_REF_LINES - emittedFiles);

    if (useSubHeading) {
      const grpBaseDir = refsDir ? path.join(refsDir, grp.topDir) : '';
      lines.push(
        grpBaseDir
          ? `### \`${grp.topDir}/\`（${grp.items.length} 份 · 基目录：\`${grpBaseDir}\`）`
          : `### \`${grp.topDir}/\`（${grp.items.length} 份）`,
      );
      const take = Math.min(grp.items.length, MAX_REF_FILES_PER_GROUP, remainingBudget);
      const prefixLen = grp.topDir.length + 1;
      for (let i = 0; i < take; i += 1) {
        const f = grp.items[i];
        lines.push(`- \`${f.relPath.slice(prefixLen)}\`${formatSizeTag(f.sizeBytes)}`);
      }
      emittedFiles += take;
      if (take < grp.items.length) {
        lines.push(
          `- _…其余 ${grp.items.length - take} 份位于该目录，请用 \`grep_search\` 检索定位。_`,
        );
      }
      for (const ds of grpDeep) {
        const innerDir = ds.relDir.startsWith(`${grp.topDir}/`)
          ? ds.relDir.slice(prefixLen)
          : ds.relDir;
        lines.push(
          `- \`${innerDir}/\`（深层子目录：${ds.childDirs.map((d) => `\`${d}/\``).join('、')} · 共 ${ds.deepFileCount} 份，请用 \`grep_search\` 检索后局部 \`read_file\`）`,
        );
      }
    } else {
      const take = Math.min(grp.items.length, MAX_REF_FILES_PER_GROUP, remainingBudget);
      for (let i = 0; i < take; i += 1) {
        const f = grp.items[i];
        lines.push(`- \`${f.relPath}\`${formatSizeTag(f.sizeBytes)}`);
      }
      emittedFiles += take;
      if (take < grp.items.length) {
        lines.push(
          `- _…其余 ${grp.items.length - take} 份位于参考资料目录，请用 \`grep_search\` 检索定位。_`,
        );
      }
      for (const ds of grpDeep) {
        lines.push(
          `- \`${ds.relDir}/\`（深层子目录：${ds.childDirs.map((d) => `\`${d}/\``).join('、')} · 共 ${ds.deepFileCount} 份，请用 \`grep_search\` 检索后局部 \`read_file\`）`,
        );
      }
    }
  }

  for (const ds of standaloneDeep) {
    lines.push(
      `- \`${ds.relDir}/\`（深层子目录：${ds.childDirs.map((d) => `\`${d}/\``).join('、')} · 共 ${ds.deepFileCount} 份，请用 \`grep_search\` 检索后局部 \`read_file\`）`,
    );
  }

  return lines.join('\n');
}

export function buildSessionStartSections(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  referenceFiles?: ReferenceFileInfo[];
  referenceDeepShelves?: ReferenceDeepShelfInfo[];
  outputMode?: OutputMode;
  branch?: CampaignBranch | null;
  includeOpeningGreeting?: boolean;
  workspacePaths?: DirectorWorkspacePaths;
}): {
  sections: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
  tailStats?: { includedCount: number; fullCount: number; compactCount: number; droppedCount: number };
} {
  const {
    campaign,
    card,
    preset,
    worldbooks,
    archiveMarkdown,
    handoffTail,
    campaignVars,
    tasteAnchors,
    referenceFiles,
    referenceDeepShelves,
    branch,
    includeOpeningGreeting,
    workspacePaths,
  } = params;
  const effectiveArc = branch?.arcNumber ?? campaign.arcNumber;
  const effectiveCompactions = branch?.compactionCount ?? campaign.compactionCount;
  // Invariant: never inject `#0` opening greeting into a continuing arc/handoff unless explicitly forced.
  const shouldIncludeOpeningGreeting =
    includeOpeningGreeting !== undefined
      ? includeOpeningGreeting
      : handoffTail.length === 0 && !archiveMarkdown.trim() && effectiveArc <= 1;
  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars, { stripVolatileClockMacros: true });

  const allLore = collectAllLoreEntriesAnnotated(card, worldbooks);
  const constantEntries = allLore.filter((x) => x.entry.constant);
  const constantBefore = constantEntries.filter((x) => x.entry.position === 'before_char');
  const constantAfter = constantEntries.filter((x) => x.entry.position !== 'before_char');

  const sections: string[] = [];
  sections.push(
    `[AgyTavern · 当前剧目：${campaign.name} | 第 ${effectiveArc} 段 | id:${campaign.id}${
      branch ? ` | 分支:${branch.id}` : ''
    } | 预设：${preset?.name || '默认'} | 用户：${vars.user} | 角色：${vars.char}]`,
  );

  const effectivePersonaPrompt =
    preset?.personaRolePrompt?.trim() ||
    [
      '你是一名专注长篇互动叙事与角色扮演的叙事导演与写手。',
      '请严格以本会话提供的角色设定、世界观资料、压缩档案、近期剧情和下方激活的写作规则为准进行创作。',
      '严禁代入编程助手身份，严禁在故事正文中提及代码、工具名称、系统规则或打破第四面墙（除非处于聊天/OOC模式）。',
    ].join('\n');
  sections.push(sub(effectivePersonaPrompt));

  if (preset) {
    const sysMods = preset.modules.filter((m) => m.enabled && m.placement === 'system');
    if (sysMods.length > 0) {
      sections.push(
        '## 常驻写作、人设与输出规范\n' +
          sysMods.map((m) => `### ${m.name}\n${sub(m.content)}`).join('\n\n'),
      );
    }
  }

  const cleanedTheaterContract = (preset?.outputContractTheater || '')
    .split(/\r?\n/)
    .filter((line) => !/写入\s*`?rp_commit_turn`?\s*的\s*`?game`?\s*字段/.test(line))
    .join('\n')
    .trim();
  const contracts = [cleanedTheaterContract, preset?.outputContractChat || '']
    .filter(Boolean)
    .map(sub);
  contracts.push(
    [
      '【当前输出通道：主对话框逐字流式（最高优先级，覆盖旧酒馆 XML/JSON 标签要求）】',
      '- 正文模式：直接在主对话框流式输出纯净自然排版正文；严禁 `<game>` / `<options>` / `<comment>` 等旧 XML 标签、严禁正文末尾提前写 `✦`、严禁输出“本轮正文已完成/以下提交元数据”等预告语。',
      '- 状态与提交：高频数据增量传 `rp_commit_turn.hud`（通用 JSON 对象，RFC 7396 合并，前端不硬渲染，由 `state/panels/*.md` 内 Liquid 模板自由引用 `{{ hud.* }}`）；低频 `state/` 结构文件优先在**动笔写正文前**静默 `write_file`/`edit_file`（`display: "inline"` 写极简每楼 HUD，`display: "sheet"` 写完整档案/人物卡）。正文写完后立即在同一次响应内调用 `mcp_agy-tavern_agy-tavern_rp_commit_turn`（`rp_commit_turn`，勿传 `game`），提交后自动结束（未自动结束时仅输出单个 `✦`）。',
      '- OOC 模式（`/ooc ...` 或持久 OOC）：直接自然回复讨论，不推进正文，不调用 `rp_commit_turn`。',
    ].join('\n'),
  );
  sections.push('## 输出与模式契约\n' + contracts.join('\n\n'));

  if (workspacePaths) {
    const wsLines: string[] = [
      '## 工作区路径与 Agent-Native 文件通道',
      `- **参考书库（只读）**：\`${workspacePaths.refsDir}\`（大文件先 \`grep_search\` 定位行号再局部 \`read_file\`）`,
      ...(workspacePaths.loreDirs.length > 0
        ? [
            '- **挂载词条目录（只读）**：' +
              workspacePaths.loreDirs.map((d) => `${d.label} \`${d.dir}\``).join('；'),
          ]
        : []),
      `- **本分支历史投影（只读）**：索引 \`${workspacePaths.historyIndexFile}\` · 单楼 \`${workspacePaths.historyFloorsDir}/001.md\` · OOC \`${workspacePaths.historyOocFile}\``,
      `- **本分支唯一可写状态区（\`state/\`）**：\`${workspacePaths.stateDir}\`（实时状态数据 \`hud.json\` · Liquid 面板与完整档案 \`panels/<key>.md\` · 幕后手记 \`director-notes.md\` · 可选演草 \`notes/*.md\`）`,
      ...(() => {
        const clearance = readBranchClearanceFromVars(campaignVars);
        const vaults = discoverReferenceGateVaults(workspacePaths.refsDir, clearance);
        if (vaults.length === 0 && clearance.level === 0 && clearance.unlocked.length === 0) {
          return [];
        }
        const unlockedStr =
          clearance.unlocked.length > 0
            ? ` · 单条已解封：${clearance.unlocked.map((u) => `\`${u}\``).join('、')}`
            : '';
        return [
          `- **密级门禁状态**：当前分支 \`CL-${clearance.level}\`${unlockedStr}（受 \`.gate.json\` 保护的未解封档案严禁提前偷看或编造；玩家可用 \`/rp clearance\` / \`/rp unlock\` 调整）`,
        ];
      })(),
    ];
    sections.push(wsLines.join('\n'));
  }

  if (preset?.compactionTemplate?.trim()) {
    sections.push(
      '## 本预设专属压缩规范（压缩上下文时遵循）\n' +
        sub(preset.compactionTemplate.trim()),
    );
  }

  if (campaign.userPersona.trim()) {
    sections.push(`## 用户人设（${vars.user}）\n${sub(campaign.userPersona)}`);
  }

  if (tasteAnchors?.trim() && campaign.injectTasteAnchors !== false) {
    sections.push(`## 玩家口味与文风锚点（Taste Anchors）\n${sub(tasteAnchors.trim())}`);
  }

  if (constantBefore.length > 0) {
    sections.push(
      '## 常驻世界观设定（前置）\n' +
        constantBefore
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  if (card) {
    const cardParts: string[] = [`## 角色卡：${card.name}`];
    if (card.systemPrompt) cardParts.push(`### 卡片系统说明\n${sub(card.systemPrompt)}`);
    if (card.description) cardParts.push(`### 角色描述\n${sub(card.description)}`);
    if (card.personality) cardParts.push(`### 性格特征\n${sub(card.personality)}`);
    if (card.scenario) cardParts.push(`### 背景与场景\n${sub(card.scenario)}`);
    if (card.messageExample) cardParts.push(`### 对话范例\n${sub(card.messageExample)}`);
    sections.push(cardParts.join('\n\n'));
  }

  if (constantAfter.length > 0) {
    sections.push(
      '## 常驻世界观设定（后置）\n' +
        constantAfter
          .map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`)
          .join('\n\n'),
    );
  }

  // Static Worldbook TOC for non-constant entries (per-worldbook detection:
  // a hand-crafted TOC inside one mounted worldbook only covers that worldbook's namespace
  // and never hides dynamic entries from sibling worldbooks that lack a manual TOC).
  const manualTocGroups = getHandcraftedTocSourceGroups(constantEntries);
  const excludeGroupsForToc =
    campaign.injectLoreToc === true ? new Set<string>() : manualTocGroups;
  const uncoveredDynamicCount = allLore.filter(
    (x) =>
      x.entry.enabled &&
      !x.entry.constant &&
      !excludeGroupsForToc.has(getLoreSourceGroupKey(x.key)),
  ).length;
  const shouldInjectToc =
    campaign.injectLoreToc === true ||
    (campaign.injectLoreToc !== false && uncoveredDynamicCount >= AUTO_LORE_TOC_MIN_ENTRIES);
  if (shouldInjectToc) {
    const toc = buildWorldbookToc(allLore, {
      excludeSourceGroups: excludeGroupsForToc,
      ...(workspacePaths ? { filePathByKey: workspacePaths.loreFilePaths } : {}),
    });
    if (toc.text) {
      sections.push(sub(toc.text));
    }
  }

  const refCatalogText = formatReferenceCatalogSection({
    referenceFiles,
    referenceDeepShelves,
    refsDir: workspacePaths?.refsDir,
  });
  if (refCatalogText) {
    sections.push(refCatalogText);
  }

  if (archiveMarkdown.trim()) {
    sections.push(
      `## 活态导演压缩档案（截至第 ${Math.max(1, effectiveCompactions || effectiveArc - 1)} 次压缩归档）\n` +
        '以下为本局已归档的硬事实、角色信息差边界与设定账本，请严格遵循；如需查阅某历史原楼层原文，请调用 `rp_recall_floors` 工具：\n\n' +
        archiveMarkdown.trim(),
    );
  }

  const visibleVars = filterPromptVisibleCampaignVars(campaignVars);
  if (Object.keys(visibleVars).length > 0) {
    let serializedVars = JSON.stringify(visibleVars, null, 2);
    if (serializedVars.length > MAX_PROMPT_VARS_CHARS) {
      serializedVars =
        serializedVars.slice(0, MAX_PROMPT_VARS_CHARS - 40) +
        '\n…[变量内容较长，其余字段已省略]';
    }
    sections.push(
      '## 当前持久化状态变量（Campaign Vars）\n```json\n' +
        serializedVars +
        '\n```',
    );
  }

  const liveHud = readLiveHudFromVars(campaignVars);
  if (Object.keys(liveHud).length > 0) {
    const renderedHud = formatLiveHudForRehydration(liveHud, {
      hudFile: workspacePaths?.hudFile,
    });
    if (renderedHud) {
      sections.push(renderedHud);
    }
  }

  const persistedPanels = readPersistedPanelsFromVars(campaignVars);
  if (persistedPanels.length > 0) {
    const renderedPersisted = formatPersistedPanelsForRehydration(
      persistedPanels,
      0,
      workspacePaths
        ? {
            panelsDir: workspacePaths.panelsDir,
            panelFilePath: (k) => path.join(workspacePaths.panelsDir, panelMarkdownFilename(k)),
          }
        : undefined,
    );
    if (renderedPersisted) {
      sections.push(renderedPersisted);
    }
  }

  const directorNotes = readDirectorNotesFromVars(campaignVars);
  if (directorNotes) {
    const renderedDirectorNotes = formatDirectorNotesForRehydration(
      sub(directorNotes),
      workspacePaths ? { directorNotesFile: workspacePaths.directorNotesFile } : undefined,
    );
    if (renderedDirectorNotes) {
      sections.push(renderedDirectorNotes);
    }
  }

  // Opening Scene (#0)
  const greeting =
    shouldIncludeOpeningGreeting && card
      ? campaign.greetingIndex > 0 && card.alternateGreetings[campaign.greetingIndex - 1]
        ? card.alternateGreetings[campaign.greetingIndex - 1]
        : card.firstMessage || ''
      : '';
  if (greeting.trim()) {
    sections.push(
      `## #0 开场白（已向 ${vars.user} 展示）\n${sub(greeting.trim())}`,
    );
  }

  // Handoff tail turns from previous compacted segment (tiered: Tier 1 verbatim + Tier 2 compact within token budget)
  let tailStats:
    | { includedCount: number; fullCount: number; compactCount: number; droppedCount: number }
    | undefined;
  if (handoffTail.length > 0) {
    const tiered = formatTieredHandoffTail({
      handoffTail,
      userName: vars.user,
      tokenBudget: campaign.rehydrationTailTokenBudget,
      fullTailTurns: campaign.rehydrationFullTailTurns,
    });
    if (tiered.sectionText) {
      sections.push(tiered.sectionText);
      tailStats = {
        includedCount: tiered.includedCount,
        fullCount: tiered.fullCount,
        compactCount: tiered.compactCount,
        droppedCount: tiered.droppedCount,
      };
    }
  }

  // Static post-history instructions & preset `tail` modules are injected ONCE at the very end
  // of the SessionStart / post-compact bundle (Depth-0 placement) rather than duplicated into
  // Antigravity's append-only conversation history on every PreInvocation turn.
  const tailMods = (preset?.modules || []).filter(
    (m) => m.enabled && m.placement === 'tail' && m.content.trim(),
  );
  const postHistoryParts: string[] = [];
  if (tailMods.length > 0) {
    postHistoryParts.push(
      tailMods.map((m) => `### ${m.name}\n${sub(m.content).trim()}`).join('\n\n'),
    );
  }
  if (card?.postHistoryInstructions?.trim()) {
    postHistoryParts.push(
      `### 卡片尾注（每轮创作纪律，必守）\n${sub(card.postHistoryInstructions.trim())}`,
    );
  }
  if (postHistoryParts.length > 0) {
    sections.push(
      '## 后置创作纪律与尾注（Post-History Instructions）\n' +
        postHistoryParts.join('\n\n'),
    );
  }

  const constantRecords: TriggeredLoreRecord[] = constantEntries.map((x) => ({
    key: x.key,
    comment: x.entry.comment,
    source: x.source,
    constant: true,
    matchedKeys: [],
    turnNum: 0,
    recursionDepth: 0,
  }));

  return {
    sections,
    constantKeys: constantEntries.map((x) => x.key),
    constantRecords,
    ...(tailStats ? { tailStats } : {}),
  };
}

/**
 * Build the BYTE-STABLE static startup bundle injected ONCE on SessionStart.
 * Staying immutable across all turns of the segment guarantees maximum prefix caching!
 */
export function buildSessionStartBundle(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  referenceFiles?: ReferenceFileInfo[];
  referenceDeepShelves?: ReferenceDeepShelfInfo[];
  outputMode?: OutputMode;
}): {
  chunks: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
  estimatedStaticTokens: number;
} {
  const { sections, constantKeys, constantRecords } = buildSessionStartSections(params);
  const fullText = sections.join('\n\n---\n\n');
  return {
    chunks: splitIntoHookChunks(fullText),
    constantKeys,
    constantRecords,
    estimatedStaticTokens: estimateTextTokens(fullText),
  };
}

/**
 * Build cache-safe tail rules appended at PreInvocation (invocationNum === 0 ONLY).
 * Appending at the end keeps the entire prior conversation prefix cache intact.
 */
export function buildPreInvocationTail(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  alreadyUsedLoreArcTokens?: number;
  estimatedArcTokens: number;
  extraPreBlocks?: string[];
  turnNum?: number;
  outputMode?: OutputMode;
  effectiveMode?: RpMode;
  isSingleTurnOoc?: boolean;
  modeSwitchNotice?: string;
  skipLoreScan?: boolean;
  /** Force pointer-only clues (e.g. OOC turns) so passing mentions never auto-expand full lore or burn arc budget */
  forcePointerMode?: boolean;
  /** Active branch ID for unambiguous concurrent multi-conversation tool routing */
  branchId?: string;
  /** When true (right after /ooc or when user asks to rewrite), append a 1-line amend hint */
  suggestAmendHint?: boolean;
  /** When true (CG mode is 'suggest' or 'auto' with cooldown clear), allow optional freeform cgCue on rp_commit_turn */
  cgEligibleForCue?: boolean;
  /** Optional map from canonical lore key to exact `.md` file path for direct `read_file` */
  loreFilePaths?: Map<string, string>;
}): {
  text: string;
  newlyTriggeredKeys: string[];
  newlyTriggeredRecords: TriggeredLoreRecord[];
  deferredLore: LoreBudgetDeferredItem[];
  admittedLoreTokens: number;
} {
  const {
    campaign,
    card,
    preset,
    worldbooks,
    lastUserInput,
    recentTurns,
    alreadyInjectedKeys,
    alreadyUsedLoreArcTokens = 0,
    estimatedArcTokens,
    extraPreBlocks,
    effectiveMode = campaign.mode,
    isSingleTurnOoc = false,
    modeSwitchNotice,
    skipLoreScan = false,
    forcePointerMode = false,
    branchId,
    suggestAmendHint = false,
    cgEligibleForCue = false,
    loreFilePaths,
  } = params;

  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);

  const allLore = collectAllLoreEntriesAnnotated(card, worldbooks);
  const loreInjectionMode = forcePointerMode
    ? 'pointer'
    : (campaign.loreInjectionMode ?? 'pointer');
  const isPointerMode = loreInjectionMode === 'pointer';

  const loreScan = skipLoreScan
    ? { admitted: [], deferred: [], admittedTokens: 0 }
    : scanTriggeredLoreWithBudget({
        allEntries: allLore,
        lastUserInput,
        recentTurns,
        alreadyInjectedKeys,
        defaultScanDepth: campaign.loreScanDepth ?? 3,
        maxRecursion: isPointerMode ? Math.min(1, campaign.loreMaxRecursion ?? 1) : (campaign.loreMaxRecursion ?? 2),
        scanScope: campaign.loreScanScope ?? 'full',
        maxTokensPerTurn: isPointerMode ? 0 : campaign.loreMaxTokensPerTurn,
        maxTokensPerArc: isPointerMode ? 0 : campaign.loreMaxTokensPerArc,
        alreadyUsedArcTokens: alreadyUsedLoreArcTokens,
      });

  const triggered = isPointerMode ? [] : loreScan.admitted;
  const deferredItems: LoreBudgetDeferredItem[] = isPointerMode
    ? loreScan.admitted.map((m) => ({
        key: m.key,
        comment: m.entry.comment || m.key,
        source: m.source,
        estimatedTokens: Math.max(1, estimateTextTokens(`### ${m.entry.comment}\n${m.entry.content}`)),
        matchedKeys: m.matchedKeys,
        recursionDepth: m.recursionDepth,
      }))
    : loreScan.deferred;

  const parts: string[] = [];

  if (triggered.length > 0) {
    parts.push(
      '[本轮动态触发的世界书词条]\n' +
        triggered.map((x) => `### ${x.entry.comment}\n${sub(x.entry.content)}`).join('\n\n'),
    );
  }

  if (deferredItems.length > 0) {
    const shownDeferred = deferredItems.slice(0, 8);
    const hasPaths = Boolean(loreFilePaths && loreFilePaths.size > 0);
    const deferredLines = shownDeferred.map((d) => {
      const estK = (d.estimatedTokens / 1000).toFixed(1);
      const kw = d.matchedKeys.length > 0 ? ` · 命中：${d.matchedKeys.slice(0, 3).join('/')}` : '';
      const fp = hasPaths ? loreFilePaths?.get(d.key) : undefined;
      return fp
        ? `- **${d.comment}**（约 ${estK}k tok${kw}） → \`${fp}\``
        : `- \`${d.key}\` **${d.comment}**（约 ${estK}k tok${kw}）`;
    });
    const heading = hasPaths
      ? isPointerMode
        ? '[本轮相关世界书线索（未展开 · 鼓励按需查阅）] 如正文涉及以下设定的具体专名、机制或细节，建议落笔前静默并行 `read_file` 对应路径精读（无需勉强每轮都查）：'
        : '[以下相关世界书因 Token 预算暂未展开；如本轮需要细节，建议落笔前直接 `read_file` 对应路径查阅]'
      : isPointerMode
        ? '[本轮相关世界书线索（未展开 · 鼓励按需查阅）] 如正文涉及以下设定的具体专名、机制或细节，建议落笔前静默调 `rp_search_lore({ mode: "entry", entryKeys: [...] })` 批量读取（无需勉强每轮都查）：'
        : '[以下相关世界书因 Token 预算暂未展开；如本轮需要细节，建议落笔前调 `rp_search_lore({ mode: "entry", entryKeys: [...] })` 查阅]';
    parts.push(`${heading}\n${deferredLines.join('\n')}`);
  }

  if (campaign.authorsNote?.trim() && effectiveMode === 'theater') {
    parts.push(`[导演注释 / Author's Note]\n${sub(campaign.authorsNote.trim())}`);
  }

  if (extraPreBlocks && extraPreBlocks.length > 0 && effectiveMode === 'theater') {
    parts.push(
      '[本轮预设预处理指令]\n' + extraPreBlocks.map((b) => sub(b)).join('\n\n'),
    );
  }

  // Keep PreInvocation ultra-compact and preset-agnostic so repeated turns never bloat the trajectory.
  // Static `card.postHistoryInstructions` and `placement: "tail"` preset modules are injected once
  // at the end of SessionStart / post-`/compact` rehydration instead of repeated every turn.
  const ruleLines: string[] = [];
  if (modeSwitchNotice) {
    ruleLines.push(modeSwitchNotice);
  }
  if (effectiveMode === 'theater') {
    // Always place the compact streaming + tool-commit anchor LAST so it has highest recency weight
    // without appending redundant kilobytes into Antigravity's append-only trajectory.
    const routeHint = branchId
      ? `（传 \`campaignId: "${campaign.id}", branchId: "${branchId}"\`，勿传 \`game\`）`
      : `（传 \`campaignId: "${campaign.id}"\`，勿传 \`game\`）`;
    const hasActiveExtensions = (campaign.activeExtensionIds || []).length > 0;
    ruleLines.push(
      hasActiveExtensions
        ? `[本轮锚点 · 正文流式模式（必守）] 先在主框流式输出纯净正文（勿带 \`<game>\`/\`<options>\` 标签，**正文段末与末尾严禁写 \`✦\`**）；若中途需调用扩展工具（\`rp_ext_call\`），直接在该处停笔并在同一次回复内附带调用，拿到结果后继续续写；整楼写完后**必须在同一次回复内直接附带调用** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（\`rp_commit_turn\`）提交元数据${routeHint}，提交后本轮自动结束（未自动结束时仅输出单个 \`✦\`）。`
        : `[本轮锚点 · 正文流式模式（必守）] 先在主框流式输出纯净正文（勿带 \`<game>\`/\`<options>\` 标签，**正文末尾严禁写 \`✦\`**），写完后**必须在同一次回复内直接附带调用** \`mcp_agy-tavern_agy-tavern_rp_commit_turn\`（\`rp_commit_turn\`）提交元数据${routeHint}，提交后本轮自动结束（未自动结束时仅输出单个 \`✦\`）。`,
    );
    if (suggestAmendHint) {
      ruleLines.push(
        `[修订提示] 若本轮是按用户反馈重写/修改上一楼而非推进下一楼，调用 \`rp_commit_turn\` 时请传 \`amend: true\`（整楼覆盖）；若仅保留上一楼前半段、从中间某句后重写后半段，**只需流式输出改写后的后半段**，并传 \`amend: true\` 与 \`amendAfterAnchor: "<原楼保留部分末尾 10~25 字精确原句>"\`，系统将自动无缝拼接并保留旧版本。`,
      );
    }
    if (cgEligibleForCue) {
      ruleLines.push(
        `[场景 CG 提示（可选）] 若本楼恰好出现极具画面感的名场面（如新场景首见、关键人物登场、情感高光），可在 \`rp_commit_turn\` 附带可选字段 \`cgCue: { brief, caption?, aspectRatio? }\`（自由描述那一帧的构图、光影、人物外貌/服饰与情绪，由独立美术室绘制，主对话内勿调用画图工具）；普通推进或过渡楼直接省略。`,
      );
    }
  } else if (isSingleTurnOoc) {
    ruleLines.push(
      `[本轮锚点 · 单轮 OOC 讨论] 用户以 \`/ooc\` 发起临时场外交流（下一轮将自动恢复剧场模式）。请直接自然回复讨论，不要推进剧情正文，也无需调用 \`rp_commit_turn\`。`,
    );
  } else {
    ruleLines.push(
      `[本轮锚点 · 持久 OOC 模式] 当前为持久 OOC 场外讨论模式（用户发送 \`/ooc off\` 或点击右侧/底栏「剧场」按钮可切回剧场）。请直接自然回复讨论，不要推进剧情正文，也不要调用 \`rp_commit_turn\`。`,
    );
  }

  const warnThreshold = (campaign.warnTokenK || 300) * 1000;
  if (warnThreshold > 0 && estimatedArcTokens >= warnThreshold) {
    ruleLines.push(
      `[上下文提示] 当前会话估算上下文已达 ~${Math.round(estimatedArcTokens / 1000)}k tokens（超过建议阈值 ${campaign.warnTokenK || 300}k），本轮正常完成后可在末尾简短提醒用户从 \`/\` 菜单发送 \`/compact\` 进行原位压缩。`,
    );
    if (estimatedArcTokens >= warnThreshold * 1.15) {
      ruleLines.push(
        `[自动压缩保底提示] 当前已接近高水位；若触发自动压缩，摘要务必按 RP 活态导演档案保留近期未归档楼层的因果转折、角色信息差边界、道具/契约状态、当前场景断点、精确 [#楼层号] 以及本段涉及/用到的非常驻世界书或参考资料条目（附 entryKey/路径与 1 句锚点），勿重复静态角色卡与预设。`,
      );
    }
  }

  parts.push(ruleLines.join('\n'));

  const turnNum = params.turnNum ?? 1;
  const newlyTriggeredRecords: TriggeredLoreRecord[] = triggered.map((x) => ({
    key: x.key,
    comment: x.entry.comment,
    source: x.source,
    constant: false,
    matchedKeys: x.matchedKeys,
    turnNum,
    recursionDepth: x.recursionDepth,
  }));

  return {
    text: parts.join('\n\n'),
    newlyTriggeredKeys: triggered.map((x) => x.key),
    newlyTriggeredRecords,
    deferredLore: deferredItems,
    admittedLoreTokens: isPointerMode ? 0 : loreScan.admittedTokens,
  };
}

export function estimateArcContextTokens(
  staticChars: number,
  arcTurns: StoryTurn[],
  handoffTail: HandoffTailTurn[],
): number {
  let chars = staticChars;
  for (const t of handoffTail) {
    chars += (t.userMessage?.length || 0) + (t.game?.length || 0) + 60;
  }
  for (const t of arcTurns) {
    chars +=
      (t.userMessage?.length || 0) +
      (t.game?.length || 0) +
      (t.comment?.length || 0) +
      100;
  }
  return Math.round(chars * 0.68);
}

/**
 * Build RP-tailored compaction directives injected via PreInvocation immediately
 * BEFORE Antigravity's native `context_summary` runs on `/compact`.
 */
export function buildNativeCompactionPreGuide(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  arcTurns: StoryTurn[];
  branch?: CampaignBranch | null;
  userExtraInstructions?: string;
  recentOocExcerpts?: Array<{ userMessage: string; assistantReply: string }>;
  activeDynamicLore?: TriggeredLoreRecord[];
  queriedLore?: QueriedLoreRecord[];
  queriedReferences?: QueriedReferenceRecord[];
}): string {
  const {
    campaign,
    card,
    preset,
    arcTurns,
    branch,
    userExtraInstructions,
    recentOocExcerpts,
    activeDynamicLore,
    queriedLore,
    queriedReferences,
  } = params;
  const vars = {
    user: campaign.userName || 'User',
    char: card?.name || campaign.name || 'Character',
  };
  const sub = (s: string) => substituteBasicMacros(s, vars);
  const keepTail = Math.max(1, campaign.keepTailTurns || 5);
  const fullTail = Math.min(keepTail, Math.max(1, campaign.rehydrationFullTailTurns ?? DEFAULT_REHYDRATION_FULL_TAIL_TURNS));
  const effectiveArc = branch?.arcNumber ?? campaign.arcNumber;

  const templateBody = sub(
    preset?.compactionTemplate?.trim() || SIX_DIM_ARCHIVE_TEMPLATE,
  );

  const lines: string[] = [
    '[AgyTavern · 原生 /compact RP 压缩专项指令（请摘要模型务必遵循）]',
    `本会话是长篇互动叙事与角色扮演剧目（剧目：${campaign.name} | 第 ${effectiveArc} 段 | 角色：${vars.char} | 玩家：${vars.user}），**并非软件工程或代码开发任务**。`,
    '',
    '### 压缩策略与省字原则',
    `1. **定位为「高密度态势简报 + 精确检索路标」**：压缩完成后，AgyTavern 会在下一轮自动原样重注完整的角色卡、预设写作/输出规范、常驻世界书、世界书目录、持久化状态面板与最近 ${keepTail} 轮分级衔接（含最新 ${fullTail} 轮完整原文）。因此请把摘要预算集中在**最新未归档楼层的动态剧情因果、角色表里动机与信息差边界、道具契约变更、当前场景断点，以及本段实际涉及的设定条目路标**。`,
    '2. **严禁抽象稀释**：把系统要求的摘要栏目直接用来承接下方 RP 导演档案内容（例如：世界观增量/OOC 共识/Taste 雷点写入 Commitments & Constraints；精确 `[#楼层]` 事件年表与道具契约写入 Progress；角色表里动机、信息差边界与「本段涉及/用到的设定条目索引」写入 Key Findings & Decisions；当前场景断点、穿戴/身体与生效机制快照写入 Active Context；未决伏笔与下一步衔接点写入 Next Steps）。',
    '3. **保留精确检索路标**：关键事件附带 `[#楼层号]`，关键非常驻设定/资料附带 `entryKey`（或参考文件路径）与 1 句话准确锚点，方便压缩后随时按需直接 `read_file` 或调 `rp_recall_floors` / `rp_search_lore` 精确查回，无需硬背长文。',
    '',
    '### 必保内容清单（RP 压缩模板）',
    templateBody,
  ];

  if (recentOocExcerpts && recentOocExcerpts.length > 0) {
    lines.push(
      '',
      '### 💬 本段 /ooc 讨论备忘（请把其中已达成的长期设定/方向共识写入 Commitments & Constraints）',
    );
    for (const ex of recentOocExcerpts.slice(-8)) {
      const u = ex.userMessage.replace(/\s+/g, ' ').trim().slice(0, 120);
      const a = ex.assistantReply.replace(/\s+/g, ' ').trim().slice(0, 120);
      lines.push(`- 玩家：${u}${a ? ` → 导演：${a}` : ''}`);
    }
  }

  const usedLoreByKey = new Map<
    string,
    { key: string; comment: string; source: string; origin: string[]; matchedKeys: string[] }
  >();
  for (const r of activeDynamicLore || []) {
    if (r.constant) continue;
    usedLoreByKey.set(r.key, {
      key: r.key,
      comment: r.comment,
      source: r.source,
      origin: ['自动触发'],
      matchedKeys: [...(r.matchedKeys || [])],
    });
  }
  for (const q of queriedLore || []) {
    const prev = usedLoreByKey.get(q.key);
    if (prev) {
      if (!prev.origin.includes('主动查阅')) prev.origin.push('主动查阅');
    } else {
      usedLoreByKey.set(q.key, {
        key: q.key,
        comment: q.comment,
        source: q.source,
        origin: ['主动查阅'],
        matchedKeys: [],
      });
    }
  }
  const usedLoreList = Array.from(usedLoreByKey.values());
  const usedRefsList = (queriedReferences || []).filter((r) => r.relPath?.trim());

  if (usedLoreList.length > 0 || usedRefsList.length > 0) {
    lines.push(
      '',
      '### 📚 本段涉及/用到的非常驻世界书与参考资料（务必在摘要中提及相关条目！）',
      '- 以下非常驻词条与参考资料在本段自动触发或被主动查阅过，压缩后不会自动重注全文；**请挑出与当前或后续剧情相关的条目，在摘要的「本段涉及/用到的设定条目与参考资料索引」中写明其 `entryKey`（或文件路径）、准确全称与 1 句话剧情锚点**，方便压缩后避免专名误记并在需要细节时一键查回：',
      ...usedLoreList.slice(0, 20).map(
        (r) =>
          `  - \`${r.key}\` **${r.comment}**（${r.origin.join('+')} · 来源：${r.source}${
            r.matchedKeys.length > 0 ? ` · 命中：${r.matchedKeys.slice(0, 3).join('/')}` : ''
          }）`,
      ),
      ...usedRefsList.slice(0, 12).map(
        (ref) =>
          `  - 参考资料 \`${ref.relPath}\`${ref.query ? `（曾检索：${ref.query}）` : ''}`,
      ),
    );
  }

  if (arcTurns.length > 0) {
    const firstFloor = arcTurns[0].floor;
    const lastTurn = arcTurns[arcTurns.length - 1];
    const lastFloor = lastTurn.floor;
    lines.push(
      '',
      `### 本分支实时楼层锚点（共 ${arcTurns.length} 楼：#${firstFloor} ~ #${lastFloor}）`,
    );

    const statusBits: string[] = [];
    if (lastTurn.status?.timeOfDay) statusBits.push(`时间：${lastTurn.status.timeOfDay}`);
    if (lastTurn.status?.location) statusBits.push(`地点：${lastTurn.status.location}`);
    if (lastTurn.status?.mood) statusBits.push(`情绪：${lastTurn.status.mood}`);
    if (lastTurn.status?.outfit) statusBits.push(`衣着：${lastTurn.status.outfit}`);
    if (lastTurn.status?.summary) statusBits.push(`概要：${lastTurn.status.summary}`);
    if (lastTurn.tags && Object.keys(lastTurn.tags).length > 0) {
      statusBits.push(
        `状态标签：${Object.entries(lastTurn.tags)
          .map(([k, v]) => `${k}=${v}`)
          .join(' / ')}`,
      );
    }
    if (statusBits.length > 0) {
      lines.push(`- **最新楼层 #${lastFloor} 状态快照**：${statusBits.join(' · ')}`);
    }

    const starred = arcTurns.filter((t) => t.starred);
    if (starred.length > 0) {
      lines.push('- **⭐ 玩家手动收藏的高光楼层（务必在年表与关键发现中保留核心事实）**：');
      for (const t of starred.slice(-30)) {
        const snippet = (t.status?.summary || t.game || t.userMessage || '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120);
        const note = t.starNote ? `【批注：${t.starNote}】` : '';
        lines.push(`  - [#${t.floor}] ${note}${snippet}`);
      }
    }
  }

  const trimmedExtra = (userExtraInstructions || '').trim();
  if (trimmedExtra) {
    lines.push(
      '',
      '### 模式 2 专项衔接说明',
      '- **对摘要模型**：用户本次在 `/compact` 后附带了专项指令，请**最高优先级**严格执行用户的保留/丢弃要求，再结合上方 RP 必保清单完成摘要。',
      '- **对压缩后紧接回复的工作模型**：若用户的附加文字仅是压缩要求（未要求推进新剧情），请严格按用户要求的确认语简短回复（若未指定则回复「已按要求完成压缩，请继续输入下一步行动。」），**不要推进剧情，也不要调用 `rp_commit_turn`**，以便下一轮自动原样重注完整角色卡与预设。',
    );
  }

  return lines.join('\n');
}

function truncateUtf8Bytes(text: string, maxBytes: number, suffix = ''): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  if (budget === 0) return suffix.slice(0, maxBytes);

  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let cut = lo;
  if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) {
    cut -= 1;
  }
  const sliced = text.slice(0, cut);
  const lastNl = sliced.lastIndexOf('\n');
  const clean = lastNl > cut * 0.6 ? sliced.slice(0, lastNl) : sliced;
  return `${clean.trimEnd()}${suffix}`;
}

function compactSectionsToByteBudget(sections: string[], maxTotalBytes: number): string[] {
  const sep = '\n\n---\n\n';
  const totalBytes = (arr: string[]) => Buffer.byteLength(arr.join(sep), 'utf8');
  if (totalBytes(sections) <= maxTotalBytes) return sections;

  const out = [...sections];
  const notice =
    '\n\n…[为适配宿主 Hook 体积上限已精简此节，完整设定与前文可随时调用 `rp_search_lore` / `rp_recall_floors` 精确查证]';

  // Shrink verbose sections in ascending importance order; never touch banner (idx 0) or OOC Canon / contracts
  const shrinkPriorities: Array<{ test: (s: string) => boolean; minBytes: number }> = [
    { test: (s) => s.startsWith('## #0 开场白'), minBytes: 1200 },
    { test: (s) => s.startsWith('## 上次压缩保留的尾部原文衔接'), minBytes: 4000 },
    { test: (s) => s.startsWith('## 世界书动态词条目录索引'), minBytes: 1200 },
    { test: (s) => s.startsWith('## 不可变分幕年表'), minBytes: 1600 },
    { test: (s) => s.startsWith('## 常驻世界观设定'), minBytes: 3500 },
    { test: (s) => s.startsWith('## 常驻写作、人设与输出规范'), minBytes: 5000 },
    { test: (s) => s.startsWith('## 角色卡：'), minBytes: 5000 },
    { test: (s) => s.startsWith('## 玩家口味与文风锚点'), minBytes: 1500 },
  ];

  for (const rule of shrinkPriorities) {
    if (totalBytes(out) <= maxTotalBytes) break;
    for (let i = 1; i < out.length; i += 1) {
      if (!rule.test(out[i])) continue;
      const excess = totalBytes(out) - maxTotalBytes;
      if (excess <= 0) break;
      const curBytes = Buffer.byteLength(out[i], 'utf8');
      if (curBytes <= rule.minBytes) continue;
      const targetBytes = Math.max(rule.minBytes, curBytes - excess - 128);
      out[i] = truncateUtf8Bytes(out[i], targetBytes, notice);
    }
  }

  for (let pass = 0; pass < 6 && totalBytes(out) > maxTotalBytes; pass += 1) {
    const excess = totalBytes(out) - maxTotalBytes;
    let largestIdx = -1;
    let largestBytes = 0;
    for (let i = 1; i < out.length; i += 1) {
      const b = Buffer.byteLength(out[i], 'utf8');
      if (b > largestBytes) {
        largestBytes = b;
        largestIdx = i;
      }
    }
    if (largestIdx < 0 || largestBytes <= 1200) break;
    const targetBytes = Math.max(1200, largestBytes - excess - 128);
    out[largestIdx] = truncateUtf8Bytes(out[largestIdx], targetBytes, notice);
  }

  return out;
}

/**
 * Build the static + tiered-tail + living-memory rehydration sections injected ONCE right after
 * a native Antigravity CHECKPOINT (manual `/compact` or automatic compaction).
 * Restores full Character Card, Preset rules/modules, Constant + Pinned Worldbooks, Worldbook TOC,
 * Locked OOC Canon, Immutable Episode Chronicle, live Campaign Vars + Persisted Panels,
 * and budget-tiered recent tail turns so RP style, persona, and hard facts never degrade.
 */
export function buildPostCheckpointRehydrationSections(params: {
  campaign: CampaignMeta;
  card: CharacterCardData | null;
  preset: PresetProfile | null;
  worldbooks: WorldbookData[];
  archiveMarkdown: string;
  handoffTail: HandoffTailTurn[];
  arcTurns: StoryTurn[];
  campaignVars?: Record<string, unknown>;
  tasteAnchors?: string;
  referenceFiles?: ReferenceFileInfo[];
  referenceDeepShelves?: ReferenceDeepShelfInfo[];
  outputMode?: OutputMode;
  branch?: CampaignBranch | null;
  checkpointStepIndex: number;
  /** Optional floor numbers already present verbatim AFTER the checkpoint (avoids duplicating live turns) */
  excludeTailFloors?: Set<number>;
  /** Optional strict UTF-8 byte budget for progressive retry fallback if host drops oversized hook payloads */
  maxTotalBytes?: number;
  workspacePaths?: DirectorWorkspacePaths;
}): {
  sections: string[];
  constantKeys: string[];
  constantRecords: TriggeredLoreRecord[];
  rehydratedTailCount: number;
  fullTailCount: number;
  compactTailCount: number;
  trimmedByBudget?: boolean;
} {
  const keepTail = Math.max(0, params.campaign.keepTailTurns ?? 5);
  const excludeFloors = params.excludeTailFloors;

  // Merge prior handoffTail + current branch arcTurns, keeping the latest N unique pre-checkpoint floors with status/tags/comment
  const byFloor = new Map<number, HandoffTailTurn>();
  for (const t of params.handoffTail) {
    if (excludeFloors?.has(t.floor)) continue;
    byFloor.set(t.floor, t);
  }
  for (const t of params.arcTurns) {
    if (excludeFloors?.has(t.floor)) continue;
    byFloor.set(t.floor, {
      floor: t.floor,
      arc: t.arc,
      mode: t.mode,
      userMessage: t.userMessage,
      game: t.game,
      comment: t.comment || undefined,
      ...(t.status ? { status: t.status } : {}),
      ...(t.tags && Object.keys(t.tags).length > 0 ? { tags: t.tags } : {}),
      ...(t.hud && Object.keys(t.hud).length > 0 ? { hud: t.hud } : {}),
    });
  }
  const mergedTail =
    keepTail > 0
      ? [...byFloor.values()].sort((a, b) => a.floor - b.floor).slice(-keepTail)
      : [];

  const maxTotalBytes =
    typeof params.maxTotalBytes === 'number' && params.maxTotalBytes > 0
      ? Math.floor(params.maxTotalBytes)
      : undefined;

  let effectiveTail = mergedTail;
  let trimmedByBudget = false;

  const makeBanner = (
    includedCount: number,
    fullCount: number,
    compactCount: number,
    wasTrimmed: boolean,
  ) => {
    const tailSummaryText =
      compactCount > 0
        ? `最近 ${includedCount} 轮分级衔接（${fullCount} 轮完整原文 + ${compactCount} 轮精简衔接）`
        : `最近 ${includedCount} 轮正文语感`;
    return [
      CHECKPOINT_REHYDRATION_MARKER,
      params.workspacePaths
        ? `检测到本对话刚刚完成了原生上下文压缩（Checkpoint #${params.checkpointStepIndex}）。以下为一次性原样重注的完整静态设定（角色卡、预设规范、常驻世界书、工作区文件路径、持久化状态面板与导演幕后手记）与${tailSummaryText}，请与上方 \`<CONTEXT_SUMMARY>\` 中的态势简报及已涉及设定条目索引无缝衔接。更早楼层原句（\`${params.workspacePaths.historyIndexFile}\` 与 \`floors/NNN.md\`）、未展开世界书词条、参考书库与已折叠面板均完整保存在磁盘，不确定细节时鼓励落笔前直接 \`read_file\` 精读（跨文件模糊检索可调 \`rp_search_lore\` / \`rp_recall_floors\`）。${
            wasTrimmed
              ? '（注：为适配宿主 Hook 单次体积上限，本次重注已自动精简较早尾部原文或超长静态段落。）'
              : ''
          }`
        : `检测到本对话刚刚完成了原生上下文压缩（Checkpoint #${params.checkpointStepIndex}）。以下为一次性原样重注的完整静态设定（角色卡、预设规范、常驻世界书、实时状态数据与导演幕后手记）与${tailSummaryText}，请与上方 \`<CONTEXT_SUMMARY>\` 中的态势简报及已涉及设定条目索引无缝衔接。更早楼层原句、未展开世界书词条、参考书库与完整角色档案均完整保存在磁盘，不确定细节时鼓励落笔前直接 \`read_file\` / \`grep_search\` 或调 \`rp_search_lore\` / \`rp_recall_floors\` 查证。${
            wasTrimmed
              ? '（注：为适配宿主 Hook 单次体积上限，本次重注已自动精简较早尾部原文或超长静态段落。）'
              : ''
          }`,
    ].join('\n');
  };

  if (maxTotalBytes !== undefined && mergedTail.length > 0) {
    const staticOnly = buildSessionStartSections({
      campaign: params.campaign,
      card: params.card,
      preset: params.preset,
      worldbooks: params.worldbooks,
      archiveMarkdown: '',
      handoffTail: [],
      campaignVars: params.campaignVars,
      tasteAnchors: params.tasteAnchors,
      referenceFiles: params.referenceFiles,
      referenceDeepShelves: params.referenceDeepShelves,
      outputMode: params.outputMode,
      branch: params.branch,
      includeOpeningGreeting: false,
      workspacePaths: params.workspacePaths,
    });
    const probeBanner = makeBanner(mergedTail.length, mergedTail.length, 0, true);
    const staticBytes = Buffer.byteLength(
      [probeBanner, ...staticOnly.sections].join('\n\n---\n\n'),
      'utf8',
    );
    const userName = params.campaign.userName || 'User';
    let remaining = maxTotalBytes - staticBytes - 320;
    const keptRev: HandoffTailTurn[] = [];
    for (let i = mergedTail.length - 1; i >= 0; i -= 1) {
      const turnBytes = Buffer.byteLength(formatFullTailTurn(mergedTail[i], userName), 'utf8') + 16;
      if (remaining >= turnBytes || keptRev.length === 0 && remaining >= 1200) {
        keptRev.push(mergedTail[i]);
        remaining -= turnBytes;
      } else {
        break;
      }
    }
    // When uncompacted static sections alone already exceed `maxTotalBytes` (e.g. heavy rulebook
    // cards under a tight 44KB emergency cap), keep at least the latest 1-2 turns so
    // `compactSectionsToByteBudget` trims verbose static blocks and recent tail proportionally
    // instead of wiping 100% of recent story continuity.
    effectiveTail = keptRev.length > 0 ? keptRev.reverse() : mergedTail.slice(-2);
    if (effectiveTail.length < mergedTail.length) {
      trimmedByBudget = true;
    }
  }

  // Only include the #0 opening greeting when the campaign genuinely has zero prior turns
  // (never fall back to injecting #0 greeting mid-campaign if tail turns were trimmed by budget!).
  const hasAnyPriorTurns =
    mergedTail.length > 0 || params.arcTurns.length > 0 || params.handoffTail.length > 0;

  // Do NOT re-inject stale legacy archive.md here: the freshly generated native
  // <CONTEXT_SUMMARY> + deterministic Episode Chronicle + OOC Canon supersede legacy archive.md.
  const built = buildSessionStartSections({
    campaign: params.campaign,
    card: params.card,
    preset: params.preset,
    worldbooks: params.worldbooks,
    archiveMarkdown: '',
    handoffTail: effectiveTail,
    campaignVars: params.campaignVars,
    tasteAnchors: params.tasteAnchors,
    referenceFiles: params.referenceFiles,
    referenceDeepShelves: params.referenceDeepShelves,
    outputMode: params.outputMode,
    branch: params.branch,
    includeOpeningGreeting: !hasAnyPriorTurns,
    workspacePaths: params.workspacePaths,
  });

  const includedCount = built.tailStats?.includedCount ?? effectiveTail.length;
  const fullTailCount = built.tailStats?.fullCount ?? includedCount;
  const compactTailCount = built.tailStats?.compactCount ?? 0;

  let sections = [
    makeBanner(includedCount, fullTailCount, compactTailCount, trimmedByBudget),
    ...built.sections,
  ];
  if (maxTotalBytes !== undefined) {
    const beforeBytes = Buffer.byteLength(sections.join('\n\n---\n\n'), 'utf8');
    if (beforeBytes > maxTotalBytes) {
      trimmedByBudget = true;
      sections[0] = makeBanner(includedCount, fullTailCount, compactTailCount, true);
      sections = compactSectionsToByteBudget(sections, maxTotalBytes);
    }
  }

  return {
    sections,
    constantKeys: built.constantKeys,
    constantRecords: built.constantRecords,
    rehydratedTailCount: includedCount,
    fullTailCount,
    compactTailCount,
    ...(trimmedByBudget ? { trimmedByBudget: true } : {}),
  };
}

const DEFAULT_IMPORTER_PERSONA_LINE_RE =
  /^(?:你是一名专注长篇互动叙事与角色扮演的叙事导演与(?:写手|小说作者)。|请严格以本会话提供的角色(?:卡)?设定、.*为准进行创作。|(?:全程沉浸在故事语境中，)?严禁代入编程助手身份，严禁在故事正文中提及代码.*)$/;

/**
 * Build a full writing preset bundle for `rp-studio-editor`
 * (injected via its dedicated per-agent `SessionStart` hook or `/rp-preset`).
 * Preserves ALL enabled preset modules verbatim (zero heuristic stripping) plus
 * optional Taste Anchors, omits only AgyTavern's `rp-director` turn-commit shell,
 * and adds crisp editor workflow rules.
 */
export function buildEditorPresetBundle(params: {
  preset: PresetProfile | null;
  tasteAnchors?: string;
  campaignName?: string;
  isOverride?: boolean;
}): {
  chunks: string[];
  enabledModuleCount: number;
  estimatedTokens: number;
} {
  const { preset, tasteAnchors, campaignName, isOverride = false } = params;
  const enabledMods = (preset?.modules || []).filter((m) => m.enabled && m.content.trim());
  const cleanTaste = stripVolatileMacrosForStaticPrefix((tasteAnchors || '').trim()).trim();

  const customPersonaLines = (preset?.personaRolePrompt || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !DEFAULT_IMPORTER_PERSONA_LINE_RE.test(line));
  const customPersona = stripVolatileMacrosForStaticPrefix(customPersonaLines.join('\n')).trim();

  if (!preset && !cleanTaste) {
    return { chunks: [], enabledModuleCount: 0, estimatedTokens: 0 };
  }

  const sections: string[] = [];
  const headerParts = [
    preset
      ? `工坊写作预设：${preset.name} | id:${preset.id} | 启用模块：${enabledMods.length} 个`
      : '工坊写作偏好（未绑定预设）',
  ];
  if (campaignName) headerParts.push(`剧目 Taste：${campaignName}`);
  sections.push(`[AgyTavern · ${headerParts.join(' | ')}]`);

  if (isOverride) {
    sections.push(
      '[预设已切换 / 重载] 请以本次新载入的写作预设与锚点为准，覆盖本对话此前载入的旧预设。',
    );
  }

  sections.push(
    [
      '## 工坊模式前置说明（rp-studio-editor）',
      '以下是当前工作区激活的创作预设（原样完整载入）。你当前担任 **AgyTavern 资产工坊（`rp-studio-editor`）** 的执笔与维护助手：',
      '- 照常调用 `read_file` / `edit_file` / `write_file` / `run_command` 与 `git` 维护资产；写入磁盘的 JSON、CSS、脚本、命令与 `---json` 元数据必须保持严格准确的语法与技术事实。',
      '- **严禁调用 `rp_commit_turn`**，也不要在角色卡文本、世界书条目或小说精修正文中额外附带剧场回合的 `<options>`、`<comment>`、`<summary>` 等回合交互外壳（除非用户明确要求编写示例）。',
    ].join('\n'),
  );

  if (customPersona) {
    sections.push(`## 预设导语与角色定位\n${customPersona}`);
  }

  if (enabledMods.length > 0) {
    sections.push(
      '## 当前激活预设全部启用模块（原样完整载入）\n' +
        enabledMods
          .map(
            (m) =>
              `### ${m.name}\n${stripVolatileMacrosForStaticPrefix(m.content).trim()}`,
          )
          .join('\n\n'),
    );
  }

  if (cleanTaste) {
    sections.push(`## 玩家口味与文风锚点（Taste Anchors）\n${cleanTaste}`);
  }

  sections.push(
    '## 工坊执笔与互动准则\n请自然遵循上方预设确立的语气风格与写作规范与用户互动，并在撰写、改写或润色角色卡描述、开场白、世界书条目与小说正文时完整落实上方文风与叙事要求（写卡/世界书时规范保留 `{{user}}`、`{{char}}` 占位符，不要把聊天口癖误写入代码/配置字段或非对应人设的卡正文里）。',
  );

  const fullText = sections.join('\n\n---\n\n');
  return {
    chunks: splitIntoHookChunks(fullText),
    enabledModuleCount: enabledMods.length,
    estimatedTokens: Math.round(fullText.length * 0.68),
  };
}
