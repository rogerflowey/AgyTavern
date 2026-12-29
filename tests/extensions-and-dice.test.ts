import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TavernStore } from '../src/shared/storage.js';
import { drawFromPool, parseSlashRollArgs, rollDice, type DiceDeckState } from '../src/shared/dice-engine.js';
import {
  invokeExtensionAction,
  listAvailableExtensions,
} from '../src/shared/extensions.js';
import { runPostCommitProcessor } from '../src/shared/processor.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import {
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
} from '../src/shared/branch-engine.js';
import {
  buildPostCheckpointRehydrationSections,
  buildSessionStartSections,
  filterPromptVisibleCampaignVars,
} from '../src/shared/prompt-engine.js';
import { validateDataDirectory } from '../src/shared/data-guard.js';

function createTempStore() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agytavern-ext-dice-'));
  const store = new TavernStore(tmpRoot);
  return { tmpRoot, store };
}

describe('True-Random Dice Engine (Anko / COC 7e / D&D 5e)', () => {
  it('evaluates compound, keep-highest/lowest, COC bonus/penalty, D&D advantage, and Anko option tables', () => {
    // 1. Compound + modifier
    const r1 = rollDice({ expr: '3d6+5', reason: '力量属性' });
    expect(r1.total).toBeGreaterThanOrEqual(8);
    expect(r1.total).toBeLessThanOrEqual(23);
    expect(r1.terms.length).toBe(2);

    // 2. 4d6kh3 (drop lowest)
    const r2 = rollDice({ expr: '4d6kh3' });
    expect(r2.terms[0].rolls?.length).toBe(4);
    expect(r2.terms[0].kept?.length).toBe(3);
    expect(r2.terms[0].dropped?.length).toBe(1);
    expect(r2.total).toBeGreaterThanOrEqual(3);
    expect(r2.total).toBeLessThanOrEqual(18);

    // 3. COC 7e bonus die + target
    const rCoc = rollDice({ expr: '1d100b1<=65', reason: '侦查' });
    expect(rCoc.ruleset).toBe('coc');
    expect(rCoc.total).toBeGreaterThanOrEqual(1);
    expect(rCoc.total).toBeLessThanOrEqual(100);
    expect(rCoc.terms[0].kind).toBe('coc_bp');
    expect(rCoc.terms[0].rolls?.length).toBe(2);
    expect(rCoc.total).toBe(Math.min(...(rCoc.terms[0].rolls || [])));

    // 4. COC 7e penalty die
    const rCocPen = rollDice({ expr: '1d100', target: 50, ruleset: 'coc', penaltyDice: 2 });
    expect(rCocPen.terms[0].kind).toBe('coc_bp');
    expect(rCocPen.terms[0].rolls?.length).toBe(3);
    expect(rCocPen.total).toBe(Math.max(...(rCocPen.terms[0].rolls || [])));

    // 5. D&D 5e advantage + DC
    const rDnd = rollDice({ expr: '1d20+4>=15', advantage: true, reason: '敏捷豁免' });
    expect(rDnd.ruleset).toBe('dnd');
    expect(rDnd.terms[0].rolls?.length).toBe(2);
    expect(rDnd.naturalD20).toBe(Math.max(...(rDnd.terms[0].rolls || [])));
    expect(rDnd.total).toBe((rDnd.naturalD20 || 0) + 4);

    // 6. Anko range option table
    const opts = [
      '1-3 青梅竹马',
      '4-6 神秘商人',
      '7-9 巡逻卫兵',
      '10 大成功/大失败',
    ];
    const rAnko = rollDice({ options: opts, reason: '门后是谁' });
    expect(rAnko.ruleset).toBe('anko');
    expect(rAnko.total).toBeGreaterThanOrEqual(1);
    expect(rAnko.total).toBeLessThanOrEqual(10);
    expect(rAnko.matchedOption).toBeTruthy();

    // 7. Reject invalid expressions safely
    expect(() => rollDice({ expr: '0d6' })).toThrow();
    expect(() => rollDice({ expr: '999d6' })).toThrow();
    expect(() => rollDice({ expr: 'eval(1)' })).toThrow();
  });

  it('parses player /r slash command variants accurately', () => {
    const pure = parseSlashRollArgs('1d100');
    expect(pure.trailingAction).toBe('');
    expect(pure.request.expr).toBe('1d100');

    const withAction = parseSlashRollArgs('1d100<=65 我试着撬开这扇铁门');
    expect(withAction.request.expr).toBe('1d100<=65');
    expect(withAction.trailingAction).toBe('我试着撬开这扇铁门');

    const withAdv = parseSlashRollArgs('d20 adv 翻过矮墙');
    expect(withAdv.request.advantage).toBe(true);
    expect(withAdv.trailingAction).toBe('翻过矮墙');

    const ankoInline = parseSlashRollArgs('anko 去酒馆 | 去码头 | 原地休整');
    expect(ankoInline.isAnkoInlineTable).toBe(true);
    expect(ankoInline.request.options).toEqual(['去酒馆', '去码头', '原地休整']);
  });

  it('draws without replacement cleanly (stateless batch, exclude, full-cycle deck, partial reshuffle, and sliding window)', () => {
    // 1. Stateless full permutation via sides / expr / range
    const perm = drawFromPool({ sides: 6, count: 6 });
    expect(perm.drawn.length).toBe(6);
    expect(new Set(perm.drawn).size).toBe(6);
    expect(perm.drawnNumbers?.slice().sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(perm.remainingCount).toBe(0);

    const viaExpr = drawFromPool({ expr: '1d4', count: 3, exclude: [2] });
    expect(viaExpr.drawnNumbers?.length).toBe(3);
    expect(viaExpr.drawnNumbers).not.toContain(2);
    expect(new Set(viaExpr.drawnNumbers).size).toBe(3);

    const viaPool = drawFromPool({
      pool: ['1 朴实直白', '2 热络外放', '3 散漫随口', '4 急促紧绷'],
      count: 2,
      exclude: [2, '4 急促紧绷'],
    });
    expect(new Set(viaPool.drawn)).toEqual(new Set(['1 朴实直白', '3 散漫随口']));

    // 2. Persistent full-cycle deck: 6 single draws cover 1..6 with zero repeats; 7th reshuffles & avoids immediate repeat
    let deckState: DiceDeckState | undefined;
    const seenCycle1: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const r = drawFromPool({ deck: 'tone', sides: 6, count: 1 }, deckState);
      expect(r.reshuffled).toBe(false);
      expect(r.remainingCount).toBe(5 - i);
      seenCycle1.push(r.drawn[0]);
      deckState = r.nextDeckState;
    }
    expect(new Set(seenCycle1).size).toBe(6);
    const lastOfCycle1 = seenCycle1[5];

    const firstOfCycle2 = drawFromPool({ deck: 'tone', sides: 6, count: 1 }, deckState);
    expect(firstOfCycle2.reshuffled).toBe(true);
    expect(firstOfCycle2.drawn[0]).not.toBe(lastOfCycle1);
    expect(firstOfCycle2.remainingCount).toBe(5);
    deckState = firstOfCycle2.nextDeckState;

    // 3. Partial-cycle reshuffle: 5 cards left -> draw 3 (2 left) -> draw 3 (takes remaining 2 + 1 fresh, all 3 distinct!)
    const midDraw = drawFromPool({ deck: 'tone', sides: 6, count: 3 }, deckState);
    expect(midDraw.reshuffled).toBe(false);
    expect(midDraw.remainingCount).toBe(2);
    const remainingBeforeBridge = new Set(midDraw.remaining || []);
    deckState = midDraw.nextDeckState;

    const bridgeDraw = drawFromPool({ deck: 'tone', sides: 6, count: 3 }, deckState);
    expect(bridgeDraw.reshuffled).toBe(true);
    expect(bridgeDraw.drawn.length).toBe(3);
    expect(new Set(bridgeDraw.drawn).size).toBe(3);
    for (const rem of remainingBeforeBridge) {
      expect(bridgeDraw.drawn).toContain(rem);
    }
    expect(bridgeDraw.remainingCount).toBe(5);

    // 4. Sliding-window no-repeat deck: never repeats last 2 draws across 20 iterations
    let winDeck: DiceDeckState | undefined;
    const history: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const r = drawFromPool({ deck: 'win', sides: 5, count: 1, window: 2 }, winDeck);
      const val = r.drawn[0];
      expect(history.slice(-2)).not.toContain(val);
      history.push(val);
      winDeck = r.nextDeckState;
    }

    // 5. Pool text is never stored verbatim inside deck state (only hashed sig + numeric indices)
    const secretPoolDraw = drawFromPool({
      deck: 'secret_table',
      pool: ['机密真相A', '机密真相B', '机密真相C'],
      count: 1,
      silent: true,
    });
    expect(JSON.stringify(secretPoolDraw.nextDeckState)).not.toContain('机密真相');

    // 6. Rejects impossible counts cleanly
    expect(() => drawFromPool({ sides: 4, count: 5 })).toThrow();
    expect(() => drawFromPool({ sides: 1 })).toThrow();
    expect(() => drawFromPool({ expr: 'bad' })).toThrow();
  });
});

