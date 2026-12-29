import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import {
  buildPreInvocationTail,
  buildSessionStartSections,
} from '../src/shared/prompt-engine.js';
import { bindConversationAndBuildSessionStart } from '../src/shared/session-binder.js';
import {
  recordRecentTurnCommit,
  readRecentTurnCommit,
  registerInflightStateWrite,
  clearInflightStateWrite,
} from '../src/shared/state-sync-barrier.js';
import {
  extractTopLevelParameterKeys,
  invokeExtensionAction,
} from '../src/shared/extensions.js';
import { runPostCommitProcessor } from '../src/shared/processor.js';
import {
  branchHistoryFloorFile,
  syncBranchHistoryProjection,
} from '../src/shared/branch-workspace.js';
import { formatPanelForModelText } from '../src/shared/panel-ledger.js';
import { recallFloorsHybrid } from '../src/shared/recall.js';
import { runPreToolUse } from '../src/hooks/pre-tool-use.js';
import { BRANCH_CLEARANCE_VAR_KEY } from '../src/shared/reference-gate.js';
import {
  buildWorldbookToc,
  collectAllLoreEntriesAnnotated,
  getHandcraftedTocSourceGroups,
} from '../src/shared/lore-engine.js';
import {
  listReferenceDeepShelves,
  listReferenceFiles,
} from '../src/shared/reference-reader.js';

