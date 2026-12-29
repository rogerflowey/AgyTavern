import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DIRECTOR_NOTES_VAR_KEY,
  formatDirectorNotesForRehydration,
  formatPersistedPanelsForRehydration,
  inferPanelPriority,
  PERSISTED_PANELS_VAR_KEY,
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
} from '../src/shared/panel-ledger.js';
import {
  buildPostCheckpointRehydrationSections,
  buildSessionStartSections,
  filterPromptVisibleCampaignVars,
} from '../src/shared/prompt-engine.js';
import { reconcileBranchVarsOnRevert } from '../src/shared/branch-engine.js';
import { TavernStore } from '../src/shared/storage.js';
import type { CampaignMeta, CharacterCardData, PersistedPanelRecord } from '../src/shared/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tavern-panel-ledger-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const d = tmpDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const SAMPLE_LEDGER_V1 = [
  '### 🪪 主角建卡档案：林澈（20岁 · 雾钟学徒）',
  '- **武器状态**：黄铜试作护手甲',
  '',
  '### 🤝 人物关系网',
  '- **守钟人**：`50`（初遇好奇与关切）',
].join('\n');

const SAMPLE_LEDGER_V2 = [
  '### 🪪 主角建卡档案：林澈（20岁 · 雾钟学徒）',
  '- **武器状态**：黑铁臂铠',
  '',
  '### 🤝 人物关系网',
  '- **守钟人**：`81`（终章并肩质变）',
  '- **机械猫头鹰**：`68`（钟楼巡夜预警）',
].join('\n');

