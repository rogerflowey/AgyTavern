import type { PanelPriority, PersistedPanelRecord, StoryPanel } from './types.js';

/** Internal `_`-prefixed branch var key storing persisted panel records synced from
 *  `branches/<branchId>/state/panels/*.md` (excluded from raw Campaign Vars JSON dump,
 *  automatically snapshotted per turn & rolled back on Fork/Revert, and cleanly rehydrated
 *  into readable Markdown after `/compact`). */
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

function panelPriorityRank(p: PanelPriority): number {
  if (p === 'core') return 0;
  if (p === 'normal') return 1;
  return 2;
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
    out.push({
      key,
      title,
      content,
      collapsible: rec.collapsible !== false,
      defaultCollapsed: Boolean(rec.defaultCollapsed),
      ...(priority ? { priority } : {}),
      ...(typeof rec.updatedFloor === 'number' ? { updatedFloor: rec.updatedFloor } : {}),
    });
  }
  return out;
}

/**
 * Render persisted panels into a clean Markdown block for SessionStart / post-`/compact`
 * rehydration so the model immediately sees the latest state without bloated JSON.
 * Prioritizes `core` ledgers ahead of `normal` / `low` panels so core canon/character
 * ledgers are never truncated by decorative panels, and lists overflow panels as file pointers.
 */
export function formatPersistedPanelsForRehydration(
  panels: PersistedPanelRecord[],
  maxTotalChars = 18000,
  opts?: {
    panelsDir?: string;
    panelFilePath?: (key: string) => string;
  },
): string {
  if (!panels || panels.length === 0) return '';
  const ordered = panels
    .map((panel, idx) => ({ panel, idx, rank: panelPriorityRank(inferPanelPriority(panel)) }))
    .sort((a, b) => a.rank - b.rank || a.idx - b.idx)
    .map((x) => x.panel);

  const panelsDir = opts?.panelsDir;
  const resolveFile = (key: string) =>
    opts?.panelFilePath
      ? opts.panelFilePath(key)
      : panelsDir
        ? `${panelsDir}/${key}.md`
        : '';

  const blocks: string[] = [];
  const omittedPointers: string[] = [];
  let used = 0;

  for (const p of ordered) {
    const fp = resolveFile(p.key);
    const header = fp
      ? `### ${p.title}（\`key: "${p.key}"\` · 文件：\`${fp}\`）`
      : `### ${p.title}（\`key: "${p.key}"\`）`;
    const body = p.content.trim();
    const block = `${header}\n${body}`;
    if (used + block.length > maxTotalChars) {
      if (blocks.length === 0) {
        const remaining = Math.max(200, maxTotalChars - header.length - 40);
        blocks.push(`${header}\n${body.slice(0, remaining)}\n…[其余面板内容已截断]`);
        used += blocks[0].length;
      } else if (maxTotalChars - used >= header.length + 280 && inferPanelPriority(p) === 'core') {
        const remaining = Math.max(200, maxTotalChars - used - header.length - 40);
        blocks.push(`${header}\n${body.slice(0, remaining)}\n…[其余面板内容已截断]`);
        used = maxTotalChars;
      } else {
        omittedPointers.push(
          fp
            ? `- _[已折叠，未展开] ${p.title}（\`key: "${p.key}"\` · ${body.length} 字；需要完整内容可直接 \`read_file("${fp}")\` 查阅）_`
            : `- _[已折叠，未展开] ${p.title}（\`key: "${p.key}"\` · ${body.length} 字）_`,
        );
      }
      continue;
    }
    blocks.push(block);
    used += block.length;
  }

  if (omittedPointers.length > 0) {
    blocks.push('### 其余持久化面板索引（因重注字符预算已折叠）\n' + omittedPointers.join('\n'));
  }

  const heading = panelsDir
    ? `## 当前持久化状态面板快照（Persisted Panels · 位于 \`${panelsDir}\`，无变化自动继承，有局部变化直接 \`edit_file\` 对应 \`.md\` 文件）`
    : '## 当前持久化状态面板快照（Persisted Panels · 无变化自动继承，有局部变化直接 `edit_file` 对应 `state/panels/<key>.md`）';
  return `${heading}\n${blocks.join('\n\n')}`;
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
