import fs from 'node:fs';
import path from 'node:path';
import { parseFrontmatterMarkdown } from './asset-codec.js';
import { isPathInside } from './storage.js';

/** Internal `_`-prefixed branch var key storing the branch's clearance level,
 *  explicitly unlocked dossier IDs/paths, and optional enforcement mode override.
 *  Stored in branch `vars.json` (NOT in director-writable `state/`), automatically
 *  snapshotted per floor, rolled back on Revert, isolated on Fork, and preserved in bundles. */
export const BRANCH_CLEARANCE_VAR_KEY = '_clearance';

export const GATE_MANIFEST_FILENAME = '.gate.json';

export type GateEnforcementMode = 'ask' | 'deny';

export interface GateRule {
  glob: string;
  clearance: number;
  label?: string;
  id?: string;
  mode?: GateEnforcementMode;
  hideFromCatalog?: boolean;
}

export interface ReferenceGateManifest {
  version?: number;
  name?: string;
  /** Default enforcement mode for locked files: 'ask' (host force_ask confirmation) or 'deny' (strict lock) */
  mode: GateEnforcementMode;
  /** Default required clearance when a file in this directory matches no explicit rule (default: 1) */
  defaultClearance: number;
  /** Hide locked files from startup catalog & listReferenceFiles (default: true) */
  hideFromCatalog: boolean;
  rules: GateRule[];
}

export interface BranchClearanceState {
  level: number;
  unlocked: string[];
  mode?: GateEnforcementMode;
}

export interface ReferenceGateEvaluation {
  /** Whether this file falls inside a `.gate.json` vault */
  gated: boolean;
  /** Whether the file is currently unlocked for the given branch clearance state */
  allowed: boolean;
  /** Effective enforcement decision when `!allowed`: 'force_ask' (host popup) or 'deny' (hard block) */
  action: 'allow' | 'force_ask' | 'deny';
  requiredClearance: number;
  branchLevel: number;
  effectiveMode: GateEnforcementMode;
  hideFromCatalog: boolean;
  /** Relative path from `data/references/` (POSIX slashes) */
  relFromRefs: string;
  /** Relative path from the governing `.gate.json` directory (POSIX slashes) */
  relFromGateDir: string;
  /** Canonical dossier ID (from frontmatter `id`, rule `id`, filename code prefix, or stem) */
  dossierId: string;
  label: string;
  vaultName: string;
  gateDir?: string;
  reason?: string;
}

export interface DiscoveredGateVault {
  relDir: string;
  absDir: string;
  name: string;
  mode: GateEnforcementMode;
  defaultClearance: number;
  maxClearance: number;
  ruleCount: number;
  fileCount: number;
  lockedCount: number;
  malformed?: boolean;
}

export function normalizeClearanceState(raw?: unknown): BranchClearanceState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { level: 0, unlocked: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawLevel =
    typeof obj.level === 'number' && Number.isFinite(obj.level)
      ? Math.max(0, Math.floor(obj.level))
      : 0;
  const unlockedSet = new Set<string>();
  if (Array.isArray(obj.unlocked)) {
    for (const item of obj.unlocked) {
      const s = normalizeUnlockToken(String(item || ''));
      if (s) unlockedSet.add(s);
    }
  }
  const mode: GateEnforcementMode | undefined =
    obj.mode === 'ask' || obj.mode === 'deny' ? obj.mode : undefined;
  return {
    level: rawLevel,
    unlocked: Array.from(unlockedSet),
    ...(mode ? { mode } : {}),
  };
}

export function readBranchClearanceFromVars(
  vars?: Record<string, unknown> | null,
): BranchClearanceState {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return { level: 0, unlocked: [] };
  }
  return normalizeClearanceState(vars[BRANCH_CLEARANCE_VAR_KEY]);
}

export function normalizeUnlockToken(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/+$/, '');
}

/**
 * Simple, deterministic POSIX glob matcher supporting `**`, `*`, and `?`.
 */
