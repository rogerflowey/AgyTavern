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
import { runPreInvocation } from '../src/hooks/pre-invocation.js';
import { runStop } from '../src/hooks/stop.js';
import {
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveOrRegisterConversationBranch,
} from '../src/shared/branch-engine.js';
import {
  branchDirectorNotesFile,
  branchHistoryDir,
  branchHistoryFloorFile,
  branchPanelsDir,
  branchStateDir,
  parsePanelWorkspaceMarkdown,
  readBranchStateWorkspace,
  readStateExtraFilesFromVars,
  syncBranchHistoryProjection,
  writeBranchStateWorkspaceFromVars,
} from '../src/shared/branch-workspace.js';
import {
  readDirectorNotesFromVars,
  readPersistedPanelsFromVars,
} from '../src/shared/panel-ledger.js';
import type { CharacterCardData, WorldbookData } from '../src/shared/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'agy-agent-native-'): string {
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

function seedFixture(workspaceRoot: string) {
  const store = new TavernStore(workspaceRoot);
  const preset = store.savePreset(createDefaultNarrativePreset());

  const card: CharacterCardData = {
    id: 'card_starport',
    name: '赛拉',
    description: '边缘星港的调度官。',
    personality: '干练、警觉。',
    scenario: '深空停泊港。',
    firstMessage: '通讯频道里传来轻微的静电声。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook: [
      {
        uid: 'card_lore_1',
        comment: '星港戒严令',
        content: '夜间十二点后停泊港实施封港戒严。',
        keys: ['戒严'],
        secondaryKeys: [],
        constant: false,
        enabled: true,
        selective: false,
        order: 50,
        position: 'in_chat',
        depth: 4,
        useRegex: false,
      },
    ],
    importedAt: new Date().toISOString(),
  };
  store.saveCard(card);

  const mountedWb: WorldbookData = {
    id: 'wb_mounted',
    name: '星域设定集',
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: 'lore_warp',
        comment: '跃迁引擎原理',
        content: '跃迁引擎依赖引力井共振环，短距跃迁需冷却三小时。',
        keys: ['跃迁', '共振环'],
        secondaryKeys: [],
        constant: false,
        enabled: true,
        selective: false,
        order: 100,
        position: 'in_chat',
        depth: 4,
        useRegex: false,
      },
      {
        uid: 'lore_disabled',
        comment: '废弃旧设定',
        content: '已停用的旧条目。',
        keys: ['废弃'],
        secondaryKeys: [],
        constant: false,
        enabled: false,
        selective: false,
        order: 200,
        position: 'in_chat',
        depth: 4,
        useRegex: false,
      },
    ],
  };
  store.saveWorldbook(mountedWb);

  const unmountedWb: WorldbookData = {
    id: 'wb_other',
    name: '未挂载世界书',
    importedAt: new Date().toISOString(),
    entries: [
      {
        uid: 'secret_other',
        comment: '另一剧目机密',
        content: '不该被当前剧目读到。',
        keys: ['机密'],
        secondaryKeys: [],
        constant: false,
        enabled: true,
        selective: false,
        order: 100,
        position: 'in_chat',
        depth: 4,
        useRegex: false,
      },
    ],
  };
  store.saveWorldbook(unmountedWb);

  // References (public + .gate.json classified dir)
  const refsRoot = path.join(store.dataDir, 'references');
  fs.mkdirSync(path.join(refsRoot, 'rulebook'), { recursive: true });
  fs.mkdirSync(path.join(refsRoot, 'classified'), { recursive: true });
  fs.writeFileSync(
    path.join(refsRoot, 'rulebook', 'ch1.md'),
    '# 第一章\n标准太空交战与热隐身规则。\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(refsRoot, 'classified', '.gate.json'),
    JSON.stringify({ mode: 'ask', defaultClearance: 4, hideFromCatalog: true, rules: [] }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(refsRoot, 'classified', 'CL4.md'),
    '# 四级密卷\n需要 CL-4 权限才可查阅的绝密档案。\n',
    'utf8',
  );

  // Secrets file (must NEVER be readable by rp-director)
  store.saveCgSecrets({ openaiApiKey: 'sk-super-secret-key' });

  const campA = store.createCampaign({
    name: '主线星港局',
    cardId: card.id,
    presetId: preset.id,
    activeWorldbookIds: [mountedWb.id],
    userName: '舰长',
  });
  const campB = store.createCampaign({
    name: '另一场无关剧目',
    cardId: card.id,
    presetId: preset.id,
    activeWorldbookIds: [unmountedWb.id],
    userName: '路人',
    skipActivate: true,
  });

  return { store, card, mountedWb, unmountedWb, campA, campB };
}

