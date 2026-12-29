import fs from 'node:fs';
import path from 'node:path';
import {
  formatFrontmatterMarkdown,
  parseFrontmatterMarkdown,
} from './asset-codec.js';
import {
  DIRECTOR_NOTES_VAR_KEY,
  formatPanelForModelText,
  inferPanelPriority,
  MAX_DIRECTOR_NOTES_CHARS,
  PERSISTED_PANELS_VAR_KEY,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
  resolvePanelDisplayMode,
  sortPersistedPanels,
} from './panel-ledger.js';
import { estimateTextTokens } from './lore-engine.js';
import {
  computeHudChangedKeys,
  formatHudInlineSummary,
  hudRecordsEqual,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  readLiveHudFromVars,
  type HudData,
} from './hud-state.js';
import { isPathInside, sanitizeId, type TavernStore } from './storage.js';
import type {
  CampaignBranch,
  CampaignMeta,
  CharacterCardData,
  PanelDisplayMode,
  PanelPriority,
  PersistedPanelRecord,
  StoryPanel,
  StoryTurn,
  WorldbookData,
} from './types.js';

/** Internal `_`-prefixed branch var key capturing arbitrary extra backstage Markdown/text files
 *  authored by the director inside `branches/<branchId>/state/` (outside `director-notes.md`
 *  and `panels/*.md`), enabling lossless Fork/Revert rollback and bundle round-trips. */
export const STATE_EXTRA_FILES_VAR_KEY = '_stateExtraFiles';

const MAX_EXTRA_STATE_FILES = 32;
const MAX_SINGLE_EXTRA_FILE_CHARS = 64_000;
const MAX_TOTAL_EXTRA_FILES_CHARS = 256_000;
const ALLOWED_STATE_TEXT_EXT_RE = /\.(?:md|txt|json|html|yaml|yml)$/i;

export interface DirectorWorkspacePaths {
  dataDir: string;
  refsDir: string;
  stateDir: string;
  panelsDir: string;
  hudFile: string;
  directorNotesFile: string;
  historyDir: string;
  historyIndexFile: string;
  historyFloorsDir: string;
  historyOocFile: string;
  loreDirs: Array<{ label: string; dir: string }>;
  loreFilePaths: Map<string, string>;
}

export interface BranchStateSnapshot {
  initialized: boolean;
  panels: PersistedPanelRecord[];
  directorNotes: string;
  hud?: HudData;
  hasHudFile?: boolean;
  extraFiles: Record<string, string>;
}

export interface OocExcerptRecord {
  index: number;
  userMessage: string;
  assistantReply: string;
}

export function branchStateDir(store: TavernStore, campaignId: string, branchId: string): string {
  return store.assertInDataDir(path.join(store.branchDir(campaignId, branchId), 'state'));
}

export function branchPanelsDir(store: TavernStore, campaignId: string, branchId: string): string {
  return store.assertInDataDir(path.join(branchStateDir(store, campaignId, branchId), 'panels'));
}

export function branchDirectorNotesFile(
  store: TavernStore,
  campaignId: string,
  branchId: string,
): string {
  return store.assertInDataDir(
    path.join(branchStateDir(store, campaignId, branchId), 'director-notes.md'),
  );
}

export function branchHudFile(
  store: TavernStore,
  campaignId: string,
  branchId: string,
): string {
  return store.assertInDataDir(
    path.join(branchStateDir(store, campaignId, branchId), 'hud.json'),
  );
}

export function branchHistoryDir(
  store: TavernStore,
  campaignId: string,
  branchId: string,
): string {
  return store.assertInDataDir(path.join(store.branchDir(campaignId, branchId), 'history'));
}

export function floorMarkdownFilename(floor: number): string {
  const n = Math.max(0, Math.floor(floor));
  return `${String(n).padStart(3, '0')}.md`;
}

export function branchHistoryFloorFile(
  store: TavernStore,
  campaignId: string,
  branchId: string,
  floor: number,
): string {
  return store.assertInDataDir(
    path.join(branchHistoryDir(store, campaignId, branchId), 'floors', floorMarkdownFilename(floor)),
  );
}

export function panelMarkdownFilename(key: string): string {
  return `${sanitizeId(key, 'panel')}.md`;
}

export function readStateExtraFilesFromVars(
  vars?: Record<string, unknown> | null,
): Record<string, string> {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) return {};
  const raw = vars[STATE_EXTRA_FILES_VAR_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const cleanRel = normalizeExtraRelPath(k);
    if (!cleanRel || typeof v !== 'string') continue;
    out[cleanRel] = v;
  }
  return out;
}

function normalizeExtraRelPath(relPath: string): string | null {
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .trim();
  if (!norm || norm.includes('\0')) return null;
  const segments = norm.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  if (norm === 'director-notes.md' || norm === 'hud.json') return null;
  if (segments[0] === 'panels' && segments.length === 2 && norm.endsWith('.md')) return null;
  if (!ALLOWED_STATE_TEXT_EXT_RE.test(norm)) return null;
  return norm;
}

function writeTextIfChangedAtomic(filePath: string, content: string): void {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === content) {
      return;
    }
  } catch {
    // rewrite on read failure
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

function removeEmptyDirsRecursively(dirPath: string, stopAt: string, keepDirs: Set<string>): void {
  if (!fs.existsSync(dirPath)) return;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        removeEmptyDirsRecursively(path.join(dirPath, entry.name), stopAt, keepDirs);
      }
    }
    const resolved = path.resolve(dirPath);
    if (resolved !== path.resolve(stopAt) && !keepDirs.has(resolved)) {
      if (fs.readdirSync(dirPath).length === 0) {
        fs.rmdirSync(dirPath);
      }
    }
  } catch {
    // ignore
  }
}