export function matchGateGlob(relPosixPath: string, pattern: string): boolean {
  const normPath = relPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const normPat = pattern.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!normPat) return false;
  if (normPat === '*' && !normPath.includes('/')) return true;
  if (normPat === '**' || normPat === '**/*') return true;

  let regexStr = '^';
  let i = 0;
  while (i < normPat.length) {
    const ch = normPat[i];
    if (ch === '*') {
      if (normPat[i + 1] === '*') {
        if (normPat[i + 2] === '/') {
          // `**/` matches zero or more path segments
          regexStr += '(?:.*/)?';
          i += 3;
        } else {
          regexStr += '.*';
          i += 2;
        }
      } else {
        regexStr += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      regexStr += '[^/]';
      i += 1;
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  regexStr += '$';
  try {
    return new RegExp(regexStr, 'i').test(normPath);
  } catch {
    return false;
  }
}

/**
 * Parse a `.gate.json` file. Security gates ALWAYS fail closed on malformed JSON.
 */
export function parseGateManifestFile(manifestPath: string): {
  manifest: ReferenceGateManifest;
  malformed?: string;
} {
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    return {
      manifest: {
        name: path.basename(path.dirname(manifestPath)),
        mode: 'deny',
        defaultClearance: 99,
        hideFromCatalog: true,
        rules: [],
      },
      malformed: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      manifest: {
        name: path.basename(path.dirname(manifestPath)),
        mode: 'deny',
        defaultClearance: 99,
        hideFromCatalog: true,
        rules: [],
      },
      malformed: err instanceof Error ? err.message : String(err),
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      manifest: {
        name: path.basename(path.dirname(manifestPath)),
        mode: 'deny',
        defaultClearance: 99,
        hideFromCatalog: true,
        rules: [],
      },
      malformed: '.gate.json must be a JSON object',
    };
  }

  const obj = parsed as Record<string, unknown>;
  const mode: GateEnforcementMode = obj.mode === 'deny' ? 'deny' : 'ask';
  const defaultClearance =
    typeof obj.defaultClearance === 'number' && Number.isFinite(obj.defaultClearance)
      ? Math.max(0, Math.floor(obj.defaultClearance))
      : 1;
  const hideFromCatalog = obj.hideFromCatalog !== false;
  const name =
    typeof obj.name === 'string' && obj.name.trim()
      ? obj.name.trim()
      : path.basename(path.dirname(manifestPath));

  const rules: GateRule[] = [];
  if (Array.isArray(obj.rules)) {
    for (const item of obj.rules) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const glob = typeof r.glob === 'string' ? r.glob.trim() : '';
      if (!glob) continue;
      const clearance =
        typeof r.clearance === 'number' && Number.isFinite(r.clearance)
          ? Math.max(0, Math.floor(r.clearance))
          : defaultClearance;
      rules.push({
        glob,
        clearance,
        ...(typeof r.label === 'string' && r.label.trim() ? { label: r.label.trim() } : {}),
        ...(typeof r.id === 'string' && r.id.trim() ? { id: r.id.trim() } : {}),
        ...(r.mode === 'ask' || r.mode === 'deny' ? { mode: r.mode } : {}),
        ...(typeof r.hideFromCatalog === 'boolean' ? { hideFromCatalog: r.hideFromCatalog } : {}),
      });
    }
  }

  return {
    manifest: {
      version: typeof obj.version === 'number' ? obj.version : 1,
      name,
      mode,
      defaultClearance,
      hideFromCatalog,
      rules,
    },
  };
}

