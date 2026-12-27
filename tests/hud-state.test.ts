import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { createDefaultNarrativePreset } from '../src/shared/default-preset.js';
import { bindConversationAndBuildSessionStart } from '../src/shared/session-binder.js';
import { runPreToolUse } from '../src/hooks/pre-tool-use.js';
import { runPostToolUse } from '../src/hooks/post-tool-use.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import {
  applyHudPatch,
  formatLiveHudForRehydration,
  interpolateHudTemplate,
  interpolatePanelsWithHud,
  LIVE_HUD_VAR_KEY,
  MAX_LIVE_HUD_KEYS,
  normalizeHudPatchInput,
  readLiveHudFromVars,
} from '../src/shared/hud-state.js';
import {
  branchDirectorNotesFile,
  branchHistoryFloorFile,
  branchPanelsDir,
} from '../src/shared/branch-workspace.js';
import {
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveOrRegisterConversationBranch,
} from '../src/shared/branch-engine.js';
import {
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
} from '../src/shared/panel-ledger.js';
import { listActiveInflightStateWrites } from '../src/shared/state-sync-barrier.js';
import { foldAmendedTurns } from '../src/shared/amend.js';
import {
  buildPostCheckpointRehydrationSections,
  buildSessionStartSections,
} from '../src/shared/prompt-engine.js';
import { recallFloorsHybrid } from '../src/shared/recall.js';
import type { CharacterCardData, StoryPanel, StoryTurn } from '../src/shared/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'agy-hud-state-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Hot/Cold Live HUD state engine (unit)', () => {
  it('parses, merges incrementally, deletes keys via null/empty, and enforces key cap while preserving freshly updated keys', () => {
    expect(normalizeHudPatchInput(undefined)).toEqual({ hasInput: false, patch: {} });
    expect(normalizeHudPatchInput(null)).toEqual({ hasInput: false, patch: {} });

    const initPatch = normalizeHudPatchInput({
      HP: '34/34',
      AC: 16,
      浊度: '28%',
      战场态势: '交战中',
    });
    expect(initPatch.hasInput).toBe(true);
    const step1 = applyHudPatch({}, initPatch.patch);
    expect(step1.changed).toBe(true);
    expect(step1.nextHud).toEqual({
      HP: '34/34',
      AC: '16',
      浊度: '28%',
      战场态势: '交战中',
    });

    // Incremental update preserves order and untouched keys
    const step2 = applyHudPatch(step1.nextHud, { HP: '22/34', 弹夹: '4/6' });
    expect(step2.changed).toBe(true);
    expect(Object.keys(step2.nextHud)).toEqual(['HP', 'AC', '浊度', '战场态势', '弹夹']);
    expect(step2.nextHud.HP).toBe('22/34');
    expect(step2.nextHud.AC).toBe('16');
    expect(step2.nextHud['弹夹']).toBe('4/6');

    // Deletion via null and empty string
    const step3 = applyHudPatch(step2.nextHud, { 战场态势: null, 弹夹: '   ' });
    expect(step3.changed).toBe(true);
    expect(step3.deletedKeys).toEqual(['战场态势', '弹夹']);
    expect(step3.nextHud).toEqual({ HP: '22/34', AC: '16', 浊度: '28%' });

    // Array fallback
    const arrParsed = normalizeHudPatchInput(['HP: 20/34', '浊度：35%']);
    expect(arrParsed).toEqual({ hasInput: true, patch: { HP: '20/34', 浊度: '35%' } });

    // Key cap enforcement keeps newly written key
    const fullHud: Record<string, string> = {};
    for (let i = 1; i <= MAX_LIVE_HUD_KEYS; i += 1) {
      fullHud[`K${i}`] = `v${i}`;
    }
    const capped = applyHudPatch(fullHud, { 新键: '重要读数' });
    expect(Object.keys(capped.nextHud).length).toBe(MAX_LIVE_HUD_KEYS);
    expect(capped.nextHud['新键']).toBe('重要读数');
    expect(capped.nextHud.K1).toBeUndefined();
  });

  it('interpolates {{hud.<key>}} and {{hud.<key>|fallback}} cleanly without mutating raw panel templates', () => {
    const rawPanel: StoryPanel = {
      key: 'character_sheet_hud',
      title: '📋 人物卡 ({{hud.HP}})',
      content: [
        '- **HP**：{{hud.HP}} · **AC**：{{ hud.AC }}',
        '- **浊度**：{{hud.浊度|-}}',
        '- **战场态势**：{{hud.战场态势|非战斗}}',
        '- **缺失键**：{{hud.不存在}}',
      ].join('\n'),
      collapsible: true,
      defaultCollapsed: true,
    };

    const rendered = interpolatePanelsWithHud([rawPanel], {
      HP: '22/34',
      AC: '16',
      浊度: '41%',
    });

    expect(rendered[0].title).toBe('📋 人物卡 (22/34)');
    expect(rendered[0].content).toContain('- **HP**：22/34 · **AC**：16');
    expect(rendered[0].content).toContain('- **浊度**：41%');
    expect(rendered[0].content).toContain('- **战场态势**：非战斗');
    expect(rendered[0].content).toContain('- **缺失键**：-');

    // Original raw template untouched
    expect(rawPanel.content).toContain('{{hud.HP}}');
    expect(rawPanel.content).toContain('{{hud.战场态势|非战斗}}');

    // Fast path for panels without '{{'
    const plain = '无占位符正文';
    expect(interpolateHudTemplate(plain, { HP: '10/10' })).toBe(plain);

    // Rehydration formatting
    expect(formatLiveHudForRehydration({})).toBe('');
    const rehyd = formatLiveHudForRehydration({ HP: '22/34', 浊度: '41%' });
    expect(rehyd).toContain('## 当前实时热状态');
    expect(rehyd).toContain('- **HP**：22/34');
    expect(rehyd).toContain('- **浊度**：41%');
  });
});

