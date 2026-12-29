import { Liquid } from 'liquidjs';
import type { StoryPanel } from './types.js';

/** Internal `_`-prefixed branch var key storing the live incremental state (`hud`).
 *  Mirrored to `branches/<branchId>/state/hud.json`, excluded from raw visible Campaign Vars
 *  JSON dump, automatically snapshotted per turn in `turn.varsSnapshot`, rolled back on
 *  Revert/Fork, and rehydrated cleanly after `/compact`. */
export const LIVE_HUD_VAR_KEY = '_liveHud';

export const MAX_HUD_JSON_BYTES = 32_768;
export const MAX_HUD_DEPTH = 6;
export const MAX_HUD_KEYS_PER_OBJECT = 128;
export const MAX_HUD_ARRAY_LEN = 64;
export const MAX_HUD_KEY_CHARS = 80;
export const MAX_HUD_STRING_CHARS = 2000;

export type HudData = Record<string, unknown>;
export type HudPatchObject = Record<string, unknown>;

export interface ParsedHudPatchInput {
  /** True when the caller explicitly passed `hud` (even if `{}` or only deletions) */
  hasInput: boolean;
  /** Sanitized RFC 7396 JSON Merge Patch object (`null` deletes key/subtree) */
  patch: HudPatchObject;
}

export interface ApplyHudPatchResult {
  nextHud: HudData;
  changed: boolean;
  updatedKeys: string[];
  deletedKeys: string[];
  changedKeys: string[];
}

export interface HudRenderContext {
  prevHud?: HudData | null;
  changedKeys?: string[];
  floor?: number;
  arc?: number;
}

export interface HudTemplateRenderResult {
  output: string;
  error?: string;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const DOT_PATH_KEY_RE = /^[^.\s]+(?:\.[^.\s]+)+$/;

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function cleanHudKey(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, MAX_HUD_KEY_CHARS);
  if (!cleaned || FORBIDDEN_KEYS.has(cleaned)) return '';
  return cleaned;
}

function cleanHudString(raw: string): string {
  return String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim()
    .slice(0, MAX_HUD_STRING_CHARS);
}

function sanitizeStoredValue(val: unknown, depth: number): unknown {
  if (val === null || val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'string') {
    const s = cleanHudString(val);
    return s.length > 0 ? s : undefined;
  }
  if (depth >= MAX_HUD_DEPTH) return undefined;

  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val) {
      if (out.length >= MAX_HUD_ARRAY_LEN) break;
      const clean = sanitizeStoredValue(item, depth + 1);
      if (clean !== undefined) out.push(clean);
    }
    return out;
  }

  if (isPlainObject(val)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count >= MAX_HUD_KEYS_PER_OBJECT) break;
      const key = cleanHudKey(k);
      if (!key) continue;
      const clean = sanitizeStoredValue(v, depth + 1);
      if (clean !== undefined) {
        out[key] = clean;
        count += 1;
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  return undefined;
}

function sanitizePatchValue(val: unknown, depth: number): unknown {
  if (val === null) return null;
  if (val === undefined) return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return Number.isFinite(val) ? val : undefined;
  if (typeof val === 'string') {
    const s = cleanHudString(val);
    // Preserve backwards-compatible convention: empty/whitespace string deletes leaf key
    return s.length > 0 ? s : null;
  }
  if (depth >= MAX_HUD_DEPTH) return undefined;

  if (Array.isArray(val)) {
    const out: unknown[] = [];
    for (const item of val) {
      if (out.length >= MAX_HUD_ARRAY_LEN) break;
      const clean = sanitizeStoredValue(item, depth + 1);
      if (clean !== undefined) out.push(clean);
    }
    return out;
  }

  if (isPlainObject(val)) {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(val)) {
      if (count >= MAX_HUD_KEYS_PER_OBJECT) break;
      const key = cleanHudKey(k);
      if (!key) continue;
      const clean = sanitizePatchValue(v, depth + 1);
      if (clean !== undefined) {
        insertExpandedKey(out, key, clean, depth);
        count += 1;
      }
    }
    return out;
  }

  return undefined;
}

function insertExpandedKey(
  target: Record<string, unknown>,
  key: string,
  val: unknown,
  depth: number,
): void {
  if (DOT_PATH_KEY_RE.test(key)) {
    const segs = key.split('.').map(cleanHudKey).filter(Boolean);
    if (segs.length > 1 && depth + segs.length <= MAX_HUD_DEPTH) {
      let cur = target;
      for (let i = 0; i < segs.length - 1; i += 1) {
        const seg = segs[i];
        if (!isPlainObject(cur[seg])) {
          cur[seg] = {};
        }
        cur = cur[seg] as Record<string, unknown>;
      }
      cur[segs[segs.length - 1]] = val;
      return;
    }
  }
  if (isPlainObject(val) && isPlainObject(target[key])) {
    target[key] = { ...(target[key] as Record<string, unknown>), ...val };
  } else {
    target[key] = val;
  }
}