function parseDossierFileMeta(filePath: string): {
  id?: string;
  clearance?: number;
  label?: string;
  mode?: GateEnforcementMode;
  hideFromCatalog?: boolean;
} {
  if (!filePath.endsWith('.md') || !fs.existsSync(filePath)) return {};
  let head: string;
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    head = buf.subarray(0, bytes).toString('utf8');
  } catch {
    return {};
  }

  let meta: Record<string, unknown> | null = null;
  if (/^---json\r?\n/.test(head)) {
    try {
      meta = parseFrontmatterMarkdown(head, filePath).meta;
    } catch {
      meta = null;
    }
  } else if (/^---\r?\n/.test(head)) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
    if (m) {
      meta = {};
      for (const rawLine of m[1].split(/\r?\n/)) {
        const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine.trim());
        if (!kv) continue;
        let val = kv[2].trim();
        if (
          (val.startsWith('"') && val.endsWith('"')) ||
          (val.startsWith("'") && val.endsWith("'"))
        ) {
          val = val.slice(1, -1);
        }
        if (val === 'true') meta[kv[1]] = true;
        else if (val === 'false') meta[kv[1]] = false;
        else if (/^-?\d+$/.test(val)) meta[kv[1]] = Number(val);
        else meta[kv[1]] = val;
      }
    }
  }
  if (!meta) return {};

  return {
    ...(typeof meta.id === 'string' && meta.id.trim() ? { id: meta.id.trim() } : {}),
    ...(typeof meta.clearance === 'number' && Number.isFinite(meta.clearance)
      ? { clearance: Math.max(0, Math.floor(meta.clearance)) }
      : {}),
    ...(typeof meta.label === 'string' && meta.label.trim() ? { label: meta.label.trim() } : {}),
    ...(meta.mode === 'ask' || meta.mode === 'deny' ? { mode: meta.mode } : {}),
    ...(typeof meta.hideFromCatalog === 'boolean'
      ? { hideFromCatalog: meta.hideFromCatalog }
      : {}),
  };
}

/**
 * Derive a clean dossier ID from frontmatter, rule, or filename stem
 * (e.g. `C5-13-西蒙娜起源.md` -> `C5-13`, `CL3-三级密卷.md` -> `CL3`).
 */
export function extractDossierIdFromFilename(filename: string): string {
  const stem = path.basename(filename, path.extname(filename)).trim();
  const codeMatch = /^([A-Za-z]{1,6}\d*(?:-[A-Za-z0-9]+)?)(?:$|[-_\s\u4e00-\u9fff])/.exec(stem);
  if (codeMatch && /[0-9]/.test(codeMatch[1])) {
    return codeMatch[1];
  }
  return stem;
}

