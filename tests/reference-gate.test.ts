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
  getBranchAncestryTurns,
  reconcileBranchVarsOnRevert,
  resolveOrRegisterConversationBranch,
} from '../src/shared/branch-engine.js';
import {
  BRANCH_CLEARANCE_VAR_KEY,
  discoverReferenceGateVaults,
  evaluateReferenceGate,
  extractDossierIdFromFilename,
  matchGateGlob,
  readBranchClearanceFromVars,
} from '../src/shared/reference-gate.js';
import { listReferenceFiles } from '../src/shared/reference-reader.js';
import { executeRpSubcommand } from '../src/shared/rp-commands.js';
import { validateDataDirectory } from '../src/shared/data-guard.js';
import type { CharacterCardData } from '../src/shared/types.js';

const tmpDirs: string[] = [];

function makeTmpDir(prefix = 'agy-ref-gate-'): string {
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

function writeTranscript(fp: string, records: Array<Record<string, unknown>>): void {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function seedGateWorkspace(root: string) {
  const store = new TavernStore(root);
  const preset = store.savePreset(createDefaultNarrativePreset());
  const card: CharacterCardData = {
    id: 'card_gate',
    name: '蕾雅',
    description: '调查员。',
    personality: '审慎。',
    scenario: '档案馆。',
    firstMessage: '档案室的终端闪着微光。',
    alternateGreetings: [],
    messageExample: '',
    systemPrompt: '',
    postHistoryInstructions: '',
    creatorNotes: '',
    tags: [],
    embeddedLorebook: [],
    importedAt: new Date().toISOString(),
  };
  store.saveCard(card);

  const refsDir = path.join(store.dataDir, 'references');
  fs.mkdirSync(path.join(refsDir, 'public-guide'), { recursive: true });
  fs.writeFileSync(path.join(refsDir, 'public-guide', 'intro.md'), '# 公开指南\n常识内容。\n', 'utf8');

  // Declarative `.gate.json` vault with single-dossier files
  const vaultDir = path.join(refsDir, 'vault');
  fs.mkdirSync(path.join(vaultDir, 'cl3'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'cl4'), { recursive: true });
  fs.mkdirSync(path.join(vaultDir, 'cl5'), { recursive: true });
  fs.writeFileSync(
    path.join(vaultDir, '.gate.json'),
    JSON.stringify(
      {
        version: 1,
        name: '星域机密卷宗库',
        mode: 'ask',
        defaultClearance: 3,
        hideFromCatalog: true,
        rules: [
          { glob: 'README.md', clearance: 0, label: '密卷总索引', hideFromCatalog: true },
          { glob: 'cl3/**', clearance: 3, label: '密级 3（行会核心）' },
          { glob: 'cl4/**', clearance: 4, label: '密级 4（高层机密）' },
          { glob: 'cl5/**', clearance: 5, label: '密级 5+（最高绝密）' },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(vaultDir, 'README.md'), '# 索引\n仅核对解锁条件。\n', 'utf8');
  fs.writeFileSync(path.join(vaultDir, 'cl3', 'C3-01-契约真相.md'), '# C3-01\n三级机密内容。\n', 'utf8');
  fs.writeFileSync(path.join(vaultDir, 'cl4', 'C4-03-幽灵无人机.md'), '# C4-03\n四级机密内容。\n', 'utf8');
  fs.writeFileSync(
    path.join(vaultDir, 'cl5', 'C5-13-西蒙娜起源.md'),
    [
      '---json',
      JSON.stringify({ id: 'C5-13', clearance: 5, label: '西蒙娜·人造少女绝密档案' }, null, 2),
      '---',
      '# C5-13',
      '五级绝密真相内容。',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(path.join(vaultDir, 'cl5', 'C5-14-二型战术电脑.md'), '# C5-14\n另一份五级绝密。\n', 'utf8');

  const camp = store.createCampaign({
    name: '密级墙测试局',
    cardId: card.id,
    presetId: preset.id,
    activeWorldbookIds: [],
    userName: '玩家',
  });

  return { store, camp, refsDir, vaultDir };
}

describe('Plan 1 Reference Clearance Gate (.gate.json + branch keys + PreToolUse/PostToolUse + /rp unlock)', () => {
  it('matches globs, extracts dossier IDs, fails closed on malformed .gate.json, and filters catalog dynamically', () => {
    expect(matchGateGlob('cl3/C3-01.md', 'cl3/**')).toBe(true);
    expect(matchGateGlob('cl4/C4-01.md', 'cl3/**')).toBe(false);
    expect(matchGateGlob('CL3-三级密卷.md', 'CL3-*.md')).toBe(true);
    expect(extractDossierIdFromFilename('C5-13-西蒙娜起源.md')).toBe('C5-13');
    expect(extractDossierIdFromFilename('CL4-四级密卷.md')).toBe('CL4');

    const root = makeTmpDir();
    const { store, refsDir, vaultDir } = seedGateWorkspace(root);

    // At CL-0: only public-guide/intro.md appears in catalog (vault files & hidden README omitted)
    expect(listReferenceFiles(refsDir, { clearance: { level: 0, unlocked: [] } }).map((f) => f.relPath)).toEqual([
      'public-guide/intro.md',
    ]);

    // Unlocking single dossier C5-13 reveals ONLY C5-13 without revealing C5-14 or cl3/cl4!
    expect(
      listReferenceFiles(refsDir, { clearance: { level: 0, unlocked: ['C5-13'] } }).map((f) => f.relPath),
    ).toEqual(['public-guide/intro.md', 'vault/cl5/C5-13-西蒙娜起源.md']);

    // Raising clearance to CL-3 reveals cl3/* while keeping cl4/cl5 locked
    expect(
      listReferenceFiles(refsDir, { clearance: { level: 3, unlocked: [] } }).map((f) => f.relPath),
    ).toEqual(['public-guide/intro.md', 'vault/cl3/C3-01-契约真相.md']);

    // Vault discovery summarizes locked counts accurately
    const vaults = discoverReferenceGateVaults(refsDir, { level: 3, unlocked: ['C5-13'] });
    expect(vaults).toHaveLength(1);
    expect(vaults[0]).toMatchObject({
      relDir: 'vault',
      name: '星域机密卷宗库',
      mode: 'ask',
      maxClearance: 5,
      fileCount: 5,
      lockedCount: 2, // C4-03 and C5-14 remain locked (README is cl-0, C3-01 via cl-3, C5-13 via explicit unlock)
    });

    // Malformed `.gate.json` fails CLOSED (deny) and is surfaced by validateDataDirectory
    const brokenDir = path.join(refsDir, 'broken-vault');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, '.gate.json'), '{ invalid json', 'utf8');
    fs.writeFileSync(path.join(brokenDir, 'secret.md'), 'top secret', 'utf8');

    const evBroken = evaluateReferenceGate({
      refsDir,
      targetPath: path.join(brokenDir, 'secret.md'),
      clearance: { level: 99, unlocked: ['secret'] },
    });
    expect(evBroken.allowed).toBe(false);
    expect(evBroken.action).toBe('deny');

    const issues = validateDataDirectory(store.dataDir);
    expect(issues.some((i) => i.file.endsWith('broken-vault/.gate.json') && i.severity === 'error')).toBe(true);
    fs.rmSync(brokenDir, { recursive: true, force: true });
    expect(validateDataDirectory(store.dataDir)).toEqual([]);
    expect(fs.existsSync(vaultDir)).toBe(true);
  });

  it('enforces PreToolUse force_ask/deny, auto-persists approved unlock in PostToolUse, and rolls back on Revert & Fork', async () => {
    const root = makeTmpDir();
    const { store, camp, refsDir, vaultDir } = seedGateWorkspace(root);

    const convId = 'conv_gate_flow';
    const trPath = path.join(root, 'transcripts', `${convId}.jsonl`);
    writeTranscript(trPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]` },
      { step_index: 1, type: 'USER_INPUT', content: '调查档案室' },
    ]);

    const bound = await bindConversationAndBuildSessionStart({
      store,
      conversationId: convId,
      transcriptPath: trPath,
      campaignId: camp.id,
    });
    const branchId = bound!.branch.id;

    // SessionStart injects clearance status & hides locked vault files
    const startText = bound!.injectSteps.map((s) => s.systemMessage.systemMessage).join('\n');
    expect(startText).toContain('密级门禁状态');
    expect(startText).toContain('CL-0');
    expect(startText).not.toContain('C5-13');

    const c513Path = path.join(vaultDir, 'cl5', 'C5-13-西蒙娜起源.md');
    const c514Path = path.join(vaultDir, 'cl5', 'C5-14-二型战术电脑.md');
    const c301Path = path.join(vaultDir, 'cl3', 'C3-01-契约真相.md');

    // 1. Default mode = 'ask' -> PreToolUse returns `force_ask` with rich dossier label & does NOT record read yet
    const askRes = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: { name: 'read_file', args: { Path: c513Path } },
      },
      root,
    );
    expect(askRes.decision).toBe('force_ask');
    expect(askRes.reason).toContain('西蒙娜·人造少女绝密档案');
    expect(askRes.reason).toContain('CL-5');
    expect(store.getConversationHookState(convId)?.queriedReferencesLog || []).toHaveLength(0);

    // 2. If user denies / tool errors -> PostToolUse does NOT unlock!
    await runPostToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        error: 'denied by user',
        toolCall: { name: 'read_file', args: { Path: c513Path } },
      },
      root,
    );
    expect(readBranchClearanceFromVars(store.getCampaignVars(camp.id, branchId)).unlocked).toEqual([]);

    // 3. If user approves -> tool succeeds -> PostToolUse persists exact path unlock + telemetry
    await runPostToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: { name: 'read_file', args: { Path: c513Path } },
      },
      root,
    );
    const clAfterApprove = readBranchClearanceFromVars(store.getCampaignVars(camp.id, branchId));
    expect(clAfterApprove.unlocked).toContain('vault/cl5/C5-13-西蒙娜起源.md');
    expect(
      store
        .getConversationHookState(convId)
        ?.queriedReferencesLog?.some((r) => r.relPath === 'vault/cl5/C5-13-西蒙娜起源.md'),
    ).toBe(true);

    // Subsequent read of C5-13 is now `allow` without re-prompting, while sibling C5-14 is STILL `force_ask`!
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'read_file', args: { Path: c513Path } },
          },
          root,
        )
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'read_file', args: { Path: c514Path } },
          },
          root,
        )
      ).decision,
    ).toBe('force_ask');

    // Recursive grep over vault/ or references/ root is STILL denied because C5-14/cl3/cl4 remain locked
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'grep_search', args: { SearchPath: vaultDir, Query: '绝密' } },
          },
          root,
        )
      ).decision,
    ).toBe('deny');

    // 4. Uncommitted Revert rolls back PostToolUse unlock cleanly -> C5-13 re-locks!
    await runPreInvocation(
      {
        conversationId: convId,
        transcriptPath: trPath,
        lastUserInput: '改为观察大厅',
        invocationNum: 0,
      },
      root,
    );
    expect(readBranchClearanceFromVars(store.getCampaignVars(camp.id, branchId)).unlocked).toEqual([]);
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'read_file', args: { Path: c513Path } },
          },
          root,
        )
      ).decision,
    ).toBe('force_ask');

    // 5. Strict `deny` mode + `/rp unlock` + `/rp clearance` + `/rp lock` local commands
    const runSub = (cmd: string) =>
      executeRpSubcommand(cmd, {
        store,
        conversationId: convId,
        transcriptPath: trPath,
        eligibility: { eligible: false },
        existingBound: { campaign: store.getCampaign(camp.id)!, branch: store.getBranch(camp.id, branchId)! },
      });

    const setDeny = runSub('clearance mode deny');
    expect(setDeny.handled).toBe(true);
    expect(setDeny.userMarkdown).toContain('deny');

    // In `deny` mode, reading locked C3-01 returns hard `deny` (no popup!)
    const hardDeny = await runPreToolUse(
      {
        conversationId: convId,
        transcriptPath: trPath,
        toolCall: { name: 'read_file', args: { Path: c301Path } },
      },
      root,
    );
    expect(hardDeny.decision).toBe('deny');
    expect(hardDeny.reason).toContain('/rp unlock');

    // `/rp unlock C5-13` unlocks ONLY C5-13
    expect(runSub('unlock C5-13').userMarkdown).toContain('C5-13');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'read_file', args: { Path: c513Path } },
          },
          root,
        )
      ).decision,
    ).toBe('allow');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'read_file', args: { Path: c514Path } },
          },
          root,
        )
      ).decision,
    ).toBe('deny');

    // Commit Floor 1 (with C5-13 unlocked) and Floor 2 (after `/rp clearance 5` unlocks everything)
    const varsF1 = store.getCampaignVars(camp.id, branchId);
    const turn1 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '调查西蒙娜',
        game: '发现了线索。',
        options: [],
        comment: '',
        branchId,
        conversationId: convId,
        varsSnapshot: { ...varsF1 },
      },
      1,
      1,
    );
    store.saveBranch(camp.id, { ...store.getBranch(camp.id, branchId)!, lastSyncedHeadTurnId: turn1.id });
    writeTranscript(trPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id}]` },
      { step_index: 1, type: 'USER_INPUT', content: '调查西蒙娜' },
      { step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1.id}]` },
    ]);

    // Raise to CL-5 on Turn 2 -> ALL vault files & recursive vault search become allowed!
    expect(runSub('clearance 5').userMarkdown).toContain('CL-5');
    expect(
      (
        await runPreToolUse(
          {
            conversationId: convId,
            transcriptPath: trPath,
            toolCall: { name: 'grep_search', args: { SearchPath: vaultDir, Query: '绝密' } },
          },
          root,
        )
      ).decision,
    ).toBe('allow');

    const statusOut = runSub('clearance');
    expect(statusOut.userMarkdown).toContain('CL-5');
    expect(statusOut.userMarkdown).toContain('5/5 份已解封');

    // Fork from Floor 1 (before CL-5? Wait: runSub updated head turn1 snapshot, so commit Turn 2 after raising or test lock!)
    // Test `/rp lock all` resets everything cleanly
    expect(runSub('lock all').userMarkdown).toContain('CL-0');
    const varsLocked = store.getCampaignVars(camp.id, branchId);
    expect(readBranchClearanceFromVars(varsLocked)).toEqual({
      level: 0,
      unlocked: [],
      mode: 'deny',
    });

    // Save Floor 1 locked snapshot, then advance Floor 2 with CL-5, then Revert to Floor 1 & Fork from Floor 1
    store.updateTurnContent(camp.id, turn1.id, { varsSnapshot: { ...varsLocked } });
    const varsF2 = { ...varsLocked, [BRANCH_CLEARANCE_VAR_KEY]: { level: 5, unlocked: [], mode: 'deny' } };
    store.saveCampaignVars(camp.id, varsF2, branchId);
    const turn2 = store.appendTurn(
      camp.id,
      {
        mode: 'theater',
        userMessage: '取得五级权限',
        game: '权限提升。',
        options: [],
        comment: '',
        branchId,
        conversationId: convId,
        varsSnapshot: { ...varsF2 },
      },
      2,
      1,
    );
    store.saveBranch(camp.id, { ...store.getBranch(camp.id, branchId)!, lastSyncedHeadTurnId: turn2.id });

    // Fork from Floor 1 -> fork inherits CL-0 locked state while main stays at CL-5
    const forkConvId = 'conv_gate_fork';
    const forkTrPath = path.join(root, 'transcripts', `${forkConvId}.jsonl`);
    writeTranscript(forkTrPath, [
      { step_index: 0, type: 'SYSTEM_MESSAGE', content: `[AgyTavern · 当前剧目：${camp.name} | 第 1 段 | id:${camp.id} | 分支:${branchId}]` },
      { step_index: 1, type: 'USER_INPUT', content: '调查西蒙娜' },
      { step_index: 2, type: 'GENERIC', content: `✦ 第 #1 楼已归档 [id:${turn1.id}]` },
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
    expect(readBranchClearanceFromVars(store.getCampaignVars(camp.id, forked!.branch.id)).level).toBe(0);
    expect(readBranchClearanceFromVars(store.getCampaignVars(camp.id, branchId)).level).toBe(5);

    // Revert main branch back to Floor 1 -> CL-5 automatically rolls back to CL-0!
    const ancRev = getBranchAncestryTurns({
      store,
      campaign: camp,
      branch: store.getBranch(camp.id, branchId)!,
    });
    const rev = reconcileBranchVarsOnRevert({
      store,
      campaign: camp,
      branch: store.getBranch(camp.id, branchId)!,
      currentArcTurns: ancRev.currentArcTurns,
      priorArcTurns: ancRev.priorArcTurns,
      liveTelemetry: ancRev.liveTelemetry,
      mode: 'pre_invocation',
    });
    expect(rev.rolledBack).toBe(true);
    expect(readBranchClearanceFromVars(store.getCampaignVars(camp.id, branchId)).level).toBe(0);
    expect(fs.existsSync(refsDir)).toBe(true);
  });
});