export function cloneHudData(hud?: HudData | null): HudData {
  if (!isPlainObject(hud)) return {};
  try {
    return structuredClone(hud);
  } catch {
    return JSON.parse(JSON.stringify(hud)) as HudData;
  }
}

/**
 * Safely extract the persisted live HUD JSON object from branch `vars.json`
 * (compatible with both legacy flat `Record<string, string>` and rich nested JSON).
 */
export function readLiveHudFromVars(
  vars?: Record<string, unknown> | null,
): HudData {
  if (!isPlainObject(vars)) return {};
  const raw = vars[LIVE_HUD_VAR_KEY];
  if (!isPlainObject(raw)) return {};
  const sanitized = sanitizeStoredValue(raw, 0);
  return isPlainObject(sanitized) ? sanitized : {};
}

/**
 * Parse raw `args.hud` passed to `rp_commit_turn` (RFC 7396 JSON Merge Patch):
 * - Accepts arbitrary nested JSON objects, numbers, booleans, strings, arrays:
 *   e.g. `{ "pc": { "hp": 9, "maxHp": 10 }, "combat": null }`
 * - Dotted flat keys like `{ "pc.hp": 9 }` expand cleanly into `{ "pc": { "hp": 9 } }`
 *   so Liquid templates can reference `{{ hud.pc.hp }}`.
 * - `null` or `""` deletes a key or entire subtree (`{ "combat": null }`).
 * - Defensively tolerates an array of `"Key: Value"` / `"Key：Value"` strings.
 */
export function normalizeHudPatchInput(raw: unknown): ParsedHudPatchInput {
  if (raw === undefined || raw === null) {
    return { hasInput: false, patch: {} };
  }

  if (Array.isArray(raw)) {
    const patch: HudPatchObject = {};
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const m = /^([^：:]+?)\s*[：:]\s*(.*)$/.exec(item.trim());
      if (!m) continue;
      const key = cleanHudKey(m[1]);
      if (!key) continue;
      const val = cleanHudString(m[2]);
      insertExpandedKey(patch, key, val ? val : null, 0);
    }
    return { hasInput: Object.keys(patch).length > 0, patch };
  }

  if (!isPlainObject(raw)) {
    return { hasInput: false, patch: {} };
  }

  const sanitized = sanitizePatchValue(raw, 0);
  return {
    hasInput: true,
    patch: isPlainObject(sanitized) ? sanitized : {},
  };
}

function deepValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepValuesEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function hudRecordsEqual(
  a?: HudData | null,
  b?: HudData | null,
): boolean {
  return deepValuesEqual(a || {}, b || {});
}

function collectLeafPaths(obj: unknown, prefix: string, out: string[]): void {
  if (isPlainObject(obj)) {
    const entries = Object.entries(obj);
    if (entries.length === 0) {
      if (prefix) out.push(prefix);
      return;
    }
    for (const [k, v] of entries) {
      const next = prefix ? `${prefix}.${k}` : k;
      collectLeafPaths(v, next, out);
    }
    return;
  }
  if (prefix) out.push(prefix);
}

/**
 * Compute sorted leaf dot-paths that changed, were added, or were deleted between two HUD snapshots.
 */
export function computeHudChangedKeys(
  prevHud?: HudData | null,
  nextHud?: HudData | null,
): string[] {
  const prev = isPlainObject(prevHud) ? prevHud : {};
  const next = isPlainObject(nextHud) ? nextHud : {};
  const changed = new Set<string>();

  const diff = (a: Record<string, unknown>, b: Record<string, unknown>, prefix: string) => {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      const p = prefix ? `${prefix}.${k}` : k;
      const inA = Object.prototype.hasOwnProperty.call(a, k);
      const inB = Object.prototype.hasOwnProperty.call(b, k);
      if (inA && !inB) {
        const leaves: string[] = [];
        collectLeafPaths(a[k], p, leaves);
        for (const l of leaves) changed.add(l);
        if (leaves.length === 0) changed.add(p);
      } else if (!inA && inB) {
        const leaves: string[] = [];
        collectLeafPaths(b[k], p, leaves);
        for (const l of leaves) changed.add(l);
        if (leaves.length === 0) changed.add(p);
      } else if (isPlainObject(a[k]) && isPlainObject(b[k])) {
        diff(a[k] as Record<string, unknown>, b[k] as Record<string, unknown>, p);
      } else if (!deepValuesEqual(a[k], b[k])) {
        const leaves: string[] = [];
        collectLeafPaths(b[k], p, leaves);
        if (leaves.length > 0) {
          for (const l of leaves) changed.add(l);
        } else {
          changed.add(p);
        }
      }
    }
  };

  diff(prev, next, '');
  return Array.from(changed);
}