function findNearestGateAncestor(
  realRefsDir: string,
  realTargetPath: string,
): { gateDir: string; kind: 'gate' | 'legacy' } | null {
  let cur =
    fs.existsSync(realTargetPath) && fs.statSync(realTargetPath).isFile()
      ? path.dirname(realTargetPath)
      : realTargetPath;

  while (isPathInside(realRefsDir, cur)) {
    if (fs.existsSync(path.join(cur, GATE_MANIFEST_FILENAME))) {
      return { gateDir: cur, kind: 'gate' as const };
    }
    if (path.resolve(cur) === path.resolve(realRefsDir)) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function matchesUnlockedList(params: {
  unlocked: string[];
  relFromRefs: string;
  relFromGateDir: string;
  dossierId: string;
  filename: string;
}): boolean {
  const { unlocked, relFromRefs, relFromGateDir, dossierId, filename } = params;
  if (!unlocked || unlocked.length === 0) return false;

  const stem = path.basename(filename, path.extname(filename));
  const candidates = new Set<string>(
    [relFromRefs, relFromGateDir, dossierId, stem, filename]
      .map((s) => normalizeUnlockToken(s).toLowerCase())
      .filter(Boolean),
  );

  for (const rawEntry of unlocked) {
    const token = normalizeUnlockToken(rawEntry).toLowerCase();
    if (!token) continue;
    if (candidates.has(token)) return true;
    // Allow prefix directory unlock such as `tts-classified/cl3` or `cl3`
    if (
      relFromRefs.toLowerCase().startsWith(`${token}/`) ||
      relFromGateDir.toLowerCase().startsWith(`${token}/`)
    ) {
      return true;
    }
    // Support glob patterns in explicit unlocks if user wrote `C5-*`
    if (token.includes('*') && (matchGateGlob(relFromRefs, token) || matchGateGlob(relFromGateDir, token) || matchGateGlob(dossierId, token))) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate the Reference Secrecy Gate for a specific target file inside `data/references/`.
 *
 * Precedence:
 * 1. Nearest `.gate.json` ancestor (declarative rules + optional file frontmatter override).
 *    - Branch clearance (`level` or explicit `unlocked` token) unlocks access.
 *    - Locked files return `force_ask` (when effective mode is `'ask'`) or `deny` (`'deny'`).
 * 2. Ungated files: always allowed.
 */
export function evaluateReferenceGate(params: {
  refsDir: string;
  targetPath: string;
  clearance?: BranchClearanceState | null;
}): ReferenceGateEvaluation {
  const { refsDir, targetPath } = params;
  const clearance = normalizeClearanceState(params.clearance);

  const realRefsDir = fs.existsSync(refsDir) ? fs.realpathSync(refsDir) : path.resolve(refsDir);
  const realTarget = fs.existsSync(targetPath)
    ? fs.realpathSync(targetPath)
    : path.resolve(targetPath);

  const relFromRefs = path.relative(realRefsDir, realTarget).split(path.sep).join('/');
  const filename = path.basename(realTarget);
  const defaultDossierId = extractDossierIdFromFilename(filename);

  const found = findNearestGateAncestor(realRefsDir, realTarget);
  if (!found) {
    return {
      gated: false,
      allowed: true,
      action: 'allow',
      requiredClearance: 0,
      branchLevel: clearance.level,
      effectiveMode: clearance.mode ?? 'ask',
      hideFromCatalog: false,
      relFromRefs,
      relFromGateDir: relFromRefs,
      dossierId: defaultDossierId,
      label: filename,
      vaultName: '',
    };
  }

  const relFromGateDir = path.relative(found.gateDir, realTarget).split(path.sep).join('/');

  // Declarative `.gate.json` evaluation
  const { manifest, malformed } = parseGateManifestFile(
    path.join(found.gateDir, GATE_MANIFEST_FILENAME),
  );
  const matchedRule = manifest.rules.find((r) => matchGateGlob(relFromGateDir, r.glob));
  const fileMeta = parseDossierFileMeta(realTarget);

  const requiredClearance =
    fileMeta.clearance ?? matchedRule?.clearance ?? manifest.defaultClearance;
  const effectiveMode: GateEnforcementMode =
    clearance.mode ?? fileMeta.mode ?? matchedRule?.mode ?? manifest.mode;
  const hideFromCatalog =
    fileMeta.hideFromCatalog ?? matchedRule?.hideFromCatalog ?? manifest.hideFromCatalog;
  const dossierId = fileMeta.id || matchedRule?.id || defaultDossierId;
  const label = fileMeta.label || matchedRule?.label || `${manifest.name} · ${dossierId}`;

  const unlockedByLevel = requiredClearance <= 0 || clearance.level >= requiredClearance;
  const unlockedByToken =
    !unlockedByLevel &&
    matchesUnlockedList({
      unlocked: clearance.unlocked,
      relFromRefs,
      relFromGateDir,
      dossierId,
      filename,
    });

  const allowed = !malformed && (unlockedByLevel || unlockedByToken);
  const action: 'allow' | 'force_ask' | 'deny' = allowed
    ? 'allow'
    : effectiveMode === 'deny'
      ? 'deny'
      : 'force_ask';

  const unlockTargetHint = dossierId && dossierId !== filename ? dossierId : relFromRefs;
  const reason = allowed
    ? undefined
    : malformed
      ? `🔒 密级门禁配置 \`${path.relative(realRefsDir, path.join(found.gateDir, GATE_MANIFEST_FILENAME))}\` 解析失败（已按安全策略默认锁定）：${malformed}`
      : effectiveMode === 'deny'
        ? `🔒 密级墙拦截：档案「${label}」（\`${relFromRefs}\`）需要 **CL-${requiredClearance}** 权限，当前分支权限为 **CL-${clearance.level}**。严禁剧透或编造该档案内容；若剧情/检定已达标，请由玩家发送 \`/rp unlock ${unlockTargetHint}\`（单条解封）或 \`/rp clearance ${requiredClearance}\`（提级解封）。`
        : `🔒 导演申请查阅受密级保护的档案：**${label}**（\`${relFromRefs}\` · 需求 CL-${requiredClearance}，当前分支 CL-${clearance.level}）。点击「允许」将为当前分支解封此档案；点击「拒绝」则保持封存（亦可随时使用 \`/rp clearance\` / \`/rp unlock\` / \`/rp lock\` 管理）。`;

  return {
    gated: true,
    allowed,
    action,
    requiredClearance,
    branchLevel: clearance.level,
    effectiveMode,
    hideFromCatalog,
    relFromRefs,
    relFromGateDir,
    dossierId,
    label,
    vaultName: manifest.name || path.basename(found.gateDir),
    gateDir: found.gateDir,
    ...(reason ? { reason } : {}),
  };
}

/**
 * Determine whether recursive directory search/listing (`grep_search`/`find_by_name`/`list_dir`)
 * on `targetDir` inside `data/references/` would expose any STILL-LOCKED gated files.
 */
export function hasLockedContentUnderDirectory(params: {
  refsDir: string;
  targetDir: string;
  clearance?: BranchClearanceState | null;
}): { blocked: boolean; reason?: string } {
  const { refsDir, targetDir } = params;
  const clearance = normalizeClearanceState(params.clearance);

  if (!fs.existsSync(refsDir) || !fs.existsSync(targetDir)) {
    return { blocked: false };
  }
  const realRefsDir = fs.realpathSync(refsDir);
  const realTarget = fs.realpathSync(targetDir);
  if (!isPathInside(realRefsDir, realTarget)) return { blocked: false };

  // 1. Check ancestor `.gate.json` covering targetDir itself
  const ancestor = findNearestGateAncestor(realRefsDir, realTarget);
  if (ancestor?.kind === 'gate') {
    const { manifest, malformed } = parseGateManifestFile(
      path.join(ancestor.gateDir, GATE_MANIFEST_FILENAME),
    );
    if (malformed) {
      return {
        blocked: true,
        reason: `该目录的 ${GATE_MANIFEST_FILENAME} 格式无效，已按安全策略禁止检索扫描。`,
      };
    }
    const maxReq = Math.max(
      manifest.defaultClearance,
      ...manifest.rules.map((r) => r.clearance),
    );
    if (clearance.level < maxReq) {
      return {
        blocked: true,
        reason: `🔒 目录「${manifest.name || path.basename(ancestor.gateDir)}」包含需 CL-${maxReq} 权限的受控密卷（当前分支 CL-${clearance.level}），禁止递归搜索或列举；请仅直接 \`read_file\` 已解锁的单条档案，或由玩家使用 \`/rp clearance ${maxReq}\` 解封。`,
      };
    }
  }

  // 2. Check descendant directories (up to depth 3) for sealed vaults containing locked files
  const scanSubdirs = (dir: string, depth: number): { blocked: boolean; reason?: string } => {
    if (depth > 3) return { blocked: false };
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return { blocked: false };
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const sub = path.join(dir, entry.name);
      if (fs.existsSync(path.join(sub, GATE_MANIFEST_FILENAME))) {
        const { manifest, malformed } = parseGateManifestFile(
          path.join(sub, GATE_MANIFEST_FILENAME),
        );
        const maxReq = malformed
          ? 99
          : Math.max(manifest.defaultClearance, ...manifest.rules.map((r) => r.clearance));
        if (malformed || clearance.level < maxReq) {
          return {
            blocked: true,
            reason: `🔒 目标目录下包含受密级保护的子库 \`${entry.name}/\`（需 CL-${maxReq}，当前分支 CL-${clearance.level}），禁止对父目录执行递归搜索/列举；请指定具体公开子目录或直接 \`read_file\` 已知路径。`,
          };
        }
      }
      const nested = scanSubdirs(sub, depth + 1);
      if (nested.blocked) return nested;
    }
    return { blocked: false };
  };

  return scanSubdirs(realTarget, 0);
}

/**
 * Scan `data/references/` for all `.gate.json` vaults and summarize their status
 * against the given branch clearance state (used by `/rp clearance` & `validate`).
 */
export function discoverReferenceGateVaults(
  refsDir: string,
  clearance?: BranchClearanceState | null,
): DiscoveredGateVault[] {
  if (!refsDir || !fs.existsSync(refsDir)) return [];
  const realRefsDir = fs.realpathSync(refsDir);
  const state = normalizeClearanceState(clearance);
  const vaults: DiscoveredGateVault[] = [];

  const countFilesInVault = (
    vaultDir: string,
  ): { total: number; locked: number } => {
    let total = 0;
    let locked = 0;
    const walk = (dir: string, depth: number): void => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile() && /\.(txt|md|json)$/i.test(entry.name)) {
          total += 1;
          const ev = evaluateReferenceGate({
            refsDir: realRefsDir,
            targetPath: full,
            clearance: state,
          });
          if (!ev.allowed) locked += 1;
        }
      }
    };
    walk(vaultDir, 0);
    return { total, locked };
  };

  const walkDirs = (dir: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      const manifestFp = path.join(full, GATE_MANIFEST_FILENAME);
      if (fs.existsSync(manifestFp)) {
        const { manifest, malformed } = parseGateManifestFile(manifestFp);
        const maxClearance = Math.max(
          manifest.defaultClearance,
          ...manifest.rules.map((r) => r.clearance),
        );
        const counts = countFilesInVault(full);
        vaults.push({
          relDir: path.relative(realRefsDir, full).split(path.sep).join('/'),
          absDir: full,
          name: manifest.name || entry.name,
          mode: manifest.mode,
          defaultClearance: manifest.defaultClearance,
          maxClearance,
          ruleCount: manifest.rules.length,
          fileCount: counts.total,
          lockedCount: counts.locked,
          ...(malformed ? { malformed: true } : {}),
        });
      } else {
        walkDirs(full, depth + 1);
      }
    }
  };

  walkDirs(realRefsDir, 0);
  vaults.sort((a, b) => a.relDir.localeCompare(b.relDir));
  return vaults;
}

