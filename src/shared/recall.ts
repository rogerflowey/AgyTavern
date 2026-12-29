import type { RpMode, StoryTurn } from './types.js';
import { formatPanelForModelText } from './panel-ledger.js';
import { formatHudInlineSummary } from './hud-state.js';

export const MAX_SAFE_MCP_RECALL_CHARS = 3400;

export type FloorCoord = number | [number, number];

export interface RecallOptions {
  floors?: FloorCoord[];
  fromFloor?: number;
  toFloor?: number;
  arc?: number;
  query?: string;
  starredOnly?: boolean;
  mode?: RpMode;
  /** Default 1 when query is set, 0 when explicit coords */
  contextWindow?: number;
  /** Default 12 */
  limit?: number;
  /** Zero-based hit offset for paginating large result sets (default 0) */
  offset?: number;
  /** Intra-hit character offset for continuing long single-floor prose beyond maxChars (default 0) */
  charOffset?: number;
  /** When true (default when query is set), center truncated single-floor excerpts around matched terms */
  excerptAroundQuery?: boolean;
  /** When true, render compact 1-line summary + brief excerpt per hit */
  summaryOnly?: boolean;
  /** When true, include each recalled floor's saved `panels` snapshots verbatim */
  includePanels?: boolean;
  /** Default 12000 (MCP rp_recall_floors caps at MAX_SAFE_MCP_RECALL_CHARS = 3400) */
  maxChars?: number;
}

export interface RecallHit {
  turn: StoryTurn;
  score: number;
  reason: 'coord' | 'match' | 'window';
  matchedTerms?: string[];
}

export interface RecallResult {
  hits: RecallHit[];
  totalMatched: number;
  totalCandidates: number;
  offset: number;
  hasMore: boolean;
  nextOffset?: number;
  /** Exact character offset to resume reading a truncated single floor */
  nextCharOffset?: number;
  truncatedByBudget: boolean;
  usedChars: number;
  formattedText: string;
}

const BM25_K1 = 1.5;
const BM25_B = 0.75;
const EXACT_PHRASE_BOOST = 4.0;
const TOKEN_REGEX = /[a-z0-9_]{2,}|[\u4e00-\u9fff]+/g;
const CJK_CHAR_REGEX = /[\u4e00-\u9fff]/;

/**
 * CJK-aware tokenizer:
 * - Lowercase ASCII words `[a-z0-9_]{2,}`
 * - CJK runs `[\u4e00-\u9fff]+` emitted as 2-grams (or 1-gram if length === 1)
 */
export function tokenizeForRecall(text: string): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  const tokens: string[] = [];
  let match: RegExpExecArray | null;
  TOKEN_REGEX.lastIndex = 0;

  while ((match = TOKEN_REGEX.exec(lower)) !== null) {
    const chunk = match[0];
    if (CJK_CHAR_REGEX.test(chunk[0])) {
      if (chunk.length === 1) {
        tokens.push(chunk);
      } else {
        for (let i = 0; i < chunk.length - 1; i++) {
          tokens.push(chunk.slice(i, i + 2));
        }
      }
    } else {
      tokens.push(chunk);
    }
  }

  return tokens;
}

/**
 * Parse floor coordinate expressions such as:
 *   "1-3, 7, 12..15" -> [[1, 3], 7, [12, 15]]
 *   "#2~#4，8"       -> [[2, 4], 8]
 * Returns an empty array if the expression is not a pure coordinate expression
 * (so keyword queries like "第3章 怀表" cleanly fall back to text search).
 */
export function parseFloorCoordString(expr: string): FloorCoord[] {
  const trimmed = String(expr || '').trim();
  if (!trimmed) return [];

  // Normalize range operators surrounded by optional whitespace into '-'
  const normalized = trimmed.replace(/\s*(?:\.\.|[-~–—])\s*/g, '-');
  const rawParts = normalized.split(/[,，;；\s]+/).filter(Boolean);
  if (rawParts.length === 0) return [];

  const coords: FloorCoord[] = [];
  const coordPattern = /^#?(\d+)(?:-#?(\d+))?$/;

  for (const part of rawParts) {
    const m = coordPattern.exec(part);
    if (!m) {
      return [];
    }
    const start = Number(m[1]);
    if (!Number.isSafeInteger(start)) return [];
    if (m[2] !== undefined) {
      const end = Number(m[2]);
      if (!Number.isSafeInteger(end)) return [];
      coords.push(start <= end ? [start, end] : [end, start]);
    } else {
      coords.push(start);
    }
  }

  return coords;
}

