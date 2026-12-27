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

const ALLOWED_EXT_REGEX = /\.(txt|md|json)$/i;
const MAX_LIST_DEPTH = 2;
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
 * Recursively list readable reference files (.txt / .md / .json) up to depth 3
 * inside `referencesDir`, skipping symlinks escaping the jail and any locked / hidden
 * files inside `.gate.json` vaults.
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
