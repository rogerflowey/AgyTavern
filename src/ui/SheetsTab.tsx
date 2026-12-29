import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RichPanelContent } from './markdown';
import type {
  CallToolFn,
  CopyTextFn,
  RenderedSheetItem,
  RequestConfirmFn,
  ShowToastFn,
  StudioState,
} from './ui-types';

interface SheetsTabProps {
  state: StudioState;
  busy: boolean;
  confirmKey: string | null;
  selectedKey: string;
  onSelectKey: (key: string) => void;
  canOpenFile: boolean;
  openFile: (filePath: string) => void;
  callTool: CallToolFn;
  requestConfirm: RequestConfirmFn;
  copyText: CopyTextFn;
  showToast: ShowToastFn;
}

function countQueryMatches(text: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q || !text) return 0;
  const hay = text.toLowerCase();
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = hay.indexOf(q, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + q.length;
  }
  return count;
}

function extractMatchSnippets(text: string, query: string, maxSnippets = 3): string[] {
  const q = query.trim().toLowerCase();
  if (!q || !text) return [];
  const out: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase().includes(q)) {
      const clean = line.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (clean) {
        out.push(clean.length > 110 ? `${clean.slice(0, 109)}…` : clean);
        if (out.length >= maxSnippets) break;
      }
    }
  }
  return out;
}

