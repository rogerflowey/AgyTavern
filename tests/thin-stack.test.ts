import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  CampaignMeta,
  CharacterCardData,
  HandoffTailTurn,
  LorebookEntry,
  StoryTurn,
  WorldbookData,
} from '../src/shared/types.js';
import {
  buildWorldbookToc,
  collectAllLoreEntriesAnnotated,
  estimateTextTokens,
  getHandcraftedTocSourceGroups,
  scanTriggeredLoreWithBudget,
  searchLoreEntriesHybrid,
} from '../src/shared/lore-engine.js';
import {
  buildPostCheckpointRehydrationSections,
  buildPreInvocationTail,
  buildSessionStartSections,
  splitIntoHookChunks,
} from '../src/shared/prompt-engine.js';
import {
  DIRECTOR_NOTES_VAR_KEY,
  formatDirectorNotesForRehydration,
  formatPersistedPanelsForRehydration,
  readDirectorNotesFromVars,
} from '../src/shared/panel-ledger.js';
import {
  extractOocExcerptsFromTranscript,
  readLatestUserStepInfo,
  stripLegacyStoryWrappers,
} from '../src/shared/telemetry.js';
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { createDefaultNarrativePreset } from '../src/shared/default-preset.js';
import { listReferenceFiles } from '../src/shared/reference-reader.js';

function makeEntry(
  overrides: Partial<LorebookEntry> & { uid: string; comment: string; content: string },
): LorebookEntry {
  return {
    keys: [],
    secondaryKeys: [],
    constant: false,
    enabled: true,
    selective: false,
    order: 100,
    position: 'in_chat',
    depth: 4,
    useRegex: false,
    ...overrides,
  };
}

function makeCampaign(overrides: Partial<CampaignMeta> = {}): CampaignMeta {
  const now = new Date().toISOString();
  return {
    id: 'camp_thin',
    name: '薄补丁栈测试剧目',
    cardId: 'card_thin',
    presetId: 'preset_thin',
    activeWorldbookIds: ['wb_a'],
    greetingIndex: 0,
    userName: 'Alice',
    userPersona: '',
    mode: 'theater',
    arcNumber: 1,
    keepTailTurns: 5,
    warnTokenK: 300,
    createdAt: now,
    updatedAt: now,
    compactionCount: 0,
    ...overrides,
  };
}

function makeCard(): CharacterCardData {
  const now = new Date().toISOString();
  return {
    id: 'card_thin',
    name: 'Lyra',
    description: '一位在边缘星港担任领航员的少女。',
    personality: '冷静、敏锐。',
    scenario: '深空停泊港。',
    firstMessage: '灯塔的信号闪了三下。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook: [],
    createdAt: now,
    updatedAt: now,
  };
}

function makeTurn(floor: number, userMessage: string, game: string, extra: Partial<StoryTurn> = {}): StoryTurn {
  return {
    id: `turn_${floor}`,
    floor,
    arc: 1,
    timestamp: new Date().toISOString(),
    mode: 'theater',
    userMessage,
    game,
    options: [],
    comment: '',
    tags: {},
    ...extra,
  };
}

