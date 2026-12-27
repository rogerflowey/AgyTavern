import { TavernStore } from '../shared/storage.js';
import { resolveOrRegisterConversationBranch } from '../shared/branch-engine.js';
import { readTranscriptTelemetry } from '../shared/telemetry.js';
import {
  extractAgyTavernToolCall,
  hashCanonicalToolArgs,
  writeToolRoutingTicket,
} from '../shared/tool-routing.js';
import {
  DIRECTOR_BLOCKED_MCP_TOOLS,
  evaluateDirectorFileAccess,
  extractNativeFileToolCall,
  recordDirectorNativeFileReadTelemetry,
} from '../shared/director-sandbox.js';
import {
  makeStateWriteToken,
  registerInflightStateWrite,
} from '../shared/state-sync-barrier.js';
import { isCliEntrypoint, logHookError, readBoundedStdin } from '../shared/hook-utils.js';

export interface PreToolUsePayload {
  conversationId?: string;
  transcriptPath?: string;
  cwd?: string;
  stepIdx?: number;
  toolCall?: {
    id?: string;
    name?: string;
    args?: unknown;
  };
}

export interface PreToolUseOutput {
  decision: 'allow' | 'deny' | 'ask' | 'force_ask';
  reason?: string;
}

/**
 * PreToolUse hook:
 * 1. For AgyTavern MCP tools: records an exact host-authenticated routing ticket keyed by
 *    `(toolName, canonicalArgsHash)` RIGHT BEFORE execution (eliminating concurrent
 *    multi-conversation cross-talk) and blocks workshop-only tools inside bound story chats.
 * 2. For native file/search tools (`read_file`, `edit_file`, `write_file`, etc.):
 *    - Unbound conversations (coding chats, `rp-studio-editor`) & Art Studio pass straight through.
 *    - Bound RP director conversations are enforced against the dynamic per-campaign sandbox
 *      (read-only mounted lore/references/history + branch-scoped writable `state/`), with
 *      transparent lore/reference read telemetry for dedup and `/compact`.
 */
export async function runPreToolUse(
  payload: PreToolUsePayload,
  workspaceRoot?: string,
): Promise<PreToolUseOutput> {
  const convId = (payload.conversationId || '').trim();
  const extractedMcp = extractAgyTavernToolCall(payload.toolCall);

  if (extractedMcp) {
    if (!convId) {
      return { decision: 'allow' };
    }

    const store = new TavernStore(workspaceRoot);
    if (store.findCampaignByArtConversation(convId)) {
      return { decision: 'allow' };
    }

    const hookState = store.getHookState();
    const resolved = resolveOrRegisterConversationBranch({
      store,
      conversationId: convId,
      transcriptPath: payload.transcriptPath,
      hookState,
      allowFallback: false,
    });

    if (resolved && DIRECTOR_BLOCKED_MCP_TOOLS.has(extractedMcp.toolName)) {
      return {
        decision: 'deny',
        reason: `\`${extractedMcp.toolName}\` 属于工坊 / 美术室专用工具，已绑定剧目的叙事导演对话不可直接调用。`,
      };
    }

    const convTurnCtx = store.getConversationTurnContext(convId);
    const argsHash = hashCanonicalToolArgs(extractedMcp.toolArgs);

    writeToolRoutingTicket(store.dataDir, {
      ...(payload.toolCall?.id ? { toolCallId: payload.toolCall.id } : {}),
      toolName: extractedMcp.toolName,
      argsHash,
      conversationId: convId,
      transcriptPath:
        payload.transcriptPath ||
        resolved?.branch.transcriptPath ||
        convTurnCtx?.transcriptPath,
      campaignId: resolved?.campaign.id || '',
      branchId: resolved?.branch.id || '',
      arcNumber: resolved?.branch.arcNumber ?? resolved?.campaign.arcNumber ?? convTurnCtx?.arcNumber,
      eligibleForBind: convTurnCtx?.eligibleForBind,
      captureFromStepIndex: convTurnCtx?.captureFromStepIndex,
      createdAtMs: Date.now(),
    });

    return { decision: 'allow' };
  }

  const nativeCall = extractNativeFileToolCall(payload.toolCall);
  if (!nativeCall || !convId) {
    return { decision: 'allow' };
  }

  const store = new TavernStore(workspaceRoot);
  if (store.findCampaignByArtConversation(convId)) {
    return { decision: 'allow' };
  }

  const hookState = store.getHookState();
  const resolved = resolveOrRegisterConversationBranch({
    store,
    conversationId: convId,
    transcriptPath: payload.transcriptPath,
    hookState,
    allowFallback: false,
  });

  // Never interfere with non-RP coding chats or unbound `rp-studio-editor` sessions
  if (!resolved) {
    return { decision: 'allow' };
  }

  const verdict = evaluateDirectorFileAccess({
    store,
    campaign: resolved.campaign,
    branch: resolved.branch,
    call: nativeCall,
    cwd: payload.cwd,
    conversationId: convId,
    transcriptPath: payload.transcriptPath || resolved.branch.transcriptPath,
  });

  if (verdict.decision !== 'allow') {
    return { decision: verdict.decision, reason: verdict.reason };
  }

  if (nativeCall.kind === 'read' && verdict.resolvedPath) {
    try {
      recordDirectorNativeFileReadTelemetry({
        store,
        conversationId: convId,
        campaign: resolved.campaign,
        resolvedPath: verdict.resolvedPath,
      });
    } catch {
      // Non-fatal telemetry failure must never block an authorized read
    }
  } else if (nativeCall.kind === 'write') {
    // Register in-flight write barrier so a parallel `rp_commit_turn` waits briefly for this edit to land
    try {
      registerInflightStateWrite(store.dataDir, {
        token: makeStateWriteToken(payload.toolCall?.id, verdict.resolvedPath),
        campaignId: resolved.campaign.id,
        branchId: resolved.branch.id,
        conversationId: convId,
        targetPath: verdict.resolvedPath,
      });
    } catch {
      // non-fatal
    }
    // Stamp uncommitted branch write turn so Revert before `rp_commit_turn` still rolls back `state/`
    try {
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
    } catch {
      // non-fatal
    }
  }

  return { decision: 'allow' };
}

if (isCliEntrypoint(import.meta.url)) {
  readBoundedStdin()
    .then(async (raw) => {
      const payload = raw.trim() ? (JSON.parse(raw) as PreToolUsePayload) : {};
      const out = await runPreToolUse(payload);
      process.stdout.write(JSON.stringify(out));
    })
    .catch((err) => {
      logHookError('PreToolUse', err);
      process.stdout.write('{"decision":"allow"}');
    });
}