export const SheetsTab: React.FC<SheetsTabProps> = ({
  state,
  busy,
  confirmKey,
  selectedKey,
  onSelectKey,
  canOpenFile,
  openFile,
  callTool,
  requestConfirm,
  copyText,
  showToast,
}) => {
  const camp = state.activeCampaign;
  const sheets = state.sheets || [];
  const liveHud = state.liveHud || {};
  const hudKeyCount = Object.keys(liveHud).length;

  const [searchQuery, setSearchQuery] = useState('');
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const [totalDomHits, setTotalDomHits] = useState(0);
  const [hudEditorOpen, setHudEditorOpen] = useState(false);
  const [hudDraft, setHudDraft] = useState('');
  const [hudErr, setHudErr] = useState('');

  // Editor state for editing an existing sheet or creating a new sheet/HUD template
  const [editorMode, setEditorMode] = useState<'none' | 'edit' | 'create'>('none');
  const [draftKey, setDraftKey] = useState('');
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDisplay, setDraftDisplay] = useState<'sheet' | 'inline'>('sheet');
  const [draftCategory, setDraftCategory] = useState('');
  const [draftOrder, setDraftOrder] = useState('');
  const [draftContent, setDraftContent] = useState('');

  const contentWrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  // Order sheets: primary `sheet` docs first, `inline` HUD templates after (preserving order within each)
  const orderedSheets = useMemo(() => {
    const primary = sheets.filter((s) => s.display !== 'inline');
    const inline = sheets.filter((s) => s.display === 'inline');
    return [...primary, ...inline];
  }, [sheets]);

  const queryTrimmed = searchQuery.trim();

  const sheetHits = useMemo(() => {
    const map = new Map<string, { count: number; snippets: string[] }>();
    if (!queryTrimmed) return map;
    for (const s of orderedSheets) {
      const titleHits = countQueryMatches(s.title, queryTrimmed);
      const bodyHits = countQueryMatches(s.renderedContent, queryTrimmed);
      const total = titleHits + bodyHits;
      if (total > 0) {
        map.set(s.key, {
          count: total,
          snippets: extractMatchSnippets(s.renderedContent, queryTrimmed, 3),
        });
      }
    }
    return map;
  }, [orderedSheets, queryTrimmed]);

  const totalCrossSheetHits = useMemo(() => {
    let sum = 0;
    for (const v of sheetHits.values()) sum += v.count;
    return sum;
  }, [sheetHits]);

  // Keep selected sheet valid
  const activeSheet: RenderedSheetItem | null = useMemo(() => {
    if (orderedSheets.length === 0) return null;
    const exact = orderedSheets.find((s) => s.key === selectedKey);
    if (exact) return exact;
    return orderedSheets[0];
  }, [orderedSheets, selectedKey]);

  useEffect(() => {
    if (activeSheet && activeSheet.key !== selectedKey) {
      onSelectKey(activeSheet.key);
    }
  }, [activeSheet, selectedKey, onSelectKey]);

  // Sync HUD draft when opening the HUD JSON inspector
  useEffect(() => {
    if (hudEditorOpen) {
      setHudDraft(JSON.stringify(liveHud, null, 2));
      setHudErr('');
    }
  }, [hudEditorOpen, liveHud]);

  // Track highlighted search hits inside active sheet body for Next/Prev navigation
  useEffect(() => {
    setActiveHitIdx(0);
    const root = contentWrapRef.current;
    if (!root || !queryTrimmed) {
      setTotalDomHits(0);
      return;
    }
    const timer = window.setTimeout(() => {
      const marks: HTMLElement[] = Array.from(
        root.querySelectorAll<HTMLElement>('mark.rp-search-hit'),
      );
      for (const host of Array.from(root.querySelectorAll<HTMLElement>('.shadow-panel-host'))) {
        if (host.shadowRoot) {
          marks.push(...Array.from(host.shadowRoot.querySelectorAll<HTMLElement>('mark.rp-search-hit')));
        }
      }
      setTotalDomHits(marks.length);
      marks.forEach((m, idx) => m.classList.toggle('is-active', idx === 0));
      if (marks[0]) {
        marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 30);
    return () => window.clearTimeout(timer);
  }, [queryTrimmed, activeSheet?.key, activeSheet?.renderedContent, editorMode]);

  const stepSearchHit = (delta: number) => {
    const root = contentWrapRef.current;
    if (!root) return;
    const marks: HTMLElement[] = Array.from(
      root.querySelectorAll<HTMLElement>('mark.rp-search-hit'),
    );
    for (const host of Array.from(root.querySelectorAll<HTMLElement>('.shadow-panel-host'))) {
      if (host.shadowRoot) {
        marks.push(...Array.from(host.shadowRoot.querySelectorAll<HTMLElement>('mark.rp-search-hit')));
      }
    }
    if (marks.length === 0) return;
    const nextIdx = (activeHitIdx + delta + marks.length) % marks.length;
    setActiveHitIdx(nextIdx);
    marks.forEach((m, idx) => m.classList.toggle('is-active', idx === nextIdx));
    marks[nextIdx].scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const jumpToHeading = (headingIndex: number) => {
    const root = contentWrapRef.current;
    if (!root) return;
    const mdTarget = root.querySelector<HTMLElement>(
      `[data-sheet-heading-idx="${headingIndex}"]`,
    );
    if (mdTarget) {
      mdTarget.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    const shadowHost = root.querySelector<HTMLElement>('.shadow-panel-host');
    if (shadowHost?.shadowRoot) {
      const shadowHeadings = shadowHost.shadowRoot.querySelectorAll<HTMLElement>('h1, h2, h3');
      const target = shadowHeadings[headingIndex];
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  const openEditSheet = (sheet: RenderedSheetItem) => {
    setDraftKey(sheet.key);
    setDraftTitle(sheet.rawTitle || sheet.title);
    setDraftDisplay(sheet.display);
    setDraftCategory(sheet.category || '');
    setDraftOrder(typeof sheet.order === 'number' ? String(sheet.order) : '');
    setDraftContent(sheet.rawContent);
    setEditorMode('edit');
  };

  const openCreateSheet = (presetKind: 'sheet' | 'inline' = 'sheet') => {
    setDraftKey(presetKind === 'inline' ? 'hud' : '');
    setDraftTitle(presetKind === 'inline' ? '实时 HUD' : '新角色卡 / 档案');
    setDraftDisplay(presetKind);
    setDraftCategory(presetKind === 'inline' ? '' : '角色卡');
    setDraftOrder('');
    setDraftContent(
      presetKind === 'inline'
        ? 'HP **{{ hud.pc.hp | default: "-" }}/{{ hud.pc.maxHp | default: "-" }}** · AC {{ hud.pc.ac | default: "-" }}\n{% if hud.combat %}\n> ⚔ 第{{ hud.combat.round }}轮 · {{ hud.combat.status }}\n{% endif %}'
        : '## 基础信息\n- **HP**：{{ hud.pc.hp | default: "-" }}/{{ hud.pc.maxHp | default: "-" }}\n- **AC**：{{ hud.pc.ac | default: "-" }}\n\n## 技能与特性\n- 在此处编写完整人物卡、法术、背包或队伍档案（支持标准 Liquid `{{ hud.* }}` / `{% if %}` / `{% for %}` 语法）。',
    );
    setEditorMode('create');
  };

  const handleSaveSheet = async () => {
    const title = draftTitle.trim();
    const content = draftContent.trim();
    if (!title) {
      showToast('请填写档案标题', 'error');
      return;
    }
    if (!content) {
      showToast('请填写档案内容', 'error');
      return;
    }
    const parsedOrder =
      draftOrder.trim() !== '' && Number.isFinite(Number(draftOrder.trim()))
        ? Number(draftOrder.trim())
        : undefined;
    const res = await callTool('rp_app_update_campaign', {
      action: 'save_sheet',
      key: draftKey.trim() || undefined,
      title,
      content,
      display: draftDisplay,
      category: draftCategory.trim() || undefined,
      ...(parsedOrder !== undefined ? { order: parsedOrder } : {}),
    });
    if (res && !res.isError) {
      const savedText = res.content?.[0]?.text || '';
      const savedKey = savedText.startsWith('saved_sheet:')
        ? savedText.slice('saved_sheet:'.length)
        : draftKey.trim();
      if (savedKey) onSelectKey(savedKey);
      setEditorMode('none');
    }
  };

  const handleSaveHud = async () => {
    try {
      const parsed = JSON.parse(hudDraft.trim() || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setHudErr('顶层必须是 JSON 对象（{ ... }）');
        return;
      }
      setHudErr('');
      const res = await callTool('rp_app_update_campaign', {
        action: 'save_hud',
        hud: parsed,
      });
      if (res && !res.isError) {
        setHudEditorOpen(false);
      }
    } catch (err) {
      setHudErr(`JSON 语法错误：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (!camp) {
    return (
      <div className="panel-section onboarding-card">
        <h3 style={{ marginTop: 0 }}>📋 状态与档案工作台</h3>
        <p style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.6 }}>
          请先在上方或「剧目与卡」中选择并激活一个剧目，即可在此集中查阅完整 D&amp;D 角色卡、法术/权能书、装备背包、队友档案以及 Liquid HUD 模板。
        </p>
      </div>
    );
  }

  return (
    <div className="sheets-workbench">
      {/* Top Search & Action Bar */}
      <div className="sheets-toolbar">
        <div className="sheets-search-box">
          <span className="sheets-search-icon" aria-hidden="true">
            🔍
          </span>
          <input
            ref={searchInputRef}
            type="text"
            className="sheets-search-input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && totalDomHits > 0) {
                e.preventDefault();
                stepSearchHit(e.shiftKey ? -1 : 1);
              } else if (e.key === 'Escape' && searchQuery) {
                setSearchQuery('');
              }
            }}
            placeholder="搜索全部档案（属性、技能、法术、道具、NPC…）"
          />
          {queryTrimmed && (
            <div className="sheets-search-nav">
              <span className="sheets-search-count">
                {totalDomHits > 0
                  ? `${activeHitIdx + 1}/${totalDomHits}`
                  : `共 ${totalCrossSheetHits} 处`}
              </span>
              {totalDomHits > 1 && (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    title="上一处 (Shift+Enter)"
                    onClick={() => stepSearchHit(-1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    title="下一处 (Enter)"
                    onClick={() => stepSearchHit(1)}
                  >
                    ↓
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn sm"
                title="清空搜索"
                onClick={() => setSearchQuery('')}
              >
                ×
              </button>
            </div>
          )}
        </div>

        <div className="row" style={{ gap: 5, flexShrink: 0 }}>
          <button
            type="button"
            className={`btn sm ${hudEditorOpen ? 'primary' : ''}`}
            onClick={() => setHudEditorOpen((v) => !v)}
            title="查看或直接编辑当前分支实时数据 hud.json（供所有 Liquid 模板引用）"
          >
            {'{ }'} HUD{hudKeyCount > 0 ? ` (${hudKeyCount})` : ''}
          </button>
          <button
            type="button"
            className={`btn sm ${editorMode === 'create' ? 'primary' : ''}`}
            disabled={busy}
            onClick={() =>
              editorMode === 'create' ? setEditorMode('none') : openCreateSheet('sheet')
            }
          >
            + 新建
          </button>
        </div>
      </div>

      {/* Collapsible Live HUD Data Inspector / Editor (`state/hud.json`) */}
      {hudEditorOpen && (
        <div className="sheets-hud-drawer">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 6 }}>
            <div className="row" style={{ gap: 6 }}>
              <strong>{'{ }'} 实时状态数据（<code>state/hud.json</code>）</strong>
              <span className="tag">Liquid 模板通过 {'{{ hud.* }}'} 引用</span>
            </div>
            <div className="row" style={{ gap: 5 }}>
              {canOpenFile && state.hudFilePath && (
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => openFile(state.hudFilePath!)}
                >
                  ↗ 打开文件
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => void copyText(hudDraft, '已复制 hud.json')}
              >
                复制
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={busy}
                onClick={() => void handleSaveHud()}
              >
                保存数据
              </button>
              <button
                type="button"
                className="btn sm"
                onClick={() => setHudEditorOpen(false)}
              >
                收起
              </button>
            </div>
          </div>
          <textarea
            className="sheets-code-editor"
            rows={8}
            value={hudDraft}
            onChange={(e) => {
              setHudDraft(e.target.value);
              setHudErr('');
            }}
            placeholder='{ "pc": { "hp": 10, "maxHp": 10, "ac": 15 } }'
          />
          {hudErr && (
            <div style={{ color: 'var(--danger)', fontSize: 11.5, marginTop: 4 }}>{hudErr}</div>
          )}
        </div>
      )}

      {/* Cross-Sheet Search Results Summary when querying across multiple sheets */}
      {queryTrimmed && orderedSheets.length > 1 && (
        <div className="sheets-search-summary">
          {sheetHits.size === 0 ? (
            <span className="muted-inline">全部 {orderedSheets.length} 份档案中均未匹配到「{queryTrimmed}」。</span>
          ) : (
            <div className="sheets-hit-cards">
              {orderedSheets
                .filter((s) => sheetHits.has(s.key))
                .map((s) => {
                  const hit = sheetHits.get(s.key)!;
                  const isCur = activeSheet?.key === s.key;
                  return (
                    <button
                      key={s.key}
                      type="button"
                      className={`sheets-hit-card ${isCur ? 'active' : ''}`}
                      onClick={() => {
                        setEditorMode('none');
                        onSelectKey(s.key);
                      }}
                    >
                      <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
                        <strong>{s.title}</strong>
                        <span className="tag gold">{hit.count} 处</span>
                      </div>
                      {hit.snippets[0] && (
                        <div className="sheets-hit-snippet">{hit.snippets[0]}</div>
                      )}
                    </button>
                  );
                })}
            </div>
          )}
        </div>
      )}

      {/* Sheet Switcher Pills */}
      {orderedSheets.length > 0 && (
        <div className="sheets-pill-bar" role="tablist" aria-label="档案列表">
          {orderedSheets.map((s) => {
            const isSelected = editorMode !== 'create' && activeSheet?.key === s.key;
            const hitCount = sheetHits.get(s.key)?.count || 0;
            return (
              <button
                key={s.key}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`sheets-pill ${isSelected ? 'active' : ''} ${s.display === 'inline' ? 'is-inline' : ''}`}
                onClick={() => {
                  setEditorMode('none');
                  onSelectKey(s.key);
                }}
              >
                <span className="sheets-pill-title">{s.title}</span>
                {s.display === 'inline' && (
                  <span className="sheets-mini-badge inline">inline</span>
                )}
                {s.category && s.display !== 'inline' && (
                  <span className="sheets-mini-badge">{s.category}</span>
                )}
                {typeof s.updatedFloor === 'number' && (
                  <span className="sheets-mini-badge">#{s.updatedFloor}</span>
                )}
                {queryTrimmed && hitCount > 0 && (
                  <span className="sheets-mini-badge hit">{hitCount}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Sheet Source Editor (Create or Edit) */}
      {editorMode !== 'none' ? (
        <div className="panel-section sheets-editor-card">
          <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}>
            <h3 style={{ margin: 0 }}>
              {editorMode === 'create' ? '+ 新建档案 / Liquid 模板' : `✎ 编辑：${draftTitle || draftKey}`}
            </h3>
            <div className="row" style={{ gap: 5 }}>
              {editorMode === 'create' && (
                <>
                  <button
                    type="button"
                    className={`btn sm ${draftDisplay === 'sheet' ? 'primary' : ''}`}
                    onClick={() => openCreateSheet('sheet')}
                  >
                    档案卡模板
                  </button>
                  <button
                    type="button"
                    className={`btn sm ${draftDisplay === 'inline' ? 'primary' : ''}`}
                    onClick={() => openCreateSheet('inline')}
                  >
                    精简 Inline HUD 模板
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={() => setEditorMode('none')}
              >
                取消
              </button>
              <button
                type="button"
                className="btn sm primary"
                disabled={busy}
                onClick={() => void handleSaveSheet()}
              >
                保存
              </button>
            </div>
          </div>

          <div className="sheets-editor-grid">
            <label className="form-field">
              <span>标题</span>
              <input
                type="text"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                placeholder="例如：伊琳娜 5e 完整人物卡"
              />
            </label>
            <label className="form-field">
              <span>文件键名（key）</span>
              <input
                type="text"
                value={draftKey}
                disabled={editorMode === 'edit'}
                onChange={(e) => setDraftKey(e.target.value)}
                placeholder="留空自动生成，如 pc_irina 或 hud"
              />
            </label>
            <label className="form-field">
              <span>展示位置（display）</span>
              <select
                value={draftDisplay}
                onChange={(e) => setDraftDisplay(e.target.value === 'inline' ? 'inline' : 'sheet')}
              >
                <option value="sheet">sheet · 档案台（不占每楼 inline，不限长度）</option>
                <option value="inline">inline · 每楼内联 HUD（建议 2–4 行精简模板）</option>
              </select>
            </label>
            <label className="form-field">
              <span>分类 / 排序（可选）</span>
              <div className="row" style={{ gap: 5 }}>
                <input
                  type="text"
                  style={{ flex: 1 }}
                  value={draftCategory}
                  onChange={(e) => setDraftCategory(e.target.value)}
                  placeholder="角色卡 / 法术 / 背包 / 队友"
                />
                <input
                  type="number"
                  style={{ width: 72 }}
                  value={draftOrder}
                  onChange={(e) => setDraftOrder(e.target.value)}
                  placeholder="排序"
                />
              </div>
            </label>
          </div>

          <label className="form-field" style={{ marginTop: 8 }}>
            <span>
              Markdown / HTML + Liquid 模板正文（可用 <code>{'{{ hud.xxx }}'}</code>、
              <code>{'{% if hud.combat %}...{% endif %}'}</code>、
              <code>{'{% for m in hud.party %}...{% endfor %}'}</code>、
              <code>{'{{ hud.pc.hp | pct: hud.pc.maxHp }}'}</code>）
            </span>
            <textarea
              className="sheets-code-editor"
              rows={18}
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
            />
          </label>
        </div>
      ) : activeSheet ? (
        <div className="sheets-reader-card">
          {/* Active Sheet Meta Header */}
          <div className="sheets-reader-head">
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
              <h2 className="sheets-reader-title">{activeSheet.title}</h2>
              <span className={`tag ${activeSheet.display === 'inline' ? 'gold' : ''}`}>
                {activeSheet.display === 'inline' ? '每楼内联 HUD' : '独立档案台'}
              </span>
              {activeSheet.category && <span className="tag">{activeSheet.category}</span>}
              <span className="tag">
                {activeSheet.charCount >= 1000
                  ? `${(activeSheet.charCount / 1000).toFixed(1)}k 字`
                  : `${activeSheet.charCount} 字`}
              </span>
              {typeof activeSheet.updatedFloor === 'number' && (
                <span className="tag">#{activeSheet.updatedFloor} 楼更新</span>
              )}
            </div>
            <div className="row" style={{ gap: 5, flexShrink: 0 }}>
              <button
                type="button"
                className="btn sm"
                disabled={busy}
                onClick={() => openEditSheet(activeSheet)}
              >
                ✎ 编辑源码
              </button>
              {canOpenFile && activeSheet.filePath && (
                <button
                  type="button"
                  className="btn sm"
                  title={`打开 ${activeSheet.filePath}`}
                  onClick={() => openFile(activeSheet.filePath!)}
                >
                  ↗ 文件
                </button>
              )}
              <button
                type="button"
                className={`btn sm ${confirmKey === `sheet:del:${activeSheet.key}` ? 'danger' : ''}`}
                disabled={busy}
                onClick={() =>
                  requestConfirm(`sheet:del:${activeSheet.key}`, () => {
                    void callTool('rp_app_update_campaign', {
                      action: 'delete_sheet',
                      key: activeSheet.key,
                    });
                  })
                }
              >
                {confirmKey === `sheet:del:${activeSheet.key}` ? '确认删除？' : '删除'}
              </button>
            </div>
          </div>

          {activeSheet.renderError && (
            <div className="sheets-render-error">
              ⚠️ Liquid 模板渲染出错：{activeSheet.renderError}
            </div>
          )}

          {/* Auto-Extracted TOC Jump Bar */}
          {activeSheet.headings.length >= 2 && (
            <nav className="sheets-toc-bar" aria-label="章节快捷跳转">
              <span className="sheets-toc-label">目录</span>
              {activeSheet.headings.map((h, idx) => (
                <button
                  key={h.id}
                  type="button"
                  className={`sheets-toc-chip level-${h.level}`}
                  onClick={() => jumpToHeading(idx)}
                >
                  {h.text}
                </button>
              ))}
            </nav>
          )}

          {/* Full-Width Sheet Body */}
          <div className="sheets-reader-body" ref={contentWrapRef}>
            <RichPanelContent
              text={activeSheet.renderedContent}
              highlightQuery={queryTrimmed || undefined}
            />
          </div>
        </div>
      ) : (
        <div className="panel-section onboarding-card">
          <h3 style={{ marginTop: 0 }}>📋 当前分支暂无持久化档案或 HUD 模板</h3>
          <p style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.65 }}>
            导演可以在分支的 <code>state/panels/*.md</code> 中创建两类 Liquid 模板（均自动绑定{' '}
            <code>state/hud.json</code> 的实时数据）：
          </p>
          <ul style={{ fontSize: 12.5, color: 'var(--text-muted)', lineHeight: 1.7, paddingLeft: 18 }}>
            <li>
              <strong>完整档案（<code>display: "sheet"</code>，默认）</strong>：放完整 D&amp;D
              人物卡、权能/法术书、背包、队友 NPC 与任务账本；<strong>不限长度、不进每楼 inline、不主动全量重注</strong>，随时在此搜索与查表。
            </li>
            <li>
              <strong>精简内联 HUD（<code>display: "inline"</code>）</strong>：由导演自写 2–4 行
              Liquid 模板（支持 <code>{'{{ hud.* }}'}</code>、<code>{'{% if %}'}</code>、
              <code>{'{% for %}'}</code>），每楼贴身刷新且无需改文件。
            </li>
          </ul>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <button
              type="button"
              className="btn sm primary"
              onClick={() => openCreateSheet('sheet')}
            >
              + 手动新建档案卡
            </button>
            <button
              type="button"
              className="btn sm"
              onClick={() => openCreateSheet('inline')}
            >
              + 新建精简 Inline HUD 模板
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
