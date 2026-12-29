import fs from 'node:fs';
import path from 'node:path';
import { isPathInside, TavernStore } from '../shared/storage.js';
import {
  getBranchAncestryTurns,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import {
  branchStateDir,
  resyncCommittedTurnFromWorkspace,
  syncBranchHistoryProjection,
} from '../shared/branch-workspace.js';
import {
  extractLatestTurnFromTranscript,
  extractOocExcerptsFromTranscript,
  readTranscriptTelemetry,
} from '../shared/telemetry.js';
import {
  extractNativeFileToolCall,
  recordDirectorNativeFileReadTelemetry,
  resolvePathFollowingSymlinks,
} from '../shared/director-sandbox.js';
import {
  applyUnlockTokensToClearance,
  BRANCH_CLEARANCE_VAR_KEY,
  evaluateReferenceGate,
  readBranchClearanceFromVars,
} from '../shared/reference-gate.js';
import {
  clearInflightStateWrite,
  listActiveInflightStateWrites,
  makeStateWriteToken,
  readRecentTurnCommit,
} from '../shared/state-sync-barrier.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PostToolUsePayload {
  conversationId?: string;
  transcriptPath?: string;
  cwd?: string;
  stepIdx?: number;
  error?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: unknown;
  };
}

/**
 * PostToolUse hook:
 * 1. **Parallel `edit_file`/`write_file` + `rp_commit_turn` coordination**:
 *    - Always releases the `PreToolUse` in-flight write barrier for `state/` writes (even on tool error)
 *      so a parallel `rp_commit_turn` never stalls.
 *    - On successful `state/` writes, checks whether `rp_commit_turn` already committed a turn during
 *      this exact same user turn; if so, retroactively re-syncs `state/` onto that committed turn
 *      (`vars.json`, `StoryTurn.panels` with `{{hud.*}}` interpolation, `varsSnapshot`, and `history/`).
 * 2. **Secrecy Gate `force_ask` approval loop**:
 *    - When a user approves a `force_ask` prompt for a `.gate.json`-protected reference file,
 *      persists the approved file into branch `vars._clearance.unlocked`, stamps `lastVarsWriteUserTurns`
 *      so Revert re-locks it, and logs `queriedReferencesLog` for `/compact`.
 */