export function formatPanelWorkspaceMarkdown(panel: PersistedPanelRecord): string {
  const display = resolvePanelDisplayMode(panel);
  const meta: Record<string, unknown> = {
    key: panel.key,
    title: panel.title,
    display,
    collapsible: panel.collapsible !== false,
    defaultCollapsed: Boolean(panel.defaultCollapsed),
  };
  if (panel.category) meta.category = panel.category;
  if (typeof panel.order === 'number' && Number.isFinite(panel.order)) meta.order = panel.order;
  if (panel.priority) meta.priority = panel.priority;
  const body = String(panel.content || '').replace(/\r\n/g, '\n').trim();
  return formatFrontmatterMarkdown(meta, body ? `${body}\n` : '');
}

function parseSimpleYamlFrontmatter(
  rawText: string,
): { meta: Record<string, unknown>; content: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*))?$/.exec(rawText);
  if (!m) return null;
  const meta: Record<string, unknown> = {};
  for (const rawLine of m[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].trim();
    let val = kv[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (val === 'true') meta[key] = true;
    else if (val === 'false') meta[key] = false;
    else if (/^-?\d+$/.test(val)) meta[key] = Number(val);
    else meta[key] = val;
  }
  return { meta, content: m[2] ?? '' };
}

/**
 * Forgivingly parse a panel file inside `state/panels/<key>.md`:
 * supports `---json` frontmatter, simple YAML `---` frontmatter, or plain Markdown
 * (inferring title from leading `# Heading` or filename stem).
 */
export function parsePanelWorkspaceMarkdown(
  rawText: string,
  filename: string,
): PersistedPanelRecord | null {
  const stem = filename.replace(/\.md$/i, '');
  const fallbackKey = sanitizeId(stem, 'panel');
  const trimmedRaw = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!trimmedRaw) return null;

  let meta: Record<string, unknown> = {};
  let body = trimmedRaw;

  if (/^---json\r?\n/.test(trimmedRaw)) {
    try {
      const parsed = parseFrontmatterMarkdown(trimmedRaw, filename);
      meta = parsed.meta;
      body = parsed.content.trim();
    } catch {
      // Fall back to plain markdown below if agent left malformed JSON frontmatter
      body = trimmedRaw;
    }
  } else if (/^---\r?\n/.test(trimmedRaw)) {
    const yamlParsed = parseSimpleYamlFrontmatter(trimmedRaw);
    if (yamlParsed) {
      meta = yamlParsed.meta;
      body = yamlParsed.content.trim();
    }
  }

  if (!body) return null;

  const key =
    typeof meta.key === 'string' && meta.key.trim()
      ? sanitizeId(meta.key.trim(), fallbackKey)
      : fallbackKey;

  let title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : '';
  if (!title) {
    const h1 = /^#\s+(.+?)\s*$/m.exec(body);
    if (h1 && h1.index === 0) {
      title = h1[1].trim();
      body = body.slice(h1[0].length).trim();
    } else {
      title = key;
    }
  }
  if (!body) return null;

  const priority: PanelPriority | undefined =
    meta.priority === 'core' || meta.priority === 'normal' || meta.priority === 'low'
      ? (meta.priority as PanelPriority)
      : undefined;

  const display: PanelDisplayMode =
    meta.display === 'inline' || meta.placement === 'inline' || meta.inline === true
      ? 'inline'
      : 'sheet';

  const category =
    typeof meta.category === 'string' && meta.category.trim() ? meta.category.trim() : undefined;
  const order =
    typeof meta.order === 'number' && Number.isFinite(meta.order) ? meta.order : undefined;

  return {
    key,
    title,
    content: body,
    collapsible: meta.collapsible !== false,
    defaultCollapsed:
      typeof meta.defaultCollapsed === 'boolean' ? meta.defaultCollapsed : false,
    display,
    ...(category ? { category } : {}),
    ...(order !== undefined ? { order } : {}),
    ...(priority ? { priority } : {}),
  };
}

/**
 * Authoritatively mirror branch `vars.json` (`_persistedPanels`, `_directorNotes`, `_stateExtraFiles`)
 * onto `branches/<branchId>/state/`. Used on initialization, post-commit canonicalization,
 * Fork seeding, UI vars edits, and atomic Revert rollback.
 */