function buildTurnSearchText(turn: StoryTurn): string {
  const parts: string[] = [
    turn.userMessage || '',
    turn.game || '',
    turn.comment || '',
    turn.starNote || '',
    turn.status?.location || '',
    turn.status?.summary || '',
  ];
  if (turn.tags && typeof turn.tags === 'object') {
    for (const [k, v] of Object.entries(turn.tags)) {
      parts.push(`${k} ${v}`);
    }
  }
  if (turn.hud && typeof turn.hud === 'object') {
    const hudText = formatHudInlineSummary(turn.hud, 64, 2000);
    if (hudText) parts.push(hudText);
  }
  return parts.filter(Boolean).join('\n');
}

function extractQueryPhrases(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];

  const set = new Set<string>();
  const isUsefulPhrase = (p: string): boolean =>
    p.length >= 2 || (p.length === 1 && CJK_CHAR_REGEX.test(p));

  if (isUsefulPhrase(trimmed)) {
    set.add(trimmed);
  }

  const pieces = trimmed.split(/[\s,，、;；|/]+/).filter(Boolean);
  for (const piece of pieces) {
    if (isUsefulPhrase(piece)) {
      set.add(piece);
    }
  }

  return Array.from(set);
}

function matchesFloorCoords(
  floor: number,
  floors?: FloorCoord[],
  fromFloor?: number,
  toFloor?: number,
): boolean {
  if (floors && floors.length > 0) {
    const inAnyCoord = floors.some((coord) => {
      if (typeof coord === 'number') {
        return floor === coord;
      }
      const lo = Math.min(coord[0], coord[1]);
      const hi = Math.max(coord[0], coord[1]);
      return floor >= lo && floor <= hi;
    });
    if (!inAnyCoord) return false;
  }
  if (typeof fromFloor === 'number' && floor < fromFloor) return false;
  if (typeof toFloor === 'number' && floor > toFloor) return false;
  return true;
}

function compareTurnsChronological(a: StoryTurn, b: StoryTurn): number {
  return a.arc - b.arc || a.floor - b.floor || a.timestamp.localeCompare(b.timestamp);
}

function formatSingleHit(hit: RecallHit, summaryOnly = false, includePanels = false): string {
  const { turn, score, reason, matchedTerms } = hit;
  const metaBits: string[] = [reason];
  if (reason === 'match') {
    metaBits.push(`score=${score.toFixed(2)}`);
    if (matchedTerms && matchedTerms.length > 0) {
      metaBits.push(`matched: ${matchedTerms.slice(0, 6).join(', ')}`);
    }
  }
  if (turn.mode === 'chat') {
    metaBits.push('OOC');
  }

  const starSuffix = turn.starred
    ? ` ⭐${turn.starNote ? ` ${turn.starNote}` : ''}`
    : '';

  if (summaryOnly) {
    const loc = turn.status?.location ? `[${turn.status.location}] ` : '';
    const rawExcerpt = (turn.status?.summary || turn.game || turn.userMessage || '')
      .replace(/\s+/g, ' ')
      .trim();
    const excerpt = rawExcerpt.length > 180 ? `${rawExcerpt.slice(0, 179)}…` : rawExcerpt;
    return `- **[Arc ${turn.arc} · #${turn.floor}]** (${metaBits.join(' | ')})${starSuffix}: ${loc}${excerpt || '(无文本)'}`;
  }

  const lines: string[] = [
    `### [Arc ${turn.arc} · #${turn.floor}] (${metaBits.join(' | ')})${starSuffix}`,
  ];

  const statusBits: string[] = [];
  if (turn.status?.timeOfDay) statusBits.push(turn.status.timeOfDay);
  if (turn.status?.location) statusBits.push(turn.status.location);
  if (turn.status?.mood) statusBits.push(`情绪: ${turn.status.mood}`);
  if (turn.status?.summary) statusBits.push(turn.status.summary);
  if (statusBits.length > 0) {
    lines.push(`- **状态**: ${statusBits.join(' · ')}`);
  }

  if (turn.tags && Object.keys(turn.tags).length > 0) {
    const tagStr = Object.entries(turn.tags)
      .map(([k, v]) => `${k}=${v}`)
      .join(' | ');
    lines.push(`- **标签**: ${tagStr}`);
  }

  if (turn.hud && Object.keys(turn.hud).length > 0) {
    const hudStr = formatHudInlineSummary(turn.hud);
    if (hudStr) lines.push(`- **实时状态 (HUD)**: ${hudStr}`);
  }

  if (turn.userMessage?.trim()) {
    lines.push(`- **输入**: ${turn.userMessage.trim()}`);
  }

  if (turn.game?.trim()) {
    lines.push(`- **正文**:\n${turn.game.trim()}`);
  }

  if (turn.comment?.trim()) {
    lines.push(`- **备注**: ${turn.comment.trim()}`);
  }

  if (Array.isArray(turn.panels) && turn.panels.length > 0) {
    if (includePanels) {
      lines.push('- **该楼面板快照**:');
      for (const p of turn.panels) {
        const keyPart = p.key ? ` (\`${p.key}\`)` : '';
        lines.push(`#### ${p.title}${keyPart}\n${formatPanelForModelText(p)}`);
      }
    } else {
      const panelNames = turn.panels
        .map((p) => (p.key ? `\`${p.key}\`(${p.title})` : p.title))
        .join('、');
      lines.push(`- **附带面板**: ${panelNames}（需查看该楼面板内容可传 \`includePanels: true\`）`);
    }
  }

  return lines.join('\n');
}