describe('Lightweight Extensions System & Built-in Dice Lifecycle', () => {
  it('isolates extensions per campaign and runs full dice lifecycle (SessionStart, /r, rp_ext_call, afterCommitTurn panel)', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const card = store.saveCard({
        id: 'anko_card',
        name: '安科导游卡',
        description: '冒险者酒馆。',
        personality: '',
        scenario: '',
        firstMessage: '欢迎来到冒险者酒馆！',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });

      // 1. Unmounted campaign: dice rules & /r are NOT active
      const plainCamp = store.createCampaign({
        name: '普通日常局',
        cardId: card.id,
        userName: '旅人',
      });
      const plainStart = await runPreInvocation(
        { conversationId: 'conv-plain', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const plainStartText = plainStart.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(plainStartText).not.toContain('安科 / 跑团骰子');

      const unmountedCall = await invokeExtensionAction({
        store,
        campaign: plainCamp,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'roll',
        args: { expr: '1d10' },
      });
      expect(unmountedCall.isError).toBe(true);
      expect(unmountedCall.text).toContain('尚未挂载');

      // 2. Mounted campaign (`activeExtensionIds: ['dice']`)
      const ankoCamp = store.createCampaign({
        name: '安科冒险局',
        cardId: card.id,
        userName: '旅人',
        activeExtensionIds: ['dice'],
      });
      const startOut = await runPreInvocation(
        { conversationId: 'conv-anko', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const startText = startOut.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(startText).toContain('安科 / 跑团骰子');
      expect(startText).toContain('rp_ext_call');
      const startCardMd = String(
        startOut.injectSteps!.find(
          (s) => !s.systemMessage.systemMessage && s.systemMessage.metadata?.user_markdown,
        )?.systemMessage.metadata?.user_markdown || '',
      );
      expect(startCardMd).toContain('扩展：🎲安科与跑团骰子');

      const branch = store.getActiveBranch(ankoCamp.id)!;

      // 3. Pure `/r 1d100` terminates locally (0 model tokens) & saves pending roll
      const localRoll = await runPreInvocation(
        { conversationId: 'conv-anko', invocationNum: 0, lastUserInput: '/r 1d100' },
        tmpRoot,
      );
      expect(localRoll.terminationBehavior).toBe('terminate');
      expect(String(localRoll.injectSteps?.[0].systemMessage.metadata?.user_markdown || '')).toContain('🎲');
      expect(localRoll.injectSteps?.[0].systemMessage.systemMessage).toContain('玩家本地掷骰已记录');

      // 4. `/r 1d100<=65 我试着撬开铁门` injects result AND proceeds to AI (`terminationBehavior: ''`)
      const actionRoll = await runPreInvocation(
        { conversationId: 'conv-anko', invocationNum: 0, lastUserInput: '/r 1d100<=65 我试着撬开铁门' },
        tmpRoot,
      );
      expect(actionRoll.terminationBehavior).toBe('');
      const actionSys = actionRoll.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(actionSys).toContain('本轮玩家骰点结果');
      expect(actionSys).toContain('1d100<=65');

      // 5. AI invokes `dice.roll` batch (including 1 secret roll) via invokeExtensionAction
      const aiRoll = await invokeExtensionAction({
        store,
        campaign: ankoCamp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'roll',
        args: {
          rolls: [
            { expr: '1d10', reason: '宝箱内容', options: ['1-5 金币', '6-9 药水', '10 大成功/大失败'] },
            { expr: '1d100<=40', reason: '暗骰陷阱', secret: true },
            {
              expr: '1d10',
              reason: '管家是否为敌方卧底',
              publicLabel: 'DM 幕后态势暗骰',
              secret: true,
              options: ['1-7 常规公事', '8-9 夹带私货', '10 敌方内线'],
            },
          ],
        },
      });
      expect(aiRoll.isError).toBeUndefined();
      expect(aiRoll.text).toContain('宝箱内容');
      expect(aiRoll.text).toContain('暗骰陷阱');

      // 6. Post-commit flushes pendingRolls into collapsible `🎲 本轮骰点记录` panel (masking secret roll)
      const post = await runPostCommitProcessor({
        store,
        campaign: ankoCamp,
        branchId: branch.id,
        card,
        preset: null,
        draft: {
          mode: 'theater',
          userMessage: '/r 1d100<=65 我试着撬开铁门',
          game: '铁锁发出一声清脆的咔嗒声。',
          options: ['打开箱子', '谨慎后退'],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      const dicePanel = post.draft.panels.find((p) => p.key === 'ext_dice_rolls');
      expect(dicePanel).toBeDefined();
      expect(dicePanel!.title).toContain('5 次');
      expect(dicePanel!.content).toContain('宝箱内容');
      expect(dicePanel!.content).toContain('🔒 **暗骰**【暗骰陷阱】');
      expect(dicePanel!.content).toContain('🔒 **暗骰**【DM 幕后态势暗骰】');
      expect(dicePanel!.content).not.toContain('管家是否为敌方卧底');
      expect(dicePanel!.content).not.toContain('敌方内线');
      expect(dicePanel!.content).not.toContain('1d100<=40');

      const diceVars = post.vars._dice as { pendingRolls: unknown[]; recentRolls: unknown[] };
      expect(diceVars.pendingRolls.length).toBe(0);
      expect(diceVars.recentRolls.length).toBe(5);

      // 7. History & clear_history actions
      const hist = await invokeExtensionAction({
        store,
        campaign: ankoCamp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'history',
        args: { limit: 10 },
      });
      expect(hist.text).toContain('最近 5 条');
      expect(hist.text).toContain('管家是否为敌方卧底');

      await invokeExtensionAction({
        store,
        campaign: ankoCamp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'clear_history',
        args: {},
      });
      expect(store.getCampaignVars(ankoCamp.id, branch.id)._dice).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('discovers, validates, and hot-loads custom extensions under data/extensions/<id>/', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const extDir = path.join(store.extensionsRootDir(), 'tarot');
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(
        path.join(extDir, 'extension.json'),
        JSON.stringify(
          {
            id: 'tarot',
            name: '塔罗牌占卜',
            version: '0.1.0',
            icon: '🃏',
            description: '自定义塔罗牌抽卡测试扩展',
            slashCommands: [
              { name: 'tarot', usage: '/tarot', description: '抽一张塔罗牌' },
            ],
            actions: [
              { name: 'draw', description: '抽取一张命运牌' },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );
      fs.writeFileSync(
        path.join(extDir, 'prompt.md'),
        '## 🃏 塔罗占卜规则\n可使用 `rp_ext_call({ extension: "tarot", action: "draw" })` 抽牌。',
        'utf8',
      );
      fs.writeFileSync(
        path.join(extDir, 'index.mjs'),
        `
export default {
  onSlashCommand({ vars }) {
    const count = Number(vars.tarotDraws || 0) + 1;
    return {
      terminate: true,
      userMarkdown: '> 🃏 抽到：**愚者（正位）**',
      varsPatch: { tarotDraws: count, lastCard: '愚者（正位）' },
    };
  },
  actions: {
    draw(_args, { vars }) {
      const count = Number(vars.tarotDraws || 0) + 1;
      return {
        text: '🃏 抽到：女祭司（逆位）',
        data: { card: '女祭司（逆位）' },
        varsPatch: { tarotDraws: count, lastCard: '女祭司（逆位）' },
      };
    },
  },
  afterCommitTurn(draft, { vars }) {
    if (!vars.lastCard) return;
    return {
      tags: { 命运牌: String(vars.lastCard) },
    };
  },
};
`,
        'utf8',
      );

      // Discovery & validation
      const allExts = listAvailableExtensions(store);
      expect(allExts.map((e) => e.id)).toContain('dice');
      expect(allExts.map((e) => e.id)).toContain('tarot');
      const issues = validateDataDirectory(store.dataDir);
      expect(issues.filter((i) => i.severity === 'error')).toEqual([]);

      const card = store.saveCard({
        id: 'tarot_card',
        name: '占卜师',
        description: '塔罗馆。',
        personality: '',
        scenario: '',
        firstMessage: '抽一张牌吧。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({
        name: '塔罗测试局',
        cardId: card.id,
        activeExtensionIds: ['tarot'],
      });

      const startOut = await runPreInvocation(
        { conversationId: 'conv-tarot', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const startSys = startOut.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(startSys).toContain('塔罗占卜规则');

      const slashOut = await runPreInvocation(
        { conversationId: 'conv-tarot', invocationNum: 0, lastUserInput: '/tarot' },
        tmpRoot,
      );
      expect(slashOut.terminationBehavior).toBe('terminate');
      expect(String(slashOut.injectSteps?.[0].systemMessage.metadata?.user_markdown || '')).toContain('愚者（正位）');

      const branch = store.getActiveBranch(camp.id)!;
      const drawOut = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'tarot',
        actionName: 'draw',
        args: {},
      });
      expect(drawOut.text).toContain('女祭司（逆位）');
      expect(store.getCampaignVars(camp.id, branch.id).tarotDraws).toBe(2);

      const post = await runPostCommitProcessor({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        draft: {
          mode: 'theater',
          userMessage: '翻开牌面',
          game: '烛火微微晃动。',
          options: [],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      expect(post.draft.tags['命运牌']).toBe('女祭司（逆位）');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('rolls back vars.json reliably on Revert (empty-vars floor, initialVars floor 0, and uncommitted /r roll)', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const card = store.saveCard({
        id: 'rev_card',
        name: '回滚测试卡',
        description: '测试。',
        personality: '',
        scenario: '',
        firstMessage: '开场。',
        alternateGreetings: [],
        messageExample: '',
        systemPrompt: '',
        postHistoryInstructions: '',
        creatorNotes: '',
        tags: [],
        importedAt: new Date().toISOString(),
      });
      const camp = store.createCampaign({
        name: '回滚测试局',
        cardId: card.id,
        activeExtensionIds: ['dice'],
      });
      const convId = 'conv-revert-vars';
      const transcriptFp = path.join(tmpRoot, 'revert-transcript.jsonl');

      // Seed initial character sheet vars at floor 0 before /rp-start
      const initBranch = store.ensureBranches(camp.id)[0];
      store.saveCampaignVars(camp.id, { hp: 100, san: 60 }, initBranch.id);

      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/rp-start', transcriptPath: transcriptFp },
        tmpRoot,
      );
      let branch = store.getActiveBranch(camp.id)!;
      expect(branch.initialVars).toEqual({ hp: 100, san: 60 });

      // Turn #1 commits with NO varsSnapshot field (simulating legacy empty-vars turn) -> treat as {}
      const t1 = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '行动 1',
          game: '第 1 楼正文',
          options: [],
          comment: '',
          branchId: branch.id,
          conversationId: convId,
        },
        1,
        1,
      );
      // Turn #2 commits with modified vars (e.g. dice + hp change)
      const t2Vars = { hp: 75, _dice: { pendingRolls: [], recentRolls: [{ total: 42 }] } };
      store.saveCampaignVars(camp.id, t2Vars, branch.id);
      const t2 = store.appendTurn(
        camp.id,
        {
          mode: 'theater',
          userMessage: '行动 2',
          game: '第 2 楼正文',
          options: [],
          comment: '',
          branchId: branch.id,
          parentTurnId: t1.id,
          conversationId: convId,
          varsSnapshot: t2Vars,
        },
        2,
        1,
      );
      branch = store.saveBranch(camp.id, { ...branch, lastSyncedHeadTurnId: t2.id });

      // Case A: User clicks Revert back to Turn #1 (which had undefined/empty varsSnapshot!)
      fs.writeFileSync(
        transcriptFp,
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '行动 1' }),
          JSON.stringify({ step_index: 1, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${t1.id}]` }),
        ].join('\n') + '\n',
        'utf8',
      );
      let anc = getBranchAncestryTurns({ store, campaign: camp, branch });
      const recA = reconcileBranchVarsOnRevert({
        store,
        campaign: camp,
        branch,
        currentArcTurns: anc.currentArcTurns,
        priorArcTurns: anc.priorArcTurns,
        liveTelemetry: anc.liveTelemetry,
        mode: 'poll',
      });
      expect(recA.rolledBack).toBe(true);
      expect(store.getCampaignVars(camp.id, branch.id)).toEqual({});
      branch = recA.branch;

      // Case B: User does local `/r 1d100` (user turn #2, uncommitted -> writes _dice.pendingRolls), then Reverts `/r`!
      await runPreInvocation(
        { conversationId: convId, invocationNum: 0, lastUserInput: '/r 1d100', transcriptPath: transcriptFp },
        tmpRoot,
      );
      branch = store.getActiveBranch(camp.id)!;
      expect(store.getCampaignVars(camp.id, branch.id)._dice).toBeDefined();
      expect(branch.lastVarsWriteUserTurns).toBe(2);

      // Simulate past grace window & reverted transcript still at 1 user turn -> poll immediately rolls back!
      branch = store.saveBranch(camp.id, {
        ...branch,
        lastVarsWriteAt: new Date(Date.now() - 10_000).toISOString(),
      });
      anc = getBranchAncestryTurns({ store, campaign: camp, branch });
      const recB = reconcileBranchVarsOnRevert({
        store,
        campaign: camp,
        branch,
        currentArcTurns: anc.currentArcTurns,
        priorArcTurns: anc.priorArcTurns,
        liveTelemetry: anc.liveTelemetry,
        mode: 'poll',
      });
      expect(recB.rolledBack).toBe(true);
      expect(store.getCampaignVars(camp.id, branch.id)).toEqual({});
      branch = recB.branch;

      // Case C: User Reverts ALL the way back to floor 0 -> restores branch.initialVars ({ hp: 100, san: 60 })!
      fs.writeFileSync(
        transcriptFp,
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${camp.name}]` }) + '\n',
        'utf8',
      );
      anc = getBranchAncestryTurns({ store, campaign: camp, branch });
      const recC = reconcileBranchVarsOnRevert({
        store,
        campaign: camp,
        branch,
        currentArcTurns: anc.currentArcTurns,
        priorArcTurns: anc.priorArcTurns,
        liveTelemetry: anc.liveTelemetry,
        mode: 'poll',
      });
      expect(recC.rolledBack).toBe(true);
      expect(store.getCampaignVars(camp.id, branch.id)).toEqual({ hp: 100, san: 60 });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('remembers enabled extensions via defaultExtensionIds and auto-inherits from previous campaign when unset', () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const c1 = store.createCampaign({ name: '局一', cardId: 'card_a', activeExtensionIds: ['dice'] });
      expect(c1.activeExtensionIds).toEqual(['dice']);

      // Without explicit defaultExtensionIds, new campaign inherits prevCamp's enabled extensions
      const c2 = store.createCampaign({ name: '局二', cardId: 'card_b' });
      expect(c2.activeExtensionIds).toEqual(['dice']);

      // Explicit defaultExtensionIds takes priority even if current campaign disabled extensions
      store.saveConfig({ defaultExtensionIds: ['dice'] });
      store.saveCampaign({ ...c2, activeExtensionIds: [] });
      const c3 = store.createCampaign({ name: '局三', cardId: 'card_c' });
      expect(c3.activeExtensionIds).toEqual(['dice']);

      // Explicit empty defaultExtensionIds [] starts new campaigns cleanly with no extensions
      store.saveConfig({ defaultExtensionIds: [] });
      const c4 = store.createCampaign({ name: '局四', cardId: 'card_d' });
      expect(c4.activeExtensionIds).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('excludes _-prefixed internal extension vars (e.g. _dice) from SessionStart and post-/compact rehydration', () => {
    const { tmpRoot, store } = createTempStore();
    try {
      const camp = store.createCampaign({ name: '变量过滤测试', cardId: 'c_filter' });

      expect(
        filterPromptVisibleCampaignVars({ _dice: { recentRolls: [{ total: 99 }] }, hp: 80 }),
      ).toEqual({ hp: 80 });

      // Only internal `_dice` -> omit Campaign Vars section completely
      const onlyInternal = buildSessionStartSections({
        campaign: camp,
        card: null,
        preset: null,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
        campaignVars: { _dice: { pendingRolls: [], recentRolls: [{ total: 42 }] } },
      });
      const onlyInternalText = onlyInternal.sections.join('\n');
      expect(onlyInternalText).not.toContain('当前持久化状态变量');
      expect(onlyInternalText).not.toContain('_dice');

      // Mixed `_dice` + gameplay vars on post-/compact rehydration -> inject ONLY gameplay vars
      const rehyd = buildPostCheckpointRehydrationSections({
        campaign: camp,
        card: null,
        preset: null,
        worldbooks: [],
        archiveMarkdown: '',
        handoffTail: [],
        arcTurns: [],
        campaignVars: {
          _dice: { pendingRolls: [], recentRolls: [{ total: 77 }] },
          gold: 250,
        },
        checkpointStepIndex: 12,
      });
      const rehydText = rehyd.sections.join('\n');
      expect(rehydText).toContain('当前持久化状态变量');
      expect(rehydText).toContain('"gold": 250');
      expect(rehydText).not.toContain('_dice');
      expect(rehydText).not.toContain('recentRolls');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports dice.draw named decks, silent batch secrecy, deck persistence across roll/commit, and pure-prompt extensions', async () => {
    const { tmpRoot, store } = createTempStore();
    try {
      // Create a zero-code pure-prompt extension (no entry / index.mjs)
      const extDir = path.join(store.extensionsRootDir(), 'sandbox-dm');
      fs.mkdirSync(extDir, { recursive: true });
      fs.writeFileSync(
        path.join(extDir, 'extension.json'),
        JSON.stringify(
          {
            id: 'sandbox-dm',
            name: '沙盒战役暗骰城主规则书',
            version: '1.0.0',
            icon: '📜',
            description: '纯 Prompt 城主暗骰规则书',
            promptFile: 'prompt.md',
            slashCommands: [],
            actions: [],
          },
          null,
          2,
        ),
        'utf8',
      );
      fs.writeFileSync(
        path.join(extDir, 'prompt.md'),
        '# 沙盒战役暗骰城主规则书\n使用 `dice.draw` 不放回抽取。',
        'utf8',
      );

      // Zero errors AND zero warnings on pure-prompt extension validation
      const issues = validateDataDirectory(store.dataDir);
      expect(issues).toEqual([]);
      expect(listAvailableExtensions(store).map((e) => e.id)).toContain('sandbox-dm');

      const card = store.saveCard({
        id: 'dm_card',
        name: '沙盒测试卡',
        description: '测试。',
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
        name: '沙盒暗骰局',
        cardId: card.id,
        activeExtensionIds: ['dice', 'sandbox-dm'],
      });

      const startOut = await runPreInvocation(
        { conversationId: 'conv-sandbox-dm', invocationNum: 0, lastUserInput: '/rp-start' },
        tmpRoot,
      );
      const startText = startOut.injectSteps!.map((s) => s.systemMessage.systemMessage).join('\n');
      expect(startText).toContain('沙盒战役暗骰城主规则书');
      expect(startText).toContain('dice.draw');

      const branch = store.getActiveBranch(camp.id)!;

      // Batch silent draw for 3 core NPC styles + 3 values (all strictly distinct, silent inherited)
      const batchDraw = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'draw',
        args: {
          silent: true,
          draws: [
            { deck: 'dm_ch_style', sides: 6, count: 3, reset: true, reason: '核心NPC画风' },
            { deck: 'dm_ch_value', sides: 4, count: 3, reset: true, reason: '核心NPC价值观' },
          ],
        },
      });
      expect(batchDraw.isError).toBeUndefined();
      const [styleRes, valueRes] = batchDraw.data as Array<{ drawn: string[]; remainingCount: number }>;
      expect(new Set(styleRes.drawn).size).toBe(3);
      expect(styleRes.remainingCount).toBe(3);
      expect(new Set(valueRes.drawn).size).toBe(3);
      expect(valueRes.remainingCount).toBe(1);

      // Outer silent: true on batch dice.roll ALSO stays completely silent & preserves decks!
      const silentBatchRoll = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'roll',
        args: {
          silent: true,
          rolls: [
            { expr: '1d3', reason: '表A' },
            { expr: '1d3', reason: '表B' },
          ],
        },
      });
      expect(silentBatchRoll.isError).toBeUndefined();

      // Commit turn: NO ext_dice_rolls panel leaks to TurnBar, AND decks survive commit!
      const post1 = await runPostCommitProcessor({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        draft: {
          mode: 'theater',
          userMessage: '开章',
          game: '雨夜的港口静悄悄。',
          options: [],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      expect(post1.draft.panels.find((p) => p.key === 'ext_dice_rolls')).toBeUndefined();

      // Subsequent draw from same deck continues without replacement!
      const nextStyle = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'draw',
        args: { deck: 'dm_ch_style', sides: 6, count: 1, silent: true },
      });
      const nextStyleData = nextStyle.data as { drawn: string[]; remainingCount: number };
      expect(styleRes.drawn).not.toContain(nextStyleData.drawn[0]);
      expect(nextStyleData.remainingCount).toBe(2);

      // Reset-only call clears that deck cleanly
      const resetRes = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'draw',
        args: { deck: 'dm_ch_style', reset: true, count: 0, silent: true },
      });
      expect(resetRes.isError).toBeUndefined();
      expect(resetRes.text).toContain('已重置牌堆');
      const diceVars = store.getCampaignVars(camp.id, branch.id)._dice as {
        decks?: Record<string, DiceDeckState>;
      };
      expect(diceVars.decks?.dm_ch_style).toBeUndefined();
      expect(diceVars.decks?.dm_ch_value).toBeDefined();

      // Non-silent draw appears in TurnBar dice panel as expected
      const publicDraw = await invokeExtensionAction({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        extensionId: 'dice',
        actionName: 'draw',
        args: { pool: ['红桃A', '黑桃K', '方块Q'], count: 1, reason: '公开抽牌' },
      });
      expect(publicDraw.isError).toBeUndefined();
      const post2 = await runPostCommitProcessor({
        store,
        campaign: camp,
        branchId: branch.id,
        card,
        preset: null,
        draft: {
          mode: 'theater',
          userMessage: '抽牌',
          game: '发牌员翻开底牌。',
          options: [],
          comment: '',
          tags: {},
          panels: [],
        },
      });
      const dicePanel = post2.draft.panels.find((p) => p.key === 'ext_dice_rolls');
      expect(dicePanel).toBeDefined();
      expect(dicePanel!.content).toContain('公开抽牌');
      expect(dicePanel!.content).not.toContain('核心NPC画风');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