describe('panel-ledger: persisted panel & director-notes rehydration + revert rollback', () => {
  it('emits a compact 1-line-per-file directory manifest without injecting panel bodies, and extracts markdown TOC headings', () => {
    expect(inferPanelPriority({ key: 'character_ledger', title: '人物档案' })).toBe('core');
    expect(inferPanelPriority({ key: 'decor_widget', title: '装饰栏' })).toBe('low');
    expect(inferPanelPriority({ key: 'misc_box', title: '杂项' })).toBe('normal');

    const panels: PersistedPanelRecord[] = [
      {
        key: 'decor_fx',
        title: '装饰栏',
        content: 'x'.repeat(800),
        display: 'inline',
        order: 2,
        collapsible: true,
        defaultCollapsed: true,
        priority: 'low',
        updatedFloor: 1,
      },
      {
        key: 'character_ledger',
        title: '📋 人物档案',
        content: '核心角色状态与关系网',
        display: 'sheet',
        category: '角色卡',
        order: 1,
        collapsible: true,
        defaultCollapsed: false,
        priority: 'core',
        updatedFloor: 2,
      },
    ];

    const md = formatPersistedPanelsForRehydration(panels, 500, {
      panelsDir: '/tmp/branch/state/panels',
    });
    expect(md).toContain('## 当前分支面板与档案目录');
    expect(md).toContain('📋 人物档案');
    expect(md).toContain('/tmp/branch/state/panels/character_ledger.md');
    expect(md).toContain('/tmp/branch/state/panels/decor_fx.md');
    // Intentionally NEVER injects full panel bodies into rehydration context
    expect(md).not.toContain('核心角色状态与关系网');
    expect(md).not.toContain('xxxxx');
    // Respects explicit `order` sorting
    expect(md.indexOf('character_ledger.md')).toBeLessThan(md.indexOf('decor_fx.md'));
  });

  it('excludes _persistedPanels & _directorNotes from raw Campaign Vars JSON dump, rehydrates cleanly after /compact, and rolls back on Revert', () => {
    const root = makeTmpDir();
    const store = new TavernStore(root);
    const card: CharacterCardData = {
      id: 'card_anko',
      name: '安科导游',
      description: '故事向导',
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
    };
    store.saveCard(card);
    const camp: CampaignMeta = store.createCampaign({
      name: '安科测试',
      cardId: card.id,
      userName: '玩家',
    });
    const branch = store.getActiveBranch(camp.id)!;

    const p1: PersistedPanelRecord[] = [
      {
        key: 'character_ledger',
        title: '📋 主角档案与关系账本',
        content: SAMPLE_LEDGER_V1,
        collapsible: true,
        defaultCollapsed: true,
        priority: 'core',
        updatedFloor: 1,
      },
    ];
    const vars1 = store.mergeCampaignVars(
      camp.id,
      {
        gold: 500,
        [PERSISTED_PANELS_VAR_KEY]: p1,
        [DIRECTOR_NOTES_VAR_KEY]: '初版暗流：钟塔底层藏着旧钥匙。',
      },
      branch.id,
    );
    const turn1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '建卡',
        game: '第一楼正文',
        options: [],
        comment: '',
        panels: p1,
        branchId: branch.id,
        varsSnapshot: { ...vars1 },
      },
      1,
      1,
    );

    const p2: PersistedPanelRecord[] = [
      { ...p1[0], content: SAMPLE_LEDGER_V2, updatedFloor: 2 },
    ];
    const vars2 = store.mergeCampaignVars(
      camp.id,
      {
        gold: 12760,
        [PERSISTED_PANELS_VAR_KEY]: p2,
        [DIRECTOR_NOTES_VAR_KEY]: '终章暗流：议会已注意到林澈。',
      },
      branch.id,
    );
    const turn2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '打完终章',
        game: '第二楼正文',
        options: [],
        comment: '',
        panels: p2,
        branchId: branch.id,
        parentTurnId: turn1.id,
        varsSnapshot: { ...vars2 },
      },
      2,
      1,
    );
    const syncedBranch = store.saveBranch(camp.id, {
      ...branch,
      lastSyncedHeadTurnId: turn2.id,
    });

    // 1. `_persistedPanels` and `_directorNotes` excluded from visible Campaign Vars JSON
    expect(filterPromptVisibleCampaignVars(vars2)).toEqual({ gold: 12760 });
    expect(readDirectorNotesFromVars(vars2)).toContain('议会已注意到林澈');
    expect(formatDirectorNotesForRehydration(readDirectorNotesFromVars(vars2))).toContain(
      '导演幕后手记',
    );

    // 2. Post-`/compact` rehydration emits compact directory index (zero panel body dump) + director notes
    const rehydration = buildPostCheckpointRehydrationSections({
      campaign: camp,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      arcTurns: [turn1, turn2],
      campaignVars: vars2,
      branch: syncedBranch,
      checkpointStepIndex: 10,
    });
    const rehydratedText = rehydration.sections.join('\n\n');
    expect(rehydratedText).toContain('## 当前分支面板与档案目录');
    expect(rehydratedText).toContain('character_ledger.md');
    expect(rehydratedText).toContain('📋 主角档案与关系账本');
    expect(rehydratedText).not.toContain('- **守钟人**：`81`');
    expect(rehydratedText).not.toContain('"_persistedPanels"');

    const startOnly = buildSessionStartSections({
      campaign: camp,
      card,
      preset: null,
      worldbooks: [],
      archiveMarkdown: '',
      handoffTail: [],
      campaignVars: vars2,
      branch: syncedBranch,
    });
    expect(startOnly.sections.join('\n')).toContain(formatPersistedPanelsForRehydration(p2));

    // 3. Rewind/Revert back to Floor 1 restores Floor 1's panel & notes snapshots cleanly
    const rollback = reconcileBranchVarsOnRevert({
      store,
      campaign: camp,
      branch: syncedBranch,
      currentArcTurns: [turn1],
      priorArcTurns: [],
      liveTelemetry: {
        transcriptPath: '/tmp/fake.jsonl',
        totalUserTurns: 1,
        committedTurnIds: [turn1.id],
        realContextTokens: 1000,
        lastRecordType: 'PLANNER_RESPONSE',
        latestCheckpointStepIndex: -1,
        needsCheckpointRehydration: false,
      },
      mode: 'pre_invocation',
    });
    expect(rollback.rolledBack).toBe(true);
    const afterRevertVars = store.getCampaignVars(camp.id, syncedBranch.id);
    const afterRevertPanels = readPersistedPanelsFromVars(afterRevertVars);
    expect(afterRevertPanels).toHaveLength(1);
    expect(afterRevertPanels[0].content).toContain('- **守钟人**：`50`');
    expect(afterRevertPanels[0].content).not.toContain('机械猫头鹰');
    expect(readDirectorNotesFromVars(afterRevertVars)).toContain('旧钥匙');
  });
});
