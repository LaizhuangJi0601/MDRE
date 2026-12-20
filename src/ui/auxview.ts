import { autocompletion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { convertFileSrc, isTauri } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { StateEffect } from '@codemirror/state';
import { CodeEditor } from '../formats';
import { codeLanguageFor, detectFileKind, imageMimeFor, mediaMimeFor } from '../formats';
import { renderDocx, type DocxHeading } from '../formats';
import { PdfViewer, type PdfErrorCode } from '../pdf';
import { ImageViewer } from '../image';
import { isImageViewerCancellation } from './notices';
import { WorkbookViewer, CsvEditor, delimiterFor } from '../spreadsheet';
import { renderNotebook } from '../notebook';
import { icon, type Icon } from './icons';
import { TEX_SYMBOLS } from '../data/tex-symbols';
import { t } from '../i18n/ui';
import { contextMenu, type ContextItem } from './context-menu';
import { undo, redo, selectAll } from '@codemirror/commands';
import { pdfAssetUrls } from './pdf-assets';
import { cleanupOfficePreviews, convertPptToPdf, convertWordToPdf } from '../ppt';
import '../pdf/viewer.css';
import '../image/viewer.css';
import '../spreadsheet/spreadsheet.css';
import '../spreadsheet/csv-extra.css';
import '../spreadsheet/xlsx/xlsx.css';
import '../notebook/notebook.css';

// v0.3.1：桌面主窗口内的非 Markdown 文档视图。
// - txt/代码/HTML/TeX：CodeMirror 编辑区，可编辑、保存仍走主窗口文档模型；
// - CSV/TSV：表格编辑器写回文档源码；XLSX：只读工作簿；
// - docx：经本机 Word/WPS/LibreOffice 转成 PDF 后由 pdf.js 只读显示（保留原版式），失败时可明确降级为 mammoth 简化文本预览；pdf：pdf.js 查看器；ppt：会话级缓存的 PDF 预览；图片：缩放/旋转/平移；
// - 音视频：系统 WebView2 原生播放；Notebook：只读单元格渲染；TeX：编辑 + 本地 TeX Live 编译预览。
// 平台差异（文件读取、保存、错误提示、TeX 编译）全部通过 options 注入，桌面与插件共用同一实现。
export type AuxKind = 'code' | 'text' | 'docx' | 'pdf' | 'ppt' | 'image' | 'sheet' | 'csv' | 'html' | 'media' | 'notebook' | 'tex';
export type AuxDocumentView = {
  id: string;
  kind: AuxKind;
  title: string;
  path: string | null;
  source: string;
};
export type AuxAppearance = { fontFamily: string; fontSize: number; lineHeight: number; theme: 'light' | 'dark' };
export type TexToolchain = { engine: string; path: string; version: string; latexmk?: string | null; texlive_root?: string | null; tools?: string[] };
export type TexCompileResult = { success: boolean; pdf_path?: string | null; output_dir?: string; artifact_dir?: string; log: string; engine: string; duration_ms: number };
export type TexArtifact = { name: string; size: number };
export type AuxViewState = { kind?: string; scroll?: number; page?: number; zoom?: number; rotation?: number; fit?: string; sheet?: number; split?: number; time?: number };
export type TexConfig = { outputDir: string; engine: 'auto' | 'xelatex' | 'lualatex' | 'pdflatex'; shellEscape: boolean };
export type AuxViewOptions = {
  readRange: (path: string, start: number, end: number) => Promise<Uint8Array>;
  fileLength: (path: string) => Promise<number>;
  readArrayBuffer: (path: string) => Promise<ArrayBuffer>;
  readMedia: (path: string) => Promise<Uint8Array>;
  onCodeChange: (docId: string, text: string) => void;
  labels: () => Record<string, string>;
  openAi?: () => void;
  keepTexPanels?: () => boolean;
  appearance: () => AuxAppearance;
  fail: (reason: unknown) => void;
  message: (text: string) => void;
  compileTex?: (path: string, options: { engine: string; outputDir: string; shellEscape: boolean }) => Promise<TexCompileResult>;
  compileTexPreview?: (path: string, options: { engine: string; shellEscape: boolean }) => Promise<TexCompileResult>;
  detectTex?: () => Promise<TexToolchain>;
  texConfig?: () => TexConfig;
  setTexConfig?: (patch: Partial<TexConfig>) => void | Promise<void>;
  pickTexOutputDir?: () => Promise<string | null>;
  texExportDir?: () => string;
  listTexArtifacts?: (artifactDir: string) => Promise<TexArtifact[]>;
  exportTexArtifacts?: (artifactDir: string, outputDir: string, names: string[]) => Promise<string[]>;
  discardTexArtifacts?: (artifactDir: string) => Promise<void>;
  cleanTexArtifacts?: (path: string, outputDir: string) => Promise<string[]>;
  saveNow?: (docId: string) => Promise<void>;
  /** XLSX 轻量副本：主窗口负责保存对话框、禁止覆盖原文件与写盘；取消时返回 null。 */
  saveXlsxCopy?: (originalPath: string, bytes: Uint8Array, suggestedName: string) => Promise<string | null>;
  openPath?: (path: string) => Promise<unknown>;
  texDocumentInfo?: (path: string) => Promise<{ workdir: string; headings: { level: number; text: string; line: number }[]; images: { raw: string; resolved: string; exists: boolean }[] }>;
  texPreviewInfo?: (path: string) => Promise<{ artifact_dir: string; pdf_path?: string | null; exists: boolean }>;
  synctexForward?: (texPath: string, pdfPath: string, line: number, column: number) => Promise<{ page: number; x: number; y: number }>;
  synctexEdit?: (pdfPath: string, page: number, x: number, y: number) => Promise<{ file: string; line: number; column: number }>;
  texWordCount?: (path: string) => Promise<{ words: number; headers: number; captions: number; math_inline: number; math_display: number; raw: string }>;
  texSplitDefault?: () => number;
  htmlSplitDefault?: () => number;
  readTextFile?: (path: string) => Promise<string>;
  cleanupTexPreviews?: () => Promise<number>;
  loadViewState?: (path: string) => AuxViewState | null;
  saveViewState?: (path: string, state: AuxViewState) => void;
};

type Elements = {
  panes: HTMLElement; codePane: HTMLElement; codeHost: HTMLElement; codeTitle: HTMLElement; codeLanguage: HTMLElement;
  renderPane: HTMLElement; render: HTMLElement; docxView: HTMLElement; pdfView: HTMLElement;
  auxPane: HTMLElement; auxHost: HTMLElement; auxToolbar: HTMLElement; docToolbar: HTMLElement; auxTitle: HTMLElement; auxState: HTMLElement;
  sourcePane: HTMLElement; divider: HTMLElement; renderTitle: HTMLElement; previewState: HTMLElement;
  outlineList: HTMLElement; outlineEmpty: HTMLElement; outlineCount: HTMLElement; thumbnails: HTMLElement;
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const IMAGE_LABELS = {
  zoomIn: '放大', zoomOut: '缩小', fit: '适应窗口', actual: '1:1', rotateLeft: '向左旋转 90°', rotateRight: '向右旋转 90°', reset: '复位',
  loading: '正在载入图片…', error: '无法打开此图片。', panHint: '拖动平移', largeImage: '图片较大，缩放与拖动可能变慢。',
};
const TABLE_LABELS = {
  sheets: '工作表', rows: '行', columns: '列', loading: '正在载入表格…', error: '无法打开此表格。', empty: '空工作表',
  addRow: '添加行', addColumn: '添加列', deleteRow: '删除行', deleteColumn: '删除列', save: '保存', moreRows: '显示更多', cell: '单元格',
  modified: '已修改（未保存）',
  editHint: '双击单元格或按 Enter/F2 编辑 · Enter/Tab 提交 · Esc 取消 · Ctrl+Z/Ctrl+Y 撤销/重做',
  saveCopy: '另存副本…', savingCopy: '正在另存副本…',
  copyNotice: '轻量导出：保留各工作表的单元格值和公式文本（公式不重算）；字体、填充、对齐等样式以及批注、图片、图表、宏可能不保留。原文件不会被修改。',
  copySaved: '已另存副本：{path}（原文件未修改）',
  copyFailed: '另存副本失败：{error}',
  copyUnavailable: '当前环境不支持另存副本。',
  copyEditFirst: '先编辑单元格，再另存副本。',
  notRecalculated: '未重算',
};
const NOTEBOOK_LABELS: Record<string, string> = {
  'notebook.error.json': '此 Notebook 不是有效的 JSON。', 'notebook.error.structure': '此 Notebook 缺少 cells 数组。',
  'notebook.unknownCell': '不支持的单元格类型：{type}', 'notebook.unknownOutput': '不支持的输出类型：{type}',
  'notebook.unsupportedOutput': '无法显示输出类型 {type}。', 'notebook.invalidImage': '内嵌图片无法显示。',
  'notebook.expand': '展开', 'notebook.in': '输入', 'notebook.empty': '此 Notebook 没有单元格。',
};

export class AuxViews {
  private codeEditors = new Map<string, { wrapper: HTMLElement; editor: CodeEditor }>();
  private docxCache = new Map<string, { html: string; headings: DocxHeading[] }>();
  private viewer: PdfViewer | null = null;
  /** 当前 PDF/PPT/Word 预览对应的 PDF 路径；外部变更时重新请求后端以命中缓存或触发重渲染。 */
  private officePdfPath = '';
  /** 当前 Word 文档是否正以原版式 PDF 显示（false 表示简化文本降级或未打开）。 */
  private docxPdfMode = false;
  private syncAuxToolbar: (() => void) | null = null;
  private setPdfPreset: ((value: string) => void) | null = null;
  private officeRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private officeRefreshing = false;
  private officeRefreshAgain = false;
  private auxCodeEditor: CodeEditor | null = null;
  private texCompile: (() => Promise<TexCompileResult | null>) | null = null;
  private compilingTex = false;
  private auxZooms = new Map<string, number>();
  private texInfo: { workdir: string; headings: { level: number; text: string; line: number }[]; images: { raw: string; resolved: string; exists: boolean }[] } | null = null;
  private texInfoSource = '';
  private texInfoMap = new Map<string, { workdir: string; headings: { level: number; text: string; line: number }[]; images: { raw: string; resolved: string; exists: boolean }[] }>();
  private texArtifacts = new Map<string, string>();
  private sessionArtifacts = new Set<string>();
  private imageViewer: ImageViewer | null = null;
  private pendingViewState: AuxViewState | null = null;
  private texSplitRatio = 50;
  private auxMenu = contextMenu('aux-context');
  private htmlPreviewRefresh: (() => void) | null = null;
  private htmlPreviewSync: (() => void) | null = null;
  private htmlSplitRatio = 50;
  private texScrollTop = 0;
  private texSyncForward: (() => Promise<void>) | null = null;
  // v0.3.2：向 AI 面板提供最近一次编译的问题、日志与所在文件。
  private texAiState: { path: string; problems: { severity: 'error' | 'warning'; message: string; file: string; line: number }[]; log: string } | null = null;
  private texStreamPath: string | null = null;
  private texDiagnostics = new Map<string, { path: string; engine: string; success: boolean | null; problems: { severity: 'error' | 'warning'; message: string; file: string; line: number }[]; log: string; lastCompiledAt: number; outputDir: string; running: boolean }>();
  private texStreamLog: HTMLElement | null = null;
  private texStreamShow: (() => void) | null = null;
  private active: AuxDocumentView | null = null;
  private activeKey = '';
  private cleanup: (() => void) | null = null;
  private dirtySheets = new Set<string>();
  private sheetSaveHandlers = new Map<string, () => Promise<boolean>>();
  private elements: Elements;

  constructor(private options: AuxViewOptions) {
    this.elements = {
      panes: $('panes'), codePane: $('code-pane'), codeHost: $('code-host'), codeTitle: $('code-title'), codeLanguage: $('code-language'),
      renderPane: $('render-pane'), render: $('render'), docxView: $('docx-view'), pdfView: $('pdf-view'),
      auxPane: $('aux-pane'), auxHost: $('aux-host'), auxToolbar: $('aux-toolbar'), docToolbar: $('doc-toolbar'), auxTitle: $('aux-title'), auxState: $('aux-state'),
      sourcePane: $('source-pane'), divider: $('divider'), renderTitle: $('render-title'), previewState: $('preview-state'),
      outlineList: $('outline-list'), outlineEmpty: $('outline-empty'), outlineCount: $('outline-count'), thumbnails: $('pdf-thumbnails'),
    };
    this.elements.auxHost.addEventListener('contextmenu', event => {
      if (!this.active) return;
      const target = event.target as HTMLElement;
      if (target.closest('input, textarea, select')) return;
      this.openAuxContext(this.active, event);
    });
    // v0.3.4：PPT/Word 预览打开期间，源文件被外部修改/替换/重新保存时自动重新请求转换（未变则命中缓存不发请求），
    // 变化时后端只重渲染该文件并返回新 PDF 路径，由 refreshOfficePreview 原位刷新查看器。
    if (isTauri()) {
      void listen('disk-changed', () => this.scheduleOfficeRefresh()).catch(() => {});
    }
    window.addEventListener('focus', () => this.scheduleOfficeRefresh());
  }

  // 非 Markdown 文档的右键菜单：通用剪贴板/撤销操作 + 当前文件类型专属操作。
  private openAuxContext(doc: AuxDocumentView, event: MouseEvent) {
    event.preventDefault();
    const view = this.auxCodeEditor?.getView() ?? null;
    const selection = view?.state.selection.main;
    const hasSelection = !!selection && !selection.empty;
    const copy = async () => {
      if (!view || !selection) return;
      const text = view.state.sliceDoc(selection.from, selection.to);
      if (text) await navigator.clipboard.writeText(text).catch(() => {});
      view.focus();
    };
    const cut = async () => {
      if (!view || !selection || selection.empty) return;
      const text = view.state.sliceDoc(selection.from, selection.to);
      if (text) await navigator.clipboard.writeText(text).catch(() => {});
      view.dispatch({ changes: { from: selection.from, to: selection.to, insert: '' }, selection: { anchor: selection.from } });
      view.focus();
    };
    const paste = async () => {
      if (!view) return;
      try {
        const text = await navigator.clipboard.readText();
        if (!text) return;
        const range = view.state.selection.main;
        view.dispatch({ changes: { from: range.from, to: range.to, insert: text }, selection: { anchor: range.from + text.length } });
        view.focus();
      } catch { /* 剪贴板读取被拒绝时保持菜单可用 */ }
    };
    const remove = () => {
      if (!view || !selection || selection.empty) return;
      view.dispatch({ changes: { from: selection.from, to: selection.to, insert: '' }, selection: { anchor: selection.from } });
      view.focus();
    };
    const items: ContextItem[] = [];
    if (view) {
      items.push(
        { id: 'aux-copy', label: '复制', icon: 'copy', accelerator: 'Ctrl+C', disabled: !hasSelection, run: () => { void copy(); } },
        { id: 'aux-cut', label: '剪切', icon: 'cut', accelerator: 'Ctrl+X', disabled: !hasSelection, run: () => { void cut(); } },
        { id: 'aux-paste', label: '粘贴', icon: 'paste', accelerator: 'Ctrl+V', run: () => { void paste(); } },
        { id: 'aux-delete', label: '删除', icon: 'trash', disabled: !hasSelection, run: remove },
        { id: 'aux-select-all', label: '全选', icon: 'selectAll', accelerator: 'Ctrl+A', run: () => { if (view) { selectAll(view); view.focus(); } } },
        { id: 'aux-separator-1', label: '', separator: true },
        { id: 'aux-undo', label: '撤销', icon: 'undo', accelerator: 'Ctrl+Z', run: () => { if (view) { undo(view); view.focus(); } } },
        { id: 'aux-redo', label: '重做', icon: 'redo', accelerator: 'Ctrl+Y', run: () => { if (view) { redo(view); view.focus(); } } },
      );
    }
    if (doc.kind === 'tex') {
      items.push({ id: 'aux-separator-2', label: '', separator: true }, { id: 'aux-compile', label: '开始编译', icon: 'play', run: () => { void this.compileTex(); } });
    }
    if (doc.kind === 'html' && this.htmlPreviewRefresh) {
      items.push({ id: 'aux-separator-2', label: '', separator: true }, { id: 'aux-refresh-html', label: '刷新预览', icon: 'refresh', run: () => this.htmlPreviewRefresh?.() });
    }
    if (doc.kind === 'pdf' && this.viewer) {
      items.push({ id: 'aux-separator-2', label: '', separator: true },
        { id: 'aux-page-prev', label: '上一页', icon: 'arrowUp', run: () => this.viewer?.goToPage(Math.max(1, this.viewer.getPage() - 1)) },
        { id: 'aux-page-next', label: '下一页', icon: 'arrowDown', run: () => this.viewer?.goToPage(Math.min(this.viewer.getPages(), this.viewer.getPage() + 1)) },
        { id: 'aux-zoom-in', label: '放大', icon: 'maximize', run: () => this.viewer?.zoomIn() },
        { id: 'aux-zoom-out', label: '缩小', icon: 'minimize', run: () => this.viewer?.zoomOut() });
    }
    if (doc.kind === 'image' && this.imageViewer) {
      items.push({ id: 'aux-separator-2', label: '', separator: true },
        { id: 'aux-image-fit', label: '适应窗口', icon: 'image', run: () => this.imageViewer?.fit() },
        { id: 'aux-image-left', label: '向左旋转', icon: 'undo', run: () => this.imageViewer?.rotateLeft() },
        { id: 'aux-image-right', label: '向右旋转', icon: 'redo', run: () => this.imageViewer?.rotateRight() });
    }
    if (doc.kind === 'code' || doc.kind === 'csv' || doc.kind === 'docx' || doc.kind === 'html') {
      if (items.length) items.push({ id: 'aux-separator-3', label: '', separator: true });
      items.push({ id: 'aux-save', label: '保存', icon: 'saveAll', accelerator: 'Ctrl+S', run: () => { void this.options.saveNow?.(doc.id); } });
    }
    if (!items.length) return;
    this.auxMenu.open(items, event.clientX, event.clientY);
  }

  static isAux(kind: string): kind is AuxKind {
    return ['code', 'text', 'docx', 'pdf', 'ppt', 'image', 'sheet', 'csv', 'html', 'media', 'notebook', 'tex'].includes(kind);
  }
  static kindOf(path: string | null): 'markdown' | AuxKind {
    if (!path) return 'markdown';
    const kind = detectFileKind(path);
    return kind === 'markdown' ? 'markdown' : kind as AuxKind;
  }

  // 显示某个非 Markdown 文档；同一文档重复调用只刷新可见性，保留编辑/阅读状态。
  show(doc: AuxDocumentView) {
    const key = `${doc.id}:${doc.kind}`;
    if (this.activeKey && this.activeKey !== key) {
      this.captureCurrent();
      if (this.activeKey.endsWith(':ppt') || this.activeKey.endsWith(':pdf') || this.activeKey.endsWith(':docx')) this.closeViewer();
    }
    this.active = doc;
    if (this.activeKey === key) {
      this.active = doc;
      const codeEditor = this.codeEditors.get(doc.id)?.editor;
      if (codeEditor && codeEditor.getText() !== doc.source) codeEditor.setText(doc.source, { silent: true });
      if (this.auxCodeEditor && this.auxCodeEditor.getText() !== doc.source) this.auxCodeEditor.setText(doc.source, { silent: true });
      if (doc.kind === 'html') this.htmlPreviewSync?.();
      this.revealPanes();
      // 同一文档再次 show（获得焦点、AI 刷新、重复点击标签）时也核对源文件是否被外部修改；
      // 内容未变时后端直接返回缓存路径，不会重新渲染。
      if (doc.kind === 'ppt' || doc.kind === 'docx') this.scheduleOfficeRefresh();
      return;
    }
    this.pendingViewState = doc.path ? this.options.loadViewState?.(doc.path) ?? null : null;
    this.activeKey = key;
    this.hideAllPanels();
    this.elements.sourcePane.hidden = true;
    this.elements.divider.hidden = true;
    this.elements.previewState.textContent = '';
    if (doc.kind === 'code' || doc.kind === 'text') this.showCode(doc);
    else if (doc.kind === 'docx') void this.showDocx(doc);
    else if (doc.kind === 'pdf') this.showPdf(doc);
    else if (doc.kind === 'ppt') void this.showPpt(doc);
    else if (doc.kind === 'image') void this.showImage(doc);
    else if (doc.kind === 'sheet') void this.showSheet(doc);
    else if (doc.kind === 'csv') this.showCsv(doc);
    else if (doc.kind === 'html') this.showHtml(doc);
    else if (doc.kind === 'media') void this.showMedia(doc);
    else if (doc.kind === 'notebook') this.showNotebook(doc);
    else void this.showTex(doc);
  }

  // 恢复 Markdown 文档视图：隐藏所有辅助面板，由主窗口继续控制源码栏与渲染栏。
  hide() {
    this.captureCurrent();
    this.closeViewer();
    this.elements.docToolbar.hidden = true; this.elements.docToolbar.replaceChildren();
    this.active = null;
    this.activeKey = '';
    this.hideAllPanels();
    this.elements.renderTitle.textContent = '渲染页面';
    this.elements.previewState.textContent = '';
  }

  // 读取当前辅助查看器的位置/缩放，由主窗口按路径保存，关闭再打开（含重启）时恢复。
  captureCurrent() {
    const doc = this.active;
    if (!doc?.path) return;
    const state: AuxViewState = { kind: doc.kind };
    if ((doc.kind === 'pdf' || doc.kind === 'ppt' || (doc.kind === 'docx' && this.docxPdfMode)) && this.viewer) { state.page = this.viewer.getPage(); state.zoom = this.viewer.getZoom(); }
    else if (doc.kind === 'image' && this.imageViewer) { state.zoom = this.imageViewer.getZoom(); state.rotation = this.imageViewer.getRotation(); state.fit = this.imageViewer.getFitMode(); }
    else if (doc.kind === 'docx') { const view = this.elements.docxView; state.scroll = view.scrollTop; state.zoom = this.auxZooms.get(doc.path ?? doc.id) ?? 100; }
    else if (doc.kind === 'sheet' || doc.kind === 'csv') {
      const host = this.elements.auxHost.firstElementChild as HTMLElement | null;
      state.scroll = host?.scrollTop ?? 0; state.zoom = this.auxZooms.get(doc.path ?? doc.id) ?? 100;
      const active = this.elements.auxHost.querySelector<HTMLElement>('.mdre-sheet-tab.is-active');
      if (active) state.sheet = [...(active.parentElement?.children ?? [])].indexOf(active);
    } else if (doc.kind === 'tex') {
      state.scroll = this.texScrollTop || this.auxCodeEditor?.getView().scrollDOM.scrollTop || 0;
      state.split = this.texSplitRatio;
    } else if (doc.kind === 'code' || doc.kind === 'text') {
      const editor = this.codeEditors.get(doc.id)?.editor; state.scroll = editor?.getView().scrollDOM.scrollTop ?? 0;
    } else if (doc.kind === 'notebook') {
      const host = this.elements.auxHost.firstElementChild as HTMLElement | null;
      state.scroll = host?.scrollTop ?? 0;
    } else if (doc.kind === 'html') {
      state.scroll = this.auxCodeEditor?.getView().scrollDOM.scrollTop ?? 0; state.split = this.htmlSplitRatio;
    } else if (doc.kind === 'media') {
      const media = this.elements.auxHost.querySelector<HTMLMediaElement>('video,audio');
      state.time = media?.currentTime ?? 0;
    }
    this.options.saveViewState?.(doc.path, state);
  }

  // 保存成功后由主窗口调用：TeX 文档保存即编译一次；手动编译主动保存时跳过，避免重复编译。
  afterSave(_docId: string) {
    // v0.3.1：TeX 改为打开时预编译 + 手动“开始编译”，保存不再触发编译。
    void _docId;
  }

  destroy(docId: string) {
    if (this.active?.id === docId) {
      this.captureCurrent();
      this.cleanup?.(); this.cleanup = null;
      if (this.active.kind === 'pdf' || this.active.kind === 'ppt' || this.active.kind === 'docx') this.closeViewer();
    }
    const entry = this.codeEditors.get(docId);
    if (entry) { entry.editor.destroy(); entry.wrapper.remove(); this.codeEditors.delete(docId); }
    this.docxCache.delete(docId);
  }

  // 退出应用时统一删除本次启动产生的 TeX 预览目录与 Office 会话缓存；切换/关闭标签不删除。
  async discardAllArtifacts() {
    const dirs = [...this.sessionArtifacts];
    this.sessionArtifacts.clear();
    this.texArtifacts.clear();
    for (const directory of dirs) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try { await this.options.discardTexArtifacts?.(directory); break; }
        catch { await new Promise(resolve => setTimeout(resolve, 200)); }
      }
    }
    // v0.3.4：仅在应用真正退出流程中调用；PPT/Word 预览的会话级 PDF 缓存在此才清理。
    try { await cleanupOfficePreviews(); } catch { /* 清理失败不阻塞退出；下次启动会清理残留 */ }
  }

  refreshAppearance() {
    for (const { editor } of this.codeEditors.values()) editor.refreshAppearance();
  }

  // 供状态栏显示当前代码/HTML/TeX 视图的行列位置。
  codePosition(): { line: number; column: number } | null {
    if (!this.active) return null;
    const editor = this.active.kind === 'code' || this.active.kind === 'text' ? this.codeEditors.get(this.active.id)?.editor : this.auxCodeEditor;
    if (!editor) return null;
    const head = editor.getView().state.selection.main.head;
    const line = editor.getView().state.doc.lineAt(head);
    return { line: line.number, column: head - line.from + 1 };
  }

  private revealPanes() {
    if (['code', 'text'].includes(this.active!.kind)) { this.elements.codePane.hidden = false; this.elements.renderPane.hidden = true; this.elements.render.hidden = true; }
    else if (['docx', 'pdf', 'ppt'].includes(this.active!.kind)) { this.elements.renderPane.hidden = false; this.elements.auxPane.hidden = true; }
    else { this.elements.auxPane.hidden = false; }
  }

  private hideAllPanels() {
    this.cleanup?.(); this.cleanup = null;
    this.texCompile = null;
    this.auxCodeEditor = null;
    this.elements.auxPane.classList.remove('aux-tex-mode');
    this.closeViewer();
    this.elements.codePane.hidden = true;
    this.elements.renderPane.hidden = false;
    this.elements.auxPane.hidden = true;
    this.elements.auxHost.replaceChildren();
    this.elements.docToolbar.replaceChildren();
    this.elements.docToolbar.hidden = true;
    this.elements.render.hidden = false;
    this.elements.docxView.hidden = true;
    this.elements.docxView.onpointerdown = null;
    this.elements.docxView.onpointermove = null;
    this.elements.docxView.onpointerup = null;
    this.elements.docxView.oncontextmenu = null;
    this.elements.pdfView.hidden = true;
    this.elements.pdfView.replaceChildren();
    this.elements.thumbnails.hidden = true;
    this.elements.thumbnails.replaceChildren();
    this.elements.outlineList.hidden = false;
    this.elements.codeHost.querySelectorAll<HTMLElement>('[data-aux-editor]').forEach(host => { host.hidden = true; });
  }

  private closeViewer() {
    // v0.3.4：只销毁前端 pdf.js 查看器；后端会话缓存保留到应用退出（退出时由 discardAllArtifacts 清理）。
    const viewer = this.viewer;
    this.viewer = null;
    this.syncAuxToolbar = null;
    this.setPdfPreset = null;
    this.officePdfPath = '';
    this.docxPdfMode = false;
    if (!viewer) return;
    try { viewer.destroy(); } catch { /* 已销毁或加载中失败 */ }
  }

  private showAuxPane(title: string, state = '') {
    this.elements.docToolbar.hidden = true; this.elements.docToolbar.replaceChildren();
    this.elements.auxPane.hidden = false;
    this.elements.renderPane.hidden = true;
    this.elements.auxTitle.textContent = title;
    this.elements.auxState.textContent = state;
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
  }

  private toolButton(label: string, run: () => void) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = label;
    button.addEventListener('click', run); return button;
  }

  // TeX 工具栏：纯图标按钮 + 悬浮提示；左右两组铺满整行。
  private toolIcon(name: Icon, tooltip: string, run: () => void) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'aux-icon-button';
    button.innerHTML = icon(name); button.dataset.tooltip = tooltip; button.setAttribute('aria-label', tooltip);
    button.addEventListener('click', run); return button;
  }

  // 按文件类型切换的辅助工具栏；TeX 使用自己的整行工具栏。
  private setAuxToolbar(actions: { icon: Icon; tooltip: string; run: () => void }[]) {
    this.elements.docToolbar.hidden = actions.length === 0;
    this.elements.docToolbar.replaceChildren(...actions.map(action => this.toolIcon(action.icon, action.tooltip, action.run)));
  }

  private renderTexStructure(doc: AuxDocumentView, headings: { level: number; text: string; line: number }[]) {
    type Entry = { kind: string; text: string; line: number; level?: number; detail?: string };
    const entries: Entry[] = headings.map(heading => ({ kind: 'section', text: heading.text, line: heading.line, level: heading.level }));
    const seen = new Set<string>();
    const add = (kind: string, text: string, line: number, detail?: string) => {
      const key = `${kind}:${text}:${line}`; if (seen.has(key)) return; seen.add(key);
      entries.push({ kind, text, line, detail });
    };
    const lines = doc.source.split(/\r?\n/);
    const bibTitles = new Map<string, string>();
    lines.forEach((line, index) => {
      const item = /\\bibitem(?:\[[^\]]*\])?\{([^}]+)\}/.exec(line);
      if (!item) return;
      const tail = line.slice(item.index + item[0].length).trim();
      const next = tail || lines.slice(index + 1, index + 3).find(value => value.trim()) || '';
      const title = next.replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?/g, ' ').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
      if (title) bibTitles.set(item[1].trim(), title);
    });
    let figureNo = 0, tableNo = 0;
    let float: { kind: 'figure' | 'table'; line: number; caption: string; label: string; graphic: string } | null = null;
    lines.forEach((line, index) => {
      const at = index + 1;
      if (float) {
        const caption = /\\caption(?:\[[^\]]*\])?\{([^}]+)\}/.exec(line);
        if (caption) float.caption = caption[1].trim();
        const label = /\\label\{([^}]+)\}/.exec(line);
        if (label) float.label = label[1].trim();
        const graphic = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/.exec(line);
        if (graphic) float.graphic = graphic[1].trim();
        if (new RegExp(`\\\\end\\{${float.kind}\\*?\\}`).test(line)) {
          const number = float.kind === 'figure' ? ++figureNo : ++tableNo;
          const prefix = float.kind === 'figure' ? '图' : '表';
          const title = `${prefix} ${number}：${float.caption || (float.kind === 'figure' ? '未命名图片' : '未命名表格')}`;
          const details = [float.label ? `\\label{${float.label}}` : '', float.graphic].filter(Boolean).join(' · ');
          add(float.kind, title, float.line, details);
          float = null;
        }
        return;
      }
      const figure = /\\begin\{figure\*?\}/.exec(line);
      const table = /\\begin\{table\*?\}/.exec(line);
      const beginKind = figure ? 'figure' : table ? 'table' : null;
      if (beginKind) {
        const endPattern = new RegExp(`\\\\end\\{${beginKind}\\*?\\}`);
        const caption = /\\caption(?:\[[^\]]*\])?\{([^}]+)\}/.exec(line)?.[1]?.trim() || '';
        const label = /\\label\{([^}]+)\}/.exec(line)?.[1]?.trim() || '';
        const graphic = /\\includegraphics(?:\[[^\]]*\])?\{([^}]+)\}/.exec(line)?.[1]?.trim() || '';
        if (endPattern.test(line)) {
          const number = beginKind === 'figure' ? ++figureNo : ++tableNo;
          const prefix = beginKind === 'figure' ? '图' : '表';
          add(beginKind, `${prefix} ${number}：${caption || (beginKind === 'figure' ? '未命名图片' : '未命名表格')}`, at, [label ? `\\label{${label}}` : '', graphic].filter(Boolean).join(' · '));
        } else {
          float = { kind: beginKind, line: at, caption, label, graphic };
        }
        return;
      }
      for (const match of line.matchAll(/\\(label|ref|eqref|autoref|pageref)\{([^}]+)\}/g)) {
        const name = match[2].trim();
        if (match[1] === 'label') add('label', name, at);
        else add('reference', `\\${match[1]}{${name}}`, at);
      }
      for (const match of line.matchAll(/\\(?:cite|citep|citet|parencite|textcite|autocite)\*?(?:\[[^\]]*\])?\{([^}]+)\}/g)) {
        for (const key of match[1].split(',').map(value => value.trim()).filter(Boolean)) {
          const title = bibTitles.get(key) || '';
          add('citation', title ? `${key} — ${title.length > 46 ? `${title.slice(0, 46)}…` : title}` : key, at, title || key);
        }
      }
      const equation = /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?)\}/.exec(line); if (equation) add('equation', equation[1], at);
      if (/%\s*(TODO|FIXME)\b/i.exec(line)) add('todo', line.replace(/^.*?%\s*/, '').slice(0, 120), at);
      const mark = /%\s*(?:bookmark|书签)\s*[:：]?\s*(.+)$/i.exec(line);
      if (mark) add('bookmark', mark[1].trim(), at);
    });
    const labels: Record<string, string> = { section: '章节', label: '标签', reference: '引用', citation: '文献', figure: '图片', table: '表格', equation: '公式', todo: 'TODO', bookmark: '书签' };
    const groups = ['section', 'label', 'reference', 'citation', 'figure', 'table', 'equation', 'todo', 'bookmark'];
    this.elements.outlineList.replaceChildren();
    this.elements.outlineList.hidden = entries.length === 0;
    this.elements.outlineEmpty.hidden = entries.length > 0;
    this.elements.outlineEmpty.textContent = '当前 TeX 文档没有可导航结构';
    this.elements.outlineCount.textContent = String(entries.length);
    for (const kind of groups) {
      const items = entries.filter(entry => entry.kind === kind);
      if (!items.length) continue;
      const group = document.createElement('details'); group.className = 'aux-structure-group'; group.open = kind === 'section';
      const summary = document.createElement('summary'); summary.textContent = `${labels[kind]} (${items.length})`; group.append(summary);
      for (const item of items.slice(0, 400)) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'outline-item aux-structure-item';
        button.textContent = item.text;
        button.title = item.detail || item.text;
        if (kind === 'section') button.style.paddingLeft = `${8 + ((item.level || 1) - 1) * 12}px`;
        button.onclick = () => { const editor = this.auxCodeEditor; if (!editor) return; const view = editor.getView(); const line = Math.min(Math.max(item.line, 1), view.state.doc.lines); view.dispatch({ selection: { anchor: view.state.doc.line(line).from }, scrollIntoView: true }); editor.focus(); void this.texSyncForward?.(); };
        group.append(button);
      }
      this.elements.outlineList.append(group);
    }
  }

  // v0.3.1：Word/表格等文档用 Ctrl+滚轮整体缩放（50%–200%，10% 一步）；界面缩放改用 Ctrl+Shift+滚轮。
  private bindWheelZoom(host: HTMLElement, doc: AuxDocumentView, cleanup: () => void = () => {}, onZoom: (zoom: number) => void = () => {}) {
    const key = doc.path ?? doc.id;
    let zoom = this.auxZooms.get(key) ?? 100;
    const apply = (notify = true) => { host.style.zoom = String(zoom / 100); this.elements.auxState.textContent = `缩放 ${zoom}%`; if (notify) onZoom(zoom); };
    apply(false);
    const handler = (event: WheelEvent) => {
      if (!event.ctrlKey || event.shiftKey) return;
      event.preventDefault(); event.stopPropagation();
      zoom = Math.max(50, Math.min(200, zoom + (event.deltaY > 0 ? -10 : 10)));
      this.auxZooms.set(key, zoom);
      apply();
    };
    host.addEventListener('wheel', handler, { passive: false });
    const previous = this.cleanup;
    this.cleanup = () => { previous?.(); cleanup(); host.removeEventListener('wheel', handler); host.style.removeProperty('zoom'); };
  }

  private showCode(doc: AuxDocumentView) {
    this.elements.codePane.hidden = false;
    this.elements.renderPane.hidden = true;
    this.elements.render.hidden = true;
    this.elements.renderTitle.textContent = '代码';
    this.elements.codeTitle.textContent = doc.title;
    const language = codeLanguageFor(doc.path ?? doc.title);
    this.elements.codeLanguage.textContent = language?.label ?? '纯文本';
    this.elements.outlineList.replaceChildren();
    this.elements.outlineEmpty.hidden = false;
    this.elements.outlineEmpty.textContent = '代码文件不提供大纲';
    let entry = this.codeEditors.get(doc.id);
    if (!entry) {
      const wrapper = document.createElement('div');
      wrapper.dataset.auxEditor = 'true';
      wrapper.style.cssText = 'flex:1;min-width:0;min-height:0;display:flex;';
      this.elements.codeHost.append(wrapper);
      const editor = new CodeEditor(wrapper, {
        languageId: language?.id ?? null,
        text: doc.source,
        appearance: this.options.appearance,
        onChange: text => this.options.onCodeChange(doc.id, text),
      });
      entry = { wrapper, editor };
      this.codeEditors.set(doc.id, entry);
      const saved = this.pendingViewState; if (saved?.scroll) requestAnimationFrame(() => { editor.getView().scrollDOM.scrollTop = saved.scroll!; });
      void editor.ready().then(() => { if (this.active?.id === doc.id) editor.focus(); }).catch(this.options.fail);
    } else if (entry.editor.getText() !== doc.source) {
      entry.editor.setText(doc.source, { silent: true });
    }
    entry.wrapper.hidden = false;
    entry.editor.refreshAppearance();
    // 每次显示都重建保存按钮：切到其它文档时 hideAllPanels 会清空并隐藏共享工具栏，
    // 代码编辑器实例仍缓存复用，因此不能只在首次创建时绑定这个按钮。
    this.setAuxToolbar([{ icon: 'saveAll', tooltip: t('保存'), run: () => { void this.options.saveNow?.(doc.id); } }]);
  }

  private isActiveDoc(doc: AuxDocumentView) {
    return this.active?.id === doc.id && this.active?.kind === doc.kind && this.activeKey === `${doc.id}:${doc.kind}`;
  }

  // v0.3.4：源文件变更后重新请求后端转换。内容未变时后端直接返回同一个缓存路径（不重新渲染、不重载查看器）；
  // 内容变化时后端只重渲染该文件并返回新 PDF 路径，这里保持当前页与缩放原位重新打开。
  private scheduleOfficeRefresh(delay = 350) {
    if (this.officeRefreshTimer) clearTimeout(this.officeRefreshTimer);
    this.officeRefreshTimer = setTimeout(() => {
      this.officeRefreshTimer = undefined;
      void this.refreshOfficePreview();
    }, delay);
  }

  private async refreshOfficePreview() {
    const doc = this.active;
    if (!doc?.path) return;
    const office = doc.kind === 'ppt' || (doc.kind === 'docx' && this.docxPdfMode);
    if (!office || !this.officePdfPath || !this.viewer) return;
    if (this.officeRefreshing) { this.officeRefreshAgain = true; return; }
    this.officeRefreshing = true;
    const key = this.activeKey;
    const viewer = this.viewer;
    const previousPath = this.officePdfPath;
    const path = doc.path;
    try {
      const pdfPath = doc.kind === 'ppt' ? await convertPptToPdf(path) : await convertWordToPdf(path);
      if (this.activeKey !== key || this.viewer !== viewer || this.officePdfPath !== previousPath) return;
      if (pdfPath === previousPath) return; // 源文件内容未变：缓存命中，无需任何刷新
      const page = viewer.getPage();
      const zoom = viewer.getZoom();
      const length = await this.options.fileLength(pdfPath);
      if (this.activeKey !== key || this.viewer !== viewer || this.officePdfPath !== previousPath) return;
      await viewer.open({ length, readRange: (start, end) => this.options.readRange(pdfPath, start, end) }, { page, zoom });
      if (this.activeKey !== key || this.viewer !== viewer || this.officePdfPath !== previousPath) return;
      this.officePdfPath = pdfPath;
      viewer.setLabels(this.options.labels());
      viewer.mountThumbnails(this.elements.thumbnails);
      this.syncAuxToolbar?.();
      this.elements.previewState.textContent = viewer.getPages() ? `${viewer.getPage()} / ${viewer.getPages()}` : '';
      this.options.message('检测到源文件已修改，已刷新预览');
    } catch (reason) {
      if (this.activeKey === key) this.options.message(`源文件已修改，但刷新预览失败：${reason instanceof Error ? reason.message : String(reason)}`);
    } finally {
      this.officeRefreshing = false;
      if (this.officeRefreshAgain) { this.officeRefreshAgain = false; this.scheduleOfficeRefresh(150); }
    }
  }

  private officeThumbnailsVisible(): boolean {
    return localStorage.getItem('mdre.pdf.thumbnails') !== '0';
  }

  private async showDocx(doc: AuxDocumentView) {
    this.elements.render.hidden = true;
    this.elements.docxView.hidden = true;
    this.elements.pdfView.hidden = false;
    this.elements.renderTitle.textContent = 'Word 文档';
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
    this.elements.thumbnails.hidden = !this.officeThumbnailsVisible();
    this.closeViewer();
    this.elements.pdfView.replaceChildren();
    const host = document.createElement('div');
    host.className = 'pdf-view-host';
    const loading = document.createElement('p');
    loading.className = 'dialog-hint';
    loading.textContent = '正在转换 Word 文档以保留原版式…';
    host.append(loading);
    this.elements.pdfView.append(host);
    let pdfPath: string;
    try {
      // 优先 Microsoft Word COM → WPS 文字 → LibreOffice；后端按内容指纹复用本次运行的缓存。
      pdfPath = await convertWordToPdf(doc.path!);
    } catch (reason) {
      if (!this.isActiveDoc(doc)) return;
      this.showDocxFallback(doc, host, reason);
      return;
    }
    if (!this.isActiveDoc(doc)) return;
    loading.remove();
    try {
      await this.openPdfViewer(doc, host, pdfPath, 'word');
    } catch (reason) {
      if (!this.isActiveDoc(doc)) return;
      this.showDocxFallback(doc, host, reason);
    }
  }

  // 原版式转换失败：明确展示错误与各引擎原因，同时提供“不保留原版式”的 mammoth 简化预览入口。
  // 不用简化预览冒充保真结果；只有用户明确点击后才加载 mammoth。
  private showDocxFallback(doc: AuxDocumentView, host: HTMLElement, reason: unknown) {
    if (!this.isActiveDoc(doc)) return;
    this.closeViewer();
    this.setAuxToolbar([]);
    this.elements.thumbnails.hidden = true;
    this.elements.thumbnails.replaceChildren();
    this.elements.docxView.hidden = true;
    this.elements.pdfView.hidden = false;
    this.elements.pdfView.replaceChildren(host);
    this.elements.renderTitle.textContent = 'Word 文档';
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
    this.elements.previewState.textContent = '原版式预览不可用';
    const message = reason instanceof Error ? reason.message : String(reason);
    const panel = document.createElement('div');
    panel.className = 'docx-fallback-panel';
    panel.style.cssText = 'max-width:760px;margin:40px auto;padding:18px 22px;border:1px solid var(--border);border-radius:8px;background:var(--surface);line-height:1.65;';
    const title = document.createElement('h3');
    title.textContent = '无法以原版式打开 Word 文档';
    title.style.marginTop = '0';
    const detail = document.createElement('p');
    detail.className = 'dialog-hint';
    detail.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;';
    detail.textContent = message;
    const hint = document.createElement('p');
    hint.className = 'dialog-hint';
    hint.textContent = '原版式预览依赖本机 Microsoft Word（COM）、WPS 文字或 LibreOffice。下面的简化文本预览仅提取文字与基本结构，不保留字体、分页、图片位置等版式，不能视为保真结果。';
    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;margin-top:14px;';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = '重试原版式转换';
    retry.onclick = () => { if (this.isActiveDoc(doc)) void this.showDocx(doc); };
    const simplify = document.createElement('button');
    simplify.type = 'button';
    simplify.textContent = '简化文本预览（不保留原版式）';
    simplify.className = 'primary-button';
    simplify.onclick = () => { if (this.isActiveDoc(doc)) void this.showDocxSimplified(doc, message); };
    actions.append(retry, simplify);
    panel.append(title, detail, hint, actions);
    host.replaceChildren(panel);
    this.options.fail(reason);
  }

  // v0.3.4：mammoth 简化预览作为显式降级；保留旧阅读工具的缩放/双页/抓手/右键复制，并同步下拉预设状态。
  private async showDocxSimplified(doc: AuxDocumentView, reason: string) {
    if (!this.isActiveDoc(doc)) return;
    this.closeViewer();
    this.elements.thumbnails.hidden = true;
    this.elements.thumbnails.replaceChildren();
    this.elements.pdfView.hidden = true;
    this.elements.pdfView.replaceChildren();
    this.elements.docxView.hidden = false;
    this.elements.renderTitle.textContent = 'Word 文档 · 简化预览';
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
    this.elements.previewState.textContent = '简化预览（不保留原版式）';
    const host = this.elements.docxView;
    host.replaceChildren();
    host.classList.add('formats-docx');
    host.scrollTop = 0;
    const banner = document.createElement('div');
    banner.className = 'docx-simplified-banner';
    banner.setAttribute('role', 'note');
    banner.style.cssText = 'margin:12px 24px 0;padding:10px 14px;border:1px solid var(--border);border-radius:6px;background:var(--soft);font-size:12px;line-height:1.6;';
    banner.append('简化预览（不保留原版式）：未能使用本机 Word/WPS/LibreOffice 转换，以下仅提取文字与基本结构，字体、分页、图片位置等可能与原文件不同。');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = '重试原版式转换';
    retry.style.cssText = 'margin-left:10px;padding:2px 8px;';
    retry.onclick = () => { if (this.isActiveDoc(doc)) void this.showDocx(doc); };
    banner.append(retry);
    if (reason) banner.title = reason;
    const body = document.createElement('div');
    body.className = 'docx-simplified-body';
    host.append(banner, body);
    let cached = this.docxCache.get(doc.id);
    if (!cached) {
      body.textContent = '正在载入 Word 文档（简化预览）…';
      try {
        const buffer = await this.options.readArrayBuffer(doc.path!);
        const rendered = await renderDocx(buffer, { labels: this.options.labels() });
        cached = { html: rendered.html, headings: rendered.headings };
        this.docxCache.set(doc.id, cached);
        if (!this.isActiveDoc(doc)) return;
        if (rendered.warnings.length) this.options.message(rendered.warnings[0]);
      } catch (error) {
        if (this.isActiveDoc(doc)) body.textContent = error instanceof Error ? error.message : String(error);
        return;
      }
    }
    this.renderDocxPages(cached.html, body);
    const saved = this.pendingViewState;
    const zoomKey = doc.path ?? doc.id;
    let docxSpread = false;
    let docxHand = false;
    let currentZoom = Math.max(50, Math.min(200, typeof saved?.zoom === 'number' && Number.isFinite(saved.zoom) ? saved.zoom : (this.auxZooms.get(zoomKey) ?? 100)));
    let presetIntent = 'custom';
    const pages = host.querySelector<HTMLElement>('.docx-pages');
    const preset = document.createElement('select');
    preset.className = 'aux-docx-preset';
    preset.setAttribute('aria-label', t('页面缩放'));
    const addOption = (value: string, label: string, hidden = false) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      if (hidden) { option.hidden = true; option.disabled = true; }
      preset.append(option);
    };
    addOption('custom', '自定义', true);
    for (const [value, label] of [['fit-width', '适合宽度'], ['fit-page', '适合页面'], ['actual', '100%'], ['75', '75%'], ['100', '100%'], ['125', '125%'], ['150', '150%'], ['200', '200%']]) addOption(value, label);
    const applyDocxZoom = (value: number) => {
      const next = Math.max(50, Math.min(200, Number.isFinite(value) ? value : 100));
      currentZoom = next;
      this.auxZooms.set(zoomKey, next);
      host.style.zoom = String(next / 100);
      this.elements.auxState.textContent = `缩放 ${Math.round(next)}%`;
    };
    let applyingPreset = false;
    const applyDocxPreset = (value: string) => {
      if (applyingPreset) return;
      applyingPreset = true;
      try {
        if (value === 'fit-width' || value === 'fit-page') {
          // 用未缩放的父容器测量可用空间：host 自身被 CSS zoom 缩放后 clientWidth 会随缩放变化，
          // 直接用它计算会让“适合宽度”每点一次就漂移。
          const container = host.parentElement ?? host;
          const availableW = Math.max(240, container.clientWidth - 48);
          const availableH = Math.max(240, container.clientHeight - 48);
          const scale = value === 'fit-page' ? Math.min(availableW / 794, availableH / 1123) : availableW / 794;
          presetIntent = value;
          applyDocxZoom(Math.max(50, Math.min(200, scale * 100)));
        } else if (value === 'custom') {
          presetIntent = 'custom';
        } else {
          const target = value === 'actual' ? 100 : Number(value);
          if (Number.isFinite(target)) { presetIntent = value; applyDocxZoom(target); }
        }
        preset.value = presetIntent;
      } finally { applyingPreset = false; }
    };
    preset.onchange = () => applyDocxPreset(preset.value);
    const stepDocxZoom = (delta: number) => {
      presetIntent = 'custom';
      applyDocxZoom(currentZoom + delta);
      preset.value = presetIntent;
    };
    // 初始缩放：有保存的缩放用保存值，否则只计算一次适合宽度（不再用 200/800ms 延时定时器覆盖用户随后的点击）。
    if (typeof saved?.zoom === 'number' && Number.isFinite(saved.zoom)) {
      applyDocxZoom(currentZoom);
      presetIntent = 'custom';
    } else {
      applyDocxPreset('fit-width');
    }
    preset.value = presetIntent;
    // Ctrl+滚轮也会更新 currentZoom 并把下拉预设切成“自定义”，避免之后点 +/- 使用过期缩放值。
    this.bindWheelZoom(host, doc, () => {}, zoom => { currentZoom = zoom; presetIntent = 'custom'; preset.value = 'custom'; });
    this.setAuxToolbar([
      { icon: 'columns', tooltip: t('适合宽度'), run: () => applyDocxPreset('fit-width') },
      { icon: 'minimize', tooltip: t('缩小'), run: () => stepDocxZoom(-10) },
      { icon: 'maximize', tooltip: t('放大'), run: () => stepDocxZoom(10) },
      { icon: 'restore', tooltip: t('恢复 100%'), run: () => stepDocxZoom(-(currentZoom - 100)) },
    ]);
    const spreadButton = this.toolIcon('columns', t('双页视图'), () => { docxSpread = !docxSpread; pages?.classList.toggle('docx-spread', docxSpread); spreadButton.classList.toggle('aux-active', docxSpread); });
    const handButton = this.toolIcon('hand', t('抓手工具'), () => { docxHand = !docxHand; host.classList.toggle('docx-hand', docxHand); handButton.classList.toggle('aux-active', docxHand); if (docxHand) getSelection()?.removeAllRanges(); });
    this.elements.docToolbar.append(preset, spreadButton, handButton);
    let panning = false;
    let panStart = { x: 0, y: 0, top: 0, left: 0 };
    host.onpointerdown = event => {
      if (!docxHand || event.button !== 0) return;
      event.preventDefault();
      panning = true;
      panStart = { x: event.clientX, y: event.clientY, top: host.scrollTop, left: host.scrollLeft };
      host.setPointerCapture?.(event.pointerId);
    };
    host.onpointermove = event => {
      if (!panning) return;
      event.preventDefault();
      host.scrollTop = panStart.top - (event.clientY - panStart.y);
      host.scrollLeft = panStart.left - (event.clientX - panStart.x);
    };
    host.onpointerup = () => { panning = false; };
    host.oncontextmenu = event => {
      const selection = getSelection()?.toString().trim() ?? '';
      const menu = [
        { id: 'docx-copy', label: t('复制所选文本'), icon: 'paste' as Icon, disabled: !selection, run: () => { void navigator.clipboard.writeText(selection).catch(() => {}); } },
        { id: 'docx-select-all', label: t('全选文档文本'), icon: 'selectAll' as Icon, run: () => { const range = document.createRange(); range.selectNodeContents(host); const current = getSelection(); current?.removeAllRanges(); current?.addRange(range); } },
        { id: 'docx-fit', label: t('适合宽度'), icon: 'columns' as Icon, run: () => applyDocxPreset('fit-width') },
      ];
      if (menu.some(item => !item.disabled)) { event.preventDefault(); this.auxMenu.open(menu, event.clientX, event.clientY); }
    };
    if (typeof saved?.scroll === 'number') requestAnimationFrame(() => { if (this.isActiveDoc(doc) && !host.hidden) host.scrollTop = saved.scroll!; });
    host.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6').forEach(heading => {
      heading.style.cursor = 'pointer';
      heading.addEventListener('click', () => document.getElementById(heading.id)?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
    });
  }

  private renderOutline(headings: DocxHeading[]) {
    this.elements.outlineList.replaceChildren();
    this.elements.outlineCount.textContent = headings.length ? String(headings.length) : '';
    this.elements.outlineEmpty.hidden = !!headings.length;
    if (!headings.length) { this.elements.outlineEmpty.textContent = '当前文档没有标题'; return; }
    for (const heading of headings) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'outline-item';
      button.textContent = heading.text;
      button.style.paddingLeft = `${8 + (heading.level - 1) * 12}px`;
      button.onclick = () => document.getElementById(heading.id)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      this.elements.outlineList.append(button);
    }
  }

  private showPdf(doc: AuxDocumentView) {
    this.elements.render.hidden = true;
    this.elements.docxView.hidden = true;
    this.elements.pdfView.hidden = false;
    this.elements.renderTitle.textContent = 'PDF';
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
    this.elements.thumbnails.hidden = !this.officeThumbnailsVisible();
    this.closeViewer();
    this.elements.pdfView.replaceChildren();
    const host = document.createElement('div');
    host.className = 'pdf-view-host';
    this.elements.pdfView.append(host);
    void this.openPdfViewer(doc, host, doc.path!, 'pdf').catch(reason => this.showOfficeOpenError(doc, host, reason));
  }

  private async showPpt(doc: AuxDocumentView) {
    this.elements.render.hidden = true;
    this.elements.docxView.hidden = true;
    this.elements.pdfView.hidden = false;
    this.elements.renderTitle.textContent = 'PowerPoint';
    this.elements.outlineList.hidden = true;
    this.elements.outlineEmpty.hidden = true;
    this.elements.outlineCount.textContent = '';
    this.elements.thumbnails.hidden = !this.officeThumbnailsVisible();
    this.closeViewer();
    this.elements.pdfView.replaceChildren();
    const host = document.createElement('div');
    host.className = 'pdf-view-host';
    const loading = document.createElement('p');
    loading.className = 'dialog-hint';
    loading.textContent = '正在准备 PDF 预览…';
    host.append(loading);
    this.elements.pdfView.append(host);
    let pdfPath: string;
    try {
      // 会话级缓存：已渲染过的文件切换/关闭后再次打开立即返回同一 PDF；外部修改时后端只重渲染该文件。
      pdfPath = await convertPptToPdf(doc.path!);
    } catch (reason) {
      if (!this.isActiveDoc(doc)) return;
      this.showOfficeOpenError(doc, host, reason);
      return;
    }
    if (!this.isActiveDoc(doc)) return;
    loading.remove();
    try {
      await this.openPdfViewer(doc, host, pdfPath, 'ppt');
    } catch (reason) {
      if (!this.isActiveDoc(doc)) return;
      this.showOfficeOpenError(doc, host, reason);
    }
  }

  private showOfficeOpenError(doc: AuxDocumentView, host: HTMLElement, reason: unknown) {
    if (!this.isActiveDoc(doc)) return;
    this.closeViewer();
    this.setAuxToolbar([]);
    this.elements.docxView.hidden = true;
    this.elements.pdfView.hidden = false;
    this.elements.pdfView.replaceChildren(host);
    this.elements.previewState.textContent = '预览不可用';
    const message = reason instanceof Error ? reason.message : String(reason);
    host.replaceChildren(Object.assign(document.createElement('p'), { className: 'dialog-hint', textContent: message }));
    this.options.fail(reason);
  }

  // PDF（普通 PDF / PPT 转换 / Word 转换）共用的查看器打开逻辑：
  // - 只创建 pdf.js 查看器，绝不删除后端缓存；
  // - 初始缩放只设置一次：有保存的缩放用保存值，否则适合宽度；
  // - onPageChange / onZoomChange 统一驱动 auxview 工具栏，按钮对每个新打开的查看器都重新绑定。
  private async openPdfViewer(doc: AuxDocumentView, host: HTMLElement, pdfPath: string, mode: 'pdf' | 'ppt' | 'word') {
    this.closeViewer();
    this.elements.pdfView.hidden = false;
    this.elements.docxView.hidden = true;
    this.elements.pdfView.replaceChildren(host);
    this.docxPdfMode = mode === 'word';
    let viewer: PdfViewer;
    viewer = new PdfViewer(host, pdfAssetUrls(), {
      onPageChange: (page, pages) => {
        if (this.viewer !== viewer) return;
        this.elements.previewState.textContent = pages ? `${page} / ${pages}` : '';
        this.syncAuxToolbar?.();
      },
      onZoomChange: () => { if (this.viewer === viewer) this.syncAuxToolbar?.(); },
      onError: error => {
        if (this.viewer !== viewer) return;
        const code = (error as { code?: PdfErrorCode }).code;
        const readable = code === 'password' ? '此 PDF 受密码保护，暂不支持打开。' : error.message || '无法打开此 PDF。';
        host.replaceChildren(Object.assign(document.createElement('p'), { className: 'dialog-hint', textContent: readable }));
        this.options.fail(error);
      },
    });
    this.viewer = viewer;
    this.officePdfPath = pdfPath;
    this.buildPdfToolbar(viewer);
    try {
      const length = await this.options.fileLength(pdfPath);
      if (this.viewer !== viewer) return;
      const state = this.pendingViewState;
      await viewer.open({ length, readRange: (start, end) => this.options.readRange(pdfPath, start, end) }, { page: state?.page, zoom: state?.zoom });
      if (this.viewer !== viewer) return;
      // 文档级错误（如损坏/密码）已通过 onError 显示，不再继续挂载缩略图或修改缩放。
      if (!viewer.getPages()) return;
      viewer.setLabels(this.options.labels());
      viewer.mountThumbnails(this.elements.thumbnails);
      if (typeof state?.zoom === 'number' && Number.isFinite(state.zoom)) this.setPdfPreset?.('custom');
      else this.setPdfPreset?.('fit-width');
      this.syncAuxToolbar?.();
      this.elements.previewState.textContent = `${viewer.getPage()} / ${viewer.getPages()}`;
    } catch (error) {
      if (this.viewer === viewer) this.closeViewer();
      throw error;
    }
  }

  // v0.3.4：PDF 工具条统一构建（PDF / PPT / Word 共用）。修复两个根因：
  // 1) 手动缩放/滚轮缩放后下拉框仍停在“适合宽度”，再次选择同一项不触发 change → 现在实时同步为“自定义”；
  // 2) 工具条按钮在打开不同文件时被异步刷新覆盖/绑定到旧查看器 → 每次打开新查看器都重新构建并绑定，
  //    切换文档时 hideAllPanels 清除旧按钮，旧查看器销毁后其回调也不会再写入共享界面。
  private buildPdfToolbar(viewer: PdfViewer) {
    this.elements.docToolbar.hidden = false;
    this.elements.docToolbar.replaceChildren();
    const bar = document.createElement('div');
    bar.className = 'aux-pdf-controls';
    const nav = (icon: Icon, tooltip: string, run: () => void) => this.toolIcon(icon, tooltip, run);
    const pageText = document.createElement('span');
    pageText.className = 'aux-pdf-page';
    const preset = document.createElement('select');
    preset.className = 'aux-pdf-preset';
    preset.setAttribute('aria-label', t('缩放预设'));
    const addOption = (value: string, label: string, hidden = false) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      if (hidden) { option.hidden = true; option.disabled = true; }
      preset.append(option);
    };
    addOption('custom', '自定义', true);
    for (const [value, label] of [['fit-width', '适合宽度'], ['fit-page', '适合页面'], ['actual', '实际大小'], ['50', '50%'], ['75', '75%'], ['100', '100%'], ['125', '125%'], ['150', '150%'], ['200', '200%']]) addOption(value, label);
    let presetIntent = 'fit-width';
    let presetZoom: number | null = null;
    let applyingPreset = false;
    const applyPreset = () => {
      if (applyingPreset) return;
      applyingPreset = true;
      try {
        const value = preset.value;
        if (value === 'custom') return;
        if (value === 'fit-width') viewer.fitWidth();
        else if (value === 'fit-page') viewer.fitPage();
        else if (value === 'actual') viewer.setZoomPreset('actual');
        else if (Number.isFinite(Number(value))) viewer.setZoomPreset(Number(value));
        // 先让 viewer 的 onZoomChange 回调跑完（可能暂时把 intent 标为 custom），再写回用户选择的预设。
        presetZoom = viewer.getZoom();
        presetIntent = value;
        preset.value = presetIntent;
        sync();
      } finally { applyingPreset = false; }
    };
    preset.onchange = applyPreset;
    const prev = nav('arrowUp', t('上一页'), () => viewer.goToPage(Math.max(1, viewer.getPage() - 1)));
    const next = nav('arrowDown', t('下一页'), () => viewer.goToPage(Math.min(viewer.getPages(), viewer.getPage() + 1)));
    const zoomOut = nav('minimize', t('缩小'), () => viewer.zoomOut());
    const zoomIn = nav('maximize', t('放大'), () => viewer.zoomIn());
    const spread = nav('columns', t('双页视图'), () => { viewer.setViewMode(viewer.getViewMode() === 'spread' ? 'single' : 'spread'); sync(); });
    const selectTool = nav('selectAll', t('文字选择'), () => { viewer.setTool('select'); sync(); });
    const handTool = nav('hand', t('抓手工具'), () => { viewer.setTool('hand'); sync(); });
    const thumbs = nav('sidebar', t('显示/隐藏缩略图'), () => {
      const nextVisible = this.elements.thumbnails.hidden;
      this.elements.thumbnails.hidden = !nextVisible;
      localStorage.setItem('mdre.pdf.thumbnails', nextVisible ? '1' : '0');
      sync();
    });
    bar.append(prev, pageText, next, zoomOut, zoomIn, preset, spread, selectTool, handTool, thumbs);
    this.elements.docToolbar.append(bar);
    const sync = () => {
      if (this.viewer !== viewer) return;
      pageText.textContent = viewer.getPages() ? `${viewer.getPage()} / ${viewer.getPages()}` : '';
      if (presetIntent !== 'custom' && presetZoom !== null && Math.abs(viewer.getZoom() - presetZoom) > 1e-4) presetIntent = 'custom';
      preset.value = presetIntent;
      spread.classList.toggle('aux-active', viewer.getViewMode() === 'spread');
      selectTool.classList.toggle('aux-active', viewer.getTool() === 'select');
      handTool.classList.toggle('aux-active', viewer.getTool() === 'hand');
      thumbs.classList.toggle('aux-active', !this.elements.thumbnails.hidden);
    };
    this.syncAuxToolbar = sync;
    this.setPdfPreset = (value: string) => {
      if (value === 'custom') {
        presetIntent = 'custom';
        presetZoom = viewer.getZoom();
        preset.value = 'custom';
        sync();
        return;
      }
      preset.value = value;
      applyPreset();
    };
    sync();
  }

  private renderDocxPages(html: string, target?: HTMLElement) {
    const host = target ?? this.elements.docxView;
    host.replaceChildren();
    const pages = document.createElement('div'); pages.className = 'docx-pages';
    const flow = document.createElement('div'); flow.className = 'docx-flow'; flow.innerHTML = html;
    pages.append(flow); host.append(pages);
    const contentHeight = 1123 - 96;
    const newPage = () => {
      const page = document.createElement('article'); page.className = 'docx-page';
      const inner = document.createElement('div'); inner.className = 'docx-page-inner';
      page.append(inner); pages.append(page); return inner;
    };
    let page = newPage();
    for (const child of [...flow.children]) {
      page.append(child);
      if (page.scrollHeight > contentHeight && page.children.length > 1) {
        page.removeChild(child);
        page = newPage();
        page.append(child);
      }
    }
    flow.remove();
  }

  private async showImage(doc: AuxDocumentView) {
    this.showAuxPane('图片');
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;position:relative;';
    this.elements.auxHost.append(host);
    // 第二轮反馈：图片完整控制组直接放进页面标题行右侧，原右下角浮层与旧顶部五个图标不再保留。
    this.elements.docToolbar.replaceChildren();
    const viewer = new ImageViewer(host, IMAGE_LABELS, this.elements.docToolbar);
    this.elements.docToolbar.hidden = false;
    this.imageViewer = viewer;
    this.cleanup = () => { viewer.destroy(); this.imageViewer = null; };
    this.elements.auxState.textContent = IMAGE_LABELS.loading;
    try {
      const bytes = await this.options.readArrayBuffer(doc.path!);
      if (this.active?.id !== doc.id) return;
      const size = await viewer.open({ bytes, mime: imageMimeFor(doc.path!), name: doc.title });
      this.elements.auxState.textContent = `${size.width} × ${size.height}`;
      const state = this.pendingViewState;
      if (state?.rotation) viewer.setRotation(state.rotation as 0 | 90 | 180 | 270);
      if (state?.fit === 'fit') viewer.fit();
      else if (state?.fit === 'actual') viewer.actualSize();
      else if (state?.zoom) viewer.setZoom(state.zoom);
    } catch (reason) {
      if (this.active?.id !== doc.id) return;
      // 正常切换/关闭图片时销毁旧查看器会取消挂起的 open，不应作为错误占据界面。
      if (isImageViewerCancellation(reason)) return;
      this.elements.auxState.textContent = '';
      this.options.fail(reason);
    }
  }

  private async showSheet(doc: AuxDocumentView) {
    this.showAuxPane('XLSX 表格');
    this.elements.auxState.textContent = TABLE_LABELS.loading;
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';
    this.elements.auxHost.append(host);
    let opened = false;
    const updateState = (dirty: boolean) => {
      if (!opened || this.active?.id !== doc.id) return;
      this.elements.auxState.textContent = dirty ? TABLE_LABELS.modified : '';
    };
    const viewer = new WorkbookViewer(host, TABLE_LABELS, {
      fail: reason => this.options.fail(reason),
    });
    // XLSX is a read-only rich viewer; no edit/save/copy controls are exposed.
    this.setAuxToolbar([]);
    this.sheetSaveHandlers.set(doc.id, () => viewer.saveCopy());
    this.cleanup = () => { viewer.destroy(); this.dirtySheets.delete(doc.id); this.sheetSaveHandlers.delete(doc.id); };
    this.bindWheelZoom(host, doc, () => viewer.destroy());
    try {
      const bytes = await this.options.readArrayBuffer(doc.path!);
      if (this.active?.id !== doc.id) return;
      const result = await viewer.open(bytes, doc.title);
      if (this.active?.id !== doc.id) return;
      opened = true;
      // 标题行只显示文件类型/未保存状态；统计留在查看器自己的底栏，不再重复长操作说明。
      this.elements.auxState.textContent = '';
    } catch (reason) {
      if (this.active?.id !== doc.id) return;
      this.elements.auxState.textContent = '';
      host.replaceChildren(Object.assign(document.createElement('p'), { className: 'aux-error', textContent: reason instanceof Error ? reason.message : TABLE_LABELS.error }));
      this.options.fail(reason);
    }
  }

  private showCsv(doc: AuxDocumentView) {
    this.showAuxPane('CSV 表格');
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;';
    this.elements.auxHost.append(host);
    const tableActions = document.createElement('div');
    tableActions.className = 'mdre-csv-title-actions';
    const editor = new CsvEditor(host, {
      text: doc.source,
      delimiter: delimiterFor(doc.path ?? doc.title),
      labels: TABLE_LABELS,
      toolbarHost: tableActions,
      onChange: text => this.options.onCodeChange(doc.id, text),
    });
    const saved = this.pendingViewState;
    if (saved?.zoom) this.auxZooms.set(doc.path ?? doc.id, saved.zoom);
    this.setAuxToolbar([{ icon: 'saveAll', tooltip: t('保存'), run: () => { void this.options.saveNow?.(doc.id); } }]);
    this.elements.docToolbar.prepend(tableActions);
    this.cleanup = () => editor.destroy();
    this.bindWheelZoom(host, doc, () => editor.destroy());
    if (saved?.scroll) requestAnimationFrame(() => { host.scrollTop = saved.scroll!; });
  }

  private showHtml(doc: AuxDocumentView) {
    this.showAuxPane('HTML');
    const split = document.createElement('div'); split.className = 'aux-split';
    const left = document.createElement('div'); left.className = 'aux-main';
    const editorHost = document.createElement('div'); editorHost.className = 'aux-editor-host';
    // 第二轮反馈：源码区上方不再单独放一条“刷新预览”工具栏；统一使用页面标题行的刷新/保存图标。
    left.append(editorHost);
    const right = document.createElement('div'); right.className = 'aux-side';
    const frame = document.createElement('iframe');
    frame.className = 'aux-html-frame'; frame.setAttribute('sandbox', 'allow-scripts'); frame.title = 'HTML 预览';
    right.append(frame);
    frame.addEventListener('contextmenu', event => { if (this.active) this.openAuxContext(this.active, event); });
    const divider = document.createElement('div'); divider.className = 'aux-split-divider'; divider.setAttribute('role', 'separator'); divider.setAttribute('aria-orientation', 'vertical');
    split.append(left, divider, right); this.elements.auxHost.append(split);
    let htmlRatio = this.pendingViewState?.split ?? this.options.htmlSplitDefault?.() ?? 50;
    this.htmlSplitRatio = htmlRatio;
    const paintHtmlRatio = () => { left.style.flex = `0 0 calc(${htmlRatio}% - 3px)`; right.style.flex = `0 0 calc(${100 - htmlRatio}% - 3px)`; divider.setAttribute('aria-valuenow', String(Math.round(htmlRatio))); };
    paintHtmlRatio();
    divider.addEventListener('pointerdown', (event: PointerEvent) => {
      event.preventDefault(); divider.setPointerCapture(event.pointerId);
      const move = (moveEvent: PointerEvent) => { const rect = split.getBoundingClientRect(); htmlRatio = Math.max(20, Math.min(80, Math.round(((moveEvent.clientX - rect.left) / rect.width) * 100))); this.htmlSplitRatio = htmlRatio; paintHtmlRatio(); };
      const stop = () => { divider.removeEventListener('pointermove', move); divider.removeEventListener('pointerup', stop); divider.removeEventListener('pointercancel', stop); if (this.active?.path) this.options.saveViewState?.(this.active.path, { kind: 'html', split: htmlRatio, scroll: editor.getView().scrollDOM.scrollTop }); };
      divider.addEventListener('pointermove', move); divider.addEventListener('pointerup', stop); divider.addEventListener('pointercancel', stop);
    });
    const editor = new CodeEditor(editorHost, {
      languageId: codeLanguageFor(doc.path ?? 'index.html')?.id ?? 'html',
      text: doc.source,
      appearance: this.options.appearance,
      onChange: text => { this.options.onCodeChange(doc.id, text); queuePreview(); },
    });
    this.auxCodeEditor = editor;
    if (this.pendingViewState?.scroll) setTimeout(() => { editor.getView().scrollDOM.scrollTop = this.pendingViewState!.scroll!; }, 180);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const normalizePath = (value: string) => { const parts = value.replace(/\\/g, '/').split('/'); const out: string[] = []; for (const part of parts) { if (!part || part === '.') continue; if (part === '..') out.pop(); else out.push(part); } return out.join('/'); };
    const baseDir = normalizePath(doc.path ?? '').split('/').slice(0, -1).join('/');
    const resolveLocal = (value: string) => { if (/^(?:https?:|data:|blob:|#|file:)/i.test(value)) return null; return normalizePath(value.startsWith('/') ? value : `${baseDir}/${value}`); };
    const inlineResource = async (raw: string) => {
      let html = raw;
      for (const match of [...html.matchAll(/<link\b[^>]*rel=["']?stylesheet["']?[^>]*>/gi)]) {
        const href = /href=["']([^"']+)["']/i.exec(match[0])?.[1];
        const path = href ? resolveLocal(href) : null;
        if (!path || !this.options.readTextFile) continue;
        try { const css = await this.options.readTextFile(path); html = html.replace(match[0], `<style data-inline>\n${css}\n</style>`); } catch { /* 保留原标签 */ }
      }
      const scriptSources: string[] = [];
      for (const match of [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi)]) {
        const path = resolveLocal(match[1]);
        html = html.replace(match[0], '');
        if (!path || !this.options.readTextFile) continue;
        try { scriptSources.push(await this.options.readTextFile(path)); } catch { /* 忽略无法读取的脚本 */ }
      }
      if (scriptSources.length) {
        const bundle = scriptSources.join('\n;\n').replace(/<\/script/gi, '<\\/script');
        html = html.replace(/<\/body>/i, `<script type="module">\n${bundle}\n</script>\n</body>`);
      }
      if (this.options.readArrayBuffer) {
        for (const match of [...html.matchAll(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi)]) {
          const path = resolveLocal(match[1]);
          if (!path) continue;
          try {
            const buffer = await this.options.readArrayBuffer(path);
            const bytes = new Uint8Array(buffer); let binary = ''; for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
            const ext = path.split('.').pop()?.toLowerCase() ?? 'png';
            const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : ext === 'svg' ? 'image/svg+xml' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : ext === 'bmp' ? 'image/bmp' : 'image/png';
            html = html.replace(match[0], match[0].replace(match[1], `data:${mime};base64,${btoa(binary)}`));
          } catch { /* 保留原 src */ }
        }
      }
      return html;
    };
    let previewToken = 0;
    let lastPreviewHtml = '';
    const preview = async (force = false) => {
      const token = ++previewToken;
      this.elements.auxState.textContent = t('正在渲染 HTML…');
      try {
        if (doc.path) {
          const assetUrl = convertFileSrc(doc.path);
          const base = assetUrl.includes('%5C') ? assetUrl.slice(0, assetUrl.lastIndexOf('%5C') + 3) : assetUrl.slice(0, assetUrl.lastIndexOf('/') + 1);
          const withBase = doc.source.replace(/<head(\s[^>]*)?>/i, head => `${head}<base href="${base}">`);
          let html = withBase.replace(/\b(src|href)=["'](?!https?:|data:|#|mailto:)([^"']+)["']/gi, (m, attr, value) => `${attr}="${base}${value.replace(/^[\\/]+/, '').replace(/[\\/]+/g, '%5C')}"`);
          html = html.replace(/<\/body>/i, `<script>(function(){const base=${JSON.stringify(base)};function fixImages(){document.querySelectorAll('img[src]').forEach(img=>{if(img.dataset.fixedSrc)return;const raw=img.getAttribute('src');if(!raw||/^(https?:|data:|blob:)/.test(raw))return;img.dataset.fixedSrc='1';img.src=base+raw.replace(/^[\\/]+/,'').replace(/[\\/]+/g,'%5C');});}function activate(){if(!location.hash){const page=document.querySelector('.page[data-page]');if(page)location.hash='#'+page.getAttribute('data-page');}}document.addEventListener('DOMContentLoaded',()=>{fixImages();new MutationObserver(fixImages).observe(document.body,{subtree:true,childList:true,attributes:true,attributeFilter:['src']});});window.addEventListener('load',()=>{fixImages();activate();});setTimeout(fixImages,300);setTimeout(fixImages,900);})();</script></body>`);
          if (token !== previewToken || this.active?.id !== doc.id) return;
          // 仅内容变化或用户显式刷新时重建预览文档；切回已打开 HTML 时不重复加载同一份 srcdoc。
          if (force || html !== lastPreviewHtml) { lastPreviewHtml = html; frame.srcdoc = html; }
        } else {
          const html = await inlineResource(doc.source);
          if (token !== previewToken || this.active?.id !== doc.id) return;
          if (force || html !== lastPreviewHtml) { lastPreviewHtml = html; frame.srcdoc = html; }
        }
        this.elements.auxState.textContent = '';
      } catch (reason) { this.elements.auxState.textContent = reason instanceof Error ? reason.message : 'HTML 预览失败'; }
    };
    const queuePreview = () => { if (timer) clearTimeout(timer); timer = setTimeout(() => { void preview(); }, 350); };
    this.htmlPreviewRefresh = () => { void preview(true); };
    this.htmlPreviewSync = () => { void preview(false); };
    this.cleanup = () => { if (timer) clearTimeout(timer); editor.destroy(); this.htmlPreviewRefresh = null; this.htmlPreviewSync = null; };
    this.setAuxToolbar([{ icon: 'refresh', tooltip: t('刷新预览'), run: () => { void preview(true); } }, { icon: 'saveAll', tooltip: t('保存'), run: () => { void this.options.saveNow?.(doc.id); } }]);
    const htmlRefreshButton = this.elements.docToolbar.querySelector<HTMLButtonElement>('button[data-tooltip="刷新预览"]'); if (htmlRefreshButton) htmlRefreshButton.id = 'html-refresh';
    void preview();  }

  private async showMedia(doc: AuxDocumentView) {
    this.showAuxPane('音视频');
    const host = document.createElement('div'); host.className = 'aux-media-host';
    this.elements.auxHost.append(host);
    this.elements.auxState.textContent = '正在载入…';
    let url: string | null = null;
    try {
      const bytes = await this.options.readMedia(doc.path!);
      if (this.active?.id !== doc.id) return;
      const mime = mediaMimeFor(doc.path!);
      url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: mime }));
      const element = document.createElement(mime.startsWith('audio/') ? 'audio' : 'video');
      element.controls = true; element.src = url;
      host.append(element);
      if (this.pendingViewState?.time) element.addEventListener('loadedmetadata', () => { element.currentTime = this.pendingViewState!.time!; }, { once: true });
      this.elements.auxState.textContent = `${Math.round(bytes.length / 1024 / 1024 * 10) / 10} MB`;
      this.cleanup = () => { try { element.pause(); } catch { /* 忽略 */ } if (url) URL.revokeObjectURL(url); };
    } catch (reason) {
      if (this.active?.id !== doc.id) return;
      this.elements.auxState.textContent = '';
      host.replaceChildren(Object.assign(document.createElement('p'), { className: 'aux-error', textContent: reason instanceof Error ? reason.message : '无法读取此音视频文件。' }));
      this.options.fail(reason);
    }
  }

  private showNotebook(doc: AuxDocumentView) {
    this.showAuxPane('Notebook');
    const host = document.createElement('div');
    host.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;overflow:auto;';
    this.elements.auxHost.append(host);
    try {
      const rendered = renderNotebook(doc.source, host, NOTEBOOK_LABELS);
      this.cleanup = () => rendered.destroy();
      this.bindWheelZoom(host, doc, () => rendered.destroy());
      if (this.pendingViewState?.scroll) requestAnimationFrame(() => { host.scrollTop = this.pendingViewState!.scroll!; });
      this.elements.outlineList.hidden = false;
      this.renderOutline(rendered.headings.map(heading => ({ level: heading.level, text: heading.text, id: heading.id })) as DocxHeading[]);
      this.elements.auxState.textContent = rendered.warnings[0] ?? '';
    } catch (reason) {
      host.replaceChildren(Object.assign(document.createElement('p'), { className: 'aux-error', textContent: reason instanceof Error ? reason.message : '无法解析此 Notebook。' }));
      this.options.fail(reason);
    }
  }

  private async showTex(doc: AuxDocumentView) {
    this.showAuxPane('TeX');
    this.setAuxToolbar([]);
    this.elements.auxPane.classList.add('aux-tex-mode');
    const layout = document.createElement('div'); layout.className = 'aux-tex-layout';
    const left = document.createElement('div'); left.className = 'aux-main';
    const toolbar = document.createElement('div'); toolbar.className = 'aux-toolbar aux-tex-toolbar';
    const leftGroup = document.createElement('div'); leftGroup.className = 'aux-toolbar-group';
    const rightGroup = document.createElement('div'); rightGroup.className = 'aux-toolbar-group';
    // 第三轮反馈2：同一标题行中，左侧为源码编辑工具，右侧为 PDF 查看工具；中间的明显竖线用于分辨所属页面。
    const pdfDivider = document.createElement('span'); pdfDivider.className = 'aux-tex-section-divider'; pdfDivider.setAttribute('aria-hidden', 'true');
    const pdfGroup = document.createElement('div'); pdfGroup.className = 'aux-toolbar-group aux-tex-pdf-group';
    const compileButton = this.toolIcon('play', t('开始编译'), () => { void this.compileTex(); });
    compileButton.id = 'tex-compile'; compileButton.classList.add('aux-primary-icon');
    const pendingLabel = document.createElement('span'); pendingLabel.className = 'aux-tex-pending'; pendingLabel.hidden = true; pendingLabel.textContent = t('待编译'); pendingLabel.setAttribute('aria-live', 'polite');
    const engine = document.createElement('select'); engine.className = 'aux-tex-engine'; engine.setAttribute('aria-label', t('TeX 编译引擎'));
    for (const [value, label] of [['auto', '自动'], ['xelatex', 'XeLaTeX'], ['lualatex', 'LuaLaTeX'], ['pdflatex', 'pdfLaTeX']]) {
      const option = document.createElement('option'); option.value = value; option.textContent = t(label); engine.append(option);
    }
    const engineWrap = document.createElement('label'); engineWrap.className = 'aux-tex-flag';
    engineWrap.title = t('编译引擎'); engineWrap.innerHTML = icon('settings'); engineWrap.append(engine);
    const shellWrap = document.createElement('label'); shellWrap.className = 'aux-tex-flag';
    shellWrap.title = t('shell-escape 允许 TeX 调用外部命令，供 minted 等宏包使用；默认关闭，请只对可信文档开启。');
    const shell = document.createElement('input'); shell.type = 'checkbox';
    shellWrap.append(shell, document.createTextNode('shell-escape'));
    const cleanupButton = this.toolIcon('trash', t('清理中间产物（保留 PDF 与日志）'), () => { void cleanArtifacts(); });
    const exportButton = this.toolIcon('export', t('导出编译产物…'), () => { void exportArtifacts(); });
    const wordButton = this.toolIcon('wordCount', t('字数统计'), () => { void showWordCount(); }); wordButton.id = 'tex-word-count';
    const symbolButton = this.toolIcon('symbol', t('符号面板'), () => { showSymbols(); }); symbolButton.id = 'tex-symbols';
    const findButton = this.toolIcon('search', t('在 TeX 源码中查找'), () => { openFind(); }); findButton.id = 'tex-find';
    const problemsButton = this.toolIcon('warning', t('显示编译问题'), () => { showBottom('problems'); });
    problemsButton.id = 'tex-problems-toggle';
    const logToggle = this.toolIcon('code', t('显示编译日志'), () => { void toggleLog(); });
    logToggle.id = 'tex-log-toggle';
    leftGroup.append(compileButton, pendingLabel, engineWrap, shellWrap);
    const fitButton = this.toolIcon('columns', t('适合宽度'), () => viewer?.fitWidth());
    fitButton.id = 'tex-fit-width';
    rightGroup.append(findButton, symbolButton, wordButton, problemsButton, cleanupButton, exportButton, logToggle);
    pdfGroup.append(fitButton);
    toolbar.append(leftGroup, rightGroup, pdfDivider, pdfGroup);
    const editorHost = document.createElement('div'); editorHost.className = 'aux-editor-host';
    const findBar = document.createElement('div'); findBar.className = 'aux-tex-findbar'; findBar.hidden = true;
    const findInput = document.createElement('input'); findInput.type = 'search'; findInput.placeholder = '在 TeX 源码中查找'; findInput.setAttribute('aria-label', '在 TeX 源码中查找');
    const findCount = document.createElement('span'); findCount.className = 'aux-tex-findcount';
    const findPrev = this.toolButton('上一个', () => { runFind(-1); });
    const findNext = this.toolButton('下一个', () => { runFind(1); });
    const findClose = this.toolIcon('close', '关闭查找', () => { findBar.hidden = true; editor.focus(); });
    findBar.append(findInput, findCount, findPrev, findNext, findClose);
    left.append(findBar, editorHost);
    const dividerEl = document.createElement('div'); dividerEl.className = 'aux-split-divider'; dividerEl.setAttribute('role', 'separator'); dividerEl.setAttribute('aria-orientation', 'vertical'); dividerEl.tabIndex = 0;
    const right = document.createElement('div'); right.className = 'aux-side';
    const pdfHost = document.createElement('div'); pdfHost.className = 'aux-tex-pdf'; pdfHost.style.cssText = 'flex:1;min-height:0;display:flex;';
    const log = Object.assign(document.createElement('pre'), { className: 'aux-tex-log', hidden: true });
    const bottom = document.createElement('div'); bottom.className = 'aux-tex-bottom'; bottom.hidden = true;
    const bottomTabs = document.createElement('div'); bottomTabs.className = 'aux-tex-bottom-tabs';
    const problemsTab = this.toolButton(t('问题'), () => showBottom('problems'));
    const logTab = this.toolButton(t('日志'), () => showBottom('log'));
    const closeBottom = this.toolIcon('close', t('关闭问题面板'), () => { bottom.hidden = true; });
    bottomTabs.append(problemsTab, logTab, closeBottom);
    const problemsList = document.createElement('div'); problemsList.className = 'aux-tex-problems';
    const wordLine = document.createElement('div'); wordLine.className = 'aux-tex-wordcount'; wordLine.hidden = true;
    const bottomResizer = document.createElement('div'); bottomResizer.className = 'aux-tex-bottom-resizer'; bottomResizer.setAttribute('role', 'separator'); bottomResizer.setAttribute('aria-orientation', 'horizontal'); bottomResizer.title = '拖动调整问题/日志高度';
    const bottomBody = document.createElement('div'); bottomBody.className = 'aux-tex-bottom-body'; bottomBody.append(problemsList, log);
    bottom.append(bottomResizer, bottomTabs, wordLine, bottomBody);
    bottomResizer.addEventListener('pointerdown', (event: PointerEvent) => {
      event.preventDefault(); bottomResizer.setPointerCapture(event.pointerId);
      const startY = event.clientY; const startHeight = bottom.getBoundingClientRect().height;
      const move = (moveEvent: PointerEvent) => { const next = Math.max(100, Math.min(window.innerHeight * 0.7, startHeight + startY - moveEvent.clientY)); bottom.style.flex = `0 0 ${next}px`; };
      const stop = () => { bottomResizer.removeEventListener('pointermove', move); bottomResizer.removeEventListener('pointerup', stop); bottomResizer.removeEventListener('pointercancel', stop); };
      bottomResizer.addEventListener('pointermove', move); bottomResizer.addEventListener('pointerup', stop); bottomResizer.addEventListener('pointercancel', stop);
    });
    const setLogButton = (open: boolean) => {
      const label = t(open ? '隐藏编译日志' : '显示编译日志');
      logToggle.dataset.tooltip = label; logToggle.title = label; logToggle.setAttribute('aria-label', label);
    };
    const setTab = (tab: 'problems' | 'log') => {
      problemsTab.classList.toggle('active', tab === 'problems');
      logTab.classList.toggle('active', tab === 'log');
      if (tab === 'log') { log.hidden = false; problemsList.hidden = true; wordLine.hidden = true; if (!log.textContent?.trim()) log.textContent = t('当前无编译日志'); }
      else { log.hidden = true; problemsList.hidden = false; wordLine.hidden = !wordLine.textContent; }
    };
    const showBottom = (tab: 'problems' | 'log') => { bottom.hidden = false; setTab(tab); };
    this.texStreamLog = log;
    this.texStreamShow = () => { bottom.hidden = false; setTab('log'); setLogButton(true); };
    // 切回已编译过的 TeX 文件时恢复该文件最近一次的问题与日志，而不是显示空面板。
    if (doc.path && !this.texDiagnostics.has(doc.path)) { const persisted = this.loadPersistedTexDiagnostic(doc.path); if (persisted) this.texDiagnostics.set(doc.path, persisted); }
    const savedDiagnostic = doc.path ? this.texDiagnostics.get(doc.path) : undefined;
    this.texAiState = doc.path ? { path: doc.path, problems: (savedDiagnostic?.problems ?? []).map(item => ({ ...item })), log: savedDiagnostic?.log ?? '' } : null;
    if (savedDiagnostic) {
      log.textContent = savedDiagnostic.log || '';
      const savedProblems = savedDiagnostic.problems ?? [];
      problemsList.replaceChildren();
      if (!savedProblems.length) problemsList.append(Object.assign(document.createElement('p'), { className: 'aux-problem-empty', textContent: t('没有错误或警告。') }));
      else for (const item of savedProblems.slice(0, 300)) {
        const row = document.createElement('button'); row.type = 'button'; row.className = `aux-problem-row ${item.severity}`;
        const badge = document.createElement('span'); badge.className = 'aux-problem-badge'; badge.textContent = item.severity === 'error' ? 'E' : 'W';
        const message = document.createElement('span'); message.className = 'aux-problem-message'; message.textContent = item.message;
        const where = document.createElement('span'); where.className = 'aux-problem-line'; where.textContent = item.line ? `L${item.line}` : '';
        row.append(badge, message, where); row.onclick = () => { if (item.line) jumpToLine(item.line); }; problemsList.append(row);
      }
      if (this.options.keepTexPanels?.() !== false) { bottom.hidden = false; setTab('problems'); }
    }
    right.append(pdfHost);
    if (this.options.keepTexPanels?.() === false) { bottom.hidden = true; } else { bottom.hidden = false; setTab('problems'); }
    const split = document.createElement('div'); split.className = 'aux-split aux-tex-split';
    split.append(left, dividerEl, right);
    this.elements.docToolbar.hidden = false; this.elements.docToolbar.replaceChildren(toolbar);
    layout.append(split, bottom); this.elements.auxHost.append(layout);
    // 拖动中间分隔线调整源码/预览宽度；按文件记忆宽度。
    let ratio = this.pendingViewState?.split ?? this.options.texSplitDefault?.() ?? 50;
    this.texSplitRatio = ratio;
    const paintRatio = () => { left.style.flex = `0 0 calc(${ratio}% - 3px)`; right.style.flex = `0 0 calc(${100 - ratio}% - 3px)`; dividerEl.setAttribute('aria-valuenow', String(ratio)); };
    paintRatio();
    const dragStart = (event: PointerEvent) => {
      event.preventDefault(); dividerEl.setPointerCapture(event.pointerId);
      const move = (moveEvent: PointerEvent) => {
        const rect = split.getBoundingClientRect();
        ratio = Math.max(25, Math.min(75, Math.round(((moveEvent.clientX - rect.left) / rect.width) * 100)));
        this.texSplitRatio = ratio;
        paintRatio();
      };
      const stop = () => { dividerEl.removeEventListener('pointermove', move); dividerEl.removeEventListener('pointerup', stop); dividerEl.removeEventListener('pointercancel', stop); if (this.active?.path) this.options.saveViewState?.(this.active.path, { kind: 'tex', split: ratio, scroll: editor.getView().scrollDOM.scrollTop }); };
      dividerEl.addEventListener('pointermove', move);
      dividerEl.addEventListener('pointerup', stop);
      dividerEl.addEventListener('pointercancel', stop);
    };
    dividerEl.addEventListener('pointerdown', dragStart);
    const editor = new CodeEditor(editorHost, {
      languageId: codeLanguageFor(doc.path ?? 'main.tex')?.id ?? 'latex',
      text: doc.source,
      appearance: this.options.appearance,
      onChange: text => this.options.onCodeChange(doc.id, text),
    });
    this.auxCodeEditor = editor;
    this.texScrollTop = this.pendingViewState?.scroll ?? 0;
    this.texSyncForward = null;
    let findMatches: { from: number; to: number }[] = [];
    let findPosition = -1;
    let findSource = '';
    const computeMatches = () => {
      const query = findInput.value;
      if (query === findSource) return;
      findSource = query; findMatches = []; findPosition = -1;
      if (!query) { findCount.textContent = ''; return; }
      const text = editor.getView().state.doc.toString();
      const needle = query.toLowerCase();
      const haystack = text.toLowerCase();
      let at = haystack.indexOf(needle);
      while (at >= 0 && findMatches.length < 2000) { findMatches.push({ from: at, to: at + query.length }); at = haystack.indexOf(needle, at + Math.max(1, query.length)); }
      findCount.textContent = findMatches.length ? `1/${findMatches.length}` : '0';
    };
    const runFind = (direction: number) => {
      computeMatches();
      if (!findMatches.length) { findCount.textContent = '0'; return; }
      findPosition = (findPosition + direction + findMatches.length) % findMatches.length;
      const match = findMatches[findPosition];
      const view = editor.getView();
      view.dispatch({ selection: { anchor: match.from, head: match.to }, scrollIntoView: true });
      findCount.textContent = `${findPosition + 1}/${findMatches.length}`;
    };
    const openFind = () => { findBar.hidden = false; findInput.focus(); findInput.select(); runFind(1); };
    findInput.addEventListener('input', () => { findPosition = -1; findSource = '\u0000'; runFind(1); });
    findInput.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); runFind(event.shiftKey ? -1 : 1); }
      else if (event.key === 'Escape') { event.preventDefault(); findBar.hidden = true; editor.focus(); }
    });
    editor.getView().dom.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') { event.preventDefault(); event.stopPropagation(); openFind(); }
    }, true);
    const scroller = editor.getView().scrollDOM;
    const onScroll = () => { this.texScrollTop = scroller.scrollTop; };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    if (this.pendingViewState?.scroll) setTimeout(() => { scroller.scrollTop = this.pendingViewState!.scroll!; this.texScrollTop = scroller.scrollTop; }, 180);
    let viewer: PdfViewer | null = null;
    let compiling = false;
    let pendingCompile = false;
    let artifactDir = '';
    let currentPdfPath = '';
    let pageSyncTimer: ReturnType<typeof setTimeout> | undefined;
    let cursorSyncTimer: ReturnType<typeof setTimeout> | undefined;
    let scrollSyncTimer: ReturnType<typeof setTimeout> | undefined;
    let suppressSyncUntil = 0;
    let problems: { severity: 'error' | 'warning'; message: string; file: string; line: number }[] = [];
    // 恢复缓存预览时也要保留最近一次问题与日志，供“分析/修复编译错误”等上下文入口使用。
    this.texAiState = { path: doc.path ?? '', problems: (savedDiagnostic?.problems ?? []).map(item => ({ ...item })), log: savedDiagnostic?.log ?? '' };
    if (savedDiagnostic) queueMicrotask(() => window.dispatchEvent(new Event('mdre:tex-diagnostics')));
    const config = () => this.options.texConfig?.() ?? { outputDir: '', engine: 'auto' as const, shellEscape: false };
    const initial = config();
    engine.value = initial.engine;
    shell.checked = initial.shellEscape;
    // 第三轮反馈2：手动编译为主。编辑（以及 AI 修改）只把预览标记为“待编译”，不会在输入或保存时自动占用 TeX 引擎。
    const setTexPending = (pending: boolean) => {
      pendingCompile = pending; pendingLabel.hidden = !pending; compileButton.classList.toggle('has-pending', pending);
      if (!compiling) { const tip = pending ? t('已修改，待编译 — 点击保存并编译') : t('开始编译'); compileButton.dataset.tooltip = tip; compileButton.title = tip; }
    };
    const onTexEdited = (event: Event) => { if ((event as CustomEvent<string>).detail === doc.id) setTexPending(true); };
    window.addEventListener('mdre:tex-edited', onTexEdited);
    const cleanupViewer = () => { if (viewer) { try { viewer.destroy(); } catch { /* 忽略 */ } viewer = null; } pdfGroup.querySelectorAll('.mdre-pdf-hud').forEach(hud => hud.remove()); pdfHost.replaceChildren(); };
    this.cleanup = () => {
      cleanupViewer(); scroller.removeEventListener('scroll', onScroll); editor.destroy(); this.texSyncForward = null;
      window.removeEventListener('mdre:tex-edited', onTexEdited);
      this.elements.auxPane.classList.remove('aux-tex-mode');
    };
    engine.onchange = () => { void this.options.setTexConfig?.({ engine: engine.value as TexConfig['engine'] }); };
    shell.onchange = () => { void this.options.setTexConfig?.({ shellEscape: shell.checked }); };
    const toggleLog = () => {
      if (!bottom.hidden && !log.hidden) { bottom.hidden = true; setLogButton(false); return; }
      showBottom('log'); setLogButton(true);
    };
    const writeLog = (text: string) => { log.textContent = text; if (this.texAiState) this.texAiState.log = text; bottom.hidden = false; setTab('log'); setLogButton(true); };
    const cleanArtifacts = async () => {
      if (!doc.path) return;
      const directory = artifactDir;
      if (!directory) { writeLog(t('请先编译一次再清理产物。')); return; }
      if (!this.options.cleanTexArtifacts) return;
      cleanupButton.disabled = true;
      try {
        const removed = await this.options.cleanTexArtifacts(doc.path, directory);
        writeLog(`已清理 ${removed.length} 个中间文件（保留 PDF 与 log）${removed.length ? `\n${removed.join('\n')}` : ''}`);
        this.elements.auxState.textContent = removed.length ? `已清理 ${removed.length} 项` : '';
      } catch (reason) { writeLog(reason instanceof Error ? reason.message : '清理失败。'); }
      finally { cleanupButton.disabled = false; }
    };
    const exportArtifacts = async () => {
      if (!artifactDir || !this.options.listTexArtifacts || !this.options.exportTexArtifacts) {
        writeLog(t('请先编译一次再导出产物。')); return;
      }
      const destination = this.options.texExportDir?.() ?? '';
      if (!destination) { writeLog(t('未设置 TeX 导出目录。')); return; }
      const files = await this.options.listTexArtifacts(artifactDir);
      if (!files.length) { writeLog(t('没有可导出的编译产物。')); return; }
      const dialog = document.createElement('dialog');
      dialog.id = 'tex-export-dialog';
      const heading = document.createElement('h3'); heading.textContent = '导出 TeX 产物';
      const hint = document.createElement('p'); hint.className = 'dialog-hint'; hint.textContent = `导出到：${destination}`;
      const list = document.createElement('div'); list.className = 'tex-export-list';
      const boxes = files.map(file => {
        const label = document.createElement('label'); label.className = 'tex-export-row';
        const box = document.createElement('input'); box.type = 'checkbox'; box.value = file.name;
        box.checked = /\.(pdf|log)$/i.test(file.name);
        const name = document.createElement('span'); name.textContent = file.name;
        const size = document.createElement('span'); size.className = 'tex-export-size'; size.textContent = `${Math.max(1, Math.round(file.size / 1024))} KB`;
        label.append(box, name, size); list.append(label); return box;
      });
      const actions = document.createElement('div'); actions.className = 'dialog-actions';
      const cancel = this.toolButton('取消', () => dialog.close());
      const selected = this.toolButton('导出选中', () => { void runExport(boxes.filter(box => box.checked).map(box => box.value)); });
      const all = this.toolButton('全部导出', () => { void runExport(boxes.map(box => box.value)); });
      selected.classList.add('primary-button');
      actions.append(cancel, all, selected);
      dialog.append(heading, hint, list, actions);
      dialog.addEventListener('close', () => dialog.remove());
      const runExport = async (names: string[]) => {
        try {
          const exported = await this.options.exportTexArtifacts!(artifactDir, destination, names);
          dialog.close();
          writeLog(`已导出 ${exported.length} 个文件到 ${destination}\n${exported.join('\n')}`);
          this.elements.auxState.textContent = `已导出 ${exported.length} 项`;
        } catch (reason) { writeLog(reason instanceof Error ? reason.message : '导出失败。'); }
      };
      document.body.append(dialog); dialog.showModal();
    };
    const texCommands = ['section','subsection','subsubsection','chapter','paragraph','label','ref','eqref','pageref','cite','citep','citet','begin','end','item','caption','includegraphics','centering','textbf','textit','emph','underline','footnote','frac','sqrt','sum','int','prod','left','right','hline','toprule','midrule','bottomrule','bibliography','bibliographystyle','addbibresource','printbibliography','maketitle','tableofcontents','newpage','clearpage','vspace','hspace','textwidth','linewidth','columnwidth','SI','num','qty'];
    const texEnvironments = ['document','abstract','itemize','enumerate','description','figure','figure*','table','table*','tabular','tabular*','array','equation','equation*','align','align*','gather','gather*','multline','multline*','theorem','lemma','proof','center','flushleft','flushright','minipage','verbatim','lstlisting','quote','quotation','cases','split','matrix','pmatrix','bmatrix'];
    const citeKeys = new Set<string>();
    const labelKeys = new Set<string>();
    const refreshTexKeys = () => {
      citeKeys.clear(); labelKeys.clear();
      for (const match of doc.source.matchAll(/\\label\{([^}]+)\}/g)) labelKeys.add(match[1].trim());
      for (const match of doc.source.matchAll(/\\(?:cite|citep|citet|parencite|textcite|autocite)\*?(?:\[[^\]]*\])?\{([^}]+)\}/g)) for (const key of match[1].split(',')) if (key.trim()) citeKeys.add(key.trim());
      const bib = /\\bibliography\{([^}]+)\}/.exec(doc.source);
      if (bib && this.options.readTextFile && doc.path) {
        const workdir = this.texInfo?.workdir || doc.path.replace(/[\\/][^\\/]+$/, '');
        for (const name of bib[1].split(',').map(value => value.trim()).filter(Boolean)) {
          const path = name.match(/^[A-Za-z]:[\\/]|^\//) ? name : `${workdir}\\${name}`;
          void this.options.readTextFile(path.endsWith('.bib') ? path : `${path}.bib`).then(text => {
            for (const match of text.matchAll(/@\w+\s*\{\s*([^,\s]+)\s*,/g)) citeKeys.add(match[1]);
          }).catch(() => {});
        }
      }
    };
    refreshTexKeys();
    const completionSource = (context: CompletionContext): CompletionResult | null => {
      const text = context.state.doc.sliceString(0, context.pos);
      const cite = /\\(cite[a-zA-Z]*|ref|eqref|pageref|autoref)\{([^{}]*)$/.exec(text);
      if (cite) {
        const prefix = cite[2].split(',').pop()?.trim() ?? '';
        const from = context.pos - prefix.length;
        const keys = cite[1].startsWith('cite') ? [...citeKeys] : [...labelKeys];
        return keys.length ? { from, options: keys.filter(key => key.toLowerCase().includes(prefix.toLowerCase())).map(key => ({ label: key, type: 'variable', detail: cite[1] })) } : null;
      }
      const environment = /\\begin\{([a-zA-Z*]*)$/.exec(text);
      if (environment) {
        const prefix = environment[1];
        return { from: context.pos - prefix.length, options: texEnvironments.filter(name => name.startsWith(prefix)).map(name => ({ label: name, type: 'class' })) };
      }
      const command = /\\[a-zA-Z@]*$/.exec(text);
      if (command && command[0].length > 1) {
        const prefix = command[0].slice(1);
        return { from: context.pos - prefix.length, options: texCommands.filter(name => name.startsWith(prefix)).map(name => ({ label: name, type: 'keyword', detail: '\\' + name })) };
      }
      return null;
    };
    editor.getView().dispatch({ effects: StateEffect.appendConfig.of(autocompletion({ override: [completionSource], activateOnTyping: true })) });
    const symbols = TEX_SYMBOLS;
const showSymbols = () => {
      const dialog = document.createElement('dialog'); dialog.className = 'tex-symbol-dialog'; dialog.id = 'tex-symbol-dialog';
      const titlebar = document.createElement('div'); titlebar.className = 'tex-symbol-titlebar';
      const heading = document.createElement('h3'); heading.textContent = t('TeX 符号面板');
      const controls = document.createElement('div'); controls.className = 'tex-symbol-window-controls';
      const minimize = this.toolIcon('minimize', '最小化', () => { dialog.classList.toggle('minimized'); });
      const maximize = this.toolIcon('maximize', '全屏', () => { dialog.classList.toggle('fullscreen'); });
      const close = this.toolIcon('close', '关闭', () => { saveRect(); dialog.close(); });
      controls.append(minimize, maximize, close); titlebar.append(heading, controls);
      const body = document.createElement('div'); body.className = 'tex-symbol-body';
      const search = document.createElement('input'); search.type = 'search'; search.placeholder = t('搜索符号或命令'); search.setAttribute('aria-label', t('搜索符号'));
      const grid = document.createElement('div'); grid.className = 'tex-symbol-grid';
      const render = () => {
        const query = search.value.trim().toLowerCase();
        grid.replaceChildren(...symbols.filter(([glyph, command]) => !query || glyph.includes(query) || command.toLowerCase().includes(query)).map(([glyph, command]) => {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'tex-symbol-button'; button.title = command;
          const mark = document.createElement('span'); mark.textContent = glyph;
          const code = document.createElement('small'); code.textContent = command;
          button.append(mark, code);
          button.onclick = () => { const view = editor.getView(); const selection = view.state.selection.main; view.dispatch({ changes: { from: selection.from, to: selection.to, insert: command }, selection: { anchor: selection.from + command.length } }); editor.focus(); };
          return button;
        }));
      };
      search.oninput = render; render();
      body.append(search, grid); dialog.append(titlebar, body);
      const storageKey = 'markflow.texSymbols.rect';
      const saveRect = () => { try { const rect = dialog.getBoundingClientRect(); localStorage.setItem(storageKey, JSON.stringify({ left: rect.left, top: rect.top, width: rect.width, height: rect.height, minimized: dialog.classList.contains('minimized'), fullscreen: dialog.classList.contains('fullscreen') })); } catch { /* 忽略 */ } };
      try { const saved = JSON.parse(localStorage.getItem(storageKey) || 'null'); if (saved) { dialog.style.left = `${Math.max(0, Math.min(window.innerWidth - 220, saved.left))}px`; dialog.style.top = `${Math.max(0, Math.min(window.innerHeight - 80, saved.top))}px`; dialog.style.width = `${Math.max(360, Math.min(window.innerWidth - 20, saved.width || 720))}px`; dialog.style.height = `${Math.max(220, Math.min(window.innerHeight - 20, saved.height || 560))}px`; if (saved.fullscreen) dialog.classList.add('fullscreen'); if (saved.minimized) dialog.classList.add('minimized'); } } catch { /* 忽略 */ }
      if (!dialog.style.left) { dialog.style.left = `${Math.max(10, (window.innerWidth - 720) / 2)}px`; dialog.style.top = `${Math.max(10, (window.innerHeight - 560) / 2)}px`; dialog.style.width = 'min(720px, 92vw)'; dialog.style.height = 'min(560px, 80vh)'; }
      let dragStart: { x: number; y: number; left: number; top: number } | null = null;
      titlebar.addEventListener('pointerdown', (event: PointerEvent) => { if ((event.target as HTMLElement).closest('button')) return; if (dialog.classList.contains('fullscreen')) return; event.preventDefault(); titlebar.setPointerCapture(event.pointerId); const rect = dialog.getBoundingClientRect(); dragStart = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top }; });
      titlebar.addEventListener('pointermove', (event: PointerEvent) => { if (!dragStart) return; dialog.style.left = `${Math.max(0, Math.min(window.innerWidth - 120, dragStart.left + event.clientX - dragStart.x))}px`; dialog.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, dragStart.top + event.clientY - dragStart.y))}px`; });
      titlebar.addEventListener('pointerup', () => { dragStart = null; saveRect(); });
      dialog.addEventListener('close', () => { saveRect(); dialog.remove(); });
      dialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); close.click(); } });
      document.body.append(dialog); dialog.show(); search.focus();
    };
    const openTexPdf = async (pdfPath: string) => {
      cleanupViewer();
      currentPdfPath = pdfPath;
      viewer = new PdfViewer(pdfHost, pdfAssetUrls(), { onError: error => { writeLog(error.message); }, onPageChange: () => { if (this.active?.id === doc.id) { clearTimeout(pageSyncTimer); pageSyncTimer = setTimeout(() => { void syncBack(); }, 350); } } });
      // 复用 PDF 查看器自己的完整 HUD 控件（页码、缩放、预设、单双页、文本/抓手），把右下角浮层移到标题行 PDF 分组。
      const pdfHud = pdfHost.querySelector<HTMLElement>('.mdre-pdf-hud');
      if (pdfHud) pdfGroup.append(pdfHud);
      viewer.setLabels(this.options.labels());
      const targetViewer = viewer;
      const length = await this.options.fileLength(pdfPath);
      await targetViewer.open({ length, readRange: (start, end) => this.options.readRange(pdfPath, start, end) });
      requestAnimationFrame(() => targetViewer.fitWidth()); setTimeout(() => targetViewer.fitWidth(), 250);
    };
    const jumpToLine = (line: number) => {
      const view = editor.getView();
      const target = Math.max(1, Math.min(line, view.state.doc.lines));
      view.dispatch({ selection: { anchor: view.state.doc.line(target).from }, scrollIntoView: true });
      editor.focus();
    };
    const parseProblems = (raw: string) => {
      const found: typeof problems = [];
      const lines = raw.split(/\r?\n/);
      const add = (severity: 'error' | 'warning', message: string, file: string, line: number) => {
        const text = message.replace(/\s+/g, ' ').trim();
        if (!text) return;
        if (found.some(item => item.line === line && item.message === text && item.severity === severity)) return;
        found.push({ severity, message: text.slice(0, 500), file, line: Math.max(0, line) });
      };
      for (let index = 0; index < lines.length; index++) {
        const text = lines[index];
        const fileLine = /^(.+?):(\d+):\s*(.+)$/.exec(text);
        if (fileLine && /error|warning|undefined|overfull|underfull|missing|runaway|emergency|package/i.test(fileLine[3])) {
          const warning = /warning|overfull|underfull/i.test(fileLine[3]) && !/error/i.test(fileLine[3]);
          add(warning ? 'warning' : 'error', fileLine[3], fileLine[1], Number(fileLine[2]));
          continue;
        }
        if (/^!\s+/.test(text)) {
          let line = 0;
          for (let ahead = index + 1; ahead < Math.min(lines.length, index + 10); ahead++) {
            const match = /^l\.(\d+)/.exec(lines[ahead].trim());
            if (match) { line = Number(match[1]); break; }
          }
          add('error', text.replace(/^!\s*/, ''), '', line);
          continue;
        }
        const warning = /^(?:LaTeX|Package|Class).*Warning:\s*(.+)$/.exec(text.trim());
        if (warning) {
          const input = /on input line (\d+)/.exec(warning[1]);
          add('warning', warning[1], '', input ? Number(input[1]) : 0);
          continue;
        }
        const overfull = /^(Overfull|Underfull)\s+\\([hv])box.*?(?:at lines?\s+(\d+))/.exec(text);
        if (overfull) add('warning', text.trim(), '', Number(overfull[3] || 0));
      }
      return found;
    };
    const renderProblems = (raw: string) => {
      problems = parseProblems(raw);
      if (this.texAiState) { this.texAiState.problems = problems.map(item => ({ ...item })); this.texAiState.log = raw; }
      const errors = problems.filter(item => item.severity === 'error').length;
      const warnings = problems.length - errors;
      problemsButton.dataset.tooltip = problems.length ? t('编译问题') + `：${errors} 错误 / ${warnings} 警告` : t('显示编译问题');
      problemsButton.title = problemsButton.dataset.tooltip;
      problemsList.replaceChildren();
      if (!problems.length) {
        problemsList.append(Object.assign(document.createElement('p'), { className: 'aux-problem-empty', textContent: t('没有错误或警告。') }));
        return;
      }
      for (const item of problems.slice(0, 300)) {
        const row = document.createElement('button'); row.type = 'button'; row.className = `aux-problem-row ${item.severity}`;
        const badge = document.createElement('span'); badge.className = 'aux-problem-badge'; badge.textContent = item.severity === 'error' ? 'E' : 'W';
        const message = document.createElement('span'); message.className = 'aux-problem-message'; message.textContent = item.message;
        const where = document.createElement('span'); where.className = 'aux-problem-line'; where.textContent = item.line ? `L${item.line}` : '';
        row.append(badge, message, where);
        row.onclick = () => { if (item.line) jumpToLine(item.line); };
        problemsList.append(row);
      }
    };
    const syncForward = async (lineOverride?: number) => {
      this.elements.auxState.textContent = t('正在定位 PDF…');
      if (!currentPdfPath || !this.options.synctexForward) { writeLog(t('请先编译生成 PDF。')); return; }
      try {
        const view = editor.getView(); const head = view.state.selection.main.head; const line = view.state.doc.lineAt(head);
        const lineNumber = lineOverride ?? line.number;
        const column = lineOverride ? 1 : head - line.from + 1;
        const point = await this.options.synctexForward(doc.path!, currentPdfPath, lineNumber, column);
        suppressSyncUntil = Date.now() + 1000;
        viewer?.goToPage(point.page);
        this.elements.auxState.textContent = `${t('PDF')} ${point.page}`;
      } catch (reason) { writeLog(reason instanceof Error ? reason.message : String(reason)); }
    };
    this.texSyncForward = syncForward;
    const scheduleCursorSync = () => { if (!currentPdfPath || Date.now() < suppressSyncUntil) return; clearTimeout(cursorSyncTimer); cursorSyncTimer = setTimeout(() => { void syncForward(); }, 350); };
    const scheduleScrollSync = () => { if (!currentPdfPath || Date.now() < suppressSyncUntil) return; clearTimeout(scrollSyncTimer); scrollSyncTimer = setTimeout(() => { if (Date.now() < suppressSyncUntil) return; const view = editor.getView(); const block = view.lineBlockAtHeight(scroller.scrollTop + scroller.clientHeight / 2); const line = view.state.doc.lineAt(block.from).number; void syncForward(line); }, 180); };
    scroller.addEventListener('scroll', scheduleScrollSync, { passive: true });
    editor.getView().dom.addEventListener('keyup', scheduleCursorSync);
    editor.getView().dom.addEventListener('mouseup', scheduleCursorSync);
    const syncBack = async () => {
      if (pageSyncTimer) { clearTimeout(pageSyncTimer); pageSyncTimer = undefined; }
      suppressSyncUntil = Date.now() + 1000;
      this.elements.auxState.textContent = t('正在定位源码…');
      if (!currentPdfPath || !this.options.synctexEdit) { writeLog(t('请先编译生成 PDF。')); return; }
      try {
        const location = await this.options.synctexEdit(currentPdfPath, viewer?.getPage() ?? 1, 0, 0);
        jumpToLine(location.line);
        this.elements.auxState.textContent = `${t('源码')} L${location.line}`;
      } catch (reason) { writeLog(reason instanceof Error ? reason.message : String(reason)); }
    };
    pdfHost.addEventListener('dblclick', () => { void syncBack(); });
    const showWordCount = async () => {
      if (!doc.path) return;
      bottom.hidden = false; setTab('problems');
      wordLine.hidden = false; wordLine.textContent = t('正在统计字数…');
      try {
        const count = this.options.texWordCount ? await this.options.texWordCount(doc.path) : null;
        if (count) {
          wordLine.textContent = `${t('字数：正文')} ${count.words} · ${t('标题')} ${count.headers} · ${t('图表/脚注')} ${count.captions} · ${t('公式')} ${count.math_inline + count.math_display}`;
          this.elements.auxState.textContent = `${t('字数')} ${count.words + count.headers + count.captions}`;
        } else throw new Error(t('未找到 texcount'));
      } catch (reason) {
        const clean = doc.source.replace(/%[^\n]*/g, ' ').replace(/\\[a-zA-Z@]+\*?(?:\[[^\]]*\])?(?:\{[^{}]*\})?/g, ' ');
        const words = (clean.match(/[\u3400-\u9fff]|[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) ?? []).length;
        wordLine.textContent = `${t('内置字数统计')}：${words}（${reason instanceof Error ? reason.message : String(reason)}）`;
        this.elements.auxState.textContent = `${t('字数')} ${words}`;
      }
    };
    const rememberArtifact = (directory: string) => {
      if (!directory) return;
      artifactDir = directory; this.texArtifacts.set(doc.id, directory); this.sessionArtifacts.add(directory);
    };
    this.texCompile = async () => {
      if (!doc.path || compiling) return null;
      const compile = this.options.compileTexPreview ?? this.options.compileTex;
      if (!compile) { writeLog(t('当前环境不支持 TeX 编译。')); return null; }
      let outcome: TexCompileResult | null = null;
      this.texStreamPath = doc.path; if (this.texStreamLog) this.texStreamLog.textContent = ''; this.texStreamShow?.();
      if (doc.path) this.texDiagnostics.set(doc.path, { path: doc.path, engine: engine.value, success: null, problems: [], log: '', lastCompiledAt: 0, outputDir: config().outputDir, running: true });
      setTexPending(false);
      compiling = true; this.compilingTex = true; compileButton.disabled = true; compileButton.classList.add('compiling'); compileButton.innerHTML = icon('refresh'); compileButton.dataset.tooltip = t('正在编译…'); compileButton.title = t('正在编译…');
      try {
        if (this.options.saveNow) await this.options.saveNow(doc.id);
        const result = this.options.compileTexPreview
          ? await this.options.compileTexPreview(doc.path, { engine: engine.value, shellEscape: shell.checked })
          : await this.options.compileTex!(doc.path, { engine: engine.value, outputDir: config().outputDir, shellEscape: shell.checked });
        outcome = result;
        const parsedProblems = parseProblems(result.log || '');
        if (doc.path) { this.texDiagnostics.set(doc.path, { path: doc.path, engine: result.engine, success: result.success, problems: parsedProblems.map(item => ({ ...item })), log: result.log || '', lastCompiledAt: Date.now(), outputDir: result.output_dir ?? config().outputDir, running: false }); this.persistTexDiagnostic(doc.path); window.dispatchEvent(new Event('mdre:tex-diagnostics')); }
        if (this.active?.id !== doc.id) return null;
        rememberArtifact(result.artifact_dir || artifactDir);
        log.textContent = result.log || '';
        if (this.texAiState) { this.texAiState.log = result.log || ''; this.texAiState.problems = parsedProblems.map(item => ({ ...item })); }
        renderProblems(result.log || '');
        if (result.success && result.pdf_path) {
          await openTexPdf(result.pdf_path);
          this.elements.auxState.textContent = '';
        }
        if (this.options.keepTexPanels?.() === false) { bottom.hidden = true; setLogButton(false); } else { bottom.hidden = false; setTab('problems'); setLogButton(true); }
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : t('编译失败。');
        writeLog(message);
        if (doc.path) { this.texDiagnostics.set(doc.path, { path: doc.path, engine: engine.value, success: false, problems: [], log: message, lastCompiledAt: Date.now(), outputDir: config().outputDir, running: false }); this.persistTexDiagnostic(doc.path); window.dispatchEvent(new Event('mdre:tex-diagnostics')); }
      } finally {
        compiling = false; this.compilingTex = false; compileButton.disabled = false; compileButton.classList.remove('compiling'); compileButton.innerHTML = icon('play'); compileButton.dataset.tooltip = t('开始编译'); compileButton.title = t('开始编译');
        setTexPending(pendingCompile);
      }
      return outcome;
    };
    // 打开 TeX 时优先秒显本次启动缓存；没有缓存才预编译。切换/关闭标签不会删除缓存，只有退出应用统一清理。
    if (doc.path) void (async () => {
      let cached: { artifact_dir: string; pdf_path?: string | null; exists: boolean } | null = null;
      try { cached = await this.options.texPreviewInfo?.(doc.path!) ?? null; } catch { /* 缓存不可用时直接编译 */ }
      if (cached?.artifact_dir) rememberArtifact(cached.artifact_dir);
      if (cached?.exists && cached.pdf_path) {
        try { await openTexPdf(cached.pdf_path); this.elements.auxState.textContent = ''; return; } catch { /* 缓存损坏时重新编译 */ }
      }
      await this.texCompile?.();
    })();
    // 左栏大纲/图片：解析章节与 \includegraphics；完成后刷新图片面板。
    const loadInfo = async () => {
      if (!doc.path || !this.options.texDocumentInfo) return;
      try {
        const info = await this.options.texDocumentInfo(doc.path);
        if (this.active?.id !== doc.id) return;
        this.texInfo = info;
        this.texInfoSource = doc.id;
        if (doc.path) this.texInfoMap.set(doc.path, info);
        this.renderTexStructure(doc, info.headings);
        (window as unknown as { mdre?: { refreshImagePanel?: () => void } }).mdre?.refreshImagePanel?.();
      } catch { /* 解析失败不影响编译 */ }
    };
    void loadInfo();
  }

  async compileTex(): Promise<TexCompileResult | null> {
    if (this.texCompile) return await this.texCompile();
    return null;
  }

  /** 关闭前查询/处理 XLSX 查看器里尚未写出的内存编辑。 */
  hasDirtySheet(docId: string): boolean { return this.dirtySheets.has(docId); }
  async saveSheetCopy(docId: string): Promise<boolean> { return (await this.sheetSaveHandlers.get(docId)?.()) ?? false; }
  discardSheetEdits(docId: string): void { this.dirtySheets.delete(docId); }

  /** 定位已打开的代码/纯文本（以及当前 TeX/HTML 源码）到指定行、列；供 AI 回答中的“文件:行”链接使用。 */
  revealCode(docId: string, line: number, column = 1): boolean {
    let editor = this.codeEditors.get(docId)?.editor;
    if (!editor && this.active?.id === docId && (this.active.kind === 'tex' || this.active.kind === 'html')) editor = this.auxCodeEditor ?? undefined;
    if (!editor) return false;
    const view = editor.getView();
    const target = Math.max(1, Math.min(Math.floor(line) || 1, view.state.doc.lines));
    const row = view.state.doc.line(target);
    const position = row.from + Math.max(0, Math.min(Math.max(0, Math.floor(column) - 1), row.length));
    view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
    editor.focus();
    return true;
  }

  // v0.3.2：流式编译日志；仅当前激活的 TeX 视图更新日志面板。
  receiveCompileLog(path: string, line: string) {
    if (!this.active || !this.active.path || this.active.path !== path) return;
    const diagnostic = this.texDiagnostics.get(path);
    if (diagnostic) diagnostic.log += line + '\n';
    if (!this.texStreamLog) return;
    const element = this.texStreamLog as HTMLPreElement;
    if (!element.textContent || element.textContent === t('当前无编译日志')) element.textContent = '';
    element.textContent += line + '\n';
    element.scrollTop = element.scrollHeight;
    if (this.texAiState) this.texAiState.log += line + '\n';
  }

  private loadPersistedTexDiagnostic(path: string) {
    try {
      const raw = localStorage.getItem('mdre.tex-diagnostics.v2');
      if (!raw) return null;
      const all = JSON.parse(raw) as Record<string, { path: string; engine: string; success: boolean | null; problems: { severity: 'error' | 'warning'; message: string; file: string; line: number }[]; log: string; lastCompiledAt: number; outputDir: string; running: boolean }>;
      const item = all[path];
      return item ? { ...item, running: false } : null;
    } catch { return null; }
  }
  private persistTexDiagnostic(path: string) {
    const item = this.texDiagnostics.get(path);
    if (!item) return;
    try {
      const raw = localStorage.getItem('mdre.tex-diagnostics.v2');
      const all = raw ? JSON.parse(raw) as Record<string, typeof item> : {};
      all[path] = { ...item, log: (item.log || '').slice(0, 200_000), running: false };
      const entries = Object.entries(all).sort((a, b) => b[1].lastCompiledAt - a[1].lastCompiledAt).slice(0, 20);
      localStorage.setItem('mdre.tex-diagnostics.v2', JSON.stringify(Object.fromEntries(entries)));
    } catch { /* localStorage 不可用时仅保留内存缓存 */ }
  }

  aiTexDiagnostics() { return [...this.texDiagnostics.values()]; }

  // v0.3.2：把最近一次 TeX 编译的问题、日志尾部与出错行上下文交给 AI 面板。
  aiTexContext(): { path: string; problems: { severity?: string; message: string; file?: string; line?: number }[]; logTail: string; around: string } | null {
    const state = this.texAiState;
    if (!state?.path) return null;
    const text = this.auxCodeEditor?.getView().state.doc.toString() ?? '';
    const lines = text.split(/\r?\n/);
    const first = state.problems.find(item => item.severity === 'error') ?? state.problems[0];
    let around = '';
    if (first?.line && first.line > 0) {
      const start = Math.max(0, first.line - 9), end = Math.min(lines.length, first.line + 8);
      around = lines.slice(start, end).map((line, index) => `${start + index + 1}: ${line}`).join('\n');
    }
    const logTail = state.log.split(/\r?\n/).filter((line, index, all) => index >= Math.max(0, all.length - 120)).join('\n');
    return {
      path: state.path,
      problems: state.problems.map(item => ({ severity: item.severity, message: item.message, file: item.file, line: item.line })),
      logTail,
      around,
    };
  }

  // 接受 AI 修改后重新编译，复用面板原有的编译入口。
  async aiCompileTex(): Promise<void> { await this.compileTex(); }

  currentTexArtifactDir(): string {
    return this.active ? this.texArtifacts.get(this.active.id) ?? '' : '';
  }

  // TeX 左栏图片管理：返回 \includegraphics 引用（由 v025 图片面板渲染）。
  texImageRows(): { index: number; name: string; displayPath: string; raw: string; resolved: string; exists: boolean }[] {
    return (this.texInfo?.images ?? []).map((image, index) => ({
      index, raw: image.raw, resolved: image.resolved, exists: image.exists,
      name: image.raw.replace(/^.*[\\/]/, ''),
      displayPath: image.resolved || image.raw,
    }));
  }

  texOutline(path: string) { return this.texInfoMap.get(path)?.headings ?? []; }

  texImages(path: string) {
    return (this.texInfoMap.get(path)?.images ?? []).map((image, index) => ({
      index, raw: image.raw, resolved: image.resolved, exists: image.exists,
      name: image.raw.replace(/^.*[\\/]/, ''),
      displayPath: image.resolved || image.raw,
    }));
  }
  jumpTexImage(index: number) {
    if (!this.active || !this.auxCodeEditor) return;
    const image = this.texInfo?.images[index];
    if (!image) return;
    const lines = this.active.source.split(/\r?\n/);
    const line = lines.findIndex(text => text.includes(image.raw || image.resolved));
    if (line < 0) return;
    this.auxCodeEditor.getView().dispatch({ selection: { anchor: this.auxCodeEditor.getView().state.doc.line(line + 1).from }, scrollIntoView: true });
    this.auxCodeEditor.focus();
    void this.texSyncForward?.();
    this.options.message(`已定位图片 · ${image.raw}`);
  }
  async openTexImage(index: number) {
    const image = this.texInfo?.images[index];
    if (!image || !image.exists || !this.options.openPath) return;
    try { await this.options.openPath(image.resolved); }
    catch (reason) { this.options.fail(reason); }
  }
}
