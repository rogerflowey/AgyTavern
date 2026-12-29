import type {
  CharacterCardData,
  LorebookEntry,
  LoreBudgetDeferredItem,
  LoreScanScope,
  StoryTurn,
  WorldbookData,
} from './types.js';
import { MAX_SAFE_MCP_RECALL_CHARS, tokenizeForRecall } from './recall.js';

/**
 * CJK- and Markdown-calibrated token estimator aligned with Gemini SentencePiece tokenization
 * (~0.90/CJK ideograph, ~0.85/CJK punctuation, ~0.32/ASCII alnum, ~0.25/whitespace, ~0.65/symbols).
 */
export function estimateTextTokens(text: string): number {
  const s = String(text || '');
  if (!s) return 0;
  let tokens = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      tokens += 0.9;
    } else if (
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      code === 0x2014 ||
      code === 0x2026 ||
      code === 0x00b7 ||
      code === 0x201c ||
      code === 0x201d ||
      code === 0x2018 ||
      code === 0x2019
    ) {
      tokens += 0.85;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      tokens += 0.32;
    } else if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      tokens += 0.25;
    } else {
      tokens += 0.65;
    }
  }
  return Math.ceil(tokens);
}

export interface AnnotatedLoreEntry {
  key: string;
  source: string;
  entry: LorebookEntry;
}

export interface TriggeredLoreMatch {
  key: string;
  source: string;
  entry: LorebookEntry;
  matchedKeys: string[];
  recursionDepth: number;
  /** True when the entry matched directly against the current turn's `lastUserInput` */
  directInputHit?: boolean;
}

export interface BudgetedLoreScanResult {
  admitted: TriggeredLoreMatch[];
  deferred: LoreBudgetDeferredItem[];
  admittedTokens: number;
}

export interface LoreSearchOptions {
  mode?: 'search' | 'toc' | 'entry';
  query?: string;
  /** Multiple keywords/phrases to search together in one BM25 hybrid query */
  queries?: string[];
  entryKey?: string;
  /** Batch entry keys/uids/titles to read in a single call */
  entryKeys?: string[];
  limit?: number;
  offset?: number;
  charOffset?: number;
  summaryOnly?: boolean;
  maxChars?: number;
}

export interface LoreSearchResult {
  totalMatched: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  nextCharOffset?: number;
  /** Entries actually returned in this call (for active-arc compaction & dedup tracking) */
  matchedEntries?: Array<{
    key: string;
    comment: string;
    source: string;
    estimatedTokens?: number;
    summaryOnly?: boolean;
  }>;
  formattedText: string;
}

export interface LoreKeywordMatchOptions {
  useRegex?: boolean;
  caseSensitive?: boolean;
  matchWholeWords?: boolean;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesLiteralKeyword(
  haystack: string,
  kw: string,
  caseSensitive: boolean,
  matchWholeWords: boolean,
): boolean {
  if (!matchWholeWords) {
    if (caseSensitive) {
      return haystack.includes(kw);
    }
    return haystack.toLowerCase().includes(kw.toLowerCase());
  }

  const startsWithAsciiWord = /^[A-Za-z0-9_]/.test(kw);
  const endsWithAsciiWord = /[A-Za-z0-9_]$/.test(kw);
  const pattern =
    (startsWithAsciiWord ? '(?<![A-Za-z0-9_])' : '') +
    escapeRegExp(kw) +
    (endsWithAsciiWord ? '(?![A-Za-z0-9_])' : '');
  const flags = caseSensitive ? '' : 'i';
  return new RegExp(pattern, flags).test(haystack);
}

/**
 * Collect all enabled lore entries from an embedded character card lorebook and
 * external worldbooks, deduplicated by normalized content and sorted by `order`
 * ascending, with provenance `source` attached.
 */
export function collectAllLoreEntriesAnnotated(
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): AnnotatedLoreEntry[] {
  const out: AnnotatedLoreEntry[] = [];
  const seenContent = new Set<string>();
  const normalizeContent = (s: string) => s.replace(/\r\n/g, '\n').trim();

  if (card?.embeddedLorebook) {
    for (const entry of card.embeddedLorebook) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({
          key: `card:${card.id}:${entry.uid}`,
          source: '角色卡内嵌',
          entry,
        });
      }
    }
  }

  for (const wb of worldbooks) {
    const source = wb.name || wb.id;
    for (const entry of wb.entries) {
      const norm = normalizeContent(entry.content);
      if (entry.enabled && norm && !seenContent.has(norm)) {
        seenContent.add(norm);
        out.push({
          key: `wb:${wb.id}:${entry.uid}`,
          source,
          entry,
        });
      }
    }
  }

  out.sort((a, b) => a.entry.order - b.entry.order);
  return out;
}

/**
 * Match a single lorebook keyword against `haystack`.
 * Supports regex mode (`useRegex` or `/pattern/flags`) with safe fallback to
 * literal matching on invalid regex, plus `caseSensitive` and ASCII-word-aware
 * `matchWholeWords` (so CJK substrings continue to work cleanly).
 */
export function matchesLoreKeyword(
  haystack: string,
  keyword: string,
  opts: LoreKeywordMatchOptions = {},
): boolean {
  const kw = keyword.trim();
  if (!kw || !haystack) return false;

  const caseSensitive = Boolean(opts.caseSensitive);
  const matchWholeWords = Boolean(opts.matchWholeWords);
  const isSlashRegex = kw.startsWith('/') && kw.lastIndexOf('/') > 1;

  if (opts.useRegex || isSlashRegex) {
    try {
      let pattern = kw;
      let flags = caseSensitive ? '' : 'i';
      if (isSlashRegex) {
        const lastSlash = kw.lastIndexOf('/');
        pattern = kw.slice(1, lastSlash);
        const explicitFlags = kw.slice(lastSlash + 1);
        flags = explicitFlags || (caseSensitive ? '' : 'i');
      }
      if (!pattern) return false;
      return new RegExp(pattern, flags).test(haystack);
    } catch {
      return matchesLiteralKeyword(haystack, kw, caseSensitive, matchWholeWords);
    }
  }

  return matchesLiteralKeyword(haystack, kw, caseSensitive, matchWholeWords);
}