export function writeBranchStateWorkspaceFromVars(
  store: TavernStore,
  campaignId: string,
  branchId: string,
  vars?: Record<string, unknown> | null,
): void {
  const stateDir = branchStateDir(store, campaignId, branchId);
  const panelsDir = branchPanelsDir(store, campaignId, branchId);
  const notesFile = branchDirectorNotesFile(store, campaignId, branchId);
  const hudFile = branchHudFile(store, campaignId, branchId);

  fs.mkdirSync(panelsDir, { recursive: true });

  // 1. director-notes.md (always present so agent can read_file / edit_file immediately)
  const notes = readDirectorNotesFromVars(vars ?? undefined);
  writeTextIfChangedAtomic(notesFile, notes ? `${notes}\n` : '');

  // 1b. hud.json (always present as clean JSON mirror of vars._liveHud)
  const liveHud = readLiveHudFromVars(vars ?? undefined);
  writeTextIfChangedAtomic(hudFile, `${JSON.stringify(liveHud, null, 2)}\n`);

  // 2. panels/<key>.md (sync exact set, deleting stale panels removed on revert or patch)
  const persisted = readPersistedPanelsFromVars(vars ?? undefined);
  const expectedPanelFiles = new Set<string>();
  for (const rec of persisted) {
    const fname = panelMarkdownFilename(rec.key);
    expectedPanelFiles.add(fname);
    writeTextIfChangedAtomic(path.join(panelsDir, fname), formatPanelWorkspaceMarkdown(rec));
  }
  if (fs.existsSync(panelsDir)) {
    for (const f of fs.readdirSync(panelsDir)) {
      if (f.endsWith('.md') && !expectedPanelFiles.has(f)) {
        try {
          fs.unlinkSync(path.join(panelsDir, f));
        } catch {
          // ignore
        }
      }
    }
  }

  // 3. Extra freeform backstage files under state/
  const extraFiles = readStateExtraFilesFromVars(vars ?? undefined);
  const expectedExtraAbs = new Set<string>();
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.resolve(stateDir, rel);
    if (!isPathInside(stateDir, abs)) continue;
    expectedExtraAbs.add(abs);
    writeTextIfChangedAtomic(abs, content);
  }

  // Prune any extra files on disk not in expectedExtraAbs (critical for Revert rollback!)
  const walkPrune = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(full) === path.resolve(panelsDir)) continue;
        walkPrune(full);
      } else if (entry.isFile()) {
        if (
          path.resolve(full) === path.resolve(notesFile) ||
          path.resolve(full) === path.resolve(hudFile)
        ) {
          continue;
        }
        if (!expectedExtraAbs.has(path.resolve(full))) {
          try {
            fs.unlinkSync(full);
          } catch {
            // ignore
          }
        }
      }
    }
  };
  walkPrune(stateDir);
  removeEmptyDirsRecursively(stateDir, stateDir, new Set([path.resolve(panelsDir)]));
}

/**
 * Lazily initialize `branches/<branchId>/state/` from `vars` ONLY if it does not exist yet
 * (never clobbers in-progress director edits during a turn!).
 */
export function ensureBranchStateWorkspace(
  store: TavernStore,
  campaignId: string,
  branchId: string,
  vars?: Record<string, unknown> | null,
): void {
  const stateDir = branchStateDir(store, campaignId, branchId);
  const notesFile = branchDirectorNotesFile(store, campaignId, branchId);
  const panelsDir = branchPanelsDir(store, campaignId, branchId);
  const hudFile = branchHudFile(store, campaignId, branchId);
  if (fs.existsSync(stateDir) && fs.existsSync(notesFile) && fs.existsSync(panelsDir)) {
    if (!fs.existsSync(hudFile)) {
      const resolvedVars = vars ?? store.getCampaignVars(campaignId, branchId);
      const liveHud = readLiveHudFromVars(resolvedVars);
      writeTextIfChangedAtomic(hudFile, `${JSON.stringify(liveHud, null, 2)}\n`);
    }
    return;
  }
  writeBranchStateWorkspaceFromVars(
    store,
    campaignId,
    branchId,
    vars ?? store.getCampaignVars(campaignId, branchId),
  );
}

/**
 * Read the current contents of `branches/<branchId>/state/` from disk.
 */
export function readBranchStateWorkspace(
  store: TavernStore,
  campaignId: string,
  branchId: string,
): BranchStateSnapshot {
  const stateDir = branchStateDir(store, campaignId, branchId);
  const panelsDir = branchPanelsDir(store, campaignId, branchId);
  const notesFile = branchDirectorNotesFile(store, campaignId, branchId);
  const hudFile = branchHudFile(store, campaignId, branchId);

  if (!fs.existsSync(stateDir)) {
    return { initialized: false, panels: [], directorNotes: '', extraFiles: {} };
  }

  let directorNotes = '';
  if (fs.existsSync(notesFile)) {
    try {
      directorNotes = fs.readFileSync(notesFile, 'utf8').trim();
    } catch {
      directorNotes = '';
    }
  }

  let hasHudFile = false;
  let hud: HudData | undefined;
  if (fs.existsSync(hudFile)) {
    hasHudFile = true;
    try {
      const rawText = fs.readFileSync(hudFile, 'utf8').trim();
      if (!rawText) {
        hud = {};
      } else {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          hud = readLiveHudFromVars({ [LIVE_HUD_VAR_KEY]: parsed });
        }
      }
    } catch {
      // ignore malformed hud.json (falls back to vars._liveHud)
      hud = undefined;
    }
  }

  const panels: PersistedPanelRecord[] = [];
  const seenKeys = new Set<string>();
  if (fs.existsSync(panelsDir)) {
    const names = fs
      .readdirSync(panelsDir)
      .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b));
    for (const name of names) {
      const fp = path.join(panelsDir, name);
      try {
        const real = fs.realpathSync(fp);
        const realPanels = fs.realpathSync(panelsDir);
        if (!isPathInside(realPanels, real)) continue;
        const parsed = parsePanelWorkspaceMarkdown(fs.readFileSync(real, 'utf8'), name);
        if (parsed && !seenKeys.has(parsed.key)) {
          seenKeys.add(parsed.key);
          panels.push(parsed);
        }
      } catch {
        // skip unreadable panel file
      }
    }
  }

  const extraFiles: Record<string, string> = {};
  let totalExtraChars = 0;
  const realState = fs.realpathSync(stateDir);
  const walkExtra = (dir: string, depth: number): void => {
    if (depth > 4 || Object.keys(extraFiles).length >= MAX_EXTRA_STATE_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (Object.keys(extraFiles).length >= MAX_EXTRA_STATE_FILES) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(full) === path.resolve(panelsDir)) continue;
        walkExtra(full, depth + 1);
      } else if (entry.isFile()) {
        if (
          path.resolve(full) === path.resolve(notesFile) ||
          path.resolve(full) === path.resolve(hudFile)
        ) {
          continue;
        }
        try {
          const real = fs.realpathSync(full);
          if (!isPathInside(realState, real)) continue;
          const rel = path.relative(realState, real).split(path.sep).join('/');
          const cleanRel = normalizeExtraRelPath(rel);
          if (!cleanRel) continue;
          const content = fs.readFileSync(real, 'utf8');
          const bounded =
            content.length > MAX_SINGLE_EXTRA_FILE_CHARS
              ? content.slice(0, MAX_SINGLE_EXTRA_FILE_CHARS)
              : content;
          if (totalExtraChars + bounded.length > MAX_TOTAL_EXTRA_FILES_CHARS) continue;
          extraFiles[cleanRel] = bounded;
          totalExtraChars += bounded.length;
        } catch {
          // ignore unreadable extra file
        }
      }
    }
  };
  walkExtra(stateDir, 0);

  return {
    initialized: true,
    panels: sortPersistedPanels(panels),
    directorNotes,
    ...(hasHudFile ? { hasHudFile } : {}),
    ...(hud !== undefined ? { hud } : {}),
    extraFiles,
  };
}