/**
 * Add an unlock token (or raise clearance level) immutably on a `BranchClearanceState`.
 */
export function applyUnlockTokensToClearance(
  current: BranchClearanceState,
  tokens: string[],
): { next: BranchClearanceState; addedLabels: string[] } {
  const next: BranchClearanceState = {
    level: current.level,
    unlocked: [...current.unlocked],
    ...(current.mode ? { mode: current.mode } : {}),
  };
  const addedLabels: string[] = [];
  const lowerSet = new Set(next.unlocked.map((u) => u.toLowerCase()));

  for (const raw of tokens) {
    const clean = normalizeUnlockToken(raw);
    if (!clean) continue;
    const clMatch = /^(?:cl[-_]?|level[-_:]?)?(\d+)$/i.exec(clean);
    if (clMatch) {
      const lv = Math.max(0, Math.floor(Number(clMatch[1])));
      if (lv > next.level) {
        next.level = lv;
      }
      addedLabels.push(`CL-${lv}`);
      continue;
    }
    if (!lowerSet.has(clean.toLowerCase())) {
      lowerSet.add(clean.toLowerCase());
      next.unlocked.push(clean);
    }
    addedLabels.push(clean);
  }
  return { next, addedLabels };
}

/**
 * Remove unlock tokens (or lower clearance level / reset all) immutably on a `BranchClearanceState`.
 */