/**
 * Evaluate SillyTavern 4-way secondary keyword selective logic:
 * - `and_any` (default): at least one secondary key matches
 * - `and_all`: every secondary key matches
 * - `not_any`: no secondary key matches
 * - `not_all`: not all secondary keys match (at least one does not match)
 */
export function evaluateSelectiveLogic(entry: LorebookEntry, haystack: string): boolean {
  if (!entry.selective) return true;
  const secondaryKeys = entry.secondaryKeys.map((k) => k.trim()).filter(Boolean);
  if (secondaryKeys.length === 0) return true;

  const matchOpts: LoreKeywordMatchOptions = {
    useRegex: entry.useRegex,
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
  };
  const testKey = (k: string) => matchesLoreKeyword(haystack, k, matchOpts);

  switch (entry.selectiveLogic ?? 'and_any') {
    case 'and_all':
      return secondaryKeys.every(testKey);
    case 'not_any':
      return !secondaryKeys.some(testKey);
    case 'not_all':
      return !secondaryKeys.every(testKey);
    case 'and_any':
    default:
      return secondaryKeys.some(testKey);
  }
}

function formatTurnCompactForFocusedScan(t: StoryTurn): string {
  const parts: string[] = [t.userMessage || ''];
  if (t.status?.location) parts.push(t.status.location);
  if (t.status?.summary) parts.push(t.status.summary);
  if (t.status?.outfit) parts.push(t.status.outfit);
  if (t.tags && typeof t.tags === 'object') {
    for (const [k, v] of Object.entries(t.tags)) {
      parts.push(`${k} ${v}`);
    }
  }
  // Intentionally omit `t.comment`: OOC director commentary often contains meta terms (e.g. 暗骰/规则书名)
  // that should never trigger in-story worldbook entries.
  return parts.filter(Boolean).join('\n');
}

function buildScanCorpus(
  lastUserInput: string,
  recentTurns: StoryTurn[],
  depth: number,
  scanScope: LoreScanScope = 'full',
): string {
  if (depth <= 0) return lastUserInput;
  const slice = recentTurns.slice(-depth);
  if (scanScope === 'focused') {
    // Focused scan: full prose ONLY for the immediately preceding turn; older turns contribute
    // userMessage + in-story structured metadata (location/summary/outfit/tags) without OOC comment.
    const parts: string[] = [lastUserInput];
    for (let i = 0; i < slice.length; i++) {
      const t = slice[i];
      if (i === slice.length - 1) {
        parts.push(`${t.userMessage}\n${t.game}`);
      } else {
        parts.push(formatTurnCompactForFocusedScan(t));
      }
    }
    return parts.join('\n');
  }
  return [
    lastUserInput,
    ...slice.map((t) => `${t.userMessage}\n${t.game}`),
  ].join('\n');
}

function resolveEntryScanDepth(entry: LorebookEntry, defaultScanDepth: number): number {
  if (
    typeof entry.scanDepth === 'number' &&
    Number.isFinite(entry.scanDepth) &&
    entry.scanDepth >= 0
  ) {
    return Math.floor(entry.scanDepth);
  }
  return defaultScanDepth;
}

function findMatchedPrimaryKeys(entry: LorebookEntry, corpus: string): string[] {
  const matchOpts: LoreKeywordMatchOptions = {
    useRegex: entry.useRegex,
    caseSensitive: entry.caseSensitive,
    matchWholeWords: entry.matchWholeWords,
  };
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const rawKey of entry.keys) {
    const key = rawKey.trim();
    if (!key || seen.has(key)) continue;
    if (matchesLoreKeyword(corpus, key, matchOpts)) {
      seen.add(key);
      matched.push(key);
    }
  }
  return matched;
}

/**
 * Advanced SillyTavern-compatible worldbook scanner supporting per-entry
 * `scanDepth`, 4-way `selectiveLogic`, `caseSensitive`, `matchWholeWords`,
 * and bounded multi-pass recursion (`preventRecursion` / `excludeRecursion`).
 *
 * During recursion passes (`1..maxRecursion`), both primary keys and secondary
 * `selectiveLogic` are evaluated directly against the `recursionCorpus` built
 * from the content of non-`preventRecursion` entries triggered in the previous pass.
 */