function panelRecordsEqual(a: PersistedPanelRecord[], b: PersistedPanelRecord[]): boolean {
  if (a.length !== b.length) return false;
  const mapA = new Map(a.map((p) => [p.key, p]));
  for (const pb of b) {
    const pa = mapA.get(pb.key);
    if (!pa) return false;
    if (
      pa.title.trim() !== pb.title.trim() ||
      pa.content.trim() !== pb.content.trim() ||
      resolvePanelDisplayMode(pa) !== resolvePanelDisplayMode(pb) ||
      (pa.category || '') !== (pb.category || '') ||
      (pa.order ?? null) !== (pb.order ?? null) ||
      (pa.collapsible !== false) !== (pb.collapsible !== false) ||
      Boolean(pa.defaultCollapsed) !== Boolean(pb.defaultCollapsed) ||
      (pa.priority ?? inferPanelPriority(pa)) !== (pb.priority ?? inferPanelPriority(pb))
    ) {
      return false;
    }
  }
  return true;
}

function stringRecordEqual(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Reconcile Agent-Native disk edits in `branches/<branchId>/state/` with optional
 * Reconcile the branch's disk `state/` workspace (`panels/*.md`, `director-notes.md`,
 * extra `notes/*.md`) with optional one-off/ephemeral `rp_commit_turn.panels`.
 */