function installMockTacticalExtension(targetDataDir: string) {
  const extDir = path.join(targetDataDir, 'extensions', 'mock-map');
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(
    path.join(extDir, 'extension.json'),
    JSON.stringify(
      {
        id: 'mock-map',
        name: '模拟战术地图',
        version: '1.0.0',
        description: '用于测试扩展自省、参数别名校验与面板纯文本摘要投影的模拟扩展',
        entry: 'index.mjs',
        actions: [
          {
            name: 'create',
            description: '创建模拟地图与初始单位',
            parameters: '{ name?: string, tokens?: Array<{ name, hp, maxHp }> }',
          },
          {
            name: 'update',
            description: '按别名或规范键更新单位状态',
            parameters: '{ round?: number, upsertTokens?: Array<{ id, hp }> }',
            argAliases: {
              tokenUpdates: 'upsertTokens',
            },
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(extDir, 'index.mjs'),
    `export default {
  actions: {
    create(args) {
      const tokens = Array.isArray(args.tokens) ? args.tokens : [];
      const state = { name: args.name || '测试地图', round: 1, tokens };
      return {
        text: '已创建地图：' + state.name + '（' + tokens.map((t) => '[' + t.name + '] HP ' + t.hp + '/' + t.maxHp).join('；') + '）',
        varsPatch: { _mock_map: state },
      };
    },
    update(args, ctx) {
      const prev = ctx.vars?._mock_map || { name: '测试地图', round: 1, tokens: [] };
      const updates = Array.isArray(args.upsertTokens) ? args.upsertTokens : [];
      const nextTokens = prev.tokens.map((tok) => {
        const hit = updates.find((u) => u.id === tok.name);
        return hit ? { ...tok, hp: hit.hp } : tok;
      });
      const nextState = { ...prev, round: args.round ?? prev.round, tokens: nextTokens };
      return {
        text: '第 ' + nextState.round + ' 回合：' + nextTokens.map((t) => '[' + t.name + '] HP ' + t.hp + '/' + t.maxHp).join('；'),
        varsPatch: { _mock_map: nextState },
      };
    },
  },
  afterCommitTurn(draft, ctx) {
    const state = ctx.vars?._mock_map;
    if (!state) return;
    const summary = state.tokens.map((t) => t.name + ' HP ' + t.hp + '/' + t.maxHp).join(' | ');
    return {
      panels: [
        ...(draft.panels || []),
        {
          key: 'ext_tactical_map',
          title: '战术地图 · ' + state.name,
          content: '<style>.m{fill:#fff}</style><svg width="320" height="240"><rect class="m"/></svg>',
          textSummary: '第 ' + state.round + ' 回合 · ' + summary,
        },
      ],
    };
  },
};
`,
    'utf8',
  );
}

describe('P0/P1 Architecture & Technical Redesigns', () => {
  it('defaults campaigns to pointer lore mode, isolates OOC lore scanning, prioritizes direct input hits, and handles trailing /ooc off', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-lore-policy-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_tts',
        name: '白川茧',
        description: '外勤见习',
        personality: '谨慎',
        scenario: '新雅典轨道站',
        firstMessage: '开场白：建卡步骤 Step 1-5。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        embeddedLorebook: [
          {
            uid: 'orb_cmd',
            comment: '轨道指挥部百科',
            content: '轨道指挥部涵盖新加坡太空梯、巴黎与圣彼得堡的长篇宏大背景。',
            keys: ['轨道指挥部'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 5,
            position: 'after_char',
            depth: 2,
            useRegex: false,
          },
          {
            uid: 'contract',
            comment: '延迟契约条款',
            content: '孵化者允许在特定临界状态下暂缓愿望兑现。',
            keys: ['延迟契约'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'after_char',
            depth: 2,
            useRegex: false,
          },
        ],
        importedAt: new Date().toISOString(),
      });

      // 1. Brand-new campaign defaults to pointer mode
      const camp = store.createCampaign({ name: '飞向星空团', cardId: card.id, userName: '茧' });
      expect(camp.loreInjectionMode).toBe('pointer');

      const convId = 'conv-lore-policy';
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const branch = store.getActiveBranch(camp.id)!;
      store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '抬头望向轨道站',
        game: '轨道指挥部的信号灯在舷窗外闪烁。',
        options: [],
        comment: '',
        branchId: branch.id,
        conversationId: convId,
      });

      // 2. Default pointer mode on theater turn: emits compact clue path, never expands full body or consumes arc budget
      const theaterPre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '询问延迟契约的细节' },
        tmpRoot,
      );
      const theaterText = (theaterPre.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(theaterText).toContain('[本轮相关世界书线索（未展开');
      expect(theaterText).toContain('延迟契约条款');
      expect(theaterText).not.toContain('孵化者允许在特定临界状态下暂缓愿望兑现');
      // Direct user hit (`延迟契约条款`, order 20) ranks BEFORE background history hit (`轨道指挥部百科`, order 5)!
      expect(theaterText.indexOf('延迟契约条款')).toBeLessThan(theaterText.indexOf('轨道指挥部百科'));
      expect(store.getConversationHookState(convId)?.injectedLoreTokens || 0).toBe(0);

      // 3. Even when campaign explicitly sets `loreInjectionMode: 'auto'`, `/ooc` MUST NOT scan `arcTurns`
      //    and MUST stay pointer-only without consuming arc Lore budget or polluting `injectedLoreUids`!
      store.saveCampaign({ ...camp, loreInjectionMode: 'auto' });
      const oocPre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/ooc 问一下延迟契约的规则' },
        tmpRoot,
      );
      const oocText = (oocPre.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(oocText).toContain('单轮 OOC 讨论');
      expect(oocText).toContain('延迟契约条款');
      expect(oocText).not.toContain('轨道指挥部百科'); // prior floor prose NOT scanned!
      expect(oocText).not.toContain('孵化者允许在特定临界状态下暂缓愿望兑现'); // pointer-only!
      expect(store.getConversationHookState(convId)?.injectedLoreTokens || 0).toBe(0);
      expect(Object.keys(store.getConversationHookState(convId)?.injectedLoreUids || {})).not.toContain(
        `card:${card.id}:contract`,
      );

      // 4. Trailing `/ooc off` while in persistent OOC mode switches back to theater AND runs prefix as action
      store.saveCampaign({ ...store.getCampaign(camp.id)!, mode: 'chat' });
      const exitPre = await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: 'A 悬浮球形投影仪 独行怪人 /ooc off' },
        tmpRoot,
      );
      expect(exitPre.terminationBehavior).toBe('');
      expect(store.getCampaign(camp.id)?.mode).toBe('theater');
      const exitText = (exitPre.injectSteps || [])
        .map((s) => s.systemMessage.systemMessage)
        .join('\n');
      expect(exitText).toContain('正文流式模式');
      expect(exitText).toContain('句尾 `/ooc off` 切回剧场模式');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('omits #0 opening greeting automatically on Arc 2 / handoffTail / archive sessions', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-arc2-greeting-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_arc2',
        name: '沙盒城主',
        description: '战役设定',
        personality: '',
        scenario: '',
        firstMessage: '【Step 1-5 建卡开场白】请选择你的出身与初始装备。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '沙盒战役', cardId: card.id, userName: '旅人' });

      // Arc 1 brand-new session still includes #0 opening greeting
      const arc1 = buildSessionStartSections({
        campaign: camp,
        card,
        preset: null,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
      });
      expect(arc1.sections.join('\n')).toContain('Step 1-5 建卡开场白');

      // Arc 2 handoff with tail/archive MUST omit #0 opening greeting by default (both helper & binder)
      const arc2Camp = store.saveCampaign({ ...camp, arcNumber: 2, compactionCount: 1 });
      const arc2Branch = store.saveBranch(arc2Camp.id, {
        id: 'main_arc2',
        label: '主线 · 第 2 段',
        arcNumber: 2,
        kind: 'compaction',
        compactionCount: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      store.saveHandoffTail(
        arc2Camp.id,
        [{ floor: 2, arc: 1, mode: 'theater', userMessage: '进入新雅典', game: '第二楼结尾。' }],
        arc2Branch.id,
      );

      const bound = await bindConversationAndBuildSessionStart({
        store,
        conversationId: 'conv-arc2-clean',
        campaignId: arc2Camp.id,
        branchId: arc2Branch.id,
      });
      expect(bound).not.toBeNull();
      const sysJoined = bound!.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n');
      const uiJoined = bound!.injectSteps
        .map((s) => String(s.systemMessage.metadata?.user_markdown || ''))
        .join('\n');
      expect(sysJoined).not.toContain('Step 1-5 建卡开场白');
      expect(uiJoined).not.toContain('Step 1-5 建卡开场白');
      expect(sysJoined).toContain('第二楼结尾');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-terminates PreInvocation after rp_commit_turn (zero ✦ turn), backfills on TERMINAL_CUSTOM_HOOK, and keeps Stop prompt compact', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-post-commit-term-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_term',
        name: '林晚',
        description: '馆员',
        personality: '',
        scenario: '',
        firstMessage: '欢迎。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '流式终止测试', cardId: card.id, userName: '玩家' });
      const convId = 'conv-term-1';
      const logsDir = path.join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const trPath = path.join(logsDir, 'transcript.jsonl');
      const fullPath = path.join(logsDir, 'transcript_full.jsonl');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: trPath },
        tmpRoot,
      );
      const branch = store.getActiveBranch(camp.id)!;

      // Turn 1 starts at invocationNum=0
      const userRows = [
        { step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>\n推开旧书馆木门\n</USER_REQUEST>' },
      ];
      fs.writeFileSync(trPath, userRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      fs.writeFileSync(fullPath, userRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '推开旧书馆木门', transcriptPath: trPath },
        tmpRoot,
      );

      // Before rp_commit_turn, invocationNum=1 (e.g. after read_file/rp_ext_call) does NOT terminate
      const midTool = await runPreInvocation(
        { conversationId: convId, invocationNum: 1, lastUserInput: '推开旧书馆木门', transcriptPath: trPath },
        tmpRoot,
      );
      expect(midTool.terminationBehavior).toBeUndefined();

      // Now rp_commit_turn commits turn with empty game (to test TERMINAL_CUSTOM_HOOK backfill)
      const turn = store.appendTurn(camp.id, {
        id: 'turn_auto_term_1',
        mode: 'theater',
        userMessage: '推开旧书馆木门',
        game: '',
        options: ['往里走'],
        comment: '',
        branchId: branch.id,
        conversationId: convId,
      });
      recordRecentTurnCommit(store.dataDir, {
        conversationId: convId,
        campaignId: camp.id,
        branchId: branch.id,
        turnId: turn.id,
        floor: turn.floor,
        arcNumber: branch.arcNumber,
        ephemeralPanels: [],
      });

      // If a parallel state/ write is still inflight, do NOT terminate yet
      registerInflightStateWrite(store.dataDir, {
        token: 'tc_inflight_1',
        campaignId: camp.id,
        branchId: branch.id,
        conversationId: convId,
      });
      const whileInflight = await runPreInvocation(
        { conversationId: convId, invocationNum: 1, lastUserInput: '推开旧书馆木门', transcriptPath: trPath },
        tmpRoot,
      );
      expect(whileInflight.terminationBehavior).toBeUndefined();
      clearInflightStateWrite(store.dataDir, { token: 'tc_inflight_1' });

      // Once inflight writes clear, PreInvocation (invocationNum=1) terminates immediately (no ✦ API call!)
      const afterCommit = await runPreInvocation(
        { conversationId: convId, invocationNum: 1, lastUserInput: '推开旧书馆木门', transcriptPath: trPath },
        tmpRoot,
      );
      expect(afterCommit.terminationBehavior).toBe('terminate');

      // Stop hook receives TERMINAL_CUSTOM_HOOK -> backfills streamed prose & clears recentTurnCommit
      const committedRows = [
        ...userRows,
        {
          step_index: 6,
          type: 'PLANNER_RESPONSE',
          content: '潮湿的冷风顺着旧书馆门缝钻了进来，柜台后的煤油灯微微摇晃，映出满墙泛黄的卷宗与雨夜窗影。',
          tool_calls: [{ name: 'mcp_agy-tavern_agy-tavern_rp_commit_turn', args: {} }],
        },
        {
          step_index: 7,
          type: 'GENERIC',
          content: `✦ 第 #1 楼已归档 [id:${turn.id}]`,
        },
      ];
      fs.writeFileSync(trPath, committedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      fs.writeFileSync(fullPath, committedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

      const stopRes = await runStop(
        { conversationId: convId, transcriptPath: trPath, terminationReason: 'TERMINAL_CUSTOM_HOOK' },
        tmpRoot,
      );
      expect(stopRes.decision).toBeUndefined();
      expect(store.readArcTurns(camp.id, branch.arcNumber)[0].game).toContain('潮湿的冷风顺着旧书馆门缝钻了进来');
      expect(readRecentTurnCommit(store.dataDir, convId)).toBeNull();

      // Verify Stop continuation prompt stays ultra-compact (<180 chars) on missed commit
      const missedRows = [
        { step_index: 10, type: 'USER_INPUT', content: '<USER_REQUEST>\n走近柜台\n</USER_REQUEST>' },
        {
          step_index: 11,
          type: 'PLANNER_RESPONSE',
          content: '我沿着积灰的橡木地板一步步走近旧书馆柜台，耳畔只剩雨滴拍打玻璃窗与古老挂钟缓慢摆动的嘀嗒声。'.repeat(2),
        },
      ];
      fs.writeFileSync(trPath, missedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      fs.writeFileSync(fullPath, missedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

      const stopMissed = await runStop(
        { conversationId: convId, transcriptPath: trPath, terminationReason: 'NO_TOOL_CALL' },
        tmpRoot,
      );
      expect(stopMissed.decision).toBe('continue');
      expect(stopMissed.reason).toContain('[系统自动补录]');
      expect(stopMissed.reason!.length).toBeLessThan(180);

      // TERMINAL_CUSTOM_HOOK never triggers auto-commit retry even without a committed turn
      const stopNoRetry = await runStop(
        { conversationId: convId, transcriptPath: trPath, terminationReason: 'TERMINAL_CUSTOM_HOOK' },
        tmpRoot,
      );
      expect(stopNoRetry.decision).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('validates rp_ext_call params, provides built-in help, normalizes argAliases, and projects textSummary into floors/NNN.md', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-ext-tmap-'));
    try {
      const store = new TavernStore(tmpRoot);
      installMockTacticalExtension(store.dataDir);

      // 1. Top-level parameter key parser handles nested braces & generics cleanly
      const parsedKeys = extractTopLevelParameterKeys(
        "{ name?: string, moves?: Array<{target,to,elevation?}>, doors?: Array<{pos,open?}>, flag?: boolean }",
      );
      expect(Array.from(parsedKeys || []).sort()).toEqual(['doors', 'flag', 'moves', 'name']);

      const card = store.saveCard({
        id: 'card_tmap',
        name: '卡佳',
        description: '魔法少女',
        personality: '',
        scenario: '',
        firstMessage: '开局。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({
        name: '战术地图验证局',
        cardId: card.id,
        userName: '白川茧',
        activeExtensionIds: ['mock-map'],
      });
      const branch = store.getActiveBranch(camp.id)!;

      // 2. Built-in `help` introspection action works without extension-defined `help` handler
      const helpAll = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'mock-map',
        actionName: 'help',
        args: {},
      });
      expect(helpAll.isError).toBeUndefined();
      expect(helpAll.text).toContain('upsertTokens');
      expect(helpAll.text).toContain('create');

      // 3. `create` initializes extension state cleanly
      const created = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'mock-map',
        actionName: 'create',
        args: {
          name: '废弃配电室',
          tokens: [
            { name: '白川茧', hp: 8, maxHp: 8 },
            { name: '卡佳', hp: 30, maxHp: 30 },
          ],
        },
      });
      expect(created.isError).toBeUndefined();
      expect(created.text).toContain('[卡佳]');
      expect(created.text).toContain('HP 8/8');

      // 4. `update` seamlessly normalizes `tokenUpdates` -> `upsertTokens` via `argAliases`
      //    AND warns loudly on truly unknown top-level args
      const updated = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'mock-map',
        actionName: 'update',
        args: {
          round: 2,
          tokenUpdates: [
            { id: '白川茧', hp: 7 },
            { id: '卡佳', hp: 27 },
          ],
          mysteryParam: true,
        },
      });
      expect(updated.isError).toBeUndefined();
      expect(updated.text).toContain('HP 7/8');
      expect(updated.text).toContain('HP 27/30');
      expect(updated.text).toContain('⚠️ **参数警告**');
      expect(updated.text).toContain('`mysteryParam`');
      expect(updated.text).not.toContain('`tokenUpdates`');

      // 5. `afterCommitTurn` emits full SVG `content` for UI AND compact `textSummary` for floors/NNN.md & recall
      const post = await runPostCommitProcessor({
        store,
        campaign: camp,
        card,
        preset: null,
        branchId: branch.id,
        draft: {
          mode: 'theater',
          userMessage: '开火掩护',
          game: '卡佳侧身掩护白川茧。',
          options: [],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      const mapPanel = post.draft.panels.find((p) => p.key === 'ext_tactical_map');
      expect(mapPanel).toBeDefined();
      expect(mapPanel!.content).toContain('<svg');
      expect(mapPanel!.textSummary).toBeTruthy();
      expect(mapPanel!.textSummary).not.toContain('<svg');
      expect(mapPanel!.textSummary).toContain('HP 7/8');
      expect(mapPanel!.textSummary).toContain('HP 27/30');

      const savedTurn = store.appendTurn(camp.id, {
        mode: 'theater',
        userMessage: '开火掩护',
        game: '卡佳侧身掩护白川茧。',
        options: [],
        comment: '',
        panels: [
          ...post.draft.panels,
          {
            key: 'legacy_svg_panel',
            title: '旧版 SVG 面板',
            content: '<style>.x{color:red}</style><div class="cap">战况概要</div><svg width="800"><rect/></svg>',
          },
        ],
        branchId: branch.id,
      });

      syncBranchHistoryProjection({
        store,
        campaign: camp,
        branch,
        allAncestryTurns: [savedTurn],
      });
      const floorMd = fs.readFileSync(
        branchHistoryFloorFile(store, camp.id, branch.id, savedTurn.floor),
        'utf8',
      );
      expect(floorMd).toContain('HP 7/8');
      expect(floorMd).toContain('HP 27/30');
      expect(floorMd).not.toContain('<svg');
      expect(floorMd).not.toContain('<style');
      expect(floorMd).toContain('战况概要');

      // Recall with includePanels also uses textSummary / sanitized text (zero SVG flood!)
      const recalled = recallFloorsHybrid([savedTurn], { floors: [savedTurn.floor], includePanels: true });
      expect(recalled.formattedText).toContain('HP 27/30');
      expect(recalled.formattedText).not.toContain('<svg');
      expect(formatPanelForModelText({ content: '<style>a{}</style><svg></svg>文本' })).toContain('文本');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces grep_search sandbox boundaries and single-file .gate.json clearance rules for rp-director', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-grep-sandbox-'));
    try {
      const store = new TavernStore(tmpRoot);
      const card = store.saveCard({
        id: 'card_grep',
        name: '卡佳',
        description: '外勤',
        personality: '',
        scenario: '',
        firstMessage: '开始。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({ name: '检索沙盒局', cardId: card.id, userName: '茧' });
      const convId = 'conv-grep-sandbox';
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const branch = store.getActiveBranch(camp.id)!;

      // Prepare public reference file + gated vault with 1 unlocked file & 1 locked file
      const pubDir = path.join(store.dataDir, 'references', 'public');
      const vaultDir = path.join(store.dataDir, 'references', 'classified');
      fs.mkdirSync(pubDir, { recursive: true });
      fs.mkdirSync(vaultDir, { recursive: true });
      const pubFile = path.join(pubDir, '03-humans-and-magical-girls.md');
      fs.writeFileSync(pubFile, '# 卡佳\nHP 30\n', 'utf8');
      fs.writeFileSync(
        path.join(vaultDir, '.gate.json'),
        JSON.stringify({
          name: '机密档案库',
          defaultClearance: 2,
          mode: 'deny',
          rules: [{ path: 'secret-top.md', clearance: 3, label: '绝密' }],
        }),
        'utf8',
      );
      const unlockedFile = path.join(vaultDir, 'brief-a.md');
      const lockedFile = path.join(vaultDir, 'secret-top.md');
      fs.writeFileSync(unlockedFile, '已解封情报', 'utf8');
      fs.writeFileSync(lockedFile, '未解封绝密', 'utf8');

      store.mergeCampaignVars(
        camp.id,
        {
          [BRANCH_CLEARANCE_VAR_KEY]: {
            level: 0,
            unlocked: ['classified/brief-a.md'],
          },
        },
        branch.id,
      );

      // 1. Allowed: grep_search on public reference file & public directory
      const allowPubFile = await runPreToolUse(
        {
          conversationId: convId,
          toolCall: { name: 'grep_search', args: { SearchPath: pubFile, Query: '卡佳' } },
        },
        tmpRoot,
      );
      expect(allowPubFile.decision).toBe('allow');

      // 2. Allowed: grep_search targeting the single individually-unlocked file inside a gated vault
      const allowUnlockedFile = await runPreToolUse(
        {
          conversationId: convId,
          toolCall: { name: 'grep_search', args: { SearchPath: unlockedFile, Query: '情报' } },
        },
        tmpRoot,
      );
      expect(allowUnlockedFile.decision).toBe('allow');

      // 3. Denied: grep_search targeting the locked file OR the vault directory itself
      const denyLockedFile = await runPreToolUse(
        {
          conversationId: convId,
          toolCall: { name: 'grep_search', args: { SearchPath: lockedFile, Query: '绝密' } },
        },
        tmpRoot,
      );
      expect(denyLockedFile.decision).toBe('deny');

      const denyVaultDir = await runPreToolUse(
        {
          conversationId: convId,
          toolCall: { name: 'grep_search', args: { SearchPath: vaultDir, Query: '情报' } },
        },
        tmpRoot,
      );
      expect(denyVaultDir.decision).toBe('deny');

      // 4. Denied: grep_search on runtime/ or outside data/
      const denyRuntime = await runPreToolUse(
        {
          conversationId: convId,
          toolCall: {
            name: 'grep_search',
            args: { SearchPath: path.join(store.dataDir, 'runtime'), Query: 'key' },
          },
        },
        tmpRoot,
      );
      expect(denyRuntime.decision).toBe('deny');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('formats grouped base-dir Worldbook TOC and clean reference shelf catalog without noise or 24-file truncation', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-compact-toc-'));
    try {
      const store = new TavernStore(tmpRoot);
      const wb = store.saveWorldbook({
        id: 'wb_demo',
        name: '演示设定集',
        importedAt: new Date().toISOString(),
        entries: [
          {
            uid: 'u1',
            comment: '星港通讯规范',
            content: '内容一',
            keys: ['星港'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'before_char',
            depth: 4,
            useRegex: false,
          },
          {
            uid: 'u2',
            comment: '轨道防务矩阵',
            content: '内容二',
            keys: ['防务'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 20,
            position: 'before_char',
            depth: 4,
            useRegex: false,
          },
        ],
      });

      const all = collectAllLoreEntriesAnnotated(null, [wb]);
      const baseDir = path.join(store.worldbookDir(wb.id), 'entries');
      const filePathByKey = new Map<string, string>([
        [`wb:${wb.id}:u1`, path.join(baseDir, '001_星港通讯规范.md')],
        [`wb:${wb.id}:u2`, path.join(baseDir, '002.md')],
      ]);
      const toc = buildWorldbookToc(all, { filePathByKey });
      // Base dir declared ONCE in group header, NOT repeated per entry
      expect(toc.text.split(baseDir).length - 1).toBe(1);
      // Descriptive filename emits filename alone (no duplicated title)
      expect(toc.text).toContain('- `001_星港通讯规范.md`');
      expect(toc.text).not.toContain('`001_星港通讯规范.md` — 星港通讯规范');
      // Opaque numeric filename appends entry title
      expect(toc.text).toContain('- `002.md` — 轨道防务矩阵');

      // Protocol entry mentioning rp_search_lore + >=50% external .md appendix paths must NOT suppress auto-TOC
      const wbWithProtocol = store.saveWorldbook({
        id: 'wb_proto',
        name: '带查证协议的世界书',
        importedAt: new Date().toISOString(),
        entries: [
          {
            uid: 'proto',
            comment: '原著查证协议',
            content: [
              '本世界书词条见自动目录，可调用 rp_search_lore 检索。常用参考附录路径如下：',
              '- 时间线：`novel/books/99/001.md`',
              '- 组织一：`novel/books/99/002.md`',
              '- 组织二：`novel/books/99/003.md`',
              '- 译名表：`novel/books/99/004.md`',
              '- 问答集：`novel/books/99/005.md`',
              '- 密卷说明：`classified/cl3/C3-01.md`',
              '说明文字：'.repeat(120),
            ].join('\n'),
            keys: ['查证'],
            secondaryKeys: [],
            constant: true,
            enabled: true,
            selective: false,
            order: 1,
            position: 'before_char',
            depth: 4,
            useRegex: false,
          },
          {
            uid: 'd1',
            comment: '飞船引擎',
            content: '引擎细节',
            keys: ['引擎'],
            secondaryKeys: [],
            constant: false,
            enabled: true,
            selective: false,
            order: 10,
            position: 'before_char',
            depth: 4,
            useRegex: false,
          },
        ],
      });
      const protoAll = collectAllLoreEntriesAnnotated(null, [wbWithProtocol]);
      const detectedManual = getHandcraftedTocSourceGroups(
        protoAll.filter((x) => x.entry.constant),
      );
      expect(detectedManual.has(`wb:${wbWithProtocol.id}`)).toBe(false);

      // Reference reader ignores scripts/static noise and discovers deep novel shelves while hiding gated vaults
      const refsDir = path.join(store.dataDir, 'references');
      fs.mkdirSync(path.join(refsDir, 'novel', 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(refsDir, 'novel', 'static'), { recursive: true });
      fs.mkdirSync(path.join(refsDir, 'novel', 'books', '01'), { recursive: true });
      fs.mkdirSync(path.join(refsDir, 'novel', 'books', '02'), { recursive: true });
      fs.mkdirSync(path.join(refsDir, 'rulebook', '01-basics'), { recursive: true });
      fs.mkdirSync(path.join(refsDir, 'vault', 'cl5', 'deep'), { recursive: true });

      fs.writeFileSync(path.join(refsDir, 'novel', 'readme.md'), '# 简介', 'utf8');
      fs.writeFileSync(path.join(refsDir, 'novel', 'scripts', 'source.txt'), 'HUGE DUMP', 'utf8');
      fs.writeFileSync(path.join(refsDir, 'novel', 'static', 'index.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(refsDir, 'novel', 'books', 'readme.md'), '# 卷目', 'utf8');
      fs.writeFileSync(path.join(refsDir, 'novel', 'books', '01', 'ch01.md'), '第一章', 'utf8');
      fs.writeFileSync(path.join(refsDir, 'novel', 'books', '02', 'ch02.md'), '第二章', 'utf8');
      // Create 28 files inside rulebook/ to verify >24 files are NOT truncated
      for (let i = 1; i <= 28; i += 1) {
        fs.writeFileSync(
          path.join(refsDir, 'rulebook', '01-basics', `sec-${String(i).padStart(2, '0')}.md`),
          i === 1 ? 'x'.repeat(12 * 1024) : '# short',
          'utf8',
        );
      }
      fs.writeFileSync(
        path.join(refsDir, 'vault', '.gate.json'),
        JSON.stringify({ mode: 'ask', defaultClearance: 5, hideFromCatalog: true, rules: [] }),
        'utf8',
      );
      fs.writeFileSync(path.join(refsDir, 'vault', 'cl5', 'deep', 'secret.md'), 'TOP SECRET', 'utf8');

      const refFiles = listReferenceFiles(refsDir);
      const rels = refFiles.map((f) => f.relPath);
      expect(rels).not.toContain('novel/scripts/source.txt');
      expect(rels).not.toContain('novel/static/index.json');
      expect(rels).not.toContain('vault/cl5/deep/secret.md');
      expect(rels).toContain('rulebook/01-basics/sec-28.md');

      const deepShelves = listReferenceDeepShelves(refsDir);
      expect(deepShelves).toEqual([
        { relDir: 'novel/books', childDirs: ['01', '02'], deepFileCount: 2 },
      ]);

      const camp = store.createCampaign({ name: '目录测试局', userName: '玩家' });
      const built = buildSessionStartSections({
        campaign: camp,
        card: null,
        preset: null,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
        referenceFiles: refFiles,
        referenceDeepShelves: deepShelves,
        workspacePaths: {
          dataDir: store.dataDir,
          refsDir,
          stateDir: path.join(tmpRoot, 'state'),
          panelsDir: path.join(tmpRoot, 'state', 'panels'),
          directorNotesFile: path.join(tmpRoot, 'state', 'director-notes.md'),
          historyDir: path.join(tmpRoot, 'history'),
          historyIndexFile: path.join(tmpRoot, 'history', 'index.md'),
          historyFloorsDir: path.join(tmpRoot, 'history', 'floors'),
          historyOocFile: path.join(tmpRoot, 'history', 'ooc.md'),
          loreDirs: [],
          loreFilePaths: new Map(),
        },
      });
      const refSec = built.sections.find((s) => s.startsWith('## 外部参考资料目录')) || '';
      expect(refSec).toContain(`### \`rulebook/\`（28 份 · 基目录：\`${path.join(refsDir, 'rulebook')}\`）`);
      expect(refSec).toContain('- `01-basics/sec-01.md` [12KB]');
      expect(refSec).toContain('- `01-basics/sec-28.md`');
      expect(refSec).toContain('`novel/books/`（深层子目录：`01/`、`02/` · 共 2 份');
      expect(refSec).not.toContain('source.txt');
      expect(refSec).not.toContain('secret.md');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