export function scanTriggeredLoreAdvanced(params: {
  allEntries: AnnotatedLoreEntry[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  defaultScanDepth?: number;
  maxRecursion?: number;
  scanScope?: LoreScanScope;
}): TriggeredLoreMatch[] {
  const { allEntries, lastUserInput, recentTurns, alreadyInjectedKeys } = params;
  const defaultScanDepth = Math.max(0, Math.floor(params.defaultScanDepth ?? 3));
  const maxRecursion = Math.max(0, Math.floor(params.maxRecursion ?? 2));
  const scanScope: LoreScanScope = params.scanScope === 'focused' ? 'focused' : 'full';

  const corpusCache = new Map<number, string>();
  const getCorpus = (depth: number): string => {
    let cached = corpusCache.get(depth);
    if (cached === undefined) {
      cached = buildScanCorpus(lastUserInput, recentTurns, depth, scanScope);
      corpusCache.set(depth, cached);
    }
    return cached;
  };

  const triggeredKeySet = new Set<string>();
  const allMatches: TriggeredLoreMatch[] = [];

  // Pass 0: scan against user input + per-entry / default turn history depth
  const pass0Matches: TriggeredLoreMatch[] = [];
  for (const item of allEntries) {
    const { entry } = item;
    if (!entry.enabled || entry.constant) continue;
    if (alreadyInjectedKeys.has(item.key)) continue;
    if (entry.keys.length === 0) continue;

    const depth = resolveEntryScanDepth(entry, defaultScanDepth);
    const corpus = getCorpus(depth);
    if (!corpus.trim()) continue;

    const matchedKeys = findMatchedPrimaryKeys(entry, corpus);
    if (matchedKeys.length === 0) continue;
    if (!evaluateSelectiveLogic(entry, corpus)) continue;

    const directInputHit =
      Boolean(lastUserInput.trim()) && findMatchedPrimaryKeys(entry, lastUserInput).length > 0;

    const match: TriggeredLoreMatch = {
      key: item.key,
      source: item.source,
      entry,
      matchedKeys,
      recursionDepth: 0,
      directInputHit,
    };
    triggeredKeySet.add(item.key);
    pass0Matches.push(match);
    allMatches.push(match);
  }

  // Recursion passes 1..maxRecursion: scan against previous pass's entry contents
  let prevPassMatches = pass0Matches;
  for (let recDepth = 1; recDepth <= maxRecursion; recDepth += 1) {
    const recursionCorpus = prevPassMatches
      .filter((m) => !m.entry.preventRecursion)
      .map((m) => m.entry.content)
      .filter((c) => c.trim().length > 0)
      .join('\n\n');

    if (!recursionCorpus.trim()) break;

    const currentPassMatches: TriggeredLoreMatch[] = [];
    for (const item of allEntries) {
      const { entry } = item;
      if (!entry.enabled || entry.constant) continue;
      if (entry.excludeRecursion) continue;
      if (alreadyInjectedKeys.has(item.key) || triggeredKeySet.has(item.key)) continue;
      if (entry.keys.length === 0) continue;

      const matchedKeys = findMatchedPrimaryKeys(entry, recursionCorpus);
      if (matchedKeys.length === 0) continue;
      if (!evaluateSelectiveLogic(entry, recursionCorpus)) continue;

      const match: TriggeredLoreMatch = {
        key: item.key,
        source: item.source,
        entry,
        matchedKeys,
        recursionDepth: recDepth,
        directInputHit: false,
      };
      triggeredKeySet.add(item.key);
      currentPassMatches.push(match);
      allMatches.push(match);
    }

    if (currentPassMatches.length === 0) break;
    prevPassMatches = currentPassMatches;
  }

  // Sort by entry.order ascending, preserving pass order (and original entry order) on ties
  allMatches.sort(
    (a, b) => a.entry.order - b.entry.order || a.recursionDepth - b.recursionDepth,
  );
  return allMatches;
}

/**
 * Budget-enforced worldbook trigger scanner:
 * Prioritizes Pass-0 direct user-input hits > Pass-0 history hits > Recursion passes
 * (then `entry.order` ascending). Entries overflowing per-turn or per-arc token budgets
 * are deferred into compact 1-line `rp_search_lore` hints instead of flooding context.
 */
export function scanTriggeredLoreWithBudget(params: {
  allEntries: AnnotatedLoreEntry[];
  lastUserInput: string;
  recentTurns: StoryTurn[];
  alreadyInjectedKeys: Set<string>;
  defaultScanDepth?: number;
  maxRecursion?: number;
  scanScope?: LoreScanScope;
  /** 0 or undefined = unlimited */
  maxTokensPerTurn?: number;
  /** 0 or undefined = unlimited */
  maxTokensPerArc?: number;
  alreadyUsedArcTokens?: number;
}): BudgetedLoreScanResult {
  const rawMatches = scanTriggeredLoreAdvanced(params);
  if (rawMatches.length === 0) {
    return { admitted: [], deferred: [], admittedTokens: 0 };
  }

  const turnCap =
    typeof params.maxTokensPerTurn === 'number' && params.maxTokensPerTurn > 0
      ? Math.floor(params.maxTokensPerTurn)
      : Infinity;
  const arcCap =
    typeof params.maxTokensPerArc === 'number' && params.maxTokensPerArc > 0
      ? Math.floor(params.maxTokensPerArc)
      : Infinity;
  const usedArc = Math.max(0, Math.floor(params.alreadyUsedArcTokens ?? 0));

  const rankTier = (m: TriggeredLoreMatch): number =>
    m.recursionDepth === 0 ? (m.directInputHit ? 0 : 1) : 1 + m.recursionDepth;

  const prioritized = [...rawMatches].sort(
    (a, b) =>
      rankTier(a) - rankTier(b) ||
      a.entry.order - b.entry.order ||
      a.recursionDepth - b.recursionDepth,
  );

  if (!Number.isFinite(turnCap) && !Number.isFinite(arcCap)) {
    const totalTokens = prioritized.reduce(
      (sum, m) => sum + estimateTextTokens(`### ${m.entry.comment}\n${m.entry.content}`),
      0,
    );
    return { admitted: prioritized, deferred: [], admittedTokens: totalTokens };
  }

  const remainingArc = Math.max(0, arcCap - usedArc);
  const effectiveCap = Math.min(turnCap, remainingArc);
  // Under focused scan, cap indirect history/recursion-only matches (not mentioned in `lastUserInput`)
  // to prevent long DM prose from triggering a full-turn lore avalanche; overflow spills to 1-line hints.
  const historyOnlyCap =
    params.scanScope === 'focused' && Number.isFinite(turnCap)
      ? Math.min(effectiveCap, Math.max(1200, Math.floor(turnCap * 0.4)))
      : effectiveCap;

  const admitted: TriggeredLoreMatch[] = [];
  const deferred: LoreBudgetDeferredItem[] = [];
  let admittedTokens = 0;
  let historyAdmittedTokens = 0;

  for (const m of prioritized) {
    const est = Math.max(1, estimateTextTokens(`### ${m.entry.comment}\n${m.entry.content}`));
    const isDirect = Boolean(m.directInputHit && m.recursionDepth === 0);
    const fitsTurnAndArc = admittedTokens + est <= effectiveCap;
    const fitsHistoryCap = isDirect || historyAdmittedTokens + est <= historyOnlyCap;
    if (fitsTurnAndArc && fitsHistoryCap) {
      admitted.push(m);
      admittedTokens += est;
      if (!isDirect) historyAdmittedTokens += est;
    } else {
      deferred.push({
        key: m.key,
        comment: m.entry.comment || m.key,
        source: m.source,
        estimatedTokens: est,
        matchedKeys: m.matchedKeys,
        recursionDepth: m.recursionDepth,
      });
    }
  }

  // Restore canonical entry.order ascending for admitted entries
  admitted.sort((a, b) => a.entry.order - b.entry.order || a.recursionDepth - b.recursionDepth);
  return { admitted, deferred, admittedTokens };
}

function summarizeLoreContent(content: string, maxLen = 46): string {
  const oneLine = String(content || '')
    .replace(/#+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!oneLine) return '';
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, Math.max(1, maxLen - 1)) + '…';
}

/**
 * Return the worldbook/card namespace prefix for a lore entry key
 * (e.g. `"wb:tts_universe:001"` -> `"wb:tts_universe"`, `"card:c1:u1"` -> `"card:c1"`).
 */
export function getLoreSourceGroupKey(entryKey: string): string {
  const parts = String(entryKey || '').split(':');
  if (parts.length >= 2 && (parts[0] === 'wb' || parts[0] === 'card')) {
    return `${parts[0]}:${parts[1]}`;
  }
  return entryKey;
}

function isHandcraftedLoreTocEntry(item: AnnotatedLoreEntry): boolean {
  const text = `${item.entry.comment || ''}\n${item.entry.content || ''}`;
  if (text.length < 600) return false;
  const mentionsTool = text.includes('rp_search_lore');
  const mentionsIndex = /(目录|索引|导航|TOC|Index)/i.test(text);
  const bullets = text.split('\n').filter((l) => /^\s*[-*]\s+/.test(l));
  if (!mentionsTool || !mentionsIndex || bullets.length < 6) return false;
  // External reference-file maps (e.g. listing `.md` rulebook/appendix paths under `references/`)
  // are NOT worldbook entry TOCs, even if their intro mentions `rp_search_lore`.
  const mdFileBullets = bullets.filter((l) => /\.(?:md|txt|json)\b/i.test(l)).length;
  if (mdFileBullets >= Math.ceil(bullets.length * 0.5)) {
    return false;
  }
  return true;
}

/**
 * Detect which individual worldbook/card source groups (`wb:<id>` / `card:<id>`)
 * already ship their own hand-crafted Worldbook TOC / Layer-2 navigation map, so
 * auto-TOC skips ONLY those covered worldbooks while still indexing any other
 * mounted worldbooks that lack a manual TOC.
 */
export function getHandcraftedTocSourceGroups(
  constantEntries: AnnotatedLoreEntry[],
): Set<string> {
  const covered = new Set<string>();
  for (const item of constantEntries) {
    if (isHandcraftedLoreTocEntry(item)) {
      covered.add(getLoreSourceGroupKey(item.key));
    }
  }
  return covered;
}

/**
 * Detect whether the mounted constant entries already include at least one hand-crafted
 * Worldbook TOC / Layer-2 navigation map (e.g. referencing `rp_search_lore` with
 * many bulleted index lines).
 */
export function hasHandcraftedLoreToc(constantEntries: AnnotatedLoreEntry[]): boolean {
  return getHandcraftedTocSourceGroups(constantEntries).size > 0;
}

function splitPathDirAndBase(filePath: string): { dir: string; base: string } {
  const clean = String(filePath || '').replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (idx < 0) return { dir: '', base: clean };
  return { dir: clean.slice(0, idx), base: clean.slice(idx + 1) };
}

function filenameCarriesTitle(fileName: string, comment: string): boolean {
  const cleanComment = String(comment || '').trim();
  if (!cleanComment) return true;
  const stem = String(fileName || '')
    .replace(/\.[^.]+$/, '')
    .replace(/^\d+[_-]?/, '')
    .trim();
  if (stem.length < 2) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[\s_—–\-·•,，.。、:：;；!！?？()（）【】[\]《》「」『』“”"'/\\|]+/g, '');
  const ns = norm(stem);
  const nc = norm(cleanComment);
  if (!ns || !nc) return false;
  if (ns === nc) return true;
  const prefixLen = Math.min(6, ns.length, nc.length);
  if (
    prefixLen >= 2 &&
    (nc.includes(ns.slice(0, prefixLen)) || ns.includes(nc.slice(0, prefixLen)))
  ) {
    return true;
  }
  let hits = 0;
  for (const ch of ns) {
    if (nc.includes(ch)) hits += 1;
  }
  return hits / ns.length >= 0.55;
}

/**
 * Build a compact static Worldbook Table-of-Contents (TOC) for non-constant
 * enabled entries so the model always knows what lore exists and can fetch details via
 * direct `read_file` (when workspace file paths are provided) or `rp_search_lore`.
 *
 * When `filePathByKey` is provided, entries are grouped by their shared base directory
 * so the long absolute prefix is declared ONCE per worldbook/card and each entry lists
 * only its compact relative filename (appending the comment only for opaque filenames).
 */
export function buildWorldbookToc(
  allEntries: AnnotatedLoreEntry[],
  opts?: {
    excludeKeys?: Set<string>;
    excludeSourceGroups?: Set<string>;
    maxChars?: number;
    /** Optional map from canonical lore key (`wb:id:uid` / `card:id:uid`) to absolute `.md` file path for direct `read_file` */
    filePathByKey?: Map<string, string>;
  },
): { text: string; listedCount: number; totalDynamicCount: number } {
  const excluded = opts?.excludeKeys ?? new Set<string>();
  const excludedGroups = opts?.excludeSourceGroups ?? new Set<string>();
  const filePathByKey = opts?.filePathByKey;
  const hasFilePaths = Boolean(filePathByKey && filePathByKey.size > 0);
  const maxChars = Math.max(400, opts?.maxChars ?? (hasFilePaths ? 12000 : 4200));
  const dynamicEntries = allEntries.filter(
    (item) =>
      item.entry.enabled &&
      !item.entry.constant &&
      !excluded.has(item.key) &&
      !excludedGroups.has(getLoreSourceGroupKey(item.key)),
  );
  if (dynamicEntries.length === 0) {
    return { text: '', listedCount: 0, totalDynamicCount: 0 };
  }

  const header = [
    `## 世界书动态词条目录索引（Worldbook TOC · 共 ${dynamicEntries.length} 条可按需查阅）`,
    hasFilePaths
      ? '> 涉及下列词条的具体设定且当前上下文未展开全文时，将对应**基目录 + 文件名**拼成绝对路径直接并行 `read_file` 精读（不确定词条名时再调 `rp_search_lore({ query })` 或 `grep_search`）：'
      : '> 涉及下列词条的具体设定且当前上下文未展开全文时，鼓励落笔前调用 `rp_search_lore({ query })` 或 `rp_search_lore({ mode: "entry", entryKeys: [...] })` 查阅：',
  ].join('\n');

  const lines: string[] = [header];
  let used = header.length;
  let listed = 0;
  const reserveFooter = 100;

  if (hasFilePaths) {
    interface TocGroup {
      id: string;
      source: string;
      baseDir: string;
      items: Array<{ item: AnnotatedLoreEntry; baseName?: string }>;
    }
    const groups: TocGroup[] = [];
    const groupById = new Map<string, TocGroup>();

    for (const item of dynamicEntries) {
      const directPath = filePathByKey?.get(item.key);
      if (directPath) {
        const { dir, base } = splitPathDirAndBase(directPath);
        const gid = `dir:${dir}`;
        let group = groupById.get(gid);
        if (!group) {
          group = { id: gid, source: item.source, baseDir: dir, items: [] };
          groupById.set(gid, group);
          groups.push(group);
        }
        group.items.push({ item, baseName: base });
      } else {
        const gid = `src:${item.source}`;
        let group = groupById.get(gid);
        if (!group) {
          group = { id: gid, source: item.source, baseDir: '', items: [] };
          groupById.set(gid, group);
          groups.push(group);
        }
        group.items.push({ item });
      }
    }

    let truncated = false;
    for (const group of groups) {
      const groupHeading = group.baseDir
        ? `### ${group.source}（${group.items.length} 条 · 基目录：\`${group.baseDir}\`）`
        : `### ${group.source}（${group.items.length} 条）`;
      let headingEmitted = false;

      for (const { item, baseName } of group.items) {
        const title = item.entry.comment || item.entry.uid;
        const line = baseName
          ? filenameCarriesTitle(baseName, title)
            ? `- \`${baseName}\``
            : `- \`${baseName}\` — ${title}`
          : `- \`${item.key}\` **${title}**`;

        const extraHeadingLen = headingEmitted ? 0 : groupHeading.length + 1;
        if (used + extraHeadingLen + 1 + line.length + reserveFooter > maxChars && listed > 0) {
          const remaining = dynamicEntries.length - listed;
          lines.push(
            `- _…其余 ${remaining} 条已省略，调用 \`rp_search_lore({ mode: "toc", offset: ${listed} })\` 或 \`grep_search\` 可继续定位。_`,
          );
          truncated = true;
          break;
        }
        if (!headingEmitted) {
          lines.push(groupHeading);
          used += 1 + groupHeading.length;
          headingEmitted = true;
        }
        lines.push(line);
        used += 1 + line.length;
        listed += 1;
      }
      if (truncated) break;
    }

    return {
      text: lines.join('\n'),
      listedCount: listed,
      totalDynamicCount: dynamicEntries.length,
    };
  }

  for (const item of dynamicEntries) {
    const keysPreview = item.entry.keys.slice(0, 4).join('/');
    const estK = (estimateTextTokens(item.entry.content) / 1000).toFixed(1);
    const line = `- \`${item.key}\` **${item.entry.comment || item.entry.uid}**${
      keysPreview ? `（${keysPreview}）` : ''
    } [${estK}k tok]`;

    if (used + 1 + line.length + reserveFooter > maxChars && listed > 0) {
      const remaining = dynamicEntries.length - listed;
      lines.push(
        `- _…其余 ${remaining} 条已省略，调用 \`rp_search_lore({ mode: "toc", offset: ${listed} })\` 或关键词检索可继续定位。_`,
      );
      break;
    }
    lines.push(line);
    used += 1 + line.length;
    listed += 1;
  }

  return {
    text: lines.join('\n'),
    listedCount: listed,
    totalDynamicCount: dynamicEntries.length,
  };
}

function sliceAroundBestQueryWindow(
  content: string,
  queryPhrases: string[],
  queryTokens: string[],
  budgetChars: number,
): { text: string; startOffset: number; endOffset: number; truncated: boolean } {
  if (content.length <= budgetChars) {
    return { text: content, startOffset: 0, endOffset: content.length, truncated: false };
  }
  const lower = content.toLowerCase();
  let bestPos = -1;
  for (const ph of queryPhrases) {
    const idx = lower.indexOf(ph);
    if (idx !== -1) {
      bestPos = idx;
      break;
    }
  }
  if (bestPos === -1) {
    for (const tok of queryTokens) {
      const idx = lower.indexOf(tok);
      if (idx !== -1) {
        bestPos = idx;
        break;
      }
    }
  }
  if (bestPos === -1 || bestPos < Math.floor(budgetChars * 0.6)) {
    const end = Math.max(1, budgetChars - 24);
    return {
      text: content.slice(0, end) + '\n…[后续截断]',
      startOffset: 0,
      endOffset: end,
      truncated: true,
    };
  }
  const usable = Math.max(80, budgetChars - 48);
  const start = Math.max(0, bestPos - Math.floor(usable * 0.35));
  const end = Math.min(content.length, start + usable);
  const prefix = start > 0 ? '…[前文省略]\n' : '';
  const suffix = end < content.length ? '\n…[后续截断]' : '';
  return {
    text: `${prefix}${content.slice(start, end)}${suffix}`,
    startOffset: start,
    endOffset: end,
    truncated: true,
  };
}

function resolveEntryByKeyOrTitle(
  allEntries: AnnotatedLoreEntry[],
  rawTarget: string,
): AnnotatedLoreEntry | undefined {
  const target = String(rawTarget || '').trim();
  if (!target) return undefined;
  const qLower = target.toLowerCase();
  return (
    allEntries.find((item) => item.key === target) ||
    allEntries.find((item) => item.entry.uid === target) ||
    allEntries.find((item) => item.entry.comment.trim().toLowerCase() === qLower) ||
    allEntries.find((item) => item.entry.comment.toLowerCase().includes(qLower))
  );
}

/**
 * CJK-aware BM25 hybrid search + TOC browser + batch/intra-entry `charOffset` reader for
 * worldbook & embedded character lore entries (strictly bounded by `maxChars`).
 */
export function searchLoreEntriesHybrid(
  allEntries: AnnotatedLoreEntry[],
  opts: LoreSearchOptions = {},
): LoreSearchResult {
  const mergedQueries = [
    typeof opts.query === 'string' ? opts.query.trim() : '',
    ...(Array.isArray(opts.queries) ? opts.queries.map((q) => String(q || '').trim()) : []),
  ].filter(Boolean);
  const query = Array.from(new Set(mergedQueries)).join(' | ');
  const entryKey = String(opts.entryKey || '').trim();
  const requestedKeys = Array.from(
    new Set(
      [
        ...(Array.isArray(opts.entryKeys) ? opts.entryKeys : []),
        ...(entryKey ? [entryKey] : []),
      ]
        .map((k) => String(k || '').trim())
        .filter(Boolean),
    ),
  );
  const mode = opts.mode || (requestedKeys.length > 0 ? 'entry' : 'search');
  const limit = Math.max(1, Math.min(30, Math.floor(opts.limit ?? (mode === 'toc' ? 20 : 8))));
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const charOffset = Math.max(0, Math.floor(opts.charOffset ?? 0));
  const summaryOnly = Boolean(opts.summaryOnly);
  const maxChars = Math.max(240, Math.min(MAX_SAFE_MCP_RECALL_CHARS, Math.floor(opts.maxChars ?? MAX_SAFE_MCP_RECALL_CHARS)));

  // Mode 1: Direct single- or batch-entry reader with intra-entry charOffset continuation
  if (mode === 'entry') {
    const targetsList = requestedKeys.length > 0 ? requestedKeys : query ? [query] : [];
    if (targetsList.length <= 1) {
      const lookup = targetsList[0] || '';
      const target = resolveEntryByKeyOrTitle(allEntries, lookup);

      if (!target) {
        return {
          totalMatched: 0,
          offset: 0,
          hasMore: false,
          formattedText: `未找到指定世界书词条「${lookup}」。可先调 \`rp_search_lore({ mode: "toc" })\` 或用单个关键词调 \`rp_search_lore({ query: "..." })\` 查阅。`,
        };
      }

      const header = `### ${target.entry.comment || target.entry.uid} [\`${target.key}\` | 来源：${target.source} | keys: ${target.entry.keys.join(', ') || '常驻'}]\n`;
      const body = target.entry.content || '';
      const totalLen = body.length;
      const clampedOffset = Math.min(charOffset, totalLen);
      const footerReserve = 120;
      const sliceBudget = Math.max(120, maxChars - header.length - footerReserve);
      const sliceEnd = Math.min(totalLen, clampedOffset + sliceBudget);
      const sliceText = body.slice(clampedOffset, sliceEnd);
      const hasMoreChars = sliceEnd < totalLen;

      let out = `${header}${clampedOffset > 0 ? `…[自第 ${clampedOffset} 字续读]\n` : ''}${sliceText}`;
      if (hasMoreChars) {
        const footer = `\n\n[分段续读] 已展示 ${clampedOffset}–${sliceEnd}/${totalLen} 字；传 \`mode: "entry", entryKey: "${target.key}", charOffset: ${sliceEnd}\` 续读后半段。`;
        if (out.length + footer.length <= maxChars) {
          out += footer;
        }
      }

      return {
        totalMatched: 1,
        offset: 0,
        hasMore: hasMoreChars,
        ...(hasMoreChars ? { nextCharOffset: sliceEnd } : {}),
        matchedEntries: [
          {
            key: target.key,
            comment: target.entry.comment || target.entry.uid,
            source: target.source,
            estimatedTokens: estimateTextTokens(sliceText),
            summaryOnly: false,
          },
        ],
        formattedText: out,
      };
    }

    // Batch entryKeys reader (deduplicated)
    const resolved: AnnotatedLoreEntry[] = [];
    const seenResolved = new Set<string>();
    const missing: string[] = [];
    for (const reqKey of targetsList) {
      const hit = resolveEntryByKeyOrTitle(allEntries, reqKey);
      if (!hit) {
        missing.push(reqKey);
        continue;
      }
      if (!seenResolved.has(hit.key)) {
        seenResolved.add(hit.key);
        resolved.push(hit);
      }
    }

    if (resolved.length === 0) {
      return {
        totalMatched: 0,
        offset: 0,
        hasMore: false,
        formattedText: `未找到指定的世界书词条：${missing.join('、')}。可调 \`rp_search_lore({ mode: "toc" })\` 浏览完整目录。`,
      };
    }

    const footerReserve = 150;
    const effectiveBudget = Math.max(240, maxChars - footerReserve);
    const sep = '\n\n---\n\n';
    const blocks: string[] = [];
    const shownEntries: Array<{
      key: string;
      comment: string;
      source: string;
      estimatedTokens?: number;
      summaryOnly?: boolean;
    }> = [];
    const truncatedHints: string[] = [];
    const overflowKeys: string[] = [];
    let used = 0;

    // Fair per-entry soft budget when reading multiple long entries together
    const softPerEntry = Math.max(
      360,
      Math.floor((effectiveBudget - sep.length * (resolved.length - 1)) / resolved.length),
    );

    for (let i = 0; i < resolved.length; i++) {
      const item = resolved[i];
      const header = `### ${item.entry.comment || item.entry.uid} [\`${item.key}\` | 来源：${item.source} | keys: ${item.entry.keys.join(', ') || '常驻'}]\n`;
      const body = item.entry.content || '';
      const sepCost = blocks.length > 0 ? sep.length : 0;
      const remainTotal = effectiveBudget - used - sepCost;
      if (remainTotal < header.length + 120 && blocks.length > 0) {
        overflowKeys.push(item.key);
        continue;
      }

      const fullBlock = `${header}${body}`;
      const remainingEntries = resolved.length - i;
      const fairLimit =
        remainingEntries === 1 ? remainTotal : Math.min(remainTotal, Math.max(softPerEntry, Math.floor(remainTotal / remainingEntries)));

      if (fullBlock.length <= fairLimit) {
        blocks.push(fullBlock);
        used += sepCost + fullBlock.length;
        shownEntries.push({
          key: item.key,
          comment: item.entry.comment || item.entry.uid,
          source: item.source,
          estimatedTokens: estimateTextTokens(fullBlock),
          summaryOnly: false,
        });
      } else {
        const bodyBudget = Math.max(80, fairLimit - header.length - 20);
        const end = Math.min(body.length, bodyBudget);
        const snippet = `${header}${body.slice(0, end)}\n…[本条已截断至 ${end}/${body.length} 字]`;
        blocks.push(snippet);
        used += sepCost + snippet.length;
        shownEntries.push({
          key: item.key,
          comment: item.entry.comment || item.entry.uid,
          source: item.source,
          estimatedTokens: estimateTextTokens(snippet),
          summaryOnly: false,
        });
        truncatedHints.push(`\`${item.key}\` 从 charOffset=${end} 续读`);
      }
    }

    let out = blocks.join(sep);
    const notes: string[] = [];
    if (missing.length > 0) {
      notes.push(`未找到：${missing.join('、')}`);
    }
    if (truncatedHints.length > 0) {
      notes.push(`续读全文：${truncatedHints.slice(0, 3).join('；')}`);
    }
    if (overflowKeys.length > 0) {
      notes.push(`预算已满，其余词条请单独查：${overflowKeys.map((k) => `\`${k}\``).join('、')}`);
    }
    if (notes.length > 0) {
      const footer = `\n\n[批量读取提示] ${notes.join(' | ')}`;
      if (out.length + footer.length <= maxChars) {
        out += footer;
      }
    }

    return {
      totalMatched: resolved.length,
      offset: 0,
      hasMore: truncatedHints.length > 0 || overflowKeys.length > 0,
      matchedEntries: shownEntries,
      formattedText: out,
    };
  }

  // Mode 2: TOC browser (optional query filter)
  if (mode === 'toc') {
    const qLower = query.toLowerCase();
    const pool = qLower
      ? allEntries.filter((item) =>
          `${item.key}\n${item.source}\n${item.entry.comment}\n${item.entry.keys.join(' ')}\n${item.entry.content}`
            .toLowerCase()
            .includes(qLower),
        )
      : allEntries;

    if (pool.length === 0) {
      return {
        totalMatched: 0,
        offset,
        hasMore: false,
        formattedText: query ? `世界书目录中未找到包含「${query}」的词条。` : '当前剧目暂无启用中的世界书词条。',
      };
    }

    const slice = pool.slice(offset, offset + limit);
    if (slice.length === 0) {
      return {
        totalMatched: pool.length,
        offset,
        hasMore: false,
        formattedText: `世界书目录共 ${pool.length} 条，当前偏移量 offset=${offset} 已超出范围（可传 \`mode: "toc", offset: 0\` 从头浏览）。`,
      };
    }

    const headerPlaceholder = `### 📚 世界书目录（共 ${pool.length} 条，当前第 ${offset + 1}–${offset + slice.length} 条）`;
    const entryLines: string[] = [];
    let used = headerPlaceholder.length;
    let shown = 0;
    const footerReserve = 110;

    for (const item of slice) {
      const kind = item.entry.constant ? '常驻' : '触发';
      const estK = (estimateTextTokens(item.entry.content) / 1000).toFixed(1);
      const keysStr = item.entry.keys.slice(0, 3).join('/');
      const brief = summarizeLoreContent(item.entry.content, 48);
      const line = `- \`${item.key}\` **${item.entry.comment || item.entry.uid}** [${kind} · ${estK}k tok${keysStr ? ` · ${keysStr}` : ''}] — ${brief}`;
      if (used + 1 + line.length + footerReserve > maxChars && shown > 0) break;
      entryLines.push(line);
      used += 1 + line.length;
      shown += 1;
    }

    const lines: string[] = [
      `### 📚 世界书目录（共 ${pool.length} 条，当前第 ${offset + 1}–${offset + shown} 条）`,
      ...entryLines,
    ];

    const hasMore = offset + shown < pool.length;
    const nextOffset = hasMore ? offset + shown : undefined;
    if (hasMore) {
      lines.push(
        `\n[分页提示] 还有 ${pool.length - (offset + shown)} 条；传 \`mode: "toc", offset: ${nextOffset}\` 翻页，或传 \`mode: "entry", entryKey: "<key>"\` 读全文。`,
      );
    }

    return {
      totalMatched: pool.length,
      offset,
      hasMore,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
      formattedText: lines.join('\n'),
    };
  }

  // Mode 3: CJK-aware BM25 + Title/Key/Exact-Phrase Hybrid Search
  if (!query) {
    return searchLoreEntriesHybrid(allEntries, { ...opts, mode: 'toc' });
  }

  const queryLower = query.toLowerCase();
  const queryTokens = Array.from(new Set(tokenizeForRecall(query)));
  const queryPhrases = Array.from(
    new Set(
      [queryLower, ...queryLower.split(/[\s,，、;；|/]+/).filter(Boolean)].filter(
        (p) => p.length >= 2 || /[\u4e00-\u9fff]/.test(p),
      ),
    ),
  );

  const N = allEntries.length;
  if (N === 0) {
    return {
      totalMatched: 0,
      offset: 0,
      hasMore: false,
      formattedText: `未找到包含「${query}」的世界书词条。`,
    };
  }

  const docTfMaps: Array<Map<string, number>> = new Array(N);
  const docLengths: number[] = new Array(N);
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < N; i++) {
    const e = allEntries[i].entry;
    const text = `${e.comment}\n${e.keys.join(' ')}\n${e.secondaryKeys.join(' ')}\n${e.content}`;
    const toks = tokenizeForRecall(text);
    docLengths[i] = toks.length;
    totalLen += toks.length;
    const tf = new Map<string, number>();
    for (const tok of toks) tf.set(tok, (tf.get(tok) ?? 0) + 1);
    docTfMaps[i] = tf;
    for (const tok of tf.keys()) df.set(tok, (df.get(tok) ?? 0) + 1);
  }

  const avgdl = Math.max(1, totalLen / N);
  const scored: Array<{ item: AnnotatedLoreEntry; score: number }> = [];

  for (let i = 0; i < N; i++) {
    const item = allEntries[i];
    const e = item.entry;
    const tf = docTfMaps[i];
    const norm = 1 - 0.75 + 0.75 * (docLengths[i] / avgdl);
    let score = 0;

    for (const qt of queryTokens) {
      const f = tf.get(qt) ?? 0;
      if (f <= 0) continue;
      const docFreq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * 2.5) / (f + 1.5 * norm));
    }

    const titleLower = (e.comment || '').toLowerCase();
    const keysLower = e.keys.join(' ').toLowerCase();
    const contentLower = (e.content || '').toLowerCase();

    for (const ph of queryPhrases) {
      if (titleLower.includes(ph)) score += 6.0;
      if (keysLower.includes(ph)) score += 5.0;
      if (contentLower.includes(ph)) score += 3.5;
    }

    if (score > 0) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.entry.order - b.item.entry.order);
  if (scored.length === 0) {
    // Never leave the agent with a dead-end empty response: surface fuzzy character-overlap candidates or TOC preview
    const qChars = Array.from(new Set(queryLower.replace(/\s+/g, '').split('').filter((ch) => ch.trim())));
    const fuzzy = allEntries
      .map((item) => {
        const hay = `${item.entry.comment} ${item.entry.keys.join(' ')}`.toLowerCase();
        let hits = 0;
        for (const ch of qChars) {
          if (hay.includes(ch)) hits += 1;
        }
        return { item, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits || a.item.entry.order - b.item.entry.order)
      .slice(0, 6)
      .map((x) => x.item);
    const suggestions = fuzzy.length > 0 ? fuzzy : allEntries.slice(0, 6);
    const suggLines = suggestions.map((item) => {
      const ks = item.entry.keys.slice(0, 3).join('/');
      return `- \`${item.key}\` **${item.entry.comment || item.entry.uid}**${ks ? `（${ks}）` : ''}`;
    });
    return {
      totalMatched: 0,
      offset,
      hasMore: false,
      formattedText: [
        `未精确命中包含「${query}」的世界书词条（当前世界书共 ${allEntries.length} 条）。`,
        suggLines.length > 0 ? `可能相近或可供浏览的目录项：\n${suggLines.join('\n')}` : '',
        `建议：可拆成单个核心专名再搜，或调用 \`rp_search_lore({ mode: "toc" })\` 浏览完整目录，或直接传 \`entryKeys\` 精读。`,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  const page = scored.slice(offset, offset + limit);
  const blocks: string[] = [];
  const shownEntries: Array<{
    key: string;
    comment: string;
    source: string;
    estimatedTokens?: number;
    summaryOnly?: boolean;
  }> = [];
  let used = 0;
  const sep = summaryOnly ? '\n' : '\n\n---\n\n';
  const footerReserve = 120;
  const effectiveBudget = Math.max(120, maxChars - footerReserve);
  let nextCharOffset: number | undefined;
  let singleTruncatedKey: string | undefined;

  for (const { item, score } of page) {
    const e = item.entry;
    let formatted: string;
    if (summaryOnly) {
      const estK = (estimateTextTokens(e.content) / 1000).toFixed(1);
      formatted = `- \`${item.key}\` **${e.comment || e.uid}** (score=${score.toFixed(1)}, ${estK}k tok, keys: ${e.keys.slice(0, 4).join('/') || '常驻'}): ${summarizeLoreContent(e.content, 100)}`;
    } else {
      const header = `### ${e.comment || e.uid} [\`${item.key}\` | keys: ${e.keys.join(', ') || '常驻'}]\n`;
      if (blocks.length === 0 && charOffset > 0) {
        const clamped = Math.min(charOffset, e.content.length);
        const remainBudget = Math.max(80, effectiveBudget - header.length - 30);
        const end = Math.min(e.content.length, clamped + remainBudget);
        formatted = `${header}…[自第 ${clamped} 字续读]\n${e.content.slice(clamped, end)}${end < e.content.length ? '\n…[后续截断]' : ''}`;
        if (end < e.content.length) {
          nextCharOffset = end;
          singleTruncatedKey = item.key;
        }
      } else {
        formatted = `${header}${e.content}`;
      }
    }

    const sepCost = blocks.length > 0 ? sep.length : 0;
    if (used + sepCost + formatted.length <= effectiveBudget) {
      blocks.push(formatted);
      used += sepCost + formatted.length;
      shownEntries.push({
        key: item.key,
        comment: e.comment || e.uid,
        source: item.source,
        estimatedTokens: summaryOnly ? 0 : estimateTextTokens(formatted),
        summaryOnly,
      });
    } else if (blocks.length === 0) {
      const header = `### ${e.comment || e.uid} [\`${item.key}\` | keys: ${e.keys.join(', ') || '常驻'}]\n`;
      const bodyBudget = Math.max(80, effectiveBudget - header.length);
      const windowed = sliceAroundBestQueryWindow(e.content, queryPhrases, queryTokens, bodyBudget);
      const blockText = `${header}${windowed.text}`;
      blocks.push(blockText);
      used = blocks[0].length;
      shownEntries.push({
        key: item.key,
        comment: e.comment || e.uid,
        source: item.source,
        estimatedTokens: summaryOnly ? 0 : estimateTextTokens(blockText),
        summaryOnly,
      });
      if (windowed.truncated && windowed.endOffset < e.content.length) {
        nextCharOffset = windowed.endOffset;
        singleTruncatedKey = item.key;
      }
      break;
    } else {
      break;
    }
  }

  const shownCount = blocks.length;
  const hasMoreEntries = offset + shownCount < scored.length;
  const nextOffset = hasMoreEntries ? offset + shownCount : undefined;
  let text = blocks.join(sep);

  const hints: string[] = [];
  if (singleTruncatedKey && nextCharOffset !== undefined) {
    hints.push(`传 \`mode: "entry", entryKey: "${singleTruncatedKey}", charOffset: ${nextCharOffset}\` 续读本条完整内容`);
  }
  if (hasMoreEntries) {
    hints.push(`共 ${scored.length} 条命中，传 \`offset: ${nextOffset}\` 查看下一页或 \`summaryOnly: true\` 看概览`);
  }
  if (hints.length > 0) {
    const footer = `\n\n[检索提示] ${hints.join('；')}。`;
    if (text.length + footer.length <= maxChars) {
      text += footer;
    }
  }

  return {
    totalMatched: scored.length,
    offset,
    hasMore: hasMoreEntries || nextCharOffset !== undefined,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
    matchedEntries: shownEntries,
    formattedText: text,
  };
}
