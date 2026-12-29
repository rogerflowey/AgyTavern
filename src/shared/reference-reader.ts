import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateReferenceGate,
  GATE_MANIFEST_FILENAME,
  type BranchClearanceState,
} from './reference-gate.js';

export interface ReferenceFileInfo {
  relPath: string;
  sizeBytes: number;
}

export interface ReferenceDeepShelfInfo {
  /** Relative directory path from referencesDir (POSIX slashes, e.g. "to-the-stars/books") */
  relDir: string;
  /** Immediate non-gated readable child directory names (e.g. ["01", "02", "03", "04", "99"]) */
  childDirs: string[];
  /** Total readable reference files nested beyond MAX_LIST_DEPTH under relDir */
  deepFileCount: number;
}

const ALLOWED_EXT_REGEX = /\.(txt|md|json)$/i;
const MAX_LIST_DEPTH = 2;
const MAX_DEEP_SHELF_SCAN_EXTRA_DEPTH = 3;
const IGNORED_DIR_NAMES = new Set([
  'node_modules',
  'scripts',
  'static',
  'assets',
  'dist',
  'build',
  'coverage',
  '__pycache__',
]);
const IGNORED_CONFIG_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'jsconfig.json',
  'biome.json',
  'deno.json',
  'vercel.json',
  'netlify.json',
  'composer.json',
]);

function isInsideRealDir(realBase: string, realTarget: string): boolean {
  const prefix = realBase.endsWith(path.sep) ? realBase : `${realBase}${path.sep}`;
  return realTarget.startsWith(prefix);
}

/**
 * Recursively list readable reference files (.txt / .md / .json) up to depth 2
 * inside `referencesDir`, skipping dotfiles, repo/build noise directories
 * (`scripts`, `static`, `assets`, `node_modules`, etc.), symlinks escaping the jail,
 * and any locked / hidden files inside `.gate.json` vaults.
 */
export function listReferenceFiles(
  referencesDir: string,
  opts?: { clearance?: BranchClearanceState | null },
): ReferenceFileInfo[] {
  if (!referencesDir || !fs.existsSync(referencesDir)) return [];

  let realBase: string;
  try {
    realBase = fs.realpathSync(referencesDir);
  } catch {
    return [];
  }

  const results: ReferenceFileInfo[] = [];
  const visitedDirs = new Set<string>([realBase]);

  const walk = (currentDir: string, depth: number, inGateVault: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      // Skip dotfiles & dot-directories (e.g. .git, .prettierrc.json, .gate.json)
      if (entry.name.startsWith('.')) continue;

      const fullPath = path.join(currentDir, entry.name);
      let realEntry: string;
      let stat: fs.Stats;
      try {
        realEntry = fs.realpathSync(fullPath);
        if (!isInsideRealDir(realBase, realEntry)) continue;
        stat = fs.statSync(realEntry);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase())) continue;
        const hasGate = fs.existsSync(path.join(fullPath, GATE_MANIFEST_FILENAME));
        const maxDepth = hasGate || inGateVault ? MAX_LIST_DEPTH + 1 : MAX_LIST_DEPTH;
        if (depth < maxDepth && !visitedDirs.has(realEntry)) {
          visitedDirs.add(realEntry);
          walk(fullPath, depth + 1, inGateVault || hasGate);
        }
      } else if (
        stat.isFile() &&
        ALLOWED_EXT_REGEX.test(entry.name) &&
        !IGNORED_CONFIG_FILENAMES.has(entry.name.toLowerCase())
      ) {
        if (inGateVault || fs.existsSync(path.join(currentDir, GATE_MANIFEST_FILENAME))) {
          const ev = evaluateReferenceGate({
            refsDir: realBase,
            targetPath: realEntry,
            clearance: opts?.clearance,
          });
          if (!ev.allowed) continue;
          if (ev.hideFromCatalog && ev.requiredClearance <= 0) continue;
        }
        const relPath = path.relative(realBase, fullPath).split(path.sep).join('/');
        results.push({ relPath, sizeBytes: stat.size });
      }
    }
  };

  walk(realBase, 0, fs.existsSync(path.join(realBase, GATE_MANIFEST_FILENAME)));
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