describe('Hot/Cold Live HUD end-to-end lifecycle (MCP commit, interpolation, amend, revert, fork, rehydration)', () => {
  it('updates HUD in 0 extra edit_file calls, interpolates panels, survives amend/revert/fork, and rehydrates after /compact', async () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    const preset = store.savePreset(createDefaultNarrativePreset());
    const card: CharacterCardData = {
      id: 'card_tts',
      name: '织梦者',
      description: '25 世纪边缘星港魔法少女。',
      personality: '冷静果决。',
      scenario: '轨道站深处。',
      firstMessage: '警报灯在走廊尽头闪烁。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    };
    store.saveCard(card);
    const camp = store.createCampaign({
      name: 'TTS 5e 热态测试局',
      cardId: card.id,
      presetId: preset.id,
      activeWorldbookIds: [],
      userName: '指挥官',
      userPersona: '战术协调员',
    });

    const convId = 'conv-hud-e2e';
    const trPath = path.join(root, 'transcript.jsonl');
    fs.writeFileSync(trPath, '', 'utf8');

    const bound = await bindConversationAndBuildSessionStart({
      store,
      campaignId: camp.id,
      conversationId: convId,
      transcriptPath: trPath,
    });
    const branchId = bound!.branch.id;
    const panelsDir = branchPanelsDir(store, camp.id, branchId);
    const sheetPath = path.join(panelsDir, 'character_sheet_hud.md');

    const rawTemplateMarkdown = [
      '---json',
      JSON.stringify(
        {
          title: '📋 TTS 5e 人物卡 & 实时态势 HUD',
          collapsible: true,
          defaultCollapsed: true,
          priority: 'core',
        },
        null,
        2,
      ),
      '---',
      '### 实时态势 HUD',
      '- **生命与防线**：HP {{hud.HP}} · AC {{hud.AC}}',
      '- **灵核与浊度**：{{hud.浊度|-}} · 弹夹 {{hud.弹夹|-}}',
      '- **战场态势**：{{hud.战场态势|非战斗}}',
      '',
      '### 角色构筑',
      '- **职阶**：星轨策士 Lv.3',
    ].join('\n');
    fs.writeFileSync(sheetPath, rawTemplateMarkdown, 'utf8');

    const serverEntry = path.resolve(process.cwd(), 'dist', 'server', 'index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...process.env, AGY_TAVERN_WORKSPACE: root },
    });
    const client = new Client({ name: 'test-hud-e2e', version: '1.0.0' });
    await client.connect(transport);

    try {
      let stepIdx = 0;
      const appendTranscriptEvent = (type: string, content: string) => {
        stepIdx += 1;
        fs.appendFileSync(
          trPath,
          `${JSON.stringify({ step_index: stepIdx, type, content })}\n`,
          'utf8',
        );
      };
      appendTranscriptEvent(
        'SYSTEM_MESSAGE',
        `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
      );

      // ---- Turn 1: Initialize HUD + disk template panel ----
      appendTranscriptEvent('USER_INPUT', '进入货舱迎战');
      appendTranscriptEvent('PLANNER_RESPONSE', '她跃入失重货舱，点防阵列同步上线。');
      const turn1Args = {
        campaignId: camp.id,
        branchId,
        game: '她跃入失重货舱，点防阵列同步上线。',
        options: ['开火压制', '拉高高度'],
        location: '三号货舱',
        summary: '遭遇敌袭并展开阵势',
        hud: {
          HP: '34/34',
          AC: 16,
          浊度: '28%',
          弹夹: '6/6',
          战场态势: '交战中 · 轮次 1',
        },
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'rp_commit_turn', args: turn1Args },
        },
        root,
      );
      const res1 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: turn1Args,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };

      const turn1 = res1.structuredContent?.turnBar?.turn;
      expect(turn1).toBeTruthy();
      expect(turn1!.hud).toEqual({
        HP: '34/34',
        AC: '16',
        浊度: '28%',
        弹夹: '6/6',
        战场态势: '交战中 · 轮次 1',
      });
      // Rendered panel on StoryTurn & TurnBar shows live interpolated values
      expect(turn1!.panels?.[0]?.content).toContain('HP 34/34 · AC 16');
      expect(turn1!.panels?.[0]?.content).toContain('28% · 弹夹 6/6');
      expect(turn1!.panels?.[0]?.content).toContain('交战中 · 轮次 1');
      // Disk file & persisted panel ledger STILL hold the raw {{hud.*}} template untouched!
      const diskAfterT1 = fs.readFileSync(sheetPath, 'utf8');
      expect(diskAfterT1).toContain('{{hud.HP}}');
      expect(diskAfterT1).toContain('{{hud.战场态势|非战斗}}');
      const persistedAfterT1 = readPersistedPanelsFromVars(store.getCampaignVars(camp.id, branchId));
      expect(persistedAfterT1[0].content).toContain('{{hud.HP}}');
      // History projection records both HUD line and interpolated panel
      const floor1Md = fs.readFileSync(branchHistoryFloorFile(store, camp.id, branchId, 1), 'utf8');
      expect(floor1Md).toContain('- **实时状态 (HUD)**：HP=34/34 | AC=16 | 浊度=28%');
      expect(floor1Md).toContain('HP 34/34 · AC 16');

      // Record Turn 1 commit marker + Turn 2 transcript
      appendTranscriptEvent('GENERIC', `✦ 第 #1 楼已归档 [id:${turn1!.id}]`);
      appendTranscriptEvent('USER_INPUT', '连射两发压制');
      appendTranscriptEvent('PLANNER_RESPONSE', '一发碎片擦过护片，她反手连射两发。');

      // ---- Turn 2: Hot combat delta ONLY (0 edit_file calls on disk!) ----
      const turn2Args = {
        campaignId: camp.id,
        branchId,
        game: '一发碎片擦过护片，她反手连射两发。',
        options: ['切入掩体', '释放清场技'],
        location: '三号货舱',
        summary: '中弹反击',
        hud: {
          HP: '22/34',
          浊度: '41%',
          弹夹: '4/6',
          战场态势: '交战中 · 轮次 2',
        },
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'rp_commit_turn', args: turn2Args },
        },
        root,
      );
      const res2 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: turn2Args,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };

      const turn2 = res2.structuredContent?.turnBar?.turn;
      expect(turn2!.hud).toEqual({
        HP: '22/34',
        AC: '16', // auto-inherited!
        浊度: '41%',
        弹夹: '4/6',
        战场态势: '交战中 · 轮次 2',
      });
      // Panel auto-updated via {{hud.*}} without any disk edit!
      expect(turn2!.panels?.[0]?.content).toContain('HP 22/34 · AC 16');
      expect(turn2!.panels?.[0]?.content).toContain('41% · 弹夹 4/6');
      expect(turn2!.panels?.[0]?.content).toContain('交战中 · 轮次 2');

      // Record Turn 2 commit marker + Turn 3 transcript
      appendTranscriptEvent('GENERIC', `✦ 第 #2 楼已归档 [id:${turn2!.id}]`);
      appendTranscriptEvent('USER_INPUT', '击毁目标并净化');
      appendTranscriptEvent('PLANNER_RESPONSE', '目标坠毁，她收回武装并净化灵魂宝石。');

      // ---- Turn 3: Post-combat clears 战场态势 via null ----
      const turn3Args = {
        campaignId: camp.id,
        branchId,
        game: '目标坠毁，她收回武装并净化灵魂宝石。',
        options: ['检查战利品'],
        location: '三号货舱',
        summary: '战斗结束并净化',
        hud: {
          浊度: '15%',
          战场态势: null,
        },
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'rp_commit_turn', args: turn3Args },
        },
        root,
      );
      const res3 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: turn3Args,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };

      const turn3 = res3.structuredContent?.turnBar?.turn;
      expect(turn3!.hud).toEqual({
        HP: '22/34',
        AC: '16',
        浊度: '15%',
        弹夹: '4/6',
      });
      expect(turn3!.hud?.['战场态势']).toBeUndefined();
      // Fallback {{hud.战场态势|非战斗}} renders cleanly!
      expect(turn3!.panels?.[0]?.content).toContain('- **战场态势**：非战斗');
      expect(turn3!.panels?.[0]?.content).toContain('15% · 弹夹 4/6');

      // Record Turn 3 commit marker + Amend A transcript
      appendTranscriptEvent('GENERIC', `✦ 第 #3 楼已归档 [id:${turn3!.id}]`);
      appendTranscriptEvent('USER_INPUT', '润色一下第三楼台词');
      appendTranscriptEvent('PLANNER_RESPONSE', '目标坠毁在磁轨旁，她收起武装缓了口气并净化灵魂宝石。');

      // ---- Amend Turn 3 (Case A: prose-only amend omitting hud preserves Turn 3 HUD) ----
      const amendAArgs = {
        campaignId: camp.id,
        branchId,
        amend: true,
        game: '目标坠毁在磁轨旁，她收起武装缓了口气并净化灵魂宝石。',
        options: ['检查战利品'],
        location: '三号货舱',
        summary: '战斗结束并净化（润色）',
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'rp_commit_turn', args: amendAArgs },
        },
        root,
      );
      const res3v2 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: amendAArgs,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };
      const turn3v2 = res3v2.structuredContent?.turnBar?.turn;
      expect(turn3v2?.hud).toEqual({
        HP: '22/34',
        AC: '16',
        浊度: '15%',
        弹夹: '4/6',
      });

      // Record Amend A commit marker + Amend B transcript
      appendTranscriptEvent('GENERIC', `✦ 第 #3 楼已修订 v2 [id:${turn3v2!.id}]`);
      appendTranscriptEvent('USER_INPUT', '把第三楼改成净灵后浊度降到 12%');
      appendTranscriptEvent('PLANNER_RESPONSE', '目标在最后关头反扑，她改用净灵立方稳住状态后脱战。');

      // ---- Amend Turn 3 (Case B: explicit hud re-applies cleanly against Turn 2 pre-amend baseline) ----
      const amendBArgs = {
        campaignId: camp.id,
        branchId,
        amend: true,
        game: '目标在最后关头反扑，她改用净灵立方稳住状态后脱战。',
        options: ['原地休整'],
        location: '三号货舱',
        summary: '脱战并降至 12% 浊度',
        hud: {
          浊度: '12%',
          战场态势: null,
        },
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'rp_commit_turn', args: amendBArgs },
        },
        root,
      );
      const res3v3 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: amendBArgs,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };
      expect(res3v3.structuredContent?.turnBar?.turn?.hud).toEqual({
        HP: '22/34',
        AC: '16',
        浊度: '12%',
        弹夹: '4/6',
      });
      // Verify foldAmendedTurns keeps previous revisions' HUD snapshots intact
      const folded = foldAmendedTurns(store.readArcTurns(camp.id, 1));
      const floor3Folded = folded.find((t) => t.floor === 3);
      expect(floor3Folded?.hud?.['浊度']).toBe('12%');
      expect(floor3Folded?.previousRevisions?.[0]?.hud?.['浊度']).toBe('15%');

      // ---- SessionStart & Post-/compact Rehydration ----
      const curVars = store.getCampaignVars(camp.id, branchId);
      expect(readLiveHudFromVars(curVars)).toEqual({
        HP: '22/34',
        AC: '16',
        浊度: '12%',
        弹夹: '4/6',
      });
      const sess = buildSessionStartSections({
        campaign: camp,
        card,
        preset,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
        campaignVars: curVars,
      });
      const sessText = sess.sections.join('\n\n');
      expect(sessText).toContain('## 当前实时热状态');
      expect(sessText).toContain('- **HP**：22/34');
      expect(sessText).toContain('- **浊度**：12%');
      // `_liveHud` is `_`-prefixed so never dumped raw in Campaign Vars JSON
      expect(sessText).not.toContain(LIVE_HUD_VAR_KEY);

      const rehyd = buildPostCheckpointRehydrationSections({
        checkpointStepIndex: 42,
        campaign: camp,
        card,
        preset,
        worldbooks: [],
        handoffTail: [],
        arcTurns: folded,
        campaignVars: curVars,
      });
      const rehydText = rehyd.sections.join('\n\n');
      expect(rehydText).toContain('## 当前实时热状态');
      expect(rehydText).toContain('- **实时状态 (HUD)**：HP=22/34 | AC=16 | 浊度=12% | 弹夹=4/6');

      // ---- Recall indexes & renders HUD snapshots ----
      const recalled = recallFloorsHybrid(folded, { query: '41%' });
      expect(recalled.hits.some((h) => h.turn.floor === 2)).toBe(true);
      expect(recalled.formattedText).toContain('- **实时状态 (HUD)**: HP=22/34 | AC=16 | 浊度=41%');

      // ---- Revert to Turn 1 rolls back `_liveHud` atomically while preserving raw disk template ----
      fs.writeFileSync(
        trPath,
        [
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
          }),
          JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '进入货舱迎战' }),
          JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            content: '她跃入失重货舱，点防阵列同步上线。',
          }),
          JSON.stringify({
            step_index: 4,
            type: 'GENERIC',
            content: `✦ 第 #1 楼已归档 [id:${turn1!.id}]`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const curBranch = store.getBranch(camp.id, branchId)!;
      const anc = getBranchAncestryTurns({ store, campaign: camp, branch: curBranch });
      const reverted = reconcileBranchVarsOnRevert({
        store,
        campaign: camp,
        branch: curBranch,
        currentArcTurns: anc.currentArcTurns,
        priorArcTurns: anc.priorArcTurns,
        liveTelemetry: anc.liveTelemetry,
        mode: 'pre_invocation',
      });
      expect(reverted.rolledBack).toBe(true);
      expect(readLiveHudFromVars(reverted.vars)).toEqual({
        HP: '34/34',
        AC: '16',
        浊度: '28%',
        弹夹: '6/6',
        战场态势: '交战中 · 轮次 1',
      });
      expect(fs.readFileSync(sheetPath, 'utf8')).toContain('{{hud.HP}}');

      // ---- Fork from Turn 1 inherits Turn 1's _liveHud cleanly & stays isolated ----
      const forkTrPath = path.join(root, 'transcript-fork.jsonl');
      fs.writeFileSync(
        forkTrPath,
        [
          JSON.stringify({
            step_index: 1,
            type: 'SYSTEM_MESSAGE',
            content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
          }),
          JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '进入货舱迎战' }),
          JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            content: '她跃入失重货舱，点防阵列同步上线。',
          }),
          JSON.stringify({
            step_index: 4,
            type: 'GENERIC',
            content: `✦ 第 #1 楼已归档 [id:${turn1!.id}]`,
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const forkedRes = resolveOrRegisterConversationBranch({
        store,
        conversationId: 'conv-hud-fork',
        transcriptPath: forkTrPath,
        hookState: store.getHookState(),
        brainRootOverride: path.join(root, 'no-brain'),
        allowFallback: false,
      });
      expect(forkedRes?.isNewlyForked).toBe(true);
      const forked = forkedRes!.branch;
      expect(readLiveHudFromVars(store.getCampaignVars(camp.id, forked.id))).toEqual({
        HP: '34/34',
        AC: '16',
        浊度: '28%',
        弹夹: '6/6',
        战场态势: '交战中 · 轮次 1',
      });
      // Mutating forked branch _liveHud does not touch main branch
      store.mergeCampaignVars(
        camp.id,
        { [LIVE_HUD_VAR_KEY]: { HP: '10/34', AC: '16' } },
        forked.id,
      );
      expect(readLiveHudFromVars(store.getCampaignVars(camp.id, branchId)).HP).toBe('34/34');
      expect(readLiveHudFromVars(store.getCampaignVars(camp.id, forked.id)).HP).toBe('10/34');
    } finally {
      await client.close();
    }
  }, 15000);

  it('coordinates parallel edit_file + rp_commit_turn via in-flight barrier and PostToolUse retroactive re-sync', async () => {
    const root = makeTmpDir('agy-parallel-sync-');
    const store = new TavernStore(root);
    const preset = store.savePreset(createDefaultNarrativePreset());
    const card: CharacterCardData = {
      id: 'card_sync',
      name: '织梦者',
      description: '星港魔法少女。',
      personality: '果决。',
      scenario: '星港甲板。',
      firstMessage: '警报亮起。',
      alternateGreetings: [],
      messageExample: '',
      systemPrompt: '',
      postHistoryInstructions: '',
      creatorNotes: '',
      tags: [],
      importedAt: new Date().toISOString(),
    };
    store.saveCard(card);
    const camp = store.createCampaign({
      name: '并行写入协调测试',
      cardId: card.id,
      presetId: preset.id,
      activeWorldbookIds: [],
      userName: '指挥官',
      userPersona: '战术员',
    });

    const convId = 'conv-parallel-sync';
    const trPath = path.join(root, 'transcript.jsonl');
    fs.writeFileSync(trPath, '', 'utf8');

    const bound = await bindConversationAndBuildSessionStart({
      store,
      campaignId: camp.id,
      conversationId: convId,
      transcriptPath: trPath,
    });
    const branchId = bound!.branch.id;
    const panelsDir = branchPanelsDir(store, camp.id, branchId);
    const sheetPath = path.join(panelsDir, 'character_sheet_hud.md');
    const notesPath = branchDirectorNotesFile(store, camp.id, branchId);

    fs.writeFileSync(
      sheetPath,
      [
        '---json',
        JSON.stringify(
          { title: '📋 人物卡', collapsible: true, defaultCollapsed: false, priority: 'core' },
          null,
          2,
        ),
        '---',
        '### 实时态势',
        '- HP {{hud.HP}} · 浊度 {{hud.浊度|-}}',
        '### 构筑',
        '- 武装：基础脉冲枪',
      ].join('\n'),
      'utf8',
    );

    const serverEntry = path.resolve(process.cwd(), 'dist', 'server', 'index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...process.env, AGY_TAVERN_WORKSPACE: root },
    });
    const client = new Client({ name: 'test-parallel-sync', version: '1.0.0' });
    await client.connect(transport);

    try {
      let stepIdx = 0;
      const appendEv = (type: string, content: string) => {
        stepIdx += 1;
        fs.appendFileSync(
          trPath,
          `${JSON.stringify({ step_index: stepIdx, type, content })}\n`,
          'utf8',
        );
      };
      appendEv(
        'SYSTEM_MESSAGE',
        `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]`,
      );

      // ---- Path 1: Parallel [edit_file, rp_commit_turn] where edit_file enters PreToolUse first ----
      appendEv('USER_INPUT', '领取新狙击枪并出击');
      appendEv('PLANNER_RESPONSE', '她换装完毕，端起星轨电磁狙击枪。');

      const editPre = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-1', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );
      expect(editPre.decision).toBe('allow');
      expect(listActiveInflightStateWrites(store.dataDir, camp.id, branchId).length).toBe(1);

      const t1Args = {
        campaignId: camp.id,
        branchId,
        game: '她换装完毕，端起星轨电磁狙击枪。',
        options: ['瞄准射击'],
        summary: '换装狙击枪出击',
        hud: { HP: '34/34', 浊度: '20%' },
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-commit-1', name: 'rp_commit_turn', args: t1Args },
        },
        root,
      );

      // Launch rp_commit_turn WHILE edit_file hasn't finished writing disk yet!
      const commitPromise = client.callTool({
        name: 'rp_commit_turn',
        arguments: t1Args,
      }) as Promise<{ structuredContent?: { turnBar?: { turn: StoryTurn } } }>;

      // Simulate edit_file finishing 80ms later + firing PostToolUse
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(
        sheetPath,
        fs.readFileSync(sheetPath, 'utf8').replace('基础脉冲枪', '星轨电磁狙击枪'),
        'utf8',
      );
      await runPostToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-1', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );

      const res1 = await commitPromise;
      const turn1 = res1.structuredContent?.turnBar?.turn;
      expect(turn1).toBeTruthy();
      // TurnBar received the freshly edited weapon AND interpolated {{hud.HP}} on the very first shot!
      expect(turn1!.panels?.[0]?.content).toContain('星轨电磁狙击枪');
      expect(turn1!.panels?.[0]?.content).toContain('HP 34/34 · 浊度 20%');
      expect(listActiveInflightStateWrites(store.dataDir, camp.id, branchId).length).toBe(0);

      // Verify errored edit_file still clears in-flight barrier immediately
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-err', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );
      expect(listActiveInflightStateWrites(store.dataDir, camp.id, branchId).length).toBe(1);
      await runPostToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          error: 'Target not found',
          toolCall: { id: 'tc-edit-err', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );
      expect(listActiveInflightStateWrites(store.dataDir, camp.id, branchId).length).toBe(0);

      // ---- Path 2: Reverse-order / late edit_file AFTER rp_commit_turn triggers PostToolUse retroactive re-sync ----
      appendEv('GENERIC', `✦ 第 #1 楼已归档 [id:${turn1!.id}]`);
      appendEv('USER_INPUT', '接住赛拉抛来的护盾并反击');
      appendEv('PLANNER_RESPONSE', '她接住护盾硬扛一击，与赛拉建立信任。');

      const t2Args = {
        campaignId: camp.id,
        branchId,
        game: '她接住护盾硬扛一击，与赛拉建立信任。',
        options: ['乘胜追击'],
        summary: '中弹但与赛拉建立信任',
        hud: { HP: '18/34', 浊度: '38%' },
        panels: [{ title: '本轮一次性检定', content: '反应豁免：19（成功）' }],
      };
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-commit-2', name: 'rp_commit_turn', args: t2Args },
        },
        root,
      );
      const res2 = (await client.callTool({
        name: 'rp_commit_turn',
        arguments: t2Args,
      })) as { structuredContent?: { turnBar?: { turn: StoryTurn } } };
      const turn2 = res2.structuredContent?.turnBar?.turn;
      expect(turn2!.panels?.some((p) => p.content.includes('信任羁绊：赛拉'))).toBe(false);

      // Now simulate late edit_file finishing AFTER rp_commit_turn already returned!
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-2a', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );
      fs.writeFileSync(
        sheetPath,
        `${fs.readFileSync(sheetPath, 'utf8')}\n- 信任羁绊：赛拉\n`,
        'utf8',
      );
      await runPostToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-2a', name: 'edit_file', args: { Path: sheetPath } },
        },
        root,
      );

      // Also late edit to director-notes.md in the same turn
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-2b', name: 'write_file', args: { Path: notesPath } },
        },
        root,
      );
      fs.writeFileSync(notesPath, '幕后：敌方援军将在两轮后抵达。\n', 'utf8');
      await runPostToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-2b', name: 'write_file', args: { Path: notesPath } },
        },
        root,
      );

      // Verify Turn #2 in arc-1.jsonl, vars.json, varsSnapshot, and history/floors/002.md are ALL updated!
      const turn2AfterResync = store.readArcTurns(camp.id, 1).find((t) => t.id === turn2!.id)!;
      const sheetPanelAfter = turn2AfterResync.panels?.find((p) => p.key === 'character_sheet_hud');
      expect(sheetPanelAfter?.content).toContain('信任羁绊：赛拉');
      // {{hud.*}} stayed interpolated with Turn #2's HUD!
      expect(sheetPanelAfter?.content).toContain('HP 18/34 · 浊度 38%');
      // Ephemeral one-off panel was preserved!
      expect(
        turn2AfterResync.panels?.some(
          (p) => p.title === '本轮一次性检定' && p.content.includes('19'),
        ),
      ).toBe(true);
      // Director notes updated in both branch vars and Turn #2 varsSnapshot!
      expect(readDirectorNotesFromVars(store.getCampaignVars(camp.id, branchId))).toContain(
        '敌方援军将在两轮后抵达',
      );
      expect(readDirectorNotesFromVars(turn2AfterResync.varsSnapshot)).toContain(
        '敌方援军将在两轮后抵达',
      );
      // Raw template preserved in vars._persistedPanels!
      expect(
        readPersistedPanelsFromVars(turn2AfterResync.varsSnapshot)[0]?.content,
      ).toContain('{{hud.HP}}');
      // History projection updated too!
      const floor2Md = fs.readFileSync(branchHistoryFloorFile(store, camp.id, branchId, 2), 'utf8');
      expect(floor2Md).toContain('信任羁绊：赛拉');
      expect(floor2Md).toContain('HP 18/34 · 浊度 38%');
      // Branch uncommitted write stamp cleared cleanly
      expect(store.getBranch(camp.id, branchId)?.lastVarsWriteUserTurns).toBeUndefined();

      // ---- Path 3: Next turn's PreInvocation clears same-turn marker so new-turn edits NEVER mutate Turn #2 ----
      appendEv('GENERIC', `✦ 第 #2 楼已归档 [id:${turn2!.id}]`);
      appendEv('USER_INPUT', '前往指挥室');
      await runPreInvocation(
        {
          conversationId: convId,
          transcriptPath: trPath,
          lastUserInput: '前往指挥室',
          invocationNum: 0,
        },
        root,
      );
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-3', name: 'write_file', args: { Path: notesPath } },
        },
        root,
      );
      fs.writeFileSync(notesPath, '第 3 轮尚未提交的新草稿手记。\n', 'utf8');
      await runPostToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { id: 'tc-edit-3', name: 'write_file', args: { Path: notesPath } },
        },
        root,
      );
      // Turn #2's snapshot must NOT have been mutated by Turn #3's pre-commit draft!
      const turn2StillClean = store.readArcTurns(camp.id, 1).find((t) => t.id === turn2!.id)!;
      expect(readDirectorNotesFromVars(turn2StillClean.varsSnapshot)).toContain(
        '敌方援军将在两轮后抵达',
      );
      expect(readDirectorNotesFromVars(turn2StillClean.varsSnapshot)).not.toContain(
        '第 3 轮尚未提交',
      );
    } finally {
      await client.close();
    }
  }, 15000);
});