describe('Thin-stack context, directorNotes, lore budgets, and stability fixes', () => {
  it('calibrates Gemini CJK token estimation above legacy 0.72/char', () => {
    const zh = '星际航线与轨道引力井的导航校准规范，包含完整的跃迁坐标校验。';
    const est = estimateTextTokens(zh);
    expect(est).toBeGreaterThanOrEqual(Math.floor(zh.length * 0.85));
    expect(estimateTextTokens('hello world 12345')).toBeLessThan(10);
  });

  it('supports multi-query BM25 search via queries[] and marks summaryOnly on matchedEntries', () => {
    const wb: WorldbookData = {
      id: 'wb_a',
      name: '星域设定',
      entries: [
        makeEntry({ uid: '1', comment: '跃迁引擎', keys: ['跃迁'], content: '跃迁引擎需要稳定晶格与坐标信标。' }),
        makeEntry({ uid: '2', comment: '护盾电池', keys: ['护盾'], content: '外挂电池力场盾可吸收高能粒子冲击。' }),
      ],
      createdAt: '',
      updatedAt: '',
    };
    const all = collectAllLoreEntriesAnnotated(null, [wb]);

    const fullRes = searchLoreEntriesHybrid(all, { queries: ['跃迁', '力场盾'] });
    expect(fullRes.matchedEntries?.length).toBe(2);
    expect(fullRes.matchedEntries?.every((m) => m.summaryOnly === false && (m.estimatedTokens || 0) > 0)).toBe(true);

    const sumRes = searchLoreEntriesHybrid(all, { queries: ['跃迁'], summaryOnly: true });
    expect(sumRes.matchedEntries?.[0]?.summaryOnly).toBe(true);
    expect(sumRes.matchedEntries?.[0]?.estimatedTokens).toBe(0);
  });

  it('omits OOC turn comments and enforces 40% history-only cap under focused lore scan', () => {
    const wb: WorldbookData = {
      id: 'wb_a',
      name: '大世界书',
      entries: [
        makeEntry({
          uid: 'ooc_hit',
          comment: '规则书彩蛋',
          keys: ['暗骰秘籍'],
          content: '不应被上一轮 OOC comment 触发。',
        }),
        makeEntry({
          uid: 'hist_big_1',
          comment: '历史长词条一',
          keys: ['旧港历史'],
          content: '旧港的漫长编年史。'.repeat(220),
          order: 10,
        }),
        makeEntry({
          uid: 'hist_big_2',
          comment: '历史长词条二',
          keys: ['旧港历史'],
          content: '另一份旧港长篇资料。'.repeat(220),
          order: 20,
        }),
        makeEntry({
          uid: 'direct_hit',
          comment: '玩家直提词条',
          keys: ['红灯区'],
          content: '玩家本轮直接提到的地点详情。'.repeat(80),
          order: 30,
        }),
      ],
      createdAt: '',
      updatedAt: '',
    };
    const all = collectAllLoreEntriesAnnotated(null, [wb]);
    const turns = [
      makeTurn(1, '询问旧事', '旧港历史', { comment: 'DM 备注：这里查了暗骰秘籍' }),
      makeTurn(2, '继续走', '她提到了旧港历史的往事。'),
    ];
    const scan = scanTriggeredLoreWithBudget({
      allEntries: all,
      lastUserInput: '我们去红灯区看看',
      recentTurns: turns,
      alreadyInjectedKeys: new Set(),
      defaultScanDepth: 2,
      scanScope: 'focused',
      maxTokensPerTurn: 4000,
      maxTokensPerArc: 20000,
      alreadyUsedArcTokens: 0,
    });

    const admittedKeys = scan.admitted.map((m) => m.entry.uid);
    const deferredKeys = scan.deferred.map((d) => d.key);
    expect(admittedKeys).toContain('direct_hit');
    expect(admittedKeys).not.toContain('ooc_hit');
    expect(deferredKeys.some((k) => k.includes('hist_big_2'))).toBe(true);
  });

  it('detects handcrafted TOC per-worldbook without hiding sibling worldbooks', () => {
    const manualTocBody = [
      '以下是本世界书的动态词条导航目录，请按需调用 rp_search_lore 查阅：',
      '- 词条一：简介',
      '- 词条二：简介',
      '- 词条三：简介',
      '- 词条四：简介',
      '- 词条五：简介',
      '- 词条六：简介',
      '补充说明：'.repeat(140),
    ].join('\n');
    const wbA: WorldbookData = {
      id: 'wb_a',
      name: '带手工目录的书',
      entries: [
        makeEntry({ uid: 'toc', comment: '总目录索引', constant: true, content: manualTocBody }),
        makeEntry({ uid: 'a1', comment: 'A词条', keys: ['A'], content: 'A内容' }),
      ],
      createdAt: '',
      updatedAt: '',
    };
    const wbB: WorldbookData = {
      id: 'wb_b',
      name: '无目录的兄弟书',
      entries: [
        makeEntry({ uid: 'b1', comment: 'B词条', keys: ['B'], content: 'B内容' }),
      ],
      createdAt: '',
      updatedAt: '',
    };
    const all = collectAllLoreEntriesAnnotated(null, [wbA, wbB]);
    const manualGroups = getHandcraftedTocSourceGroups(all.filter((x) => x.entry.constant));
    expect(manualGroups.has('wb:wb_a')).toBe(true);
    expect(manualGroups.has('wb:wb_b')).toBe(false);

    const toc = buildWorldbookToc(all, { excludeSourceGroups: manualGroups });
    expect(toc.text).toContain('B词条');
    expect(toc.text).not.toContain('A词条');
  });

  it('rehydrates backstage directorNotes, startup reference catalog, and respects panel priority', () => {
    const campaign = makeCampaign({ keepTailTurns: 4, rehydrationFullTailTurns: 2, rehydrationTailTokenBudget: 4000 });
    const card = makeCard();
    const vars = {
      [DIRECTOR_NOTES_VAR_KEY]: '暗线：船长将在 3 轮后收到密令。',
    };
    expect(readDirectorNotesFromVars(vars)).toContain('暗线');
    expect(formatDirectorNotesForRehydration(readDirectorNotesFromVars(vars))).toContain('导演幕后手记');

    const start = buildSessionStartSections({
      campaign,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      campaignVars: vars,
      referenceFiles: [{ relPath: 'rules/core.md', sizeBytes: 4096 }],
    });
    const joined = start.sections.join('\n');
    expect(joined).toContain('导演幕后手记');
    expect(joined).toContain('暗线：船长将在 3 轮后收到密令。');
    expect(joined).toContain('rules/core.md');

    const tailTurns: HandoffTailTurn[] = [1, 2, 3, 4].map((n) => ({
      floor: n,
      arc: 1,
      mode: 'theater',
      userMessage: `行动 ${n}`,
      game: `正文内容 ${n}。`.repeat(120),
    }));
    const rehyd = buildPostCheckpointRehydrationSections({
      campaign,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: tailTurns,
      arcTurns: [],
      campaignVars: vars,
      referenceFiles: [{ relPath: 'rules/core.md', sizeBytes: 4096 }],
      checkpointStepIndex: 50,
    });
    expect(rehyd.sections.join('\n')).toContain('导演幕后手记');
    expect(rehyd.fullTailCount).toBeLessThanOrEqual(2);

    const panelMd = formatPersistedPanelsForRehydration(
      [
        { key: 'hud_fx', title: '装饰栏', content: 'x'.repeat(800), display: 'inline', collapsible: true, defaultCollapsed: true, priority: 'low', updatedFloor: 1 },
        { key: 'character_ledger', title: '人物档案', content: '核心角色状态', display: 'sheet', collapsible: true, defaultCollapsed: false, priority: 'core', updatedFloor: 1 },
      ],
      600,
    );
    expect(panelMd).toContain('## 当前分支面板与档案目录');
    expect(panelMd).toContain('character_ledger.md');
    expect(panelMd).toContain('hud_fx.md');
    expect(panelMd).not.toContain('核心角色状态');
    expect(panelMd).not.toContain('rp_memory_ops');
  });

  it('avoids dangling markdown headings in splitIntoHookChunks and clarifies theater anchor', () => {
    const bodyA = '段落一内容。'.repeat(280);
    const bodyB = '段落二内容。'.repeat(280);
    const md = `${bodyA}\n\n## 独立章节标题\n\n${bodyB}`;
    const chunks = splitIntoHookChunks(md, Buffer.byteLength(bodyA, 'utf8') + 60);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].trim().endsWith('## 独立章节标题')).toBe(false);
    expect(chunks[1].startsWith('## 独立章节标题')).toBe(true);

    const tail = buildPreInvocationTail({
      campaign: makeCampaign(),
      card: makeCard(),
      preset: null,
      worldbooks: [],
      lastUserInput: '继续前进',
      recentTurns: [],
      alreadyInjectedKeys: new Set(),
      estimatedArcTokens: 1000,
    });
    expect(tail.text).toContain('正文末尾严禁写 `✦`');
    expect(tail.text).toContain('必须在同一次回复内直接附带调用');
  });

  it('recognizes persistent OOC anchors in transcript recall and handles Turn-0 /rp fallback', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-thin-stack-'));
    try {
      const trPath = path.join(tmpDir, 'transcript.jsonl');
      const lines = [
        { step_index: 0, type: 'USER_INPUT', content: '/ooc on' },
        { step_index: 1, type: 'SYSTEM_MESSAGE', content: '[本地状态变更：已进入持久 OOC]' },
        { step_index: 2, type: 'USER_INPUT', content: '这一段我想慢一点推进' },
        { step_index: 3, type: 'SYSTEM_MESSAGE', content: '[本轮锚点 · 持久 OOC 模式]' },
        { step_index: 4, type: 'PLANNER_RESPONSE', content: '好的，接下来放慢节奏细写。' },
        { step_index: 5, type: 'USER_INPUT', content: '走进酒馆' },
        { step_index: 6, type: 'SYSTEM_MESSAGE', content: '[本轮锚点 · 正文流式模式（必守）]' },
        { step_index: 7, type: 'PLANNER_RESPONSE', content: '木门吱呀一声推开。' },
      ];
      fs.writeFileSync(trPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

      const ooc = extractOocExcerptsFromTranscript(trPath);
      expect(ooc.length).toBe(1);
      expect(ooc[0].userMessage).toContain('慢一点推进');
      expect(ooc[0].assistantReply).toContain('放慢节奏');

      // Turn-0 /rp fallback when host strips lastUserInput
      const rpTrPath = path.join(tmpDir, 'rp-turn0.jsonl');
      fs.writeFileSync(
        rpTrPath,
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '/rp is a [Slash Command]: /rp' }) + '\n',
        'utf8',
      );
      const latest = readLatestUserStepInfo(rpTrPath);
      expect(latest?.rawContent).toContain('/rp');

      const res = await runPreInvocation(
        {
          conversationId: 'conv_turn0',
          transcriptPath: rpTrPath,
          lastUserInput: '',
          invocationNum: 0,
        },
        tmpDir,
      );
      expect(res.terminationBehavior).toBe('terminate');
      const sysMsg = res.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      expect(sysMsg).toContain('不要调用 rp_open_reader');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never injects #0 opening greeting on mid-campaign tight-budget rehydration and preserves recent tail turns', () => {
    const campaign = makeCampaign({ keepTailTurns: 6, rehydrationFullTailTurns: 2 });
    const heavyCard: CharacterCardData = {
      ...makeCard(),
      description: '超长角色设定详述。'.repeat(1200),
      firstMessage: 'UNIQUE_OPENING_GREETING_SHOULD_NOT_APPEAR_MID_CAMPAIGN',
    };
    const heavyWb: WorldbookData = {
      id: 'wb_a',
      name: '厚重常驻书',
      entries: [
        makeEntry({
          uid: 'const_heavy',
          comment: '常驻总纲',
          constant: true,
          content: '常驻世界法则条目详情。'.repeat(1400),
        }),
      ],
      createdAt: '',
      updatedAt: '',
    };
    const arcTurns: StoryTurn[] = [1, 2, 3, 4].map((n) =>
      makeTurn(n, `行动 ${n}`, `第 ${n} 楼战斗现场：关键台词_FLOOR_${n}`),
    );
    const rehyd = buildPostCheckpointRehydrationSections({
      campaign,
      card: heavyCard,
      preset: createDefaultNarrativePreset(),
      worldbooks: [heavyWb],
      archiveMarkdown: '',
      handoffTail: [],
      arcTurns,
      campaignVars: { [DIRECTOR_NOTES_VAR_KEY]: '长线暗流：幕后派系将在次日黎明换防。' },
      checkpointStepIndex: 231,
      maxTotalBytes: 24_000,
    });
    const joined = rehyd.sections.join('\n\n---\n\n');
    expect(Buffer.byteLength(joined, 'utf8')).toBeLessThanOrEqual(24_000);
    expect(joined).not.toContain('UNIQUE_OPENING_GREETING_SHOULD_NOT_APPEAR_MID_CAMPAIGN');
    expect(joined).not.toContain('## #0 开场白');
    expect(joined).toContain('关键台词_FLOOR_4');
    expect(joined).toContain('长线暗流：幕后派系将在次日黎明换防。');
    expect(rehyd.rehydratedTailCount).toBeGreaterThanOrEqual(1);
  });

  it('filters tooling configs, dotfiles, and locked .gate.json vaults from reference catalog while revealing unlocked files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ref-filter-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'repo'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'classified'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'repo', '.prettierrc.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'repo', 'package.json'), '{"name":"x"}', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'repo', 'tsconfig.json'), '{}', 'utf8');
      fs.writeFileSync(path.join(tmpDir, 'repo', 'guide.md'), '# 公开指南\n内容', 'utf8');
      fs.writeFileSync(
        path.join(tmpDir, 'classified', '.gate.json'),
        JSON.stringify({ mode: 'ask', defaultClearance: 4, hideFromCatalog: true, rules: [] }),
        'utf8',
      );
      fs.writeFileSync(path.join(tmpDir, 'classified', 'CL4.md'), '# 四级密卷\n机密档案内容', 'utf8');

      expect(listReferenceFiles(tmpDir).map((f) => f.relPath)).toEqual(['repo/guide.md']);
      expect(
        listReferenceFiles(tmpDir, { clearance: { level: 4, unlocked: [] } }).map((f) => f.relPath),
      ).toEqual(['classified/CL4.md', 'repo/guide.md']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('includes director intuition and dual-lens thinking guide in default narrative preset', () => {
    const preset = createDefaultNarrativePreset();
    const ids = preset.modules.map((m) => m.id);
    expect(ids).toContain('mod_director_intuition');
    expect(preset.outputContractTheater).toContain('state/director-notes.md');
    const thinking = preset.modules.find((m) => m.id === 'mod_thinking_guide');
    expect(thinking?.content).toContain('拉远看一眼脉络');
    expect(thinking?.content).toContain('state/director-notes.md');
  });

  it('strips trailing leaked commit/tool meta-directives without touching genuine narrative prose', () => {
    const inlineLeak =
      "铝罐里的热咖啡还冒着淡淡的焦苦香气，细雨遮住了南岸河道低矮杂乱的屋脊线。 [+commit now] Let's NOT write `[+commit now]` in output—clean stop! Let's call `rp_commit_turn` right now!";
    expect(stripLegacyStoryWrappers(inlineLeak)).toBe(
      '铝罐里的热咖啡还冒着淡淡的焦苦香气，细雨遮住了南岸河道低矮杂乱的屋脊线。',
    );

    const multiParaInlineLeak =
      "第一段雨夜街景描写。\n\n第二段收尾句子。 [+commit now] Let's call `rp_commit_turn` right now!";
    expect(stripLegacyStoryWrappers(multiParaInlineLeak)).toBe(
      '第一段雨夜街景描写。\n\n第二段收尾句子。',
    );

    const paraLeak =
      '她合上笔记本，听见雨声敲在窗台。\n\nLet\'s call `rp_commit_turn` right now with updated directorNotes.';
    expect(stripLegacyStoryWrappers(paraLeak)).toBe('她合上笔记本，听见雨声敲在窗台。');

    const cleanProse = '她低声说：“Let\'s go now.” 随即转身走进雨幕。';
    expect(stripLegacyStoryWrappers(cleanProse)).toBe(cleanProse);
  });
});