/**
 * Discover readable deep reference shelves beyond `MAX_LIST_DEPTH` (e.g. multi-volume
 * novel chapters like `to-the-stars/books/{01,02,03,04,99}`) without listing hundreds
 * of individual chapter files and while strictly excluding `.gate.json` vaults.
 */
export function listReferenceDeepShelves(referencesDir: string): ReferenceDeepShelfInfo[] {
  if (!referencesDir || !fs.existsSync(referencesDir)) return [];

  let realBase: string;
  try {
    realBase = fs.realpathSync(referencesDir);
  } catch {
    return [];
  }
  if (fs.existsSync(path.join(realBase, GATE_MANIFEST_FILENAME))) return [];

  const shelves: ReferenceDeepShelfInfo[] = [];
  const visitedDirs = new Set<string>([realBase]);

  const countReadableFilesUnder = (dir: string, extraDepth: number): number => {
    if (extraDepth > MAX_DEEP_SHELF_SCAN_EXTRA_DEPTH) return 0;
    if (fs.existsSync(path.join(dir, GATE_MANIFEST_FILENAME))) return 0;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let count = 0;
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      let realEntry: string;
      let stat: fs.Stats;
      try {
        realEntry = fs.realpathSync(fullPath);
        if (!isInsideRealDir(realBase, realEntry)) continue;
        stat = fs.statSync(realEntry);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase())) continue;
        if (!visitedDirs.has(realEntry)) {
          visitedDirs.add(realEntry);
          count += countReadableFilesUnder(realEntry, extraDepth + 1);
        }
      } else if (
        stat.isFile() &&
        ALLOWED_EXT_REGEX.test(entry.name) &&
        !IGNORED_CONFIG_FILENAMES.has(entry.name.toLowerCase())
      ) {
        count += 1;
      }
    }
    return count;
  };

  const walkToBoundary = (currentDir: string, depth: number): void => {
    if (fs.existsSync(path.join(currentDir, GATE_MANIFEST_FILENAME))) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    if (depth === MAX_LIST_DEPTH) {
      const childDirs: string[] = [];
      let deepFileCount = 0;
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const fullPath = path.join(currentDir, entry.name);
        let realEntry: string;
        let stat: fs.Stats;
        try {
          realEntry = fs.realpathSync(fullPath);
          if (!isInsideRealDir(realBase, realEntry)) continue;
          stat = fs.statSync(realEntry);
        } catch {
          continue;
        }
        if (!stat.isDirectory()) continue;
        if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase())) continue;
        if (fs.existsSync(path.join(realEntry, GATE_MANIFEST_FILENAME))) continue;
        if (visitedDirs.has(realEntry)) continue;
        visitedDirs.add(realEntry);
        const subCount = countReadableFilesUnder(realEntry, 1);
        if (subCount > 0) {
          childDirs.push(entry.name);
          deepFileCount += subCount;
        }
      }
      if (deepFileCount > 0) {
        childDirs.sort((a, b) => a.localeCompare(b));
        const relDir = path.relative(realBase, currentDir).split(path.sep).join('/');
        shelves.push({ relDir, childDirs, deepFileCount });
      }
      return;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(currentDir, entry.name);
      let realEntry: string;
      let stat: fs.Stats;
      try {
        realEntry = fs.realpathSync(fullPath);
        if (!isInsideRealDir(realBase, realEntry)) continue;
        stat = fs.statSync(realEntry);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      if (IGNORED_DIR_NAMES.has(entry.name.toLowerCase())) continue;
      if (visitedDirs.has(realEntry)) continue;
      visitedDirs.add(realEntry);
      walkToBoundary(realEntry, depth + 1);
    }
  };

  walkToBoundary(realBase, 0);
  shelves.sort((a, b) => a.relDir.localeCompare(b.relDir));
  return shelves;
}