export function resolveWorkspaceStateForCommit(params: {
  store: TavernStore;
  campaignId: string;
  branchId: string;
  baseVars: Record<string, unknown>;
  /** For amend commits: superseded turn's varsSnapshot (preserved when disk was untouched) */
  amendTargetVars?: Record<string, unknown>;
  isAmend: boolean;
  /** Optional one-off/ephemeral floor panels submitted directly to `rp_commit_turn.panels` */
  submittedPanels: StoryPanel[];
  commitFloor: number;
}): {
  mergedPanels: StoryPanel[];
  updatedSheets: Array<{ key: string; title: string }>;
  nextPersisted: PersistedPanelRecord[];
  nextDirectorNotes: string;
  nextExtraFiles: Record<string, string>;
  diskHud?: HudData;
  diskHudChanged: boolean;
  varsPatch: Record<string, unknown>;
  stateChangedFromDisk: boolean;
} {
  const {
    store,
    campaignId,
    branchId,
    baseVars,
    amendTargetVars,
    isAmend,
    submittedPanels,
    commitFloor,
  } = params;

  const basePersisted = readPersistedPanelsFromVars(baseVars);
  const baseNotes = readDirectorNotesFromVars(baseVars);
  const baseExtra = readStateExtraFilesFromVars(baseVars);
  const baseHud = readLiveHudFromVars(baseVars);

  const disk = readBranchStateWorkspace(store, campaignId, branchId);
  const diskPanelsChanged = disk.initialized && !panelRecordsEqual(disk.panels, basePersisted);
  const diskNotesChanged = disk.initialized && disk.directorNotes.trim() !== baseNotes.trim();
  const diskExtraChanged = disk.initialized && !stringRecordEqual(disk.extraFiles, baseExtra);
  const diskHudChanged =
    disk.initialized && disk.hud !== undefined && !hudRecordsEqual(disk.hud, baseHud);

  // Merge updatedFloor onto disk panels that actually changed or were newly added
  const prevByKey = new Map(basePersisted.map((p) => [p.key, p]));
  const updatedSheets: Array<{ key: string; title: string }> = [];
  const nextPersisted: PersistedPanelRecord[] = diskPanelsChanged
    ? disk.panels.map((p) => {
        const prev = prevByKey.get(p.key);
        const unchanged =
          prev &&
          prev.title.trim() === p.title.trim() &&
          prev.content.trim() === p.content.trim() &&
          resolvePanelDisplayMode(prev) === resolvePanelDisplayMode(p) &&
          (prev.category || '') === (p.category || '') &&
          (prev.order ?? null) === (p.order ?? null) &&
          (prev.collapsible !== false) === (p.collapsible !== false) &&
          Boolean(prev.defaultCollapsed) === Boolean(p.defaultCollapsed) &&
          prev.priority === p.priority;
        if (!unchanged && resolvePanelDisplayMode(p) === 'sheet') {
          updatedSheets.push({ key: p.key, title: p.title });
        }
        return {
          ...p,
          updatedFloor: unchanged ? prev?.updatedFloor : commitFloor,
        };
      })
    : isAmend && amendTargetVars
      ? readPersistedPanelsFromVars(amendTargetVars)
      : basePersisted;

  // Build final per-turn inline panels:
  // - ONLY persisted panels with `display === 'inline'` enter `turn.panels`
  // - Persistent `sheet` panels live in the dedicated Sheets/Dossier workbench (never dumped inline!)
  // - One-off ephemeral `rp_commit_turn.panels` always render inline on this floor
  const inlinePersisted = nextPersisted.filter(
    (rec) => resolvePanelDisplayMode(rec) === 'inline',
  );
  const mergedPanels: StoryPanel[] = inlinePersisted.map((rec) => ({
    key: rec.key,
    title: rec.title,
    content: rec.content,
    display: 'inline',
    collapsible: rec.collapsible,
    defaultCollapsed: rec.defaultCollapsed,
    ...(rec.priority ? { priority: rec.priority } : {}),
  }));
  const seenKeys = new Set(inlinePersisted.map((r) => r.key));
  for (const ep of submittedPanels) {
    if (!ep || !ep.title?.trim() || !ep.content?.trim()) continue;
    const k = ep.key?.trim();
    if (k && seenKeys.has(k)) continue;
    if (k) seenKeys.add(k);
    mergedPanels.push({
      ...(k ? { key: k } : {}),
      title: ep.title.trim(),
      content: ep.content.trim(),
      ...(typeof ep.textSummary === 'string' && ep.textSummary.trim()
        ? { textSummary: ep.textSummary.trim() }
        : {}),
      display: 'inline',
      collapsible: ep.collapsible !== false,
      defaultCollapsed: Boolean(ep.defaultCollapsed),
      ...(ep.priority ? { priority: ep.priority } : {}),
    });
  }

  // Director notes precedence: disk edit > amend target snapshot > base
  let nextDirectorNotes = baseNotes;
  if (diskNotesChanged) {
    nextDirectorNotes = disk.directorNotes.trim().slice(0, MAX_DIRECTOR_NOTES_CHARS * 3);
  } else if (isAmend && amendTargetVars && DIRECTOR_NOTES_VAR_KEY in amendTargetVars) {
    nextDirectorNotes = readDirectorNotesFromVars(amendTargetVars);
  }

  // Extra state files precedence: disk edit > amend target snapshot > base
  let nextExtraFiles = baseExtra;
  if (diskExtraChanged) {
    nextExtraFiles = disk.extraFiles;
  } else if (isAmend && amendTargetVars && STATE_EXTRA_FILES_VAR_KEY in amendTargetVars) {
    nextExtraFiles = readStateExtraFilesFromVars(amendTargetVars);
  }

  const varsPatch: Record<string, unknown> = {};
  if (diskPanelsChanged || !panelRecordsEqual(nextPersisted, basePersisted)) {
    varsPatch[PERSISTED_PANELS_VAR_KEY] = nextPersisted;
  }
  if (diskNotesChanged || nextDirectorNotes !== baseNotes) {
    varsPatch[DIRECTOR_NOTES_VAR_KEY] = nextDirectorNotes;
  }
  if (diskExtraChanged || !stringRecordEqual(nextExtraFiles, baseExtra)) {
    varsPatch[STATE_EXTRA_FILES_VAR_KEY] =
      Object.keys(nextExtraFiles).length > 0 ? nextExtraFiles : null;
  }

  return {
    mergedPanels,
    updatedSheets,
    nextPersisted,
    nextDirectorNotes,
    nextExtraFiles,
    ...(disk.hud !== undefined ? { diskHud: disk.hud } : {}),
    diskHudChanged,
    varsPatch,
    stateChangedFromDisk:
      diskPanelsChanged || diskNotesChanged || diskExtraChanged || diskHudChanged,
  };
}

/**
 * Retroactively re-sync a branch's `state/` workspace onto an already-committed turn
 * during the same user turn (called by `PostToolUse` when a parallel or follow-up
 * `edit_file`/`write_file` finishes *after* `rp_commit_turn`).
 * Preserves one-off ephemeral panels and re-renders Liquid templates against current `hud`.
 */