export async function runPostToolUse(
  payload: PostToolUsePayload,
  workspaceRoot?: string,
): Promise<Record<string, never>> {
  const convId = (payload.conversationId || '').trim();
  if (!convId || !payload.toolCall) {
    return {};
  }

  const hasError = typeof payload.error === 'string' && payload.error.trim().length > 0;
  const store = new TavernStore(workspaceRoot);
  if (store.findCampaignByArtConversation(convId)) {
    return {};
  }

  const hookState = store.getHookState();
  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: convId,
    transcriptPath: payload.transcriptPath,
    hookState,
    allowFallback: false,
    allowAutoRegister: false,
  });
  if (!resolved) {
    return {};
  }

  const nativeCall = extractNativeFileToolCall(payload.toolCall);

  // ---- 1. Native `state/` write barrier release + post-commit retroactive re-sync ----
  if (nativeCall && nativeCall.kind === 'write') {
    let resolvedWritePath: string | undefined;
    if (nativeCall.rawPath) {
      try {
        resolvedWritePath = resolvePathFollowingSymlinks(nativeCall.rawPath, payload.cwd);
      } catch {
        resolvedWritePath = undefined;
      }
    }

    // Always clear barrier first (even if edit_file errored!) so parallel rp_commit_turn unblocks immediately
    clearInflightStateWrite(store.dataDir, {
      ...(payload.toolCall.id
        ? { token: makeStateWriteToken(payload.toolCall.id, resolvedWritePath) }
        : {}),
      campaignId: resolved.campaign.id,
      branchId: resolved.branch.id,
      conversationId: convId,
      ...(resolvedWritePath ? { targetPath: resolvedWritePath } : {}),
    });

    if (hasError || !resolvedWritePath) {
      return {};
    }

    const stateDir = resolvePathFollowingSymlinks(
      branchStateDir(store, resolved.campaign.id, resolved.branch.id),
    );
    if (!isPathInside(stateDir, resolvedWritePath)) {
      return {};
    }

    // Check if `rp_commit_turn` already committed a turn during THIS SAME user turn
    const recent = readRecentTurnCommit(store.dataDir, convId);
    let targetTurnId: string | undefined;
    let targetArcNumber: number = resolved.branch.arcNumber;
    let ephemeralPanels = recent?.ephemeralPanels;

    if (
      recent &&
      recent.campaignId === resolved.campaign.id &&
      recent.branchId === resolved.branch.id
    ) {
      targetTurnId = recent.turnId;
      targetArcNumber = recent.arcNumber;
    } else {
      // Fallback: check live transcript's latest user turn for an already-committed turn ID
      const trPath = payload.transcriptPath || resolved.branch.transcriptPath;
      const captured = extractLatestTurnFromTranscript(trPath, convId);
      if (captured?.latestCommittedTurnId) {
        targetTurnId = captured.latestCommittedTurnId;
        ephemeralPanels = undefined;
      }
    }

    if (targetTurnId) {
      try {
        const resynced = resyncCommittedTurnFromWorkspace({
          store,
          campaignId: resolved.campaign.id,
          branchId: resolved.branch.id,
          turnId: targetTurnId,
          arcNumber: targetArcNumber,
          ephemeralPanels,
        });
        if (resynced.synced) {
          // Clear uncommitted write stamp if no other parallel edits remain in flight
          if (
            listActiveInflightStateWrites(
              store.dataDir,
              resolved.campaign.id,
              resolved.branch.id,
            ).length === 0
          ) {
            const latestBranch = store.getBranch(resolved.campaign.id, resolved.branch.id);
            if (latestBranch) {
              store.saveBranch(resolved.campaign.id, {
                ...latestBranch,
                lastVarsWriteUserTurns: undefined,
                lastVarsWriteAt: undefined,
              });
            }
          }
          // Refresh branch read-only history/ projection so floors/NNN.md reflects the late edit
          const latestBranch =
            store.getBranch(resolved.campaign.id, resolved.branch.id) || resolved.branch;
          const ancestry = getBranchAncestryTurns({
            store,
            campaign: resolved.campaign,
            branch: latestBranch,
          });
          const updatedTurn = resynced.updatedTurn;
          const baseTurns = ancestry.allAncestryTurns;
          const projectedTurns = !updatedTurn
            ? baseTurns
            : baseTurns.some((t) => t.id === updatedTurn.id)
              ? baseTurns.map((t) => (t.id === updatedTurn.id ? updatedTurn : t))
              : updatedTurn.amendsTurnId &&
                  baseTurns.some((t) => t.id === updatedTurn.amendsTurnId)
                ? baseTurns.map((t) =>
                    t.id === updatedTurn.amendsTurnId ? updatedTurn : t,
                  )
                : [...baseTurns, updatedTurn];
          const oocExcerpts = extractOocExcerptsFromTranscript(
            payload.transcriptPath || latestBranch.transcriptPath,
            convId,
            40,
          );
          syncBranchHistoryProjection({
            store,
            campaign: resolved.campaign,
            branch: latestBranch,
            allAncestryTurns: projectedTurns,
            oocExcerpts,
          });
        }
      } catch {
        // non-fatal retroactive sync failure
      }
    }
    return {};
  }

  // ---- 2. Secrecy Gate `force_ask` approval loop (reads only; failed calls never unlock) ----
  if (hasError) {
    return {};
  }

  const refsDir = path.join(store.dataDir, 'references');
  if (!fs.existsSync(refsDir)) {
    return {};
  }
  const realRefsDir = resolvePathFollowingSymlinks(refsDir);

  let targetRealPath: string | null = null;
  if (nativeCall && nativeCall.kind === 'read' && nativeCall.rawPath) {
    try {
      const candidate = resolvePathFollowingSymlinks(nativeCall.rawPath, payload.cwd);
      if (isPathInside(realRefsDir, candidate)) {
        targetRealPath = candidate;
      }
    } catch {
      targetRealPath = null;
    }
  }

  if (!targetRealPath || !fs.existsSync(targetRealPath)) {
    return {};
  }

  const vars = store.getCampaignVars(resolved.campaign.id, resolved.branch.id);
  const currentClearance = readBranchClearanceFromVars(vars);
  const gateEval = evaluateReferenceGate({
    refsDir: realRefsDir,
    targetPath: targetRealPath,
    clearance: currentClearance,
  });

  if (gateEval.gated && !gateEval.allowed) {
    // Persist exact approved file path (not broad dossier prefix) so approval is tightly scoped
    const { next } = applyUnlockTokensToClearance(currentClearance, [gateEval.relFromRefs]);
    store.mergeCampaignVars(
      resolved.campaign.id,
      { [BRANCH_CLEARANCE_VAR_KEY]: next },
      resolved.branch.id,
    );

    const tel = readTranscriptTelemetry(
      payload.transcriptPath || resolved.branch.transcriptPath,
      convId,
    );
    if (tel && tel.totalUserTurns > 0) {
      store.saveBranch(resolved.campaign.id, {
        ...resolved.branch,
        lastVarsWriteUserTurns: tel.totalUserTurns,
        lastVarsWriteAt: new Date().toISOString(),
      });
    }

    try {
      recordDirectorNativeFileReadTelemetry({
        store,
        conversationId: convId,
        campaign: resolved.campaign,
        resolvedPath: targetRealPath,
      });
    } catch {
      // non-fatal
    }
  }

  return {};
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PostToolUsePayload) : {};
      const out = await runPostToolUse(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('PostToolUse', err);
      process.stdout.write('{}');
    });
}