function truncateTextToBudget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const suffix = '\n…[truncated]';
  if (maxChars <= suffix.length) {
    return text.slice(0, maxChars);
  }
  return text.slice(0, maxChars - suffix.length) + suffix;
}

function sliceFormattedHitWithOptions(params: {
  formatted: string;
  budget: number;
  charOffset: number;
  queryPhrases: string[];
  queryTokens: string[];
  excerptAroundQuery: boolean;
}): { text: string; truncated: boolean; nextCharOffset?: number } {
  const { formatted, budget, charOffset, queryPhrases, queryTokens, excerptAroundQuery } = params;
  const totalLen = formatted.length;
  if (charOffset <= 0 && totalLen <= budget) {
    return { text: formatted, truncated: false };
  }

  // Explicit intra-floor continuation via charOffset
  if (charOffset > 0) {
    const start = Math.min(charOffset, totalLen);
    const headerEnd = formatted.indexOf('\n');
    const titleLine = headerEnd > 0 && headerEnd <= 140 ? formatted.slice(0, headerEnd) : '';
    const prefix = titleLine
      ? `${titleLine}\n…[自第 ${start} 字续读]\n`
      : `…[自第 ${start} 字续读]\n`;
    if (budget <= prefix.length + 24) {
      const end = Math.min(totalLen, start + budget);
      return {
        text: formatted.slice(start, end),
        truncated: end < totalLen,
        ...(end < totalLen ? { nextCharOffset: end } : {}),
      };
    }
    const suffix = '\n…[后续截断]';
    const remaining = totalLen - start;
    if (prefix.length + remaining <= budget) {
      return { text: `${prefix}${formatted.slice(start)}`, truncated: false };
    }
    const take = Math.max(1, budget - prefix.length - suffix.length);
    const end = Math.min(totalLen, start + take);
    return {
      text: `${prefix}${formatted.slice(start, end)}${suffix}`,
      truncated: true,
      ...(end < totalLen ? { nextCharOffset: end } : {}),
    };
  }

  // Query-centered excerpt window when a matched large turn exceeds single-call budget
  if (excerptAroundQuery && (queryPhrases.length > 0 || queryTokens.length > 0) && budget >= 140) {
    const lower = formatted.toLowerCase();
    const headerEnd = formatted.indexOf('\n');
    const titleLine = headerEnd > 0 && headerEnd <= 140 ? formatted.slice(0, headerEnd) : '';
    const searchStart = titleLine ? headerEnd + 1 : 0;

    let bestPos = -1;
    for (const ph of queryPhrases) {
      const idx = lower.indexOf(ph, searchStart);
      if (idx !== -1) {
        bestPos = idx;
        break;
      }
    }
    if (bestPos === -1) {
      for (const tok of queryTokens) {
        const idx = lower.indexOf(tok, searchStart);
        if (idx !== -1) {
          bestPos = idx;
          break;
        }
      }
    }

    if (bestPos !== -1 && bestPos > Math.floor(budget * 0.65)) {
      const leadMarker = titleLine
        ? `${titleLine}\n…[前文省略，定位至关键词命中处]\n`
        : '…[前文省略，定位至关键词命中处]\n';
      const tailMarker = '\n…[后续截断]';
      const usable = budget - leadMarker.length - tailMarker.length;
      if (usable >= 40) {
        const winStart = Math.max(searchStart, bestPos - Math.floor(usable * 0.35));
        const winEnd = Math.min(totalLen, winStart + usable);
        const suffix = winEnd < totalLen ? tailMarker : '';
        return {
          text: `${leadMarker}${formatted.slice(winStart, winEnd)}${suffix}`,
          truncated: true,
          ...(winEnd < totalLen ? { nextCharOffset: winEnd } : {}),
        };
      }
    }
  }

  const suffix = '\n…[truncated]';
  if (budget <= suffix.length) {
    const end = Math.min(totalLen, budget);
    return {
      text: formatted.slice(0, end),
      truncated: end < totalLen,
      ...(end < totalLen ? { nextCharOffset: end } : {}),
    };
  }
  const end = Math.min(totalLen, budget - suffix.length);
  return {
    text: formatted.slice(0, end) + suffix,
    truncated: true,
    ...(end < totalLen ? { nextCharOffset: end } : {}),
  };
}

