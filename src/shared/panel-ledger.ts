import type { PanelDisplayMode, PanelPriority, PersistedPanelRecord, StoryPanel } from './types.js';

/** Internal `_`-prefixed branch var key storing persisted panel/sheet records synced from
 *  `branches/<branchId>/state/panels/*.md` (excluded from raw visible Campaign Vars JSON dump,
 *  automatically snapshotted per turn & rolled back on Fork/Revert). */
export const PERSISTED_PANELS_VAR_KEY = '_persistedPanels';

/** Internal `_`-prefixed branch var key for the director's private backstage notes synced
 *  from `branches/<branchId>/state/director-notes.md` (never rendered in Reader/TurnBar UI,
 *  snapshotted per turn & rolled back on Fork/Revert, and rehydrated after `/compact`). */
export const DIRECTOR_NOTES_VAR_KEY = '_directorNotes';
export const MAX_DIRECTOR_NOTES_CHARS = 8000;

const CORE_PANEL_RE =
  /(canon|entity|character|ledger|inventory|threads|relationship|info_gap|fact|world_rule|quest|档案|账本|关系网|道具|契约|伏笔|信息差|人物|红线|法则|设定)/i;
const LOW_PANEL_RE = /(hud|decor|theme|css|banner|fx|widget|装饰|外观|背景|立绘)/i;

export function inferPanelPriority(panel: {
  key?: string;
  title?: string;
  priority?: PanelPriority;
}): PanelPriority {
  if (panel.priority === 'core' || panel.priority === 'normal' || panel.priority === 'low') {
    return panel.priority;
  }
  const probe = `${panel.key || ''} ${panel.title || ''}`;
  if (CORE_PANEL_RE.test(probe)) return 'core';
  if (LOW_PANEL_RE.test(probe)) return 'low';
  return 'normal';
}

export function resolvePanelDisplayMode(panel: {
  display?: PanelDisplayMode | string;
}): PanelDisplayMode {
  return panel.display === 'inline' ? 'inline' : 'sheet';
}

export function sortPersistedPanels(panels: PersistedPanelRecord[]): PersistedPanelRecord[] {
  return panels
    .map((panel, idx) => ({ panel, idx }))
    .sort((a, b) => {
      const ao = typeof a.panel.order === 'number' && Number.isFinite(a.panel.order) ? a.panel.order : Number.MAX_SAFE_INTEGER;
      const bo = typeof b.panel.order === 'number' && Number.isFinite(b.panel.order) ? b.panel.order : Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return a.idx - b.idx;
    })
    .map((x) => x.panel);
}

export function readPersistedPanelsFromVars(vars?: Record<string, unknown>): PersistedPanelRecord[] {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return [];
  const raw = vars[PERSISTED_PANELS_VAR_KEY];
  if (!Array.isArray(raw)) return [];
  const out: PersistedPanelRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const key = typeof rec.key === 'string' ? rec.key.trim() : '';
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const content = typeof rec.content === 'string' ? rec.content.trim() : '';
    if (!key || !title || !content || seen.has(key)) continue;
    seen.add(key);
    const priority =
      rec.priority === 'core' || rec.priority === 'normal' || rec.priority === 'low'
        ? rec.priority
        : undefined;
    const display: PanelDisplayMode =
      rec.display === 'inline' ? 'inline' : 'sheet';
    const category =
      typeof rec.category === 'string' && rec.category.trim() ? rec.category.trim() : undefined;
    const order =
      typeof rec.order === 'number' && Number.isFinite(rec.order) ? rec.order : undefined;
    out.push({
      key,
      title,
      content,
      collapsible: rec.collapsible !== false,
      defaultCollapsed: Boolean(rec.defaultCollapsed),
      display,
      ...(category ? { category } : {}),
      ...(order !== undefined ? { order } : {}),
      ...(priority ? { priority } : {}),
      ...(typeof rec.updatedFloor === 'number' ? { updatedFloor: rec.updatedFloor } : {}),
    });
  }
  return sortPersistedPanels(out);
}

/**
 * Extract Markdown headings (`#` / `##` / `###`) from rendered sheet content for
 * instant TOC outline navigation in the Sidecar Sheets workbench.
 */