export function applyLockTokensToClearance(
  current: BranchClearanceState,
  tokens: string[],
): { next: BranchClearanceState; removedLabels: string[] } {
  const next: BranchClearanceState = {
    level: current.level,
    unlocked: [...current.unlocked],
    ...(current.mode ? { mode: current.mode } : {}),
  };
  const removedLabels: string[] = [];

  for (const raw of tokens) {
    const clean = normalizeUnlockToken(raw);
    if (!clean) continue;
    if (/^(all|reset|全部|清空)$/i.test(clean)) {
      next.level = 0;
      next.unlocked = [];
      removedLabels.push('全部密级与单条解封（已重置为 CL-0）');
      return { next, removedLabels };
    }
    const clMatch = /^(?:cl[-_]?|level[-_:]?)?(\d+)$/i.exec(clean);
    if (clMatch) {
      const lv = Math.max(0, Math.floor(Number(clMatch[1])));
      const lowered = Math.max(0, lv - 1);
      if (next.level >= lv) {
        next.level = lowered;
      }
      removedLabels.push(`CL-${lv}+（已降至 CL-${next.level}）`);
      continue;
    }
    const lowerTarget = clean.toLowerCase();
    const before = next.unlocked.length;
    next.unlocked = next.unlocked.filter((u) => u.toLowerCase() !== lowerTarget);
    if (next.unlocked.length < before) {
      removedLabels.push(clean);
    }
  }
  return { next, removedLabels };
}