/**
 * Hybrid floor recall combining explicit floor coordinate lookup,
 * CJK-aware BM25+IDF ranking with exact-phrase boost, ±contextWindow expansion,
 * chronological ordering, and strict maxChars budget enforcement.
 */
export function recallFloorsHybrid(
  allTurns: StoryTurn[],
  opts: RecallOptions = {},
): RecallResult {
  const limit = Math.max(1, opts.limit ?? 12);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));
  const charOffset = Math.max(0, Math.floor(opts.charOffset ?? 0));
  const summaryOnly = Boolean(opts.summaryOnly);
  const maxChars = Math.max(1, opts.maxChars ?? 12000);
  const query = (opts.query ?? '').trim();
  const hasQuery = query.length > 0;
  const excerptAroundQuery = opts.excerptAroundQuery ?? hasQuery;
  const queryTokensForWindow = hasQuery ? Array.from(new Set(tokenizeForRecall(query))) : [];
  const queryPhrasesForWindow = hasQuery ? extractQueryPhrases(query) : [];
  const hasCoords =
    (Array.isArray(opts.floors) && opts.floors.length > 0) ||
    typeof opts.fromFloor === 'number' ||
    typeof opts.toFloor === 'number';

  const contextWindow = Math.max(
    0,
    opts.contextWindow ?? (hasQuery ? 1 : 0),
  );

  // Build chronologically sorted base pool after applying hard scope filters
  const scopedTurns = allTurns
    .filter((t) => {
      if (typeof opts.arc === 'number' && t.arc !== opts.arc) return false;
      if (opts.starredOnly && !t.starred) return false;
      if (opts.mode && t.mode !== opts.mode) return false;
      return true;
    })
    .map((turn, idx) => ({ turn, idx }))
    .sort((a, b) => compareTurnsChronological(a.turn, b.turn) || a.idx - b.idx)
    .map((x) => x.turn);

  if (scopedTurns.length === 0) {
    return {
      hits: [],
      totalMatched: 0,
      totalCandidates: 0,
      offset,
      hasMore: false,
      truncatedByBudget: false,
      usedChars: 0,
      formattedText: '',
    };
  }

  // Map from scopedTurns index -> RecallHit
  const hitByIndex = new Map<number, RecallHit>();
  let totalMatched = 0;

  if (hasQuery) {
    const queryTokens = Array.from(new Set(tokenizeForRecall(query)));
    const queryPhrases = extractQueryPhrases(query);

    // Candidate indices to score (respecting optional coordinate pre-filter)
    const candidateIndices: number[] = [];
    for (let i = 0; i < scopedTurns.length; i++) {
      if (
        !hasCoords ||
        matchesFloorCoords(scopedTurns[i].floor, opts.floors, opts.fromFloor, opts.toFloor)
      ) {
        candidateIndices.push(i);
      }
    }

    const N = candidateIndices.length;
    if (N > 0) {
      const docTexts = new Array<string>(N);
      const docLowers = new Array<string>(N);
      const docTfMaps = new Array<Map<string, number>>(N);
      const docLengths = new Array<number>(N);
      const df = new Map<string, number>();

      let totalDocLen = 0;
      for (let d = 0; d < N; d++) {
        const turn = scopedTurns[candidateIndices[d]];
        const text = buildTurnSearchText(turn);
        docTexts[d] = text;
        docLowers[d] = text.toLowerCase();
        const tokens = tokenizeForRecall(text);
        docLengths[d] = tokens.length;
        totalDocLen += tokens.length;

        const tf = new Map<string, number>();
        for (const tok of tokens) {
          tf.set(tok, (tf.get(tok) ?? 0) + 1);
        }
        docTfMaps[d] = tf;

        for (const tok of tf.keys()) {
          df.set(tok, (df.get(tok) ?? 0) + 1);
        }
      }

      const avgdl = Math.max(1, totalDocLen / N);
      const scored: Array<{ scopedIdx: number; score: number; matchedTerms: string[] }> = [];

      for (let d = 0; d < N; d++) {
        const tf = docTfMaps[d];
        const dl = docLengths[d];
        const norm = 1 - BM25_B + BM25_B * (dl / avgdl);
        let score = 0;
        const matchedSet = new Set<string>();

        for (const qTerm of queryTokens) {
          const termFreq = tf.get(qTerm) ?? 0;
          if (termFreq <= 0) continue;
          const docFreq = df.get(qTerm) ?? 0;
          const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
          score += idf * ((termFreq * (BM25_K1 + 1)) / (termFreq + BM25_K1 * norm));
          matchedSet.add(qTerm);
        }

        const lowerText = docLowers[d];
        for (const phrase of queryPhrases) {
          if (lowerText.includes(phrase)) {
            score += EXACT_PHRASE_BOOST;
            matchedSet.add(phrase);
          }
        }

        if (score > 0) {
          scored.push({
            scopedIdx: candidateIndices[d],
            score,
            matchedTerms: Array.from(matchedSet),
          });
        }
      }

      scored.sort((a, b) => b.score - a.score || a.scopedIdx - b.scopedIdx);
      totalMatched = scored.length;

      const topMatches = scored.slice(0, limit);
      for (const item of topMatches) {
        hitByIndex.set(item.scopedIdx, {
          turn: scopedTurns[item.scopedIdx],
          score: Number(item.score.toFixed(4)),
          reason: 'match',
          matchedTerms: item.matchedTerms,
        });
      }

      if (contextWindow > 0) {
        for (const item of topMatches) {
          for (let offset = -contextWindow; offset <= contextWindow; offset++) {
            if (offset === 0) continue;
            const neighborIdx = item.scopedIdx + offset;
            if (neighborIdx < 0 || neighborIdx >= scopedTurns.length) continue;
            if (!hitByIndex.has(neighborIdx)) {
              hitByIndex.set(neighborIdx, {
                turn: scopedTurns[neighborIdx],
                score: 0,
                reason: 'window',
              });
            }
          }
        }
      }
    }
  } else {
    // Explicit coordinate recall or filter-only listing (e.g. starredOnly / mode / arc)
    const matchedIndices: number[] = [];
    for (let i = 0; i < scopedTurns.length; i++) {
      if (
        !hasCoords ||
        matchesFloorCoords(scopedTurns[i].floor, opts.floors, opts.fromFloor, opts.toFloor)
      ) {
        matchedIndices.push(i);
      }
    }
    totalMatched = matchedIndices.length;

    const selectedIndices = matchedIndices.slice(0, limit);
    for (const idx of selectedIndices) {
      hitByIndex.set(idx, {
        turn: scopedTurns[idx],
        score: 1,
        reason: 'coord',
      });
    }

    if (contextWindow > 0) {
      for (const idx of selectedIndices) {
        for (let offset = -contextWindow; offset <= contextWindow; offset++) {
          if (offset === 0) continue;
          const neighborIdx = idx + offset;
          if (neighborIdx < 0 || neighborIdx >= scopedTurns.length) continue;
          if (!hitByIndex.has(neighborIdx)) {
            hitByIndex.set(neighborIdx, {
              turn: scopedTurns[neighborIdx],
              score: 0,
              reason: 'window',
            });
          }
        }
      }
    }
  }

  if (hitByIndex.size === 0) {
    return {
      hits: [],
      totalMatched,
      totalCandidates: 0,
      offset,
      hasMore: false,
      truncatedByBudget: false,
      usedChars: 0,
      formattedText: '',
    };
  }

  // Prepare candidate entries with pre-formatted text
  interface CandidateEntry {
    scopedIdx: number;
    hit: RecallHit;
    formatted: string;
  }

  const includePanels = Boolean(opts.includePanels);
  const allCandidates: CandidateEntry[] = Array.from(hitByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([scopedIdx, hit]) => ({
      scopedIdx,
      hit,
      formatted: formatSingleHit(hit, summaryOnly, includePanels),
    }));

  // Prioritize primary hits (match/coord by score desc, then chronological) before window hits
  const prioritized = [...allCandidates].sort((a, b) => {
    const aPrimary = a.hit.reason === 'window' ? 0 : 1;
    const bPrimary = b.hit.reason === 'window' ? 0 : 1;
    if (aPrimary !== bPrimary) return bPrimary - aPrimary;
    if (a.hit.score !== b.hit.score) return b.hit.score - a.hit.score;
    return a.scopedIdx - b.scopedIdx;
  });

  const totalCandidates = prioritized.length;
  const pageSlice = offset > 0 ? prioritized.slice(offset) : prioritized;

  const admitted: CandidateEntry[] = [];
  let runningChars = 0;
  let truncatedByBudget = false;
  let nextCharOffset: number | undefined;
  let truncatedFloorNum: number | undefined;
  const sep = summaryOnly ? '\n' : '\n\n';
  const reserveFooterBudget = maxChars >= 240 ? 125 : 0;
  const effectiveBudget = Math.max(1, maxChars - reserveFooterBudget);

  for (const entry of pageSlice) {
    const sepCost = admitted.length > 0 ? sep.length : 0;
    const needed = sepCost + entry.formatted.length;
    if (admitted.length === 0 && charOffset > 0) {
      const sliced = sliceFormattedHitWithOptions({
        formatted: entry.formatted,
        budget: effectiveBudget,
        charOffset,
        queryPhrases: queryPhrasesForWindow,
        queryTokens: queryTokensForWindow,
        excerptAroundQuery: false,
      });
      admitted.push({ ...entry, formatted: sliced.text });
      runningChars = sliced.text.length;
      truncatedByBudget = sliced.truncated;
      nextCharOffset = sliced.nextCharOffset;
      truncatedFloorNum = entry.hit.turn.floor;
      break;
    } else if (runningChars + needed <= effectiveBudget) {
      admitted.push(entry);
      runningChars += needed;
    } else if (admitted.length === 0) {
      // Always keep at least 1 hit, centering around query match or emitting charOffset continuation
      const sliced = sliceFormattedHitWithOptions({
        formatted: entry.formatted,
        budget: effectiveBudget,
        charOffset: 0,
        queryPhrases: queryPhrasesForWindow,
        queryTokens: queryTokensForWindow,
        excerptAroundQuery,
      });
      admitted.push({ ...entry, formatted: sliced.text });
      runningChars = sliced.text.length;
      truncatedByBudget = true;
      nextCharOffset = sliced.nextCharOffset;
      truncatedFloorNum = entry.hit.turn.floor;
      break;
    } else {
      truncatedByBudget = true;
    }
  }

  const hasMoreHits = offset + admitted.length < totalCandidates;
  const hasMore = hasMoreHits || nextCharOffset !== undefined;
  const nextOffset = hasMoreHits ? offset + admitted.length : undefined;

  // Restore chronological order (arc, floor)
  admitted.sort((a, b) => a.scopedIdx - b.scopedIdx);
  let formattedText = admitted.map((e) => e.formatted).join(sep);

  if (hasMore && reserveFooterBudget > 0) {
    const hints: string[] = [];
    if (nextCharOffset !== undefined && truncatedFloorNum !== undefined) {
      hints.push(`传 floors: [${truncatedFloorNum}], charOffset: ${nextCharOffset} 续读本楼后半段`);
    }
    if (hasMoreHits) {
      const remaining = totalCandidates - (offset + admitted.length);
      hints.push(`已展示 ${offset + 1}–${offset + admitted.length}/${totalCandidates} 条（余 ${remaining} 条），传 offset: ${nextOffset} 翻页或 summaryOnly: true 看概览`);
    }
    const footer = `\n\n[分页提示] ${hints.join('；')}。`;
    if (formattedText.length + footer.length <= maxChars) {
      formattedText += footer;
    }
  }

  return {
    hits: admitted.map((e) => e.hit),
    totalMatched,
    totalCandidates,
    offset,
    hasMore,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    ...(nextCharOffset !== undefined ? { nextCharOffset } : {}),
    truncatedByBudget,
    usedChars: formattedText.length,
    formattedText,
  };
}