function mergeHudRecursive(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
  prefix: string,
  updatedKeys: string[],
  deletedKeys: string[],
  touchedTopKeys: Set<string>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };

  for (const [rawKey, rawVal] of Object.entries(patch)) {
    const key = cleanHudKey(rawKey);
    if (!key) continue;
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (!prefix) touchedTopKeys.add(key);

    if (rawVal === null || rawVal === '') {
      if (Object.prototype.hasOwnProperty.call(next, key)) {
        const leaves: string[] = [];
        collectLeafPaths(next[key], fullPath, leaves);
        if (leaves.length > 0) deletedKeys.push(...leaves);
        else deletedKeys.push(fullPath);
        delete next[key];
      }
      continue;
    }

    if (rawVal === undefined) continue;

    if (isPlainObject(rawVal)) {
      const existingChild = isPlainObject(next[key]) ? (next[key] as Record<string, unknown>) : {};
      const mergedChild = mergeHudRecursive(
        existingChild,
        rawVal,
        fullPath,
        updatedKeys,
        deletedKeys,
        touchedTopKeys,
      );
      if (Object.keys(mergedChild).length === 0) {
        if (Object.prototype.hasOwnProperty.call(next, key)) {
          delete next[key];
        }
      } else {
        next[key] = mergedChild;
      }
      continue;
    }

    const prevVal = next[key];
    if (!deepValuesEqual(prevVal, rawVal)) {
      next[key] = Array.isArray(rawVal) ? [...rawVal] : rawVal;
      updatedKeys.push(fullPath);
    }
  }

  return next;
}

/**
 * Apply an RFC 7396 JSON Merge Patch onto `baseHud`:
 * - Omitted keys stay intact.
 * - Nested objects merge recursively by key; empty resulting sub-objects are pruned
 *   so `{% if hud.combat %}` becomes falsy when all keys under `combat` are deleted.
 * - Primitives and arrays replace in place.
 * - `null` or `""` deletes the key or entire subtree.
 * - Enforces `MAX_HUD_JSON_BYTES`, evicting oldest untouched top-level keys if needed.
 */
export function applyHudPatch(
  baseHud: HudData,
  patch: HudPatchObject,
): ApplyHudPatchResult {
  const cleanBase = isPlainObject(sanitizeStoredValue(baseHud, 0))
    ? (sanitizeStoredValue(baseHud, 0) as HudData)
    : {};
  const cleanPatch = isPlainObject(sanitizePatchValue(patch, 0))
    ? (sanitizePatchValue(patch, 0) as HudPatchObject)
    : {};

  const updatedKeys: string[] = [];
  const deletedKeys: string[] = [];
  const touchedTopKeys = new Set<string>();

  const nextHud = mergeHudRecursive(
    cleanBase,
    cleanPatch,
    '',
    updatedKeys,
    deletedKeys,
    touchedTopKeys,
  );

  // Enforce MAX_HUD_KEYS_PER_OBJECT & MAX_HUD_JSON_BYTES defensively
  const topKeys = Object.keys(nextHud);
  while (
    topKeys.length > MAX_HUD_KEYS_PER_OBJECT ||
    (topKeys.length > 1 && Buffer.byteLength(JSON.stringify(nextHud), 'utf8') > MAX_HUD_JSON_BYTES)
  ) {
    const evictIdx = topKeys.findIndex((k) => !touchedTopKeys.has(k));
    const idx = evictIdx >= 0 ? evictIdx : 0;
    const [evicted] = topKeys.splice(idx, 1);
    delete nextHud[evicted];
  }

  const changedKeys = computeHudChangedKeys(cleanBase, nextHud);

  return {
    nextHud,
    changed: !hudRecordsEqual(cleanBase, nextHud),
    updatedKeys,
    deletedKeys,
    changedKeys,
  };
}

// ============================================================================
// Sandboxed Liquid Template Engine (Zero-eval AST interpreter, zero FS access)
// ============================================================================

