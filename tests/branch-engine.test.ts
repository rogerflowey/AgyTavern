import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import {
  buildBranchTreeSummaries,
  formatBranchLabel,
  formatBranchTreeJumpMarkdown,
  getBranchAncestryTurns,
  parseTranscriptHeaderMeta,
  resolveBranchFromTurnBeacon,
  resolveConversationBranchByHostParent,
  resolveOrRegisterConversationBranch,
  syncDiscoveredBranchesFromBrain,
} from '../src/shared/branch-engine.js';
import {
  discoverAllCampaignSessions,
  inspectTranscriptForStartEligibility,
  parseCommittedRefFromText,
  readTranscriptTelemetry,
} from '../src/shared/telemetry.js';
import {
  getAntigravityConversationMeta,
  listAntigravityChildConversations,
} from '../src/shared/conversation-title.js';
import { resolveAgySidecarConversation } from '../src/core/session-context.js';
import { computeQuickStateVersion, createAppEngineRuntime } from '../src/core/state-builder.js';
import {
  claimToolRoutingTicket,
  writeToolRoutingTicket,
} from '../src/shared/tool-routing.js';
import { readBranchStateWorkspace } from '../src/shared/branch-workspace.js';
import { runSessionStart } from '../src/hooks/session-start.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runPreToolUse } from '../src/hooks/pre-tool-use.js';
import { runPostToolUse } from '../src/hooks/post-tool-use.js';
import { runStop } from '../src/hooks/stop.js';

function writeTranscript(
  brainRoot: string,
  convId: string,
  headerLine: string,
  turnIds: Array<{ floor: number; arc: number; id: string }>,
  userTurns = turnIds.length,
): string {
  const dir = path.join(brainRoot, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, 'transcript.jsonl');
  const lines: string[] = [
    JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 0, content: headerLine }),
  ];
  let step = 1;
  for (let i = 0; i < Math.max(userTurns, turnIds.length); i++) {
    lines.push(
      JSON.stringify({
        type: 'USER_INPUT',
        step_index: step++,
        content: `<USER_REQUEST>\n行动 ${i + 1}\n</USER_REQUEST>`,
      }),
    );
    const ref = turnIds[i];
    if (ref) {
      lines.push(
        JSON.stringify({
          type: 'GENERIC',
          step_index: step++,
          content: `✦ 第 #${ref.floor} 楼已归档（第 ${ref.arc} 段） [id:${ref.id}]`,
        }),
      );
    }
  }
  fs.writeFileSync(fp, lines.join('\n') + '\n', 'utf8');
  return fp;
}