function escapeTableCell(text: string, maxLen: number): string {
  const compact = String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
  if (!compact) return '-';
  if (compact.length <= maxLen) return compact;
  return compact.slice(0, Math.max(1, maxLen - 1)) + '…';
}

/**
 * Build a concise Markdown anchor table for `/rp-compact` so compaction can cite
 * exact `[#start-#end]` floor anchors, preserve every starred turning point,
 * and retain all OOC consensus turns without omission.
 */
export function buildCompactionAnchorTable(turns: StoryTurn[]): string {
  if (!turns || turns.length === 0) {
    return '## Compaction Anchor Table\n\n_No turns available._';
  }

  const sorted = [...turns].sort(compareTurnsChronological);
  const minFloor = sorted[0].floor;
  const maxFloor = sorted[sorted.length - 1].floor;
  const arcs = Array.from(new Set(sorted.map((t) => t.arc))).sort((a, b) => a - b);
  const starred = sorted.filter((t) => Boolean(t.starred));
  const oocTurns = sorted.filter((t) => t.mode === 'chat');

  const out: string[] = [
    '## Compaction Anchor Table',
    '',
    `- **Floor Range**: \`#${minFloor} ~ #${maxFloor}\` (${sorted.length} turns, Arcs: ${arcs.map((a) => `Arc ${a}`).join(', ')})`,
    `- **Starred Floors**: ${starred.length} | **OOC (chat) Turns**: ${oocTurns.length}`,
    '',
    '### ⭐ Starred Floors',
    '',
  ];

  if (starred.length === 0) {
    out.push('_None_');
  } else {
    out.push('| Floor | Arc | Star Note | Excerpt |');
    out.push('| --- | --- | --- | --- |');
    for (const t of starred) {
      const note = escapeTableCell(t.starNote || '-', 80);
      const excerptSrc = t.status?.summary || t.game || t.userMessage || '';
      const excerpt = escapeTableCell(excerptSrc, 90);
      out.push(`| #${t.floor} | Arc ${t.arc} | ${note} | ${excerpt} |`);
    }
  }

  out.push('', '### 💬 OOC Turns (`mode === "chat"`)', '');
  if (oocTurns.length === 0) {
    out.push('_None_');
  } else {
    out.push('| Floor | Arc | Topic Summary |');
    out.push('| --- | --- | --- |');
    for (const t of oocTurns) {
      const topicParts = [t.userMessage, t.comment || t.game].filter(Boolean).join(' → ');
      out.push(`| #${t.floor} | Arc ${t.arc} | ${escapeTableCell(topicParts, 110)} |`);
    }
  }

  out.push('', '### 📍 Segment Milestones (~10 floors)', '');
  out.push('| Segment | Anchor Floor | Location / Summary |');
  out.push('| --- | --- | --- |');

  const SEGMENT_SIZE = 10;
  for (let i = 0; i < sorted.length; i += SEGMENT_SIZE) {
    const chunk = sorted.slice(i, i + SEGMENT_SIZE);
    const first = chunk[0];
    const last = chunk[chunk.length - 1];
    // Prefer the latest turn in the chunk that has a location or summary; else use chunk end
    const anchor =
      [...chunk].reverse().find((t) => t.status?.location || t.status?.summary) ?? last;
    const loc = anchor.status?.location ? `[${anchor.status.location}] ` : '';
    const desc = anchor.status?.summary || anchor.game || anchor.userMessage || '';
    const segLabel =
      first.floor === last.floor ? `[#${first.floor}]` : `[#${first.floor}-#${last.floor}]`;
    out.push(
      `| \`${segLabel}\` | #${anchor.floor} | ${escapeTableCell(`${loc}${desc}`, 110)} |`,
    );
  }

  return out.join('\n');
}