const DISABLED_LIQUID_FS = {
  readFileSync(): string {
    throw new Error('Template filesystem access is disabled');
  },
  async readFile(): Promise<string> {
    throw new Error('Template filesystem access is disabled');
  },
  existsSync(): boolean {
    return false;
  },
  async exists(): Promise<boolean> {
    return false;
  },
  resolve(): string {
    throw new Error('Template filesystem access is disabled');
  },
};

const KNOWN_LIQUID_FILTERS = new Set([
  'abs',
  'append',
  'at_least',
  'at_most',
  'capitalize',
  'ceil',
  'compact',
  'concat',
  'date',
  'default',
  'divided_by',
  'downcase',
  'escape',
  'escape_once',
  'find',
  'find_index',
  'first',
  'floor',
  'group_by',
  'group_by_exp',
  'has',
  'join',
  'json',
  'last',
  'lstrip',
  'map',
  'minus',
  'modulo',
  'newline_to_br',
  'pct',
  'plus',
  'prepend',
  'raw',
  'reject',
  'reject_exp',
  'remove',
  'remove_first',
  'remove_last',
  'replace',
  'replace_first',
  'replace_last',
  'reverse',
  'round',
  'rstrip',
  'size',
  'slice',
  'sort',
  'sort_natural',
  'split',
  'strip',
  'strip_html',
  'strip_newlines',
  'sum',
  'times',
  'truncate',
  'truncatewords',
  'uniq',
  'upcase',
  'url_decode',
  'url_encode',
  'where',
  'where_exp',
]);

function createSandboxedLiquidEngine(): Liquid {
  const engine = new Liquid({
    strictVariables: false,
    strictFilters: false,
    lenientIf: true,
    ownPropertyOnly: true,
    jsTruthy: true,
    relativeReference: false,
    cache: 128,
    fs: DISABLED_LIQUID_FS,
  });

  /**
   * Percentage helper: `{{ hud.pc.hp | pct: hud.pc.maxHp }}` -> clamped integer 0..100
   * (safe divide-by-zero for HTML/CSS progress bars).
   */
  engine.registerFilter('pct', (val: unknown, max: unknown) => {
    const n = Number(val);
    const m = Number(max);
    if (!Number.isFinite(n) || !Number.isFinite(m) || m <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((n / m) * 100)));
  });

  return engine;
}

const liquidEngine = createSandboxedLiquidEngine();

const LEGACY_HUD_FALLBACK_RE =
  /\{\{\s*(hud\.[^{}\r\n|]+?)\s*\|([^{}\r\n|]*)\}\}/g;

/**
 * Backwards-compatibility preprocessor: converts legacy `{{hud.防线|-}}` and
 * `{{hud.战场态势|非战斗}}` fallback tokens into standard Liquid
 * `{{ hud.防线 | default: "-" }}`, while leaving real Liquid filter pipelines
 * (`{{ hud.pc.hp | default: "-" }}`, `{{ hud.pc.hp | pct: hud.pc.maxHp }}`, etc.) untouched.
 */
function preprocessLegacyHudTokens(template: string): string {
  if (!template.includes('|') || !template.includes('hud.')) return template;
  return template.replace(LEGACY_HUD_FALLBACK_RE, (full, expr: string, rawRhs: string) => {
    const rhs = String(rawRhs ?? '').trim();
    if (!rhs) {
      return `{{ ${expr.trim()} | default: "-" }}`;
    }
    const filterNameMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)(?:\s*:|\s*$)/.exec(rhs);
    if (filterNameMatch && KNOWN_LIQUID_FILTERS.has(filterNameMatch[1].toLowerCase())) {
      return full;
    }
    return `{{ ${expr.trim()} | default: ${JSON.stringify(rhs)} }}`;
  });
}

/**
 * Render a Liquid template against the branch's live `hud` JSON state.
 * Context variables exposed to templates:
 * - `hud`: live JSON state object (nested objects, numbers, booleans, arrays, strings)
 * - `prev`: previous turn's `hud` object (optional)
 * - `changed`: array of dot-paths modified on this turn (e.g. `["pc.hp"]`)
 * - `floor`: current floor number
 * - `arc`: current arc number
 *
 * Zero-copy fast path when neither `{{` nor `{%` is present. Never throws.
 */