export function resyncCommittedTurnFromWorkspace(params: {
  store: TavernStore;
  campaignId: string;
  branchId: string;
  turnId: string;
  arcNumber: number;
  ephemeralPanels?: StoryPanel[];
}): { synced: boolean; updatedTurn?: StoryTurn } {
  const { store, campaignId, branchId, turnId, arcNumber } = params;
  const arcTurns = store.readArcTurns(campaignId, arcNumber);
  const targetTurn = arcTurns.find((t) => t.id === turnId);
  if (!targetTurn) {
    return { synced: false };
  }

  const baseVars = store.getCampaignVars(campaignId, branchId);
  const disk = readBranchStateWorkspace(store, campaignId, branchId);
  if (!disk.initialized) {
    return { synced: false };
  }

  const basePersistedKeys = new Set(readPersistedPanelsFromVars(baseVars).map((p) => p.key));
  const diskKeys = new Set(disk.panels.map((p) => p.key));
  const ephemeralPanels: StoryPanel[] = Array.isArray(params.ephemeralPanels)
    ? params.ephemeralPanels
    : (targetTurn.panels || []).filter((p) => {
        const k = p.key?.trim();
        if (!k) return true;
        return !basePersistedKeys.has(k) && !diskKeys.has(k);
      });

  const resolved = resolveWorkspaceStateForCommit({
    store,
    campaignId,
    branchId,
    baseVars,
    isAmend: false,
    submittedPanels: ephemeralPanels,
    commitFloor: targetTurn.floor,
  });

  const extraPatch: Record<string, unknown> = { ...resolved.varsPatch };
  if (resolved.diskHudChanged && resolved.diskHud !== undefined) {
    extraPatch[LIVE_HUD_VAR_KEY] =
      Object.keys(resolved.diskHud).length > 0 ? resolved.diskHud : null;
  }
  if (Object.keys(extraPatch).length > 0) {
    store.mergeCampaignVars(campaignId, extraPatch, branchId);
  }
  const nextVars = store.getCampaignVars(campaignId, branchId);
  const liveHud = resolved.diskHudChanged
    ? readLiveHudFromVars(nextVars)
    : targetTurn.hud ?? readLiveHudFromVars(nextVars);
  const prevHud = readLiveHudFromVars(baseVars);
  const renderedPanels = interpolatePanelsWithHud(resolved.mergedPanels, liveHud, {
    prevHud,
    changedKeys: computeHudChangedKeys(prevHud, liveHud),
    floor: targetTurn.floor,
    arc: targetTurn.arc,
  });

  const existingUpdatedMap = new Map<string, { key: string; title: string }>();
  for (const s of targetTurn.updatedSheets || []) {
    existingUpdatedMap.set(s.key, s);
  }
  for (const s of resolved.updatedSheets) {
    existingUpdatedMap.set(s.key, s);
  }
  const mergedUpdatedSheets = Array.from(existingUpdatedMap.values());

  const updatedTurn = store.updateTurnContent(campaignId, targetTurn.id, {
    ...(Object.keys(liveHud).length > 0 ? { hud: liveHud } : {}),
    panels: renderedPanels,
    ...(mergedUpdatedSheets.length > 0 ? { updatedSheets: mergedUpdatedSheets } : {}),
    varsSnapshot: { ...nextVars },
  });

  return { synced: Boolean(updatedTurn), ...(updatedTurn ? { updatedTurn } : {}) };
}

// ============================================================================
// Read-Only Branch History Projection (`branches/<branchId>/history/`)
// ============================================================================