describe('Branch DAG, Infinite Forking & Per-Branch Compaction', () => {
  it('lazily migrates legacy linear multi-arc campaigns without losing top-level archives or snapshots', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-branch-mig-'));
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_clockwork',
      name: '钟楼守望者',
      description: 'desc',
      personality: '',
      scenario: '',
      firstMessage: '开场白',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '钟楼奇案', cardId: card.id });

    // Simulate legacy pre-branch-DAG disk layout: arc-1 + arc-2 + top-level archive/tail/vars/snapshots
    const t1 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u1', game: 'g1', options: [], comment: '' },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u2', game: 'g2', options: [], comment: '' },
      2,
      1,
    );
    store.saveCampaign({ ...camp, arcNumber: 2, compactionCount: 1 });
    const t3 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u3', game: 'g3', options: [], comment: '' },
      3,
      2,
    );

    const campDir = path.join(store.dataDir, 'campaigns', camp.id);
    fs.writeFileSync(path.join(campDir, 'archive.md'), '# Legacy Arc 2 Archive\n', 'utf8');
    fs.writeFileSync(
      path.join(campDir, 'handoff-tail.json'),
      JSON.stringify([{ floor: 2, arc: 1, mode: 'theater', userMessage: 'u2', game: 'g2' }]),
      'utf8',
    );
    fs.writeFileSync(path.join(campDir, 'vars.json'), JSON.stringify({ clues: 3 }), 'utf8');
    fs.mkdirSync(path.join(campDir, 'archive-snapshots'), { recursive: true });
    fs.writeFileSync(
      path.join(campDir, 'archive-snapshots', 'arc-1_old.md'),
      '# Old Snap\n',
      'utf8',
    );

    const branches = store.ensureBranches(camp.id);
    expect(branches.map((b) => b.id)).toEqual(['main_arc1', 'main_arc2']);
    expect(branches[1].parentBranchId).toBe('main_arc1');
    expect(branches[1].forkedFromTurnId).toBe(t2.id);

    // Migrated cleanly into main_arc2 while leaving legacy files untouched
    expect(store.getArchive(camp.id, 'main_arc2').trim()).toBe('# Legacy Arc 2 Archive');
    expect(store.getArchive(camp.id, 'main_arc1')).toBe('');
    expect(store.getCampaignVars(camp.id, 'main_arc2')).toEqual({ clues: 3 });
    expect(store.getHandoffTail(camp.id, 'main_arc2')).toHaveLength(1);
    expect(store.listArchiveSnapshots(camp.id, 'main_arc2').map((s) => s.filename)).toContain(
      'arc-1_old.md',
    );
    expect(fs.existsSync(path.join(campDir, 'archive.md'))).toBe(true);

    // Ancestry on main_arc2 cleanly separates Arc 1 prior turns & Arc 2 current turns
    const refreshed = store.getCampaign(camp.id)!;
    const ancestry = getBranchAncestryTurns({
      store,
      campaign: refreshed,
      branch: branches[1],
    });
    expect(ancestry.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id]);
    expect(ancestry.currentArcTurns.map((t) => t.id)).toEqual([t3.id]);
  });

  it('supports forking Arc 1 AFTER Arc 2 exists, nested Fork-of-Fork, and independent per-branch compaction', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-branch-dag-'));
    const brainRoot = path.join(tmpRoot, 'mock-brain');
    const store = new TavernStore(tmpRoot);

    const card = store.saveCard({
      id: 'card_harbor',
      name: '雾港灯塔',
      description: '灯塔设定',
      personality: '',
      scenario: '',
      firstMessage: '雾气笼罩港口。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '雾港夜巡', cardId: card.id });

    // 1. Arc 1 plays 3 floors on conv-arc1 with evolving varsSnapshots
    const s1 = await runPreInvocation(
      { conversationId: 'conv-arc1', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const s1Text = (s1.injectSteps || []).map((x) => x.systemMessage.systemMessage).join('\n');
    expect(s1Text).toContain(`id:${camp.id}`);
    expect(s1Text).toContain('分支:main_arc1');

    const t1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '登塔',
        game: '一楼大厅',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 10 },
      },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '检查日志',
        game: '二楼密室（关键分叉点）',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        parentTurnId: t1.id,
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 20, keyFound: true },
      },
      2,
      1,
    );
    const t3 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '走正门',
        game: '主线三楼剧情',
        options: [],
        comment: '',
        branchId: 'main_arc1',
        parentTurnId: t2.id,
        conversationId: 'conv-arc1',
        varsSnapshot: { trust: 30, route: 'main' },
      },
      3,
      1,
    );
    const arc1Header = `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:main_arc1]`;
    const convArc1Path = writeTranscript(brainRoot, 'conv-arc1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc1')!,
      conversationId: 'conv-arc1',
      transcriptPath: convArc1Path,
      lastSyncedHeadTurnId: t3.id,
    });
    store.saveCampaignVars(camp.id, { trust: 30, route: 'main' }, 'main_arc1');

    // 2. Compact main_arc1 -> main_arc2 and play floor #4 on main_arc2
    const compMain = store.commitArchiveAndAdvanceArc(camp.id, '# MAIN_ARC2_ARCHIVE\n主线档案', {
      advanceArc: true,
      keepTailTurns: 2,
      branchId: 'main_arc1',
      turnsOverride: [t1, t2, t3],
    });
    expect(compMain.branch.id).toBe('main_arc2');
    expect(compMain.meta.pendingNextBranchId).toBe('main_arc2');

    const s2 = await runPreInvocation(
      { conversationId: 'conv-arc2', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const s2Text = (s2.injectSteps || []).map((x) => x.systemMessage.systemMessage).join('\n');
    expect(s2Text).toContain('MAIN_ARC2_ARCHIVE');
    expect(s2Text).toContain('分支:main_arc2');

    const t4 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '主线继续',
        game: '主线第二段第四楼',
        options: [],
        comment: '',
        branchId: 'main_arc2',
        parentTurnId: t3.id,
        conversationId: 'conv-arc2',
        varsSnapshot: { trust: 50, route: 'main_arc2' },
      },
      4,
      2,
    );
    const arc2Header = `[AgyTavern · 当前剧目：${camp.name} | 第 2 段 | id:${camp.id} | 分支:main_arc2]`;
    const convArc2Path = writeTranscript(brainRoot, 'conv-arc2', arc2Header, [
      { floor: 4, arc: 2, id: t4.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc2')!,
      conversationId: 'conv-arc2',
      transcriptPath: convArc2Path,
      lastSyncedHeadTurnId: t4.id,
    });

    // 3. Go BACK to Arc 1 and Fork at floor #2 (while main_arc2 already exists!)
    const convFork1Path = writeTranscript(
      brainRoot,
      'conv-fork1',
      arc1Header,
      [
        { floor: 1, arc: 1, id: t1.id },
        { floor: 2, arc: 1, id: t2.id },
      ],
      3, // user just sent the 3rd prompt on the forked tab
    );
    expect(parseTranscriptHeaderMeta(convFork1Path)?.arcNumber).toBe(1);

    // Enable visible hook notices to verify Fork auto-detection banner when debug banners are shown
    store.saveConfig({ hideHookNotices: false });
    const preFork1 = await runPreInvocation(
      {
        conversationId: 'conv-fork1',
        invocationNum: 0,
        lastUserInput: '我选择砸开暗门走秘道',
        transcriptPath: convFork1Path,
      },
      tmpRoot,
    );
    // Should emit subtle zero-token Fork auto-detection banner
    const forkNotice = (preFork1.injectSteps || []).find(
      (s) => typeof s.systemMessage.metadata?.user_markdown === 'string',
    );
    expect(String(forkNotice?.systemMessage.metadata?.user_markdown)).toContain('已自动识别新分支');

    const fork1 = store.findBranchByConversation(camp.id, 'conv-fork1')!;
    expect(fork1).toBeTruthy();
    expect(fork1.kind).toBe('fork');
    expect(fork1.arcNumber).toBe(1);
    expect(fork1.parentBranchId).toBe('main_arc1');
    expect(fork1.forkedFromTurnId).toBe(t2.id);
    expect(fork1.forkedFromFloor).toBe(2);

    // Fork 1 MUST have empty archive (Arc 1 start) and #2's exact varsSnapshot, NOT main_arc2's!
    expect(store.getArchive(camp.id, fork1.id)).toBe('');
    expect(store.getCampaignVars(camp.id, fork1.id)).toEqual({ trust: 20, keyFound: true });
    // Main Arc 2 MUST remain 100% intact!
    expect(store.getArchive(camp.id, 'main_arc2')).toContain('MAIN_ARC2_ARCHIVE');

    // Commit turn #3' on fork1 (written to arc-1.jsonl!)
    const t3Fork = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '我选择砸开暗门走秘道',
        game: '分支1秘道剧情',
        options: [],
        comment: '',
        branchId: fork1.id,
        parentTurnId: t2.id,
        conversationId: 'conv-fork1',
        varsSnapshot: { trust: 25, route: 'secret_tunnel' },
      },
      3,
      1,
    );
    writeTranscript(brainRoot, 'conv-fork1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3Fork.id },
    ]);

    // 4. Nested Fork-of-Fork: Fork inside conv-fork1 AFTER #3'
    const convFork2Path = writeTranscript(
      brainRoot,
      'conv-fork2',
      arc1Header,
      [
        { floor: 1, arc: 1, id: t1.id },
        { floor: 2, arc: 1, id: t2.id },
        { floor: 3, arc: 1, id: t3Fork.id },
      ],
      4,
    );
    const resolvedFork2 = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-fork2',
      transcriptPath: convFork2Path,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    expect(resolvedFork2.isNewlyForked).toBe(true);
    const fork2 = resolvedFork2.branch;
    expect(fork2.parentBranchId).toBe(fork1.id);
    expect(fork2.forkedFromTurnId).toBe(t3Fork.id);
    expect(store.getCampaignVars(camp.id, fork2.id)).toEqual({
      trust: 25,
      route: 'secret_tunnel',
    });

    const t4Fork2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '继续深入地底',
        game: '分支2地底剧情',
        options: [],
        comment: '',
        branchId: fork2.id,
        parentTurnId: t3Fork.id,
        conversationId: 'conv-fork2',
        varsSnapshot: { trust: 28, route: 'deep_cave' },
      },
      4,
      1,
    );
    writeTranscript(brainRoot, 'conv-fork2', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
      { floor: 3, arc: 1, id: t3Fork.id },
      { floor: 4, arc: 1, id: t4Fork2.id },
    ]);

    // Verify ZERO cross-branch spoiler leakage on fork2!
    const fork2Ancestry = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: fork2,
    });
    expect(fork2Ancestry.allAncestryTurns.map((t) => t.id)).toEqual([
      t1.id,
      t2.id,
      t3Fork.id,
      t4Fork2.id,
    ]);
    expect(fork2Ancestry.allAncestryTurns.some((t) => t.id === t3.id || t.id === t4.id)).toBe(false);

    // 5. Independent Per-Branch Compaction on fork1!
    const fork1Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: fork1,
    });
    const compFork1 = store.commitArchiveAndAdvanceArc(camp.id, '# FORK1_ARC2_ARCHIVE\n秘道专属档案', {
      advanceArc: true,
      keepTailTurns: 2,
      branchId: fork1.id,
      turnsOverride: fork1Anc.currentArcTurns,
    });
    const fork1Arc2 = compFork1.branch;
    expect(fork1Arc2.parentBranchId).toBe(fork1.id);
    expect(fork1Arc2.arcNumber).toBe(2);
    expect(fork1Arc2.id).not.toBe('main_arc2');

    // Main Arc 2 archive MUST STILL BE UNTOUCHED!
    expect(store.getArchive(camp.id, 'main_arc2')).toContain('MAIN_ARC2_ARCHIVE');
    expect(store.getArchive(camp.id, fork1Arc2.id)).toContain('FORK1_ARC2_ARCHIVE');

    // Opening a brand-new conversation via /rp-start claims fork1Arc2 and injects FORK1_ARC2_ARCHIVE (not main_arc2!)
    const sFork1Arc2 = await runPreInvocation(
      { conversationId: 'conv-fork1-arc2', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );
    const sFork1Arc2Text = (sFork1Arc2.injectSteps || [])
      .map((x) => x.systemMessage.systemMessage)
      .join('\n');
    expect(sFork1Arc2Text).toContain('FORK1_ARC2_ARCHIVE');
    expect(sFork1Arc2Text).not.toContain('MAIN_ARC2_ARCHIVE');
    expect(store.getCampaign(camp.id)!.pendingNextBranchId).toBeUndefined();

    // Ancestry of fork1Arc2 sees strictly [t1, t2, t3Fork] as priorArcTurns (ZERO t3 or t4!)
    const fork1Arc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: store.getBranch(camp.id, fork1Arc2.id)!,
    });
    expect(fork1Arc2Anc.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id, t3Fork.id]);
    expect(fork1Arc2Anc.currentArcTurns).toEqual([]);

    // 6. Forking Arc 2 inherits MAIN_ARC2_ARCHIVE!
    const convForkArc2Path = writeTranscript(
      brainRoot,
      'conv-fork-arc2',
      arc2Header,
      [{ floor: 4, arc: 2, id: t4.id }],
      2,
    );
    const resolvedForkArc2 = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-fork-arc2',
      transcriptPath: convForkArc2Path,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    expect(resolvedForkArc2.isNewlyForked).toBe(true);
    expect(resolvedForkArc2.branch.parentBranchId).toBe('main_arc2');
    expect(store.getArchive(camp.id, resolvedForkArc2.branch.id)).toContain('MAIN_ARC2_ARCHIVE');
    const forkArc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: resolvedForkArc2.branch,
    });
    expect(forkArc2Anc.priorArcTurns.map((t) => t.id)).toEqual([t1.id, t2.id, t3.id]);
    expect(forkArc2Anc.currentArcTurns.map((t) => t.id)).toEqual([t4.id]);

    // 7. DFS Branch Tree summary & jump markdown includes all branches with proper depths
    const tree = buildBranchTreeSummaries({
      store,
      campaign: store.getCampaign(camp.id)!,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    });
    expect(tree.length).toBeGreaterThanOrEqual(6);
    const fork2Node = tree.find((b) => b.id === fork2.id)!;
    const fork1Node = tree.find((b) => b.id === fork1.id)!;
    expect(fork2Node.depth).toBe(fork1Node.depth + 1);
    const jumpMd = formatBranchTreeJumpMarkdown({
      entries: [{ campaign: store.getCampaign(camp.id)!, cardName: card.name, branches: tree }],
      currentConversationId: 'conv-fork2',
    });
    expect(jumpMd).toContain('conversation://conv-arc1');
    expect(jumpMd).toContain('conversation://conv-arc2');
    expect(jumpMd).toContain('conversation://conv-fork1');
    expect(jumpMd).toContain('conversation://conv-fork2');
    expect(jumpMd).toContain('当前对话');
  });

  it('intercepts /sessions, /ooc on|off, bare /ooc, and bare /theater locally with terminate + sealing systemMessage', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-local-slash-'));
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_local',
      name: '茶馆掌柜',
      description: 'desc',
      personality: '',
      scenario: '',
      firstMessage: '请进。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '茶馆闲谈', cardId: card.id });
    await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/rp-start' },
      tmpRoot,
    );

    // 1. /sessions -> local terminate + user_markdown jump link + short sealing systemMessage
    const resSessions = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/sessions' },
      tmpRoot,
    );
    expect(resSessions.terminationBehavior).toBe('terminate');
    expect(resSessions.injectSteps).toHaveLength(1);
    const sessStep = resSessions.injectSteps![0].systemMessage;
    expect(String(sessStep.metadata?.user_markdown)).toContain('conversation://conv-local-1');
    expect(sessStep.systemMessage).toContain('已结案');
    expect(sessStep.systemMessage).not.toContain('conversation://conv-local-1');

    // 2. /ooc on -> switches campaign.mode to chat & terminates locally
    const resOocOn = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc on' },
      tmpRoot,
    );
    expect(resOocOn.terminationBehavior).toBe('terminate');
    expect(store.getCampaign(camp.id)!.mode).toBe('chat');
    expect(String(resOocOn.injectSteps![0].systemMessage.metadata?.user_markdown)).toContain(
      '持久 OOC 模式',
    );
    expect(resOocOn.injectSteps![0].systemMessage.systemMessage).toContain('持久 OOC 模式');

    // 3. /ooc off -> switches back to theater & terminates locally
    const resOocOff = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc off' },
      tmpRoot,
    );
    expect(resOocOff.terminationBehavior).toBe('terminate');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');
    expect(String(resOocOff.injectSteps![0].systemMessage.metadata?.user_markdown)).toContain(
      '剧场模式',
    );

    // 4. Bare /theater -> terminates locally
    const resTheaterBare = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/theater' },
      tmpRoot,
    );
    expect(resTheaterBare.terminationBehavior).toBe('terminate');

    // 5. /ooc <msg> -> proceeds to model in single-turn OOC without flipping campaign.mode
    const resOocOnce = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/ooc 下一段节奏慢一点' },
      tmpRoot,
    );
    expect(resOocOnce.terminationBehavior).toBe('');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');

    // 6. /theater <action> -> switches to theater and proceeds to model
    store.saveCampaign({ ...store.getCampaign(camp.id)!, mode: 'chat' });
    const resTheaterAct = await runPreInvocation(
      { conversationId: 'conv-local-1', invocationNum: 0, lastUserInput: '/theater 推开木门走进去' },
      tmpRoot,
    );
    expect(resTheaterAct.terminationBehavior).toBe('');
    expect(store.getCampaign(camp.id)!.mode).toBe('theater');
  });

  it('resolves turn-bar beacons for new/legacy turns and distinguishes scroll-up vs cross-arc switching', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-beacon-'));
    const brainRoot = path.join(tmpRoot, 'mock-brain');
    const store = new TavernStore(tmpRoot);
    const card = store.saveCard({
      id: 'card_beacon',
      name: '信标测试卡',
      description: 'desc',
      personality: '',
      scenario: '',
      firstMessage: '开场白',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    });
    const camp = store.createCampaign({ name: '信标测试局', cardId: card.id });

    // Arc 1: t1, t2 (legacy style without branchId, only conversationId)
    await runSessionStart({ conversationId: 'conv-b1' }, tmpRoot);
    const t1 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u1', game: 'g1', options: [], comment: '', conversationId: 'conv-b1' },
      1,
      1,
    );
    const t2 = store.appendTurn(
      camp.id,
      { mode: 'theater', userMessage: 'u2', game: 'g2', options: [], comment: '', conversationId: 'conv-b1' },
      2,
      1,
    );
    const arc1Header = `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:main_arc1]`;
    const convB1Path = writeTranscript(brainRoot, 'conv-b1', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc1')!,
      conversationId: 'conv-b1',
      transcriptPath: convB1Path,
    });

    // Compact to Arc 2 and add t3
    store.commitArchiveAndAdvanceArc(camp.id, '# Arc 2 Archive', {
      advanceArc: true,
      branchId: 'main_arc1',
      turnsOverride: [t1, t2],
    });
    await runSessionStart({ conversationId: 'conv-b2' }, tmpRoot);
    const t3 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: 'u3',
        game: 'g3',
        options: [],
        comment: '',
        branchId: 'main_arc2',
        conversationId: 'conv-b2',
      },
      3,
      2,
    );
    const arc2Header = `[AgyTavern · 当前剧目：${camp.name} | 第 2 段 | id:${camp.id} | 分支:main_arc2]`;
    const convB2Path = writeTranscript(brainRoot, 'conv-b2', arc2Header, [
      { floor: 3, arc: 2, id: t3.id },
    ]);
    store.saveBranch(camp.id, {
      ...store.getBranch(camp.id, 'main_arc2')!,
      conversationId: 'conv-b2',
      transcriptPath: convB2Path,
    });

    // Fork Arc 1 at t1 and add t2Fork
    const convForkPath = writeTranscript(brainRoot, 'conv-bfork', arc1Header, [{ floor: 1, arc: 1, id: t1.id }], 2);
    const forkReg = resolveOrRegisterConversationBranch({
      store,
      conversationId: 'conv-bfork',
      transcriptPath: convForkPath,
      fallbackCampaignId: camp.id,
      hookState: store.getHookState(),
      brainRootOverride: brainRoot,
    })!;
    const t2Fork = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: 'u2f',
        game: 'g2f',
        options: [],
        comment: '',
        branchId: forkReg.branch.id,
        conversationId: 'conv-bfork',
      },
      2,
      1,
    );
    writeTranscript(brainRoot, 'conv-bfork', arc1Header, [
      { floor: 1, arc: 1, id: t1.id },
      { floor: 2, arc: 1, id: t2Fork.id },
    ]);

    // 1. Legacy beacon without campaignId/branchId resolves via turnId + conversationId -> main_arc1
    const r1 = resolveBranchFromTurnBeacon({
      store,
      turnId: t2.id,
      brainRootOverride: brainRoot,
    });
    expect(r1?.branch.id).toBe('main_arc1');
    expect(r1?.floor).toBe(2);

    // 2. Beacon from Arc 2 turn resolves to main_arc2
    const r2 = resolveBranchFromTurnBeacon({
      store,
      turnId: t3.id,
      campaignId: camp.id,
      branchId: 'main_arc2',
      brainRootOverride: brainRoot,
    });
    expect(r2?.branch.id).toBe('main_arc2');

    // 3. Beacon from Fork turn resolves to fork branch
    const rFork = resolveBranchFromTurnBeacon({
      store,
      turnId: t2Fork.id,
      brainRootOverride: brainRoot,
    });
    expect(rFork?.branch.id).toBe(forkReg.branch.id);

    // 4. Scroll-up guard vs cross-arc switch invariant
    const forkAnc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: forkReg.branch,
    });
    expect(forkAnc.currentArcTurns.some((t) => t.id === t1.id)).toBe(true);
    const arc2Anc = getBranchAncestryTurns({
      store,
      campaign: store.getCampaign(camp.id)!,
      branch: store.getBranch(camp.id, 'main_arc2')!,
    });
    expect(arc2Anc.currentArcTurns.some((t) => t.id === t2.id)).toBe(false);
    expect(arc2Anc.priorArcTurns.some((t) => t.id === t2.id)).toBe(true);
  });

  it('resolves turn-bar beacons accurately across multiple character cards & persists UI sort preferences', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-multicard-'));
    try {
      const store = new TavernStore(tmpRoot);
      const brainRoot = path.join(tmpRoot, 'brain-multi-card');
      fs.mkdirSync(brainRoot, { recursive: true });

    const cardA = store.saveCard({
      id: 'card_alpha',
      name: 'Alpha',
      description: 'Card A',
      personality: '',
      scenario: '',
      firstMessage: 'Hi A',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-01T00:00:00.000Z',
    });
    const cardB = store.saveCard({
      id: 'card_beta',
      name: 'Beta',
      description: 'Card B',
      personality: '',
      scenario: '',
      firstMessage: 'Hi B',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: '2026-12-02T00:00:00.000Z',
    });

    const campA = store.createCampaign({ name: 'Alpha #1', cardId: cardA.id });
    const campB = store.createCampaign({ name: 'Beta #1', cardId: cardB.id });
    const brA = store.ensureBranches(campA.id)[0];
    const brB = store.ensureBranches(campB.id)[0];
    store.saveBranch(campA.id, { ...brA, conversationId: 'conv-card-a' });
    store.saveBranch(campB.id, { ...brB, conversationId: 'conv-card-b' });

    const turnA = store.appendTurn(
      campA.id,
      {
        mode: 'theater',
        userMessage: 'hello A',
        game: 'prose A',
        options: ['opt A'],
        comment: '',
        branchId: brA.id,
        conversationId: 'conv-card-a',
      },
      1,
      1,
    );
    const turnB = store.appendTurn(
      campB.id,
      {
        mode: 'theater',
        userMessage: 'hello B',
        game: 'prose B',
        options: ['opt B'],
        comment: '',
        branchId: brB.id,
        conversationId: 'conv-card-b',
      },
      1,
      1,
    );

    const resA = resolveBranchFromTurnBeacon({
      store,
      turnId: turnA.id,
      brainRootOverride: brainRoot,
    });
    expect(resA?.campaign.id).toBe(campA.id);
    expect(resA?.campaign.cardId).toBe(cardA.id);
    expect(resA?.branch.id).toBe(brA.id);

    const resB = resolveBranchFromTurnBeacon({
      store,
      turnId: turnB.id,
      campaignId: campB.id,
      branchId: brB.id,
      brainRootOverride: brainRoot,
    });
    expect(resB?.campaign.id).toBe(campB.id);
    expect(resB?.campaign.cardId).toBe(cardB.id);
    expect(resB?.branch.id).toBe(brB.id);

    // Sort preferences default to 'recent' and persist cleanly
    expect(store.getConfig().branchSortOrder).toBe('recent');
    expect(store.getConfig().cardSortOrder).toBe('recent');
    store.saveConfig({ branchSortOrder: 'floors', cardSortOrder: 'name' });
    expect(store.getConfig().branchSortOrder).toBe('floors');
    expect(store.getConfig().cardSortOrder).toBe('name');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('normalizes legacy single-arc `第 1 段` branch labels while preserving multi-arc & custom names', () => {
    expect(formatBranchLabel('主线 · 第 1 段', 1, false)).toBe('主线');
    expect(formatBranchLabel('主线', 1, false)).toBe('主线');
    expect(formatBranchLabel('🌿 分支 1（自 #5 分叉 · 第 1 段）', 1, false)).toBe(
      '🌿 分支 1（自 #5 分叉）',
    );
    expect(formatBranchLabel('🌿 分支 2（第 1 段新开）', 1, false)).toBe('🌿 分支 2');
    expect(formatBranchLabel('甜线分支', 1, false)).toBe('甜线分支');
    expect(formatBranchLabel('主线 · 第 1 段', 1, true)).toBe('主线 · 第 1 段');
    expect(formatBranchLabel('主线 · 第 2 段', 2, true)).toBe('主线 · 第 2 段');
    expect(formatBranchLabel('🌿 分支 1（自 #30 分叉 · 第 2 段）', 2, true)).toBe(
      '🌿 分支 1（自 #30 分叉 · 第 2 段）',
    );
  });

  it('never hijacks an unbound monitoring conversation whose tool outputs quote an RP transcript header', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-monitor-iso-'));
    const brainRoot = path.join(tmpRoot, 'brain');
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_monitor_iso',
        name: '星域监控测试卡',
        description: 'desc',
        personality: '',
        scenario: '',
        firstMessage: '开场白',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '飞向星空监控测试', cardId: card.id });
      const mainBranch = store.getActiveBranch(camp.id)!;
      const realHostBanner =
        'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n' +
        '<SYSTEM_MESSAGE>\n' +
        'The following system message was injected by a PreInvocation hook:\n' +
        `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id} | 预设：默认 | 用户：User | 角色：${card.name}]\n\n` +
        '---\n正文指令\n</SYSTEM_MESSAGE>';

      const mainLogDir = path.join(brainRoot, 'conv-main-rp', '.system_generated', 'logs');
      fs.mkdirSync(mainLogDir, { recursive: true });
      const mainTranscript = path.join(mainLogDir, 'transcript.jsonl');
      fs.writeFileSync(
        mainTranscript,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
          JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: realHostBanner }),
        ].join('\n') + '\n',
        'utf8',
      );
      store.saveBranch(camp.id, {
        ...mainBranch,
        conversationId: 'conv-main-rp',
        transcriptPath: mainTranscript,
      });

      // Normal monitoring conversation reads main RP transcript, quotes banner in reply,
      // and even receives a non-hook SYSTEM_MESSAGE (e.g. subagent report) mentioning the banner.
      const monitorLogDir = path.join(brainRoot, 'conv-monitor-a446', '.system_generated', 'logs');
      fs.mkdirSync(monitorLogDir, { recursive: true });
      const monitorTranscript = path.join(monitorLogDir, 'transcript.jsonl');
      const monitorFullTranscript = path.join(monitorLogDir, 'transcript_full.jsonl');
      const monitorLines = [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: `<USER_REQUEST>\n帮我监控主线会话 conv-main-rp，标头是 [AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]\n</USER_REQUEST>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: 'GENERIC',
          content: `Showing lines 1-2 of 2\n${JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: realHostBanner })}`,
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          content: `主线标头为 [AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]`,
        }),
        JSON.stringify({
          step_index: 3,
          type: 'SYSTEM_MESSAGE',
          content:
            'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\nMessage from subagent researcher:\n' +
            `Found banner [AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}] in logs.\n</SYSTEM_MESSAGE>`,
        }),
      ].join('\n') + '\n';
      fs.writeFileSync(monitorTranscript, monitorLines, 'utf8');
      fs.writeFileSync(monitorFullTranscript, monitorLines, 'utf8');

      // 1. Header parser, branch discovery, and session discovery all reject non-SessionStart occurrences
      expect(parseTranscriptHeaderMeta(monitorFullTranscript)).toBeNull();
      expect(parseTranscriptHeaderMeta(monitorTranscript)).toBeNull();
      expect(
        resolveOrRegisterConversationBranch({
          store,
          conversationId: 'conv-monitor-a446',
          transcriptPath: monitorFullTranscript,
          hookState: store.getHookState(),
          brainRootOverride: brainRoot,
          allowFallback: false,
        }),
      ).toBeNull();
      expect(
        syncDiscoveredBranchesFromBrain(store, camp, store.getHookState(), brainRoot).some(
          (b) => b.conversationId === 'conv-monitor-a446',
        ),
      ).toBe(false);
      expect(
        discoverAllCampaignSessions(camp, store, store.getHookState(), brainRoot).some(
          (s) => s.conversationId === 'conv-monitor-a446',
        ),
      ).toBe(false);

      // 2. PostToolUse, PreToolUse (MCP + native file reads), PreInvocation, and Stop stay 100% unbound
      await runPostToolUse(
        {
          conversationId: 'conv-monitor-a446',
          transcriptPath: monitorFullTranscript,
          toolCall: { id: 'tc1', name: 'read_file', args: { Path: mainTranscript } },
        },
        tmpRoot,
      );
      const mcpPre = await runPreToolUse(
        {
          conversationId: 'conv-monitor-a446',
          transcriptPath: monitorFullTranscript,
          toolCall: { id: 'tc2', name: 'mcp_agy-tavern_agy-tavern_rp_inspect_campaign_index', args: {} },
        },
        tmpRoot,
      );
      expect(mcpPre.decision).toBe('allow');
      const readMainLogPre = await runPreToolUse(
        {
          conversationId: 'conv-monitor-a446',
          transcriptPath: monitorFullTranscript,
          toolCall: { id: 'tc3', name: 'read_file', args: { Path: mainTranscript } },
        },
        tmpRoot,
      );
      expect(readMainLogPre.decision).toBe('allow');
      const readCfgPre = await runPreToolUse(
        {
          conversationId: 'conv-monitor-a446',
          transcriptPath: monitorFullTranscript,
          toolCall: {
            id: 'tc4',
            name: 'read_file',
            args: { Path: path.join(store.dataDir, 'config.json') },
          },
        },
        tmpRoot,
      );
      expect(readCfgPre.decision).toBe('allow');
      expect(
        await runPreInvocation(
          {
            conversationId: 'conv-monitor-a446',
            invocationNum: 0,
            lastUserInput: '继续检查日志',
            transcriptPath: monitorFullTranscript,
          },
          tmpRoot,
        ),
      ).toEqual({});
      expect(
        await runStop(
          {
            conversationId: 'conv-monitor-a446',
            transcriptPath: monitorFullTranscript,
            terminationReason: 'NO_TOOL_CALL',
          },
          tmpRoot,
        ),
      ).toEqual({});
      expect(store.listBranches(camp.id).map((b) => b.conversationId)).toEqual(['conv-main-rp']);

      // 3. Genuine Fork with Antigravity `<SYSTEM_MESSAGE>` host wrapper is still parsed, sandboxed
      //    read-only in PreToolUse (without mutating branches.json), and registered cleanly in PreInvocation
      const realForkDir = path.join(brainRoot, 'conv-real-fork', '.system_generated', 'logs');
      fs.mkdirSync(realForkDir, { recursive: true });
      const realForkTr = path.join(realForkDir, 'transcript_full.jsonl');
      fs.writeFileSync(
        realForkTr,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp' }),
          JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: realHostBanner }),
          JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '走向新分叉' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const parsedForkHeader = parseTranscriptHeaderMeta(realForkTr);
      expect(parsedForkHeader).toEqual({
        campaignName: camp.name,
        arcNumber: 1,
        campaignId: camp.id,
        branchId: mainBranch.id,
      });
      const forkTel = readTranscriptTelemetry(realForkTr, 'conv-real-fork');
      expect(forkTel?.hasActiveSessionStart).toBe(true);

      // Even before PreInvocation registers the fork, PreToolUse enforces sandbox without mutating branches.json
      const forkBlockedMcp = await runPreToolUse(
        {
          conversationId: 'conv-real-fork',
          transcriptPath: realForkTr,
          toolCall: { id: 'tc5', name: 'mcp_agy-tavern_agy-tavern_rp_inspect_campaign_index', args: {} },
        },
        tmpRoot,
      );
      expect(forkBlockedMcp.decision).toBe('deny');
      const forkBlockedParentWrite = await runPreToolUse(
        {
          conversationId: 'conv-real-fork',
          transcriptPath: realForkTr,
          toolCall: {
            id: 'tc6',
            name: 'write_file',
            args: {
              Path: path.join(store.branchDir(camp.id, mainBranch.id), 'state', 'director-notes.md'),
            },
          },
        },
        tmpRoot,
      );
      expect(forkBlockedParentWrite.decision).toBe('deny');
      expect(store.listBranches(camp.id).some((b) => b.conversationId === 'conv-real-fork')).toBe(
        false,
      );

      // Rewound Turn 1 SYSTEM_MESSAGE overwritten by a newer step_index is ignored
      const rewoundTr = path.join(tmpRoot, 'rewound.jsonl');
      fs.writeFileSync(
        rewoundTr,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'old' }),
          JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content: realHostBanner }),
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'rewound non-rp turn' }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(parseTranscriptHeaderMeta(rewoundTr)).toBeNull();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports host parentConversationId fork registration, guards subagents, and fixes all 3 fork state gaps', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-host-fork-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_host_fork',
        name: '宿主父子边测试卡',
        description: 'desc',
        personality: '',
        scenario: '',
        firstMessage: '开场白',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '宿主分叉测试剧目', cardId: card.id });
      const mainBranch = store.saveBranch(camp.id, {
        ...store.getActiveBranch(camp.id)!,
        conversationId: 'conv-host-main',
        initialVars: {},
      });

      // --- Fork Bug #2 (0-floor OOC prep): live vars + disk state/ are preserved on 0-floor Fork ---
      store.saveCampaignVars(camp.id, { charName: '林汐', level: 3 }, mainBranch.id);
      const mainStateDir = path.join(store.branchDir(camp.id, mainBranch.id), 'state');
      fs.mkdirSync(path.join(mainStateDir, 'panels'), { recursive: true });
      fs.writeFileSync(path.join(mainStateDir, 'director-notes.md'), '0楼车卡暗线备忘\n', 'utf8');
      fs.writeFileSync(
        path.join(mainStateDir, 'panels', 'character_sheet.md'),
        '---json\n{"key":"character_sheet","title":"角色卡"}\n---\nHP: 28/28\n',
        'utf8',
      );
      // Parent lore dedup state (Turn 0 constant + Turn 1 dynamic + Turn 3 future dynamic)
      store.saveConversationHookState('conv-host-main', {
        campaignId: camp.id,
        arcNumber: 1,
        injectedLoreUids: {
          'wb:test:const_0': 0,
          'wb:test:dyn_1': 1,
          'wb:test:dyn_3': 3,
        },
        triggeredLoreLog: [
          { key: 'wb:test:const_0', comment: '常驻', source: 'wb', constant: true, matchedKeys: [], turnNum: 0, recursionDepth: 0 },
          { key: 'wb:test:dyn_1', comment: '动态1', source: 'wb', constant: false, matchedKeys: ['a'], turnNum: 1, recursionDepth: 0 },
          { key: 'wb:test:dyn_3', comment: '动态3', source: 'wb', constant: false, matchedKeys: ['c'], turnNum: 3, recursionDepth: 0 },
        ],
        turnCounter: 3,
        lastInjectedAt: new Date().toISOString(),
        sessionInjected: true,
      });

      // 1. Subagent guard: child with parentConversationId pointing to main, but fresh transcript lacking SessionStart
      const subagentTr = path.join(tmpRoot, 'subagent.jsonl');
      fs.writeFileSync(
        subagentTr,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Subagent research task' }),
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Working on task...' }),
        ].join('\n') + '\n',
        'utf8',
      );
      expect(
        resolveConversationBranchByHostParent({
          store,
          conversationId: 'conv-subagent-1',
          transcriptPath: subagentTr,
          parentConversationId: 'conv-host-main',
          hookState: store.getHookState(),
        }),
      ).toBeNull();

      // 2. Host-authenticated negative proof: top-level conversation (`hostParentChecked: true`, no parent) stays unbound
      const topLevelSidecar = resolveAgySidecarConversation(
        store,
        'conv-top-level-normal',
        store.getHookState(),
        { hostParentChecked: true },
      );
      expect(topLevelSidecar?.campaign).toBeNull();

      // 3. Genuine 0-floor Fork via host parentConversationId (with cloned SessionStart & 2 completed user turns)
      const fork0Tr = path.join(tmpRoot, 'fork0.jsonl');
      fs.writeFileSync(
        fork0Tr,
        [
          JSON.stringify({
            step_index: 0,
            type: 'SYSTEM_MESSAGE',
            content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${mainBranch.id}]`,
          }),
          JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '车卡第一轮' }),
          JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', content: '好的' }),
          JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: '车卡第二轮' }),
          JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', content: '完成' }),
        ].join('\n') + '\n',
        'utf8',
      );
      const forkRes = resolveConversationBranchByHostParent({
        store,
        conversationId: 'conv-fork-ooc',
        transcriptPath: fork0Tr,
        parentConversationId: 'conv-host-main',
        hookState: store.getHookState(),
      });
      expect(forkRes?.isNewlyForked).toBe(true);
      const forkBranch = forkRes!.branch;
      expect(forkBranch.parentBranchId).toBe(mainBranch.id);

      // Fork Bug #2 verified: 0-floor OOC prep vars & disk state/ survived!
      expect(store.getCampaignVars(camp.id, forkBranch.id)).toMatchObject({
        charName: '林汐',
        level: 3,
      });
      const forkWs = readBranchStateWorkspace(store, camp.id, forkBranch.id);
      expect(forkWs.directorNotes).toContain('0楼车卡暗线备忘');
      expect(forkWs.panels.map((p) => p.key)).toContain('character_sheet');

      // Fork Bug #3 verified: constant (0) + Turn 1 lore inherited, future Turn 3 lore excluded!
      const forkConvState = store.getConversationHookState('conv-fork-ooc');
      expect(forkConvState?.injectedLoreUids).toEqual({
        'wb:test:const_0': 0,
        'wb:test:dyn_1': 1,
      });
      expect(forkConvState?.turnCounter).toBe(2);

      // Fork Bug #1 verified: first PreInvocation on forked branch announces new state/ & history/ paths ONCE
      const preForkTurn1 = await runPreInvocation(
        {
          conversationId: 'conv-fork-ooc',
          invocationNum: 0,
          lastUserInput: '正式开演',
          transcriptPath: fork0Tr,
        },
        tmpRoot,
      );
      const joined1 = (preForkTurn1.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(joined1).toContain('[分支路径更新 · 已切换至独立分支');
      expect(joined1).toContain(forkBranch.id);

      // Second PreInvocation on the same fork must NOT repeat the redirect notice
      const preForkTurn2 = await runPreInvocation(
        {
          conversationId: 'conv-fork-ooc',
          invocationNum: 0,
          lastUserInput: '继续行动',
          transcriptPath: fork0Tr,
        },
        tmpRoot,
      );
      const joined2 = (preForkTurn2.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(joined2).not.toContain('[分支路径更新 · 已切换至独立分支');

      // 4. Explicit `/rp fork 1` command binds an offline unbound conversation as a fork
      const manualForkRes = await runPreInvocation(
        {
          conversationId: 'conv-manual-fork',
          invocationNum: 0,
          lastUserInput: '/rp fork 1',
        },
        tmpRoot,
      );
      expect(manualForkRes.terminationBehavior).toBe('terminate');
      expect(String(manualForkRes.injectSteps?.[0]?.systemMessage.metadata?.user_markdown || '')).toContain(
        '已显式接管为新分支',
      );
      expect(store.findBranchByConversation(camp.id, 'conv-manual-fork')?.kind).toBe('fork');

      // 5. ConversationService/GetConversation & ListConversations RPC parsing
      const mockFetch = (async (url: string) => {
        if (url.endsWith('/GetConversation')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              conversation: {
                id: 'conv-child-rpc',
                metadata: {
                  parentConversationId: 'conv-host-main',
                  rootConversationId: 'conv-host-main',
                  tags: ['rp'],
                },
                annotations: { title: '分支对话' },
              },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            conversations: [
              { id: 'conv-child-rpc', metadata: { parentConversationId: 'conv-host-main' } },
            ],
          }),
        };
      }) as unknown as typeof fetch;

      const meta = await getAntigravityConversationMeta('conv-child-rpc', {
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'tok',
        fetchImpl: mockFetch,
      });
      expect(meta).toMatchObject({
        id: 'conv-child-rpc',
        parentConversationId: 'conv-host-main',
        rootConversationId: 'conv-host-main',
        title: '分支对话',
      });
      const children = await listAntigravityChildConversations('conv-host-main', {
        lsAddress: '127.0.0.1:43210',
        csrfToken: 'tok',
        fetchImpl: mockFetch,
      });
      expect(children?.map((c) => c.id)).toEqual(['conv-child-rpc']);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('hardens commit-receipt parsing, start-eligibility checks, ticket fallback isolation, and Sidecar state version paths', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-hardening-'));
    try {
      // 1. parseCommittedRefFromText accepts real receipts (including host Created At / Completed At headers)
      expect(
        parseCommittedRefFromText(
          'Created At: 2026-12-29T15:00:00+08:00\nCompleted At: 2026-12-29T15:00:01+08:00\n✦ 第 #4 楼已归档（第 1 段） [id:turn_real_4]',
          21,
        ),
      ).toEqual({ turnId: 'turn_real_4', floor: 4, stepIndex: 21 });

      // Rejects read_file dumps / notes mentioning `[id:turn_...]` or quoting a receipt mid-file
      expect(
        parseCommittedRefFromText(
          'Created At: 2026-12-29T15:00:00+08:00\nShowing lines 1-10 of 10\n- Note referencing [id:turn_fake_1]\n✦ 第 #1 楼已归档 [id:turn_fake_1]',
          22,
        ),
      ).toBeNull();
      expect(parseCommittedRefFromText('Found match: [id:turn_fake_2]', 23)).toBeNull();

      // 2. inspectTranscriptForStartEligibility does NOT ignore read_file on code mentioning `rp_open_reader`
      const codingTr = path.join(tmpRoot, 'coding-src.jsonl');
      fs.writeFileSync(
        codingTr,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'Inspect server/index.ts' }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            content: '',
            tool_calls: [{ name: 'read_file', args: { Path: '/repo/src/server/index.ts' } }],
          }),
          JSON.stringify({
            step_index: 2,
            type: 'GENERIC',
            content: 'Showing lines 1-20 of 20\ncase "rp_open_reader": return ok;',
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const elig = inspectTranscriptForStartEligibility(codingTr, 'conv-coding-src');
      expect(elig.eligible).toBe(false);
      expect(elig.toolCalls).toBe(1);

      // 3. claimToolRoutingTicket refuses single-ticket fallback when explicit campaignId/conversationId conflicts
      const store = new TavernStore(tmpRoot);
      writeToolRoutingTicket(store.dataDir, {
        toolName: 'rp_search_lore',
        argsHash: 'aaaa1111bbbb2222',
        conversationId: 'conv-A',
        campaignId: 'camp-A',
        branchId: 'main_arc1',
        createdAtMs: Date.now(),
      });
      // Conflicting explicit campaignId -> MUST NOT steal conv-A's ticket!
      expect(
        claimToolRoutingTicket(store.dataDir, 'rp_search_lore', {
          query: 'different',
          campaignId: 'camp-B',
        }),
      ).toBeNull();
      // Matching explicit campaignId -> allowed to claim coerced-args fallback ticket
      const claimed = claimToolRoutingTicket(store.dataDir, 'rp_search_lore', {
        query: 'coerced',
        campaignId: 'camp-A',
      });
      expect(claimed?.conversationId).toBe('conv-A');

      // 4. computeQuickStateVersion reacts immediately to `data/runtime/conv-turns/<id>.json` & `conversations/<id>.json`
      const rt = createAppEngineRuntime(store);
      const ctx = { host: 'agy-sidecar' as const, conversationId: 'conv-ver-1' };
      const v1 = computeQuickStateVersion(rt, { sessionCtx: ctx });
      store.saveActiveTurnContext({
        conversationId: 'conv-ver-1',
        campaignId: '',
        branchId: '',
        arcNumber: 1,
        updatedAt: new Date().toISOString(),
        eligibleForBind: true,
      });
      const v2 = computeQuickStateVersion(rt, { sessionCtx: ctx });
      expect(v2).not.toBe(v1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