export function renderHudTemplate(
  text: string,
  hud?: HudData | null,
  ctx?: HudRenderContext,
): HudTemplateRenderResult {
  const src = String(text ?? '');
  if (!src.includes('{{') && !src.includes('{%')) {
    return { output: src };
  }
  const normalized = preprocessLegacyHudTokens(src);
  const scope = {
    hud: isPlainObject(hud) ? hud : {},
    prev: isPlainObject(ctx?.prevHud) ? ctx!.prevHud : {},
    changed: Array.isArray(ctx?.changedKeys) ? ctx!.changedKeys : [],
    floor: typeof ctx?.floor === 'number' ? ctx.floor : 0,
    arc: typeof ctx?.arc === 'number' ? ctx.arc : 1,
  };
  try {
    const rendered = liquidEngine.parseAndRenderSync(normalized, scope);
    return { output: typeof rendered === 'string' ? rendered : String(rendered ?? '') };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { output: src, error: msg };
  }
}

/**
 * Interpolate Liquid `{{ hud.* }}` / `{% if hud.* %}` / `{% for ... %}` expressions
 * (and legacy `{{hud.<key>|<fallback>}}` syntax) in template text.
 */
export function interpolateHudTemplate(
  text: string,
  hud?: HudData | null,
  ctx?: HudRenderContext,
): string {
  return renderHudTemplate(text, hud, ctx).output;
}

/**
 * Render interpolated copies of `StoryPanel[]` against the current live HUD without
 * mutating the underlying raw persisted templates stored in `state/panels/*.md` or `vars._persistedPanels`.
 */
export function interpolatePanelsWithHud(
  panels: StoryPanel[],
  hud?: HudData | null,
  ctx?: HudRenderContext,
): StoryPanel[] {
  if (!Array.isArray(panels) || panels.length === 0) return [];
  return panels.map((panel) => {
    const titleRes = renderHudTemplate(panel.title, hud, ctx);
    const contentRes = renderHudTemplate(panel.content, hud, ctx);
    const errMsg = titleRes.error || contentRes.error;
    const nextTitle = titleRes.output;
    const nextContent = errMsg
      ? `${contentRes.output}\n\n> ⚠️ Liquid 模板渲染错误：${errMsg}`
      : contentRes.output;
    if (nextTitle === panel.title && nextContent === panel.content) {
      return panel;
    }
    return {
      ...panel,
      title: nextTitle,
      content: nextContent,
    };
  });
}

/**
 * Flatten a potentially nested `HudData` object into concise `path=value` entries
 * for compact single-line history projections, recall snippets, and handoff tails.
 */
export function formatHudInlineSummary(
  hud?: HudData | null,
  maxItems = 20,
  maxChars = 600,
): string {
  if (!isPlainObject(hud)) return '';
  const bits: string[] = [];

  const visit = (val: unknown, prefix: string) => {
    if (bits.length >= maxItems) return;
    if (val === null || val === undefined) return;
    if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
      const s = String(val).replace(/\s+/g, ' ').trim();
      if (s && prefix) bits.push(`${prefix}=${s}`);
      return;
    }
    if (Array.isArray(val)) {
      const rendered = val
        .map((item) =>
          isPlainObject(item)
            ? Object.entries(item)
                .map(([ik, iv]) => `${ik}:${String(iv)}`)
                .join('/')
            : String(item),
        )
        .filter(Boolean)
        .join(', ');
      if (rendered && prefix) bits.push(`${prefix}=[${rendered}]`);
      return;
    }
    if (isPlainObject(val)) {
      for (const [k, v] of Object.entries(val)) {
        if (bits.length >= maxItems) break;
        visit(v, prefix ? `${prefix}.${k}` : k);
      }
    }
  };

  visit(hud, '');
  const joined = bits.join(' | ');
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 1)}…`;
}

/**
 * Format the branch's live `hud` JSON state into a compact Markdown block for
 * SessionStart and post-`/compact` rehydration.
 */
export function formatLiveHudForRehydration(
  hud?: HudData | null,
  opts?: { hudFile?: string; maxChars?: number },
): string {
  if (!isPlainObject(hud) || Object.keys(hud).length === 0) return '';
  const maxChars = opts?.maxChars ?? 6000;
  let serialized = JSON.stringify(hud, null, 2);
  if (serialized.length > maxChars) {
    serialized =
      serialized.slice(0, maxChars - 60) +
      `\n…[hud JSON 较长已截断${opts?.hudFile ? `，完整内容请 read_file("${opts.hudFile}")` : ''}]`;
  }
  const locHint = opts?.hudFile ? ` · 镜像文件 \`${opts.hudFile}\`` : '';
  return [
    `## 当前实时状态数据（\`hud\`${locHint} · 增量传 \`rp_commit_turn.hud\`，RFC 7396 递归合并，传 \`null\` 删除键或整棵子树；前端不强制渲染，由面板 Liquid 模板自由引用 \`{{ hud.* }}\`）`,
    '```json',
    serialized,
    '```',
  ].join('\n');
}