export function extractMarkdownHeadings(
  text: string,
): Array<{ level: number; text: string; id: string }> {
  const src = String(text || '').replace(/\r\n/g, '\n');
  if (!src) return [];
  const headings: Array<{ level: number; text: string; id: string }> = [];
  let inFence = false;
  let inStyle = false;
  let idx = 0;

  for (const rawLine of src.split('\n')) {
    const trimmed = rawLine.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (/<style\b/i.test(trimmed)) inStyle = true;
    if (inStyle) {
      if (/<\/style>/i.test(trimmed)) inStyle = false;
      continue;
    }
    const mdMatch = /^(#{1,3})\s+(.+?)\s*#*$/.exec(trimmed);
    if (mdMatch) {
      const cleanText = mdMatch[2]
        .replace(/[*_`~]/g, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .trim();
      if (cleanText) {
        headings.push({
          level: mdMatch[1].length,
          text: cleanText,
          id: `sheet-h-${idx++}`,
        });
      }
      continue;
    }
    const htmlMatch = /<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i.exec(trimmed);
    if (htmlMatch) {
      const cleanText = htmlMatch[2].replace(/<[^>]+>/g, '').trim();
      if (cleanText) {
        headings.push({
          level: Number(htmlMatch[1]),
          text: cleanText,
          id: `sheet-h-${idx++}`,
        });
      }
    }
  }
  return headings;
}

/**
 * Render a compact 1-line-per-file directory index of persisted panels/sheets for
 * SessionStart and post-`/compact` rehydration.
 *
 * Intentionally NEVER injects full panel bodies into model context — the director can
 * read or grep any sheet (`state/panels/<key>.md`) on demand with native file tools,
 * eliminating context bloat and character-sheet length limits.
 */
export function formatPersistedPanelsForRehydration(
  panels: PersistedPanelRecord[],
  _maxTotalChars = 18000,
  opts?: {
    panelsDir?: string;
    panelFilePath?: (key: string) => string;
  },
): string {
  if (!panels || panels.length === 0) return '';
  const ordered = sortPersistedPanels(panels);
  const panelsDir = opts?.panelsDir;
  const resolveFile = (key: string) =>
    opts?.panelFilePath
      ? opts.panelFilePath(key)
      : panelsDir
        ? `${panelsDir}/${key}.md`
        : `state/panels/${key}.md`;

  const lines = ordered.map((p) => {
    const fp = resolveFile(p.key);
    const mode = resolvePanelDisplayMode(p);
    const cat = p.category ? ` · ${p.category}` : '';
    const floorTag = typeof p.updatedFloor === 'number' ? ` · #${p.updatedFloor}更新` : '';
    const chars = p.content.trim().length;
    const sizeLabel = chars >= 1000 ? `${(chars / 1000).toFixed(1)}k字` : `${chars}字`;
    return `- **${p.title}**（\`${mode}\`${cat} · ${sizeLabel}${floorTag}）→ \`${fp}\``;
  });

  const heading = panelsDir
    ? `## 当前分支面板与档案目录（位于 \`${panelsDir}\`，正文不自动注入，需查阅或更新时按需 \`read_file\` / \`grep_search\` / \`edit_file\`）`
    : '## 当前分支面板与档案目录（正文不自动注入，需查阅或更新时按需 `read_file` / `grep_search` / `edit_file`）';
  return `${heading}\n${lines.join('\n')}`;
}

export function readDirectorNotesFromVars(vars?: Record<string, unknown>): string {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return '';
  const raw = vars[DIRECTOR_NOTES_VAR_KEY];
  if (typeof raw !== 'string') return '';
  return raw.trim();
}

export function formatDirectorNotesForRehydration(
  notes: string,
  opts?: { directorNotesFile?: string },
): string {
  const clean = String(notes || '').trim();
  if (!clean) return '';
  const bounded =
    clean.length > MAX_DIRECTOR_NOTES_CHARS
      ? `${clean.slice(0, MAX_DIRECTOR_NOTES_CHARS)}\n…[手记超长部分已截断${
          opts?.directorNotesFile ? `，完整内容可直接 read_file("${opts.directorNotesFile}")` : ''
        }]`
      : clean;
  const heading = opts?.directorNotesFile
    ? `## 导演幕后手记（仅导演可见，未向玩家公开 · 位于 \`${opts.directorNotesFile}\`，无变化自动继承，有新打算时直接用 \`edit_file\` / \`write_file\` 更新）`
    : '## 导演幕后手记（仅导演可见，未向玩家公开 · 位于分支 `state/director-notes.md`，无变化自动继承）';
  return `${heading}\n${bounded}`;
}

/**
 * Project a `StoryPanel` into compact LLM-readable plain text / Markdown
 * (used by `history/floors/NNN.md` and `rp_recall_floors`).
 * Prefers explicit `panel.textSummary`; falls back to stripping inline `<style>` / `<svg>`
 * blocks so rich visual UI panels never flood model context on `read_file`.
 */
export function formatPanelForModelText(panel: Pick<StoryPanel, 'content' | 'textSummary'>): string {
  const explicit = typeof panel.textSummary === 'string' ? panel.textSummary.trim() : '';
  if (explicit) return explicit;
  const raw = String(panel.content || '').trim();
  if (!raw) return '';
  if (!/<(?:svg|style)\b/i.test(raw)) {
    return raw;
  }
  const stripped = raw
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, '\n[矢量图已省略]\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|summary)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return stripped || '[可视化面板内容已省略]';
}