function formatProjectedFloorMarkdown(turn: StoryTurn, userName: string): string {
  const modeLabel = turn.mode === 'chat' ? 'OOC' : '剧场';
  const starBadge = turn.starred
    ? ` ⭐${turn.starNote ? `（${turn.starNote}）` : ''}`
    : '';
  const revBadge =
    turn.revisionNumber && turn.revisionNumber > 1 ? ` · v${turn.revisionNumber}` : '';

  const lines: string[] = [
    `# 第 #${turn.floor} 楼（第 ${turn.arc} 段 · ${modeLabel}${revBadge}）${starBadge}`,
    '',
  ];

  const metaBits: string[] = [];
  if (turn.status?.timeOfDay) metaBits.push(`时间：${turn.status.timeOfDay}`);
  if (turn.status?.location) metaBits.push(`地点：${turn.status.location}`);
  if (turn.status?.mood) metaBits.push(`情绪：${turn.status.mood}`);
  if (turn.status?.outfit) metaBits.push(`衣着：${turn.status.outfit}`);
  if (turn.status?.summary) metaBits.push(`概要：${turn.status.summary}`);
  if (metaBits.length > 0) {
    lines.push(`- **状态**：${metaBits.join(' · ')}`);
  }

  if (turn.tags && Object.keys(turn.tags).length > 0) {
    const tagStr = Object.entries(turn.tags)
      .map(([k, v]) => `${k}=${v}`)
      .join(' | ');
    lines.push(`- **标签**：${tagStr}`);
  }

  if (turn.hud && Object.keys(turn.hud).length > 0) {
    const hudStr = formatHudInlineSummary(turn.hud);
    if (hudStr) lines.push(`- **实时状态 (HUD)**：${hudStr}`);
  }

  if (turn.userMessage?.trim()) {
    lines.push('', `## ${userName || '玩家'}输入`, '', turn.userMessage.trim());
  }

  if (turn.game?.trim()) {
    lines.push('', '## 正文', '', turn.game.trim());
  }

  if (turn.comment?.trim()) {
    lines.push('', `## ${turn.commentLabel || '导演备注'}`, '', turn.comment.trim());
  }

  if (Array.isArray(turn.panels) && turn.panels.length > 0) {
    lines.push('', '## 本楼面板快照');
    for (const p of turn.panels) {
      const keyTag = p.key ? ` (\`${p.key}\`)` : '';
      lines.push('', `### ${p.title}${keyTag}`, '', formatPanelForModelText(p));
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

function formatProjectedIndexMarkdown(params: {
  campaign: CampaignMeta;
  branch: CampaignBranch;
  turns: StoryTurn[];
  oocCount: number;
}): string {
  const { campaign, branch, turns, oocCount } = params;
  const starredCount = turns.filter((t) => Boolean(t.starred)).length;
  const rangeStr =
    turns.length > 0
      ? `#${turns[0].floor}–#${turns[turns.length - 1].floor}`
      : '尚无楼层';

  const lines: string[] = [
    `# 分支历史索引：${campaign.name} · ${branch.label}`,
    '',
    `- **范围**：${rangeStr}（共 ${turns.length} 楼 · ⭐ 标星 ${starredCount} 楼 · 💬 OOC ${oocCount} 条）`,
    '- **说明**：本目录仅包含当前分支的活态主线（已自动折叠修订旧版并剔除 Revert/其他分叉的废线）；直接 `read_file` 对应 `floors/NNN.md` 即可无截断精读原楼层。',
  ];
  if (oocCount > 0) {
    lines.push('- **场外讨论记录**：见 `ooc.md`');
  }
  lines.push('');

  if (turns.length === 0) {
    lines.push('_当前分支尚无已归档楼层。_');
    return lines.join('\n') + '\n';
  }

  for (const t of turns) {
    const fname = floorMarkdownFilename(t.floor);
    const loc = t.status?.location ? ` · ${t.status.location}` : '';
    const modeTag = t.mode === 'chat' ? ' · OOC' : '';
    const star = t.starred ? ` ⭐${t.starNote ? `[${t.starNote}]` : ''}` : '';
    const rawExcerpt = (t.status?.summary || t.game || t.userMessage || '')
      .replace(/\s+/g, ' ')
      .trim();
    const excerpt = rawExcerpt.length > 100 ? `${rawExcerpt.slice(0, 99)}…` : rawExcerpt;
    const panelsHint =
      Array.isArray(t.panels) && t.panels.length > 0
        ? ` · 面板:[${t.panels.map((p) => p.key || p.title).join(', ')}]`
        : '';
    lines.push(
      `- \`floors/${fname}\` **#${t.floor}**（第 ${t.arc} 段${modeTag}${loc}）${star}：${excerpt || '(无正文)'}${panelsHint}`,
    );
  }

  return lines.join('\n') + '\n';
}

function formatProjectedOocMarkdown(
  campaign: CampaignMeta,
  branch: CampaignBranch,
  chatTurns: StoryTurn[],
  oocExcerpts: OocExcerptRecord[],
): string {
  const lines: string[] = [
    `# 分支 OOC 讨论记录：${campaign.name} · ${branch.label}`,
    '',
  ];
  const seenUsers = new Set<string>();
  let count = 0;

  for (const t of chatTurns) {
    seenUsers.add((t.userMessage || '').trim());
    count += 1;
    lines.push(`## [OOC #${count} · 第 #${t.floor} 楼]`);
    if (t.userMessage?.trim()) lines.push(`- **玩家**：${t.userMessage.trim()}`);
    if (t.game?.trim()) lines.push(`- **导演**：\n${t.game.trim()}`);
    lines.push('');
  }

  for (const ex of oocExcerpts) {
    if (seenUsers.has(ex.userMessage.trim())) continue;
    count += 1;
    lines.push(`## [OOC #${count}]`);
    if (ex.userMessage.trim()) lines.push(`- **玩家**：${ex.userMessage.trim()}`);
    if (ex.assistantReply.trim()) lines.push(`- **导演**：\n${ex.assistantReply.trim()}`);
    lines.push('');
  }

  if (count === 0) {
    lines.push('_当前分支暂无 /ooc 场外讨论记录。_');
  }
  return lines.join('\n').trimEnd() + '\n';
}

/**
 * Materialize/refresh the clean, branch-isolated, amend-folded read-only Markdown view
 * under `branches/<branchId>/history/`. Prunes stale floor files after Revert.
 */
export function syncBranchHistoryProjection(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  allAncestryTurns: StoryTurn[];
  oocExcerpts?: OocExcerptRecord[];
}): void {
  const { store, campaign, branch, allAncestryTurns, oocExcerpts = [] } = params;
  const histDir = branchHistoryDir(store, campaign.id, branch.id);
  const floorsDir = path.join(histDir, 'floors');
  fs.mkdirSync(floorsDir, { recursive: true });

  const sorted = [...allAncestryTurns].sort(
    (a, b) => a.arc - b.arc || a.floor - b.floor || a.timestamp.localeCompare(b.timestamp),
  );

  const expectedFloorFiles = new Set<string>();
  for (const t of sorted) {
    const fname = floorMarkdownFilename(t.floor);
    expectedFloorFiles.add(fname);
    writeTextIfChangedAtomic(
      path.join(floorsDir, fname),
      formatProjectedFloorMarkdown(t, campaign.userName || 'User'),
    );
  }

  // Prune any floor files no longer present on this branch (e.g. after Revert)
  if (fs.existsSync(floorsDir)) {
    for (const f of fs.readdirSync(floorsDir)) {
      if (f.endsWith('.md') && !expectedFloorFiles.has(f)) {
        try {
          fs.unlinkSync(path.join(floorsDir, f));
        } catch {
          // ignore
        }
      }
    }
  }

  const chatTurns = sorted.filter((t) => t.mode === 'chat');
  const seenChat = new Set(chatTurns.map((t) => (t.userMessage || '').trim()));
  const extraOocCount = oocExcerpts.filter((ex) => !seenChat.has(ex.userMessage.trim())).length;
  const totalOocCount = chatTurns.length + extraOocCount;

  writeTextIfChangedAtomic(
    path.join(histDir, 'index.md'),
    formatProjectedIndexMarkdown({
      campaign,
      branch,
      turns: sorted,
      oocCount: totalOocCount,
    }),
  );

  writeTextIfChangedAtomic(
    path.join(histDir, 'ooc.md'),
    formatProjectedOocMarkdown(campaign, branch, chatTurns, oocExcerpts),
  );
}

// ============================================================================
// Worldbook / Embedded Lore File Path Mapping
// ============================================================================

function scanLoreDirForPaths(
  dirPath: string,
  keyPrefix: string,
  out: Map<string, string>,
): void {
  if (!fs.existsSync(dirPath)) return;
  let names: string[];
  try {
    names = fs
      .readdirSync(dirPath)
      .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return;
  }
  for (const name of names) {
    const fp = path.join(dirPath, name);
    try {
      const { meta } = parseFrontmatterMarkdown(fs.readFileSync(fp, 'utf8'), fp);
      const fallbackUid = name.replace(/\.md$/i, '');
      const uid =
        typeof meta.uid === 'string' && meta.uid.trim() ? meta.uid.trim() : fallbackUid;
      out.set(`${keyPrefix}:${uid}`, fp);
    } catch {
      // ignore malformed entry files
    }
  }
}

/**
 * Build a map from canonical lore key (`card:<cardId>:<uid>` / `wb:<wbId>:<uid>`)
 * to its exact absolute `.md` file path on disk.
 */
export function collectLoreEntryFilePaths(
  store: TavernStore,
  card: CharacterCardData | null,
  worldbooks: WorldbookData[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (card) {
    scanLoreDirForPaths(path.join(store.cardDir(card.id), 'lore'), `card:${card.id}`, out);
  }
  for (const wb of worldbooks) {
    scanLoreDirForPaths(path.join(store.worldbookDir(wb.id), 'entries'), `wb:${wb.id}`, out);
  }
  return out;
}

/**
 * Reverse-resolve an absolute `.md` file path read by `rp-director` to its lore entry
 * metadata (`key`, `comment`, `source`, `estimatedTokens`) for transparent dedup &
 * `/compact` queried-lore bookkeeping in `PreToolUse`.
 */
export function resolveLoreMetadataFromFilePath(params: {
  store: TavernStore;
  filePath: string;
  campaign: CampaignMeta;
}): {
  key: string;
  comment: string;
  source: string;
  estimatedTokens: number;
} | null {
  const { store, filePath, campaign } = params;
  if (!filePath || !filePath.endsWith('.md') || !fs.existsSync(filePath)) return null;

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(filePath);
  } catch {
    return null;
  }

  let keyPrefix = '';
  let source = '';

  if (campaign.cardId) {
    const cardLoreDir = path.join(store.cardDir(campaign.cardId), 'lore');
    if (fs.existsSync(cardLoreDir)) {
      try {
        if (isPathInside(fs.realpathSync(cardLoreDir), realTarget)) {
          keyPrefix = `card:${campaign.cardId}`;
          source = '角色卡内嵌';
        }
      } catch {
        // ignore
      }
    }
  }

  if (!keyPrefix) {
    for (const wbId of campaign.activeWorldbookIds || []) {
      const wbEntriesDir = path.join(store.worldbookDir(wbId), 'entries');
      if (!fs.existsSync(wbEntriesDir)) continue;
      try {
        if (isPathInside(fs.realpathSync(wbEntriesDir), realTarget)) {
          keyPrefix = `wb:${wbId}`;
          const wb = store.getWorldbook(wbId);
          source = wb?.name || wbId;
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  if (!keyPrefix) return null;

  try {
    const raw = fs.readFileSync(realTarget, 'utf8');
    const { meta, content } = parseFrontmatterMarkdown(raw, realTarget);
    if (meta.enabled === false) return null;
    const fallbackUid = path.basename(realTarget).replace(/\.md$/i, '');
    const uid =
      typeof meta.uid === 'string' && meta.uid.trim() ? meta.uid.trim() : fallbackUid;
    const comment =
      typeof meta.comment === 'string' && meta.comment.trim() ? meta.comment.trim() : uid;
    return {
      key: `${keyPrefix}:${uid}`,
      comment,
      source,
      estimatedTokens: Math.max(1, estimateTextTokens(`### ${comment}\n${content}`)),
    };
  } catch {
    return null;
  }
}

/**
 * Assemble the complete `DirectorWorkspacePaths` descriptor injected once at
 * SessionStart / post-compact rehydration for Agent-Native `rp-director`.
 */
export function buildDirectorWorkspacePaths(params: {
  store: TavernStore;
  campaign: CampaignMeta;
  branch: CampaignBranch;
  card: CharacterCardData | null;
  worldbooks: WorldbookData[];
}): DirectorWorkspacePaths {
  const { store, campaign, branch, card, worldbooks } = params;
  const stateDir = branchStateDir(store, campaign.id, branch.id);
  const panelsDir = branchPanelsDir(store, campaign.id, branch.id);
  const hudFile = branchHudFile(store, campaign.id, branch.id);
  const directorNotesFile = branchDirectorNotesFile(store, campaign.id, branch.id);
  const historyDir = branchHistoryDir(store, campaign.id, branch.id);

  const loreDirs: Array<{ label: string; dir: string }> = [];
  if (card && (card.embeddedLorebook?.length || 0) > 0) {
    const cLore = path.join(store.cardDir(card.id), 'lore');
    if (fs.existsSync(cLore)) {
      loreDirs.push({ label: `角色卡内嵌（${card.name}）`, dir: cLore });
    }
  }
  for (const wb of worldbooks) {
    const wDir = path.join(store.worldbookDir(wb.id), 'entries');
    if (fs.existsSync(wDir)) {
      loreDirs.push({ label: wb.name || wb.id, dir: wDir });
    }
  }

  return {
    dataDir: store.dataDir,
    refsDir: path.join(store.dataDir, 'references'),
    stateDir,
    panelsDir,
    hudFile,
    directorNotesFile,
    historyDir,
    historyIndexFile: path.join(historyDir, 'index.md'),
    historyFloorsDir: path.join(historyDir, 'floors'),
    historyOocFile: path.join(historyDir, 'ooc.md'),
    loreDirs,
    loreFilePaths: collectLoreEntryFilePaths(store, card, worldbooks),
  };
}