function writeTranscript(
  fp: string,
  records: Array<Record<string, unknown>>,
): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

describe('Agent-Native rp-director: dynamic sandbox, branch workspace, history projection, and MCP integration', () => {
  it('enforces PreToolUse dynamic path sandbox, .gate.json clearance gates, and read telemetry without touching unbound/Art chats', async () => {
    const root = makeTmpDir();
    const { store, card, mountedWb, unmountedWb, campA, campB } = seedFixture(root);

    const convId = 'conv_director_sandbox';
    const trPath = path.join(root, 'transcripts', `${convId}.jsonl`);
    writeTranscript(trPath, [
      { step_index: 0, type: 'USER_INPUT', content: '检查港口状态' },
    ]);

    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: convId,
      transcriptPath: trPath,
      campaignId: campA.id,
    });
    expect(bound).not.toBeNull();
    const branchId = bound!.branch.id;

    // 1. SessionStart injects workspace paths, direct worldbook TOC paths, and direct references paths
    const startText = bound!.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n');
    const stateDir = branchStateDir(store, campA.id, branchId);
    const historyDir = branchHistoryDir(store, campA.id, branchId);
    expect(startText).toContain('工作区路径与 Agent-Native 文件通道');
    expect(startText).toContain(stateDir);
    expect(startText).toContain(path.join(historyDir, 'index.md'));
    expect(startText).toContain(path.join(store.dataDir, 'references'));
    expect(startText).toContain('`rulebook/ch1.md`');
    expect(startText).not.toContain('CL4.md');

    const mountedEntryFiles = fs
      .readdirSync(path.join(store.worldbookDir(mountedWb.id), 'entries'))
      .filter((f) => f.endsWith('.md'));
    const warpFile = path.join(
      store.worldbookDir(mountedWb.id),
      'entries',
      mountedEntryFiles.find((f) => f.includes('跃迁'))!,
    );
    const disabledFile = path.join(
      store.worldbookDir(mountedWb.id),
      'entries',
      mountedEntryFiles.find((f) => f.includes('废弃'))!,
    );
    const unmountedEntryFiles = fs
      .readdirSync(path.join(store.worldbookDir(unmountedWb.id), 'entries'))
      .filter((f) => f.endsWith('.md'));
    const unmountedFile = path.join(
      store.worldbookDir(unmountedWb.id),
      'entries',
      unmountedEntryFiles[0],
    );
    const cardLoreFile = path.join(
      store.cardDir(card.id),
      'lore',
      fs.readdirSync(path.join(store.cardDir(card.id), 'lore'))[0],
    );

    expect(startText).toContain(path.join(store.worldbookDir(mountedWb.id), 'entries'));
    expect(startText).toContain(`\`${path.basename(warpFile)}\``);

    // 2. Unbound conversation (coding chat / rp-studio-editor) is NEVER blocked
    const unboundRead = await runPreToolUse(
      {
        conversationId: 'conv_normal_coding',
        toolCall: { name: 'read_file', args: { Path: store.cgSecretsPath() } },
      },
      root,
    );
    expect(unboundRead.decision).toBe('allow');

    const unboundMcp = await runPreToolUse(
      {
        conversationId: 'conv_normal_coding',
        toolCall: { name: 'rp_validate_data', args: {} },
      },
      root,
    );
    expect(unboundMcp.decision).toBe('allow');

    // 3. Dedicated Art Studio conversation passes through cleanly
    store.saveCampaign({ ...store.getCampaign(campA.id)!, artConversationId: 'conv_art_1' });
    const artMcp = await runPreToolUse(
      {
        conversationId: 'conv_art_1',
        toolCall: { name: 'rp_cg_studio', args: { action: 'get_visual_notes', campaignId: campA.id } },
      },
      root,
    );
    expect(artMcp.decision).toBe('allow');

    // 4. Bound director ALLOWED reads (and `.gate.json` locked file prompts `force_ask`)
    for (const allowedPath of [
      path.join(store.dataDir, 'references', 'rulebook', 'ch1.md'),
      warpFile,
      cardLoreFile,
      path.join(historyDir, 'index.md'),
      branchDirectorNotesFile(store, campA.id, branchId),
    ]) {
      const res = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'read_file', args: { Path: allowedPath } },
        },
        root,
      );
      expect(res.decision, `expected allow reading ${allowedPath}`).toBe('allow');
    }

    const gatedRead = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: {
          name: 'read_file',
          args: { Path: path.join(store.dataDir, 'references', 'classified', 'CL4.md') },
        },
      },
      root,
    );
    expect(gatedRead.decision).toBe('force_ask');

    // Verify transparent telemetry recorded both lore & reference reads (and deduped lore!)
    const hookMeta = store.getConversationHookState(convId)!;
    expect(hookMeta.queriedLoreLog?.some((l) => l.key === `wb:${mountedWb.id}:lore_warp`)).toBe(true);
    expect(hookMeta.queriedLoreLog?.some((l) => l.key === `card:${card.id}:card_lore_1`)).toBe(true);
    expect(hookMeta.injectedLoreUids[`wb:${mountedWb.id}:lore_warp`]).toBeDefined();
    expect(hookMeta.queriedReferencesLog?.some((r) => r.relPath === 'rulebook/ch1.md')).toBe(true);
    expect(hookMeta.queriedReferencesLog?.some((r) => r.relPath === 'classified/CL4.md')).toBe(false);

    // Disabled lore entry does NOT pollute queriedLoreLog
    await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: { name: 'read_file', args: { Path: disabledFile } },
      },
      root,
    );
    expect(
      store
        .getConversationHookState(convId)!
        .queriedLoreLog?.some((l) => l.key === `wb:${mountedWb.id}:lore_disabled`),
    ).toBe(false);

    // 5. Bound director DENIED searches over `.gate.json` locked dirs or references root containing locked vaults
    const searchSealed = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: {
          name: 'grep_search',
          args: { SearchPath: path.join(store.dataDir, 'references', 'classified'), Query: '绝密' },
        },
      },
      root,
    );
    expect(searchSealed.decision).toBe('deny');

    const searchRefsRoot = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: {
          name: 'find_by_name',
          args: { SearchDirectory: path.join(store.dataDir, 'references') },
        },
      },
      root,
    );
    expect(searchRefsRoot.decision).toBe('deny');

    const searchPublicSubdir = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: {
          name: 'grep_search',
          args: { SearchPath: path.join(store.dataDir, 'references', 'rulebook'), Query: '热隐身' },
        },
      },
      root,
    );
    expect(searchPublicSubdir.decision).toBe('allow');

    // 6. Bound director DENIED unauthorized reads (secrets, config, unmounted WB, other campaign, raw JSONL, symlink escape, outside dataDir)
    const symlinkEscape = path.join(store.dataDir, 'references', 'rulebook', 'leak.md');
    fs.symlinkSync(store.cgSecretsPath(), symlinkEscape);

    const campBBranch = store.ensureBranches(campB.id)[0];
    writeBranchStateWorkspaceFromVars(store, campB.id, campBBranch.id, {});

    for (const deniedRead of [
      store.cgSecretsPath(),
      path.join(store.dataDir, 'config.json'),
      path.join(store.dataDir, 'references', 'classified', '.gate.json'),
      unmountedFile,
      branchDirectorNotesFile(store, campB.id, campBBranch.id),
      path.join(store.dataDir, 'campaigns', campA.id, 'turns', 'arc-1.jsonl'),
      symlinkEscape,
      path.join(root, 'outside.txt'),
    ]) {
      const res = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'read_file', args: { Path: deniedRead } },
        },
        root,
      );
      expect(res.decision, `expected deny reading ${deniedRead}`).toBe('deny');
    }

    // 7. Bound director WRITE sandbox: ONLY current branch `state/**` text files
    const allowedWritePanel = path.join(branchPanelsDir(store, campA.id, branchId), 'ledger.md');
    const allowedWriteNote = path.join(stateDir, 'notes', 'factions.md');
    for (const okWrite of [allowedWritePanel, allowedWriteNote]) {
      const res = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'write_file', args: { Path: okWrite, Content: '# ok' } },
        },
        root,
      );
      expect(res.decision, `expected allow writing ${okWrite}`).toBe('allow');
    }
    // Uncommitted write marker stamped on branch for pre-commit revert protection
    expect(store.getBranch(campA.id, branchId)?.lastVarsWriteUserTurns).toBe(1);

    const stateSymlinkEscape = path.join(stateDir, 'evil.md');
    fs.symlinkSync(warpFile, stateSymlinkEscape);

    for (const deniedWrite of [
      warpFile,
      cardLoreFile,
      path.join(store.dataDir, 'references', 'rulebook', 'ch1.md'),
      path.join(historyDir, 'index.md'),
      path.join(store.branchDir(campA.id, branchId), 'vars.json'),
      branchDirectorNotesFile(store, campB.id, campBBranch.id),
      path.join(stateDir, '.hidden.md'),
      path.join(stateDir, 'script.mjs'),
      stateSymlinkEscape,
    ]) {
      const res = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: 'edit_file', args: { Path: deniedWrite } },
        },
        root,
      );
      expect(res.decision, `expected deny writing ${deniedWrite}`).toBe('deny');
    }

    // 8. Bound director DENIED workshop-only MCP tools
    for (const blockedTool of ['rp_inspect_campaign_index', 'rp_validate_data', 'rp_cg_studio']) {
      const res = await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: { name: blockedTool, args: {} },
        },
        root,
      );
      expect(res.decision, `expected deny MCP tool ${blockedTool}`).toBe('deny');
    }
  });

  it('commits disk-edited state/ panels, director-notes.md, and extra notes via MCP rp_commit_turn, projects history/, and rolls back atomically on Revert & Fork', async () => {
    const root = makeTmpDir();
    const { store, campA } = seedFixture(root);

    const convId = 'conv_state_lifecycle';
    const trPath = path.join(root, 'transcripts', `${convId}.jsonl`);
    writeTranscript(trPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
      { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
    ]);

    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: convId,
      transcriptPath: trPath,
      campaignId: campA.id,
    });
    const branchId = bound!.branch.id;
    const stateDir = branchStateDir(store, campA.id, branchId);
    const panelsDir = branchPanelsDir(store, campA.id, branchId);
    const notesFile = branchDirectorNotesFile(store, campA.id, branchId);

    // Verify forgiving panel parser (YAML & heading fallback)
    const yamlParsed = parsePanelWorkspaceMarkdown(
      '---\ntitle: 舰船状态\ncollapsible: true\ndefaultCollapsed: false\npriority: core\n---\n- 护盾: 100%',
      'ship_hud.md',
    );
    expect(yamlParsed).toMatchObject({
      key: 'ship_hud',
      title: '舰船状态',
      defaultCollapsed: false,
      priority: 'core',
      content: '- 护盾: 100%',
    });

    const serverEntry = path.resolve(process.cwd(), 'dist', 'server', 'index.js');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverEntry],
      env: { ...process.env, AGY_TAVERN_WORKSPACE: root },
    });
    const client = new Client({ name: 'test-agent-native', version: '1.0.0' });
    await client.connect(transport);

    try {
      // Verify rp_list_sessions is no longer alwaysLoad on Antigravity
      const toolList = await client.listTools();
      const sessionsTool = toolList.tools.find((t) => t.name === 'rp_list_sessions');
      expect((sessionsTool?._meta as Record<string, unknown> | undefined)?.['antigravity/alwaysLoad']).toBeUndefined();

      // ---- Turn 1: Director writes state/ files directly, then calls slim rp_commit_turn ----
      // Inline HUD panel (`display: "inline"`) renders inside turn.panels; default `sheet` panels live in the Sheets workbench!
      fs.writeFileSync(
        path.join(panelsDir, 'character_ledger.md'),
        [
          '---json',
          JSON.stringify({ title: '📋 人物与船员账本', display: 'inline', collapsible: true, defaultCollapsed: false, priority: 'core' }, null, 2),
          '---',
          '### 船员状态',
          '- **舰长**：HP 24/24 · 状态正常',
          '- **赛拉**：好感 `52`（初遇公事公办）',
        ].join('\n'),
        'utf8',
      );
      // Plain heading markdown without frontmatter defaults to `display: "sheet"` (never spams inline turn.panels!)
      fs.writeFileSync(
        path.join(panelsDir, 'active_quest.md'),
        '# 🛰️ 临时支线：核查货舱\n- 检查三号集装箱封条\n',
        'utf8',
      );
      fs.writeFileSync(notesFile, '暗流：三号集装箱藏着私运晶格，两轮后海关会来抽检。\n', 'utf8');
      fs.mkdirSync(path.join(stateDir, 'notes'), { recursive: true });
      fs.writeFileSync(path.join(stateDir, 'notes', 'factions.md'), '- 海关署：警戒度 2/5\n', 'utf8');

      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: {
            name: 'rp_commit_turn',
            args: {
              campaignId: campA.id,
              branchId,
              options: ['查看三号集装箱', '先跟赛拉寒暄'],
              location: '七号泊位',
              summary: '登舰会面赛拉',
              panels: [{ title: '本轮一次性检定', content: '感知检定：成功' }],
            },
          },
        },
        root,
      );

      const res1 = await client.callTool({
        name: 'rp_commit_turn',
        arguments: {
          campaignId: campA.id,
          branchId,
          options: ['查看三号集装箱', '先跟赛拉寒暄'],
          location: '七号泊位',
          summary: '登舰会面赛拉',
          panels: [{ title: '本轮一次性检定', content: '感知检定：成功' }],
        },
      });
      expect(res1.isError).toBeFalsy();
      const sc1 = res1.structuredContent as {
        turnBar: {
          sheetCount?: number;
          turn: {
            id: string;
            floor: number;
            panels: Array<{ key?: string; title: string; content: string }>;
            updatedSheets?: Array<{ key: string; title: string }>;
          };
        };
      };
      const turn1Id = sc1.turnBar.turn.id;
      expect(sc1.turnBar.turn.floor).toBe(1);
      // Only `display: "inline"` persisted panels + ephemeral turn panels appear inline!
      expect(sc1.turnBar.turn.panels.map((p) => p.title)).toEqual([
        '📋 人物与船员账本',
        '本轮一次性检定',
      ]);
      // `display: "sheet"` panel (default) stays out of inline panels and emits a lightweight `updatedSheets` chip
      expect(sc1.turnBar.turn.updatedSheets).toEqual([
        { key: 'active_quest', title: '🛰️ 临时支线：核查货舱' },
      ]);
      expect(sc1.turnBar.sheetCount).toBe(1);

      // Verify vars.json & history/ projection after Turn 1
      const varsAfter1 = store.getCampaignVars(campA.id, branchId);
      expect(readDirectorNotesFromVars(varsAfter1)).toContain('三号集装箱藏着私运晶格');
      expect(readStateExtraFilesFromVars(varsAfter1)['notes/factions.md']).toContain('警戒度 2/5');
      expect(readPersistedPanelsFromVars(varsAfter1).length).toBe(2);

      const floor1File = branchHistoryFloorFile(store, campA.id, branchId, 1);
      expect(fs.existsSync(floor1File)).toBe(true);
      expect(fs.readFileSync(floor1File, 'utf8')).toContain('七号泊位的警报灯缓缓亮起');
      expect(fs.readFileSync(path.join(branchHistoryDir(store, campA.id, branchId), 'index.md'), 'utf8')).toContain('#1');

      // Append Turn 1 commit marker + Turn 2 to transcript
      writeTranscript(trPath, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
        { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
        { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1Id}]` },
        { step_index: 4, type: 'USER_INPUT', content: '拆开三号集装箱封条' },
        { step_index: 5, type: 'PLANNER_RESPONSE', content: '集装箱里堆着泛蓝光的跃迁晶格，警报骤然拉响！' },
      ]);

      // ---- Turn 2: Director edits ledger, empties active_quest to remove it, updates notes & adds secret.md ----
      const curLedger = fs.readFileSync(path.join(panelsDir, 'character_ledger.md'), 'utf8');
      fs.writeFileSync(
        path.join(panelsDir, 'character_ledger.md'),
        curLedger.replace('好感 `52`（初遇公事公办）', '好感 `64`（共同目击私运案）'),
        'utf8',
      );
      fs.writeFileSync(path.join(panelsDir, 'active_quest.md'), '', 'utf8'); // emptying deletes panel!
      fs.writeFileSync(notesFile, '暗流升级：海关突击队将在下轮抵达泊位。\n', 'utf8');
      fs.writeFileSync(path.join(stateDir, 'notes', 'secret.md'), '走私主谋：副港务长\n', 'utf8');

      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: {
            name: 'rp_commit_turn',
            args: { campaignId: campA.id, branchId, location: '三号货舱', summary: '发现私运晶格' },
          },
        },
        root,
      );
      const res2 = await client.callTool({
        name: 'rp_commit_turn',
        arguments: { campaignId: campA.id, branchId, location: '三号货舱', summary: '发现私运晶格' },
      });
      expect(res2.isError).toBeFalsy();
      const sc2 = res2.structuredContent as { turnBar: { turn: { id: string; floor: number; panels: Array<{ key?: string; title: string; content: string }> } } };
      const turn2Id = sc2.turnBar.turn.id;
      expect(sc2.turnBar.turn.floor).toBe(2);
      // active_quest removed & unlinked on disk; character_ledger updated
      expect(sc2.turnBar.turn.panels.map((p) => p.key)).toEqual(['character_ledger']);
      expect(sc2.turnBar.turn.panels[0].content).toContain('好感 `64`');
      expect(fs.existsSync(path.join(panelsDir, 'active_quest.md'))).toBe(false);
      expect(fs.existsSync(branchHistoryFloorFile(store, campA.id, branchId, 2))).toBe(true);

      // Verify MCP search tools return direct file-path hints on Antigravity
      writeTranscript(trPath, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
        { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
        { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1Id}]` },
        { step_index: 4, type: 'USER_INPUT', content: '拆开三号集装箱封条' },
        { step_index: 5, type: 'PLANNER_RESPONSE', content: '集装箱里堆着泛蓝光的跃迁晶格，警报骤然拉响！' },
        { step_index: 6, type: 'GENERIC', content: `✦ 第 #2 楼已归档 [id:${turn2Id}]` },
      ]);

      const recallRes = await client.callTool({
        name: 'rp_recall_floors',
        arguments: { campaignId: campA.id, branchId, query: '晶格' },
      });
      const recallText = (recallRes.content as Array<{ text: string }>)[0].text;
      expect(recallText).toContain('直读原楼路径');
      expect(recallText).toContain(branchHistoryFloorFile(store, campA.id, branchId, 2));

      const loreRes = await client.callTool({
        name: 'rp_search_lore',
        arguments: { campaignId: campA.id, branchId, query: '跃迁' },
      });
      const loreText = (loreRes.content as Array<{ text: string }>)[0].text;
      expect(loreText).toContain('直读文件路径');
      expect(loreText).toContain('.md');

      // ---- Fork from Floor 1: child branch receives exact isolated Floor 1 state/ ----
      const forkConvId = 'conv_fork_from_1';
      const forkTrPath = path.join(root, 'transcripts', `${forkConvId}.jsonl`);
      writeTranscript(forkTrPath, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id} | 分支:${branchId}]` },
        { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
        { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1Id}]` },
      ]);
      const forked = resolveOrRegisterConversationBranch({
        store,
        conversationId: forkConvId,
        transcriptPath: forkTrPath,
        hookState: store.getHookState(),
        brainRootOverride: path.join(root, 'no-brain'),
        allowFallback: false,
      });
      expect(forked?.isNewlyForked).toBe(true);
      const forkState = readBranchStateWorkspace(store, campA.id, forked!.branch.id);
      expect(forkState.directorNotes).toContain('三号集装箱藏着私运晶格');
      expect(forkState.panels.map((p) => p.key).sort()).toEqual(['active_quest', 'character_ledger']);
      expect(forkState.extraFiles['notes/secret.md']).toBeUndefined();

      // ---- Revert main branch from Floor 2 back to Floor 1: state/ & history/ roll back atomically! ----
      writeTranscript(trPath, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
        { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
        { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1Id}]` },
      ]);
      const branchNow = store.getBranch(campA.id, branchId)!;
      const ancAfterRevert = getBranchAncestryTurns({
        store,
        campaign: campA,
        branch: branchNow,
      });
      const reverted = reconcileBranchVarsOnRevert({
        store,
        campaign: campA,
        branch: branchNow,
        currentArcTurns: ancAfterRevert.currentArcTurns,
        priorArcTurns: ancAfterRevert.priorArcTurns,
        liveTelemetry: ancAfterRevert.liveTelemetry,
        mode: 'pre_invocation',
      });
      expect(reverted.rolledBack).toBe(true);

      // Floor 2 disk artifacts are completely gone & Floor 1 disk state is restored!
      const diskAfterRevert = readBranchStateWorkspace(store, campA.id, branchId);
      expect(diskAfterRevert.directorNotes).toContain('三号集装箱藏着私运晶格');
      expect(diskAfterRevert.panels.map((p) => p.key).sort()).toEqual([
        'active_quest',
        'character_ledger',
      ]);
      expect(
        diskAfterRevert.panels.find((p) => p.key === 'character_ledger')?.content,
      ).toContain('好感 `52`');
      expect(fs.existsSync(path.join(stateDir, 'notes', 'secret.md'))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'notes', 'factions.md'))).toBe(true);
      expect(fs.existsSync(branchHistoryFloorFile(store, campA.id, branchId, 2))).toBe(false);
      expect(fs.existsSync(branchHistoryFloorFile(store, campA.id, branchId, 1))).toBe(true);

      // ---- Amend Floor 1 after editing state/ on disk ----
      fs.writeFileSync(notesFile, '修订后的幕后手记：把海关检查延后到明天。\n', 'utf8');
      writeTranscript(trPath, [
        { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
        { step_index: 1, type: 'USER_INPUT', content: '登上七号泊位甲板' },
        { step_index: 2, type: 'PLANNER_RESPONSE', content: '七号泊位的警报灯缓缓亮起，赛拉迎面走来。' },
        { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1Id}]` },
        { step_index: 4, type: 'USER_INPUT', content: '重写第一楼，气氛安静一点' },
        { step_index: 5, type: 'PLANNER_RESPONSE', content: '七号泊位一片静谧，赛拉提着检修灯走来。' },
      ]);
      await runPreToolUse(
        {
          conversationId: convId,
          transcriptPath: trPath,
          toolCall: {
            name: 'rp_commit_turn',
            args: { campaignId: campA.id, branchId, amend: true, summary: '静谧会面赛拉' },
          },
        },
        root,
      );
      const amendRes = await client.callTool({
        name: 'rp_commit_turn',
        arguments: { campaignId: campA.id, branchId, amend: true, summary: '静谧会面赛拉' },
      });
      expect(amendRes.isError).toBeFalsy();
      expect(readDirectorNotesFromVars(store.getCampaignVars(campA.id, branchId))).toContain(
        '把海关检查延后到明天',
      );
      expect(fs.readFileSync(floor1File, 'utf8')).toContain('赛拉提着检修灯走来');
    } finally {
      await client.close();
    }
  }, 15000);

  it('refreshes projected history floor file when Stop hook backfills streamed prose, and rolls back uncommitted state/ writes on pre-commit Revert', async () => {
    const root = makeTmpDir();
    const { store, campA } = seedFixture(root);

    const convId = 'conv_stop_and_uncommitted';
    const trPath = path.join(root, 'transcripts', `${convId}.jsonl`);
    writeTranscript(trPath, [
      { step_index: 0, type: 'USER_INPUT', content: '推开舰桥闸门' },
    ]);

    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: convId,
      transcriptPath: trPath,
      campaignId: campA.id,
    });
    const branchId = bound!.branch.id;

    // Simulate deferred-prose commit (game empty initially) followed by Stop hook backfill
    const turn1 = store.appendTurn(
      campA.id,
      {
        mode: 'theater',
        userMessage: '推开舰桥闸门',
        game: '',
        options: [],
        comment: '',
        branchId,
        conversationId: convId,
        varsSnapshot: { _directorNotes: '初版手记' },
      },
      1,
      1,
    );
    store.saveCampaignVars(campA.id, { _directorNotes: '初版手记' }, branchId);
    writeBranchStateWorkspaceFromVars(store, campA.id, branchId, { _directorNotes: '初版手记' });
    store.saveBranch(campA.id, { ...store.getBranch(campA.id, branchId)!, lastSyncedHeadTurnId: turn1.id });
    syncBranchHistoryProjection({
      store,
      campaign: campA,
      branch: store.getBranch(campA.id, branchId)!,
      allAncestryTurns: [turn1],
    });

    writeTranscript(trPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
      { step_index: 1, type: 'USER_INPUT', content: '推开舰桥闸门' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '舰桥主控台的冷蓝光映在玻璃幕墙上，航图正缓缓旋转。' },
      { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1.id}]` },
    ]);

    await runStop({ conversationId: convId, transcriptPath: trPath, terminationReason: 'NO_TOOL_CALL' }, root);
    const floor1Text = fs.readFileSync(branchHistoryFloorFile(store, campA.id, branchId, 1), 'utf8');
    expect(floor1Text).toContain('舰桥主控台的冷蓝光映在玻璃幕墙上');

    // Now simulate Turn 2 editing state/director-notes.md via PreToolUse, then reverting Turn 2 BEFORE rp_commit_turn
    writeTranscript(trPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${campA.name} | 第 1 段 | id:${campA.id}]` },
      { step_index: 1, type: 'USER_INPUT', content: '推开舰桥闸门' },
      { step_index: 2, type: 'PLANNER_RESPONSE', content: '舰桥主控台的冷蓝光映在玻璃幕墙上，航图正缓缓旋转。' },
      { step_index: 3, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1.id}]` },
      { step_index: 4, type: 'USER_INPUT', content: '启动跃迁' },
    ]);
    const notesFile = branchDirectorNotesFile(store, campA.id, branchId);
    const writeGate = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: { name: 'edit_file', args: { Path: notesFile } },
      },
      root,
    );
    expect(writeGate.decision).toBe('allow');
    fs.writeFileSync(notesFile, '未提交的第 2 轮草稿手记\n', 'utf8');

    // User edits/reverts Turn 2 (totalUserTurns is back to 2 on a fresh Turn 2 attempt, <= lastVarsWriteUserTurns=2)
    await runPreInvocation(
      {
        conversationId: convId,
        transcriptPath: trPath,
        lastUserInput: '改为观察雷达',
        invocationNum: 0,
      },
      root,
    );
    expect(fs.readFileSync(notesFile, 'utf8').trim()).toBe('初版手记');
  });

  it('allows read-only access to own plugin skills/*.md and own conversation step output.txt while denying writes, sibling conversations, and non-output logs', async () => {
    const root = makeTmpDir();
    const { store, campA } = seedFixture(root);

    const convId = 'conv-own-step-123456';
    const otherConvId = 'conv-other-step-999999';
    const brainRoot = path.join(root, 'fake-brain');
    const trPath = path.join(brainRoot, convId, '.system_generated', 'logs', 'transcript_full.jsonl');
    writeTranscript(trPath, [{ step_index: 0, type: 'USER_INPUT', content: '/ooc test' }]);

    const ownStepOutput = path.join(brainRoot, convId, '.system_generated', 'steps', '12', 'output.txt');
    const ownStepOtherFile = path.join(brainRoot, convId, '.system_generated', 'steps', '12', 'secret.json');
    const otherConvOutput = path.join(brainRoot, otherConvId, '.system_generated', 'steps', '12', 'output.txt');
    fs.mkdirSync(path.dirname(ownStepOutput), { recursive: true });
    fs.mkdirSync(path.dirname(otherConvOutput), { recursive: true });
    fs.writeFileSync(ownStepOutput, 'full truncated tool output\n', 'utf8');
    fs.writeFileSync(ownStepOtherFile, '{"secret":true}\n', 'utf8');
    fs.writeFileSync(otherConvOutput, 'other conversation output\n', 'utf8');

    const skillMd = path.join(root, '.plugin-dist', 'agy-tavern', 'skills', 'ooc', 'SKILL.md');
    const pluginCode = path.join(root, '.plugin-dist', 'agy-tavern', 'dist', 'server', 'index.js');
    fs.mkdirSync(path.dirname(skillMd), { recursive: true });
    fs.mkdirSync(path.dirname(pluginCode), { recursive: true });
    fs.writeFileSync(skillMd, '# OOC Skill\n', 'utf8');
    fs.writeFileSync(pluginCode, 'console.log("server");\n', 'utf8');

    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: convId,
      transcriptPath: trPath,
      campaignId: campA.id,
    });
    expect(bound).not.toBeNull();

    // Allowed read-only system exceptions
    const allowSkill = await runPreToolUse(
      { conversationId: convId, transcriptPath: trPath, toolCall: { name: 'read_file', args: { Path: skillMd } } },
      root,
    );
    expect(allowSkill.decision).toBe('allow');

    const allowOwnStep = await runPreToolUse(
      { conversationId: convId, transcriptPath: trPath, toolCall: { name: 'read_file', args: { Path: ownStepOutput } } },
      root,
    );
    expect(allowOwnStep.decision).toBe('allow');

    // Denied: writes, non-skill plugin files, sibling conversation step outputs, transcript logs, non-output.txt files
    for (const badCall of [
      { name: 'edit_file', args: { Path: skillMd } },
      { name: 'write_file', args: { Path: ownStepOutput } },
      { name: 'read_file', args: { Path: pluginCode } },
      { name: 'read_file', args: { Path: otherConvOutput } },
      { name: 'read_file', args: { Path: trPath } },
      { name: 'read_file', args: { Path: ownStepOtherFile } },
    ]) {
      const denied = await runPreToolUse(
        { conversationId: convId, transcriptPath: trPath, toolCall: badCall },
        root,
      );
      expect(denied.decision, `Expected deny for ${badCall.name} ${badCall.args.Path}`).toBe('deny');
    }
  });
});
