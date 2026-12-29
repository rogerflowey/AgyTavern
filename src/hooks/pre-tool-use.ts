import { TavernStore } from '../shared/storage.js';
import {
  parseTranscriptHeaderMeta,
  resolveOrRegisterConversationBranch,
} from '../shared/branch-engine.js';
import { readTranscriptTelemetry, resolveTranscriptPath } from '../shared/telemetry.js';
import type { CampaignBranch, CampaignMeta, HookRuntimeState } from '../shared/types.js';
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
 * Resolve the campaign & branch for PreToolUse strictly WITHOUT mutating `branches.json`
 * or `sessions.json`. If a genuine forked RP conversation somehow reached PreToolUse before
 * PreInvocation registered it, detect its `SYSTEM_MESSAGE` header read-only so sandbox
 * enforcement still holds without creating branch records as a tool-hook side effect.
 */
function resolveConversationForPreToolUse(params: {
  store: TavernStore;
  conversationId: string;
  transcriptPath?: string;
  hookState: HookRuntimeState;
}): { campaign: CampaignMeta; branch: CampaignBranch; isUnregisteredFork: boolean } | null {
  const { store, conversationId, transcriptPath, hookState } = params;
  const registered = resolveOrRegisterConversationBranch({
    store,
    conversationId,
    transcriptPath,
    hookState,
    allowFallback: false,
    allowAutoRegister: false,
  });
  if (registered) {
    return {
      campaign: registered.campaign,
      branch: registered.branch,
      isUnregisteredFork: false,
    };
  }

  const resolvedFp = resolveTranscriptPath(transcriptPath, conversationId);
  if (!resolvedFp) return null;
  const header = parseTranscriptHeaderMeta(resolvedFp);
  if (!header) return null;
  const allCampaigns = store.listCampaigns();
  const matchedCamp =
    (header.campaignId ? allCampaigns.find((c) => c.id === header.campaignId) : undefined) ||
    allCampaigns.find((c) => c.name === header.campaignName);
  if (!matchedCamp) return null;

  const branches = store.listBranches(matchedCamp.id);
  const fallbackBranch =
    (header.branchId ? branches.find((b) => b.id === header.branchId) : undefined) ||
    store.getActiveBranch(matchedCamp.id) ||
    branches[branches.length - 1];
  if (!fallbackBranch) return null;

  return {
    campaign: matchedCamp,
    branch: fallbackBranch,
    isUnregisteredFork: true,
  };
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
    const resolved = resolveConversationForPreToolUse({
      store,
      conversationId: convId,
      transcriptPath: payload.transcriptPath,
      hookState,
    });

    if (resolved && DIRECTOR_BLOCKED_MCP_TOOLS.has(extractedMcp.toolName)) {
      return {
        decision: 'deny',
        reason: `\`${extractedMcp.toolName}\` 属于工坊 / 美术室专用工具，已绑定剧目的叙事导演对话不可直接调用。`,
      };
    }

    const convTurnCtx = store.getConversationTurnContext(convId);
    const argsHash = hashCanonicalToolArgs(extractedMcp.toolArgs);
    const registeredMatch = resolved && !resolved.isUnregisteredFork ? resolved : null;

    writeToolRoutingTicket(store.dataDir, {
      ...(payload.toolCall?.id ? { toolCallId: payload.toolCall.id } : {}),
      toolName: extractedMcp.toolName,
      argsHash,
      conversationId: convId,
      transcriptPath:
        payload.transcriptPath ||
        registeredMatch?.branch.transcriptPath ||
        convTurnCtx?.transcriptPath,
      campaignId: registeredMatch?.campaign.id || '',
      branchId: registeredMatch?.branch.id || '',
      arcNumber:
        registeredMatch?.branch.arcNumber ??
        registeredMatch?.campaign.arcNumber ??
        convTurnCtx?.arcNumber,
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
  const resolved = resolveConversationForPreToolUse({
    store,
    conversationId: convId,
    transcriptPath: payload.transcriptPath,
    hookState,
  });

  // Never interfere with non-RP coding chats or unbound `rp-studio-editor` sessions
  if (!resolved) {
    return { decision: 'allow' };
  }

  // Never allow an unregistered fork to write directly into its parent branch's `state/`
  if (resolved.isUnregisteredFork && nativeCall.kind === 'write') {
    return {
      decision: 'deny',
      reason: '当前分叉对话尚未完成分支初始化，暂不可写入父分支状态目录；请稍候或重新发送消息完成分支注册。',
    };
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

  if (resolved.isUnregisteredFork) {
    return { decision: 'allow' };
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
