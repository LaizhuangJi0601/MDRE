import {
  GlobalWorkerOptions,
  TextLayer,
  getDocument,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type PDFPageProxy,
  type PageViewport,
  type RenderTask,
} from 'pdfjs-dist';
import type { PdfLabels } from './labels';
import { DEFAULT_LABELS, formatLabel, formatPercent, mergeLabels } from './labels';
import { HostRangeTransport, MAX_RANGE_READ } from './range';
import { ThumbnailStrip } from './thumbnails';
import type {
  PdfAssetUrls,
  PdfErrorCode,
  PdfHostFile,
  PdfLabelPatch,
  PdfOpenOptions,
  PdfToolsLabels,
  PdfViewerCallbacks,
  PdfViewerTool,
  PdfViewMode,
  PdfZoomPreset,
} from './types';
import { PdfViewerError } from './types';
import {
  cancelIdle,
  clamp,
  createElement,
  isRenderingCancelled,
  requestIdle,
  toError,
} from './utils';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
/** Step of the +/- buttons, in zoom factor units (5 percentage points). */
export const ZOOM_BUTTON_STEP = 0.05;
/** Step of Ctrl+wheel, in zoom factor units (0.5 percentage point). */
export const ZOOM_WHEEL_STEP = 0.005;
/** Files up to this size are read whole and handed to pdf.js as `data`. */
export const WHOLE_FILE_LIMIT = 16 * 1024 * 1024;
/** Per page canvas pixel budget (width * height). */
const MAX_CANVAS_PIXELS = 16_000_000;
/** Per page canvas maximum side length in device pixels. */
const MAX_CANVAS_SIDE = 8192;
/** Total canvas pixel budget across all pages kept in memory. */
const TOTAL_CANVAS_PIXELS = 48_000_000;
/** Render pages within this many pages of the visible range. */
const RENDER_PADDING = 2;
/** Keep already rendered pages within this many pages of the visible range. */
const KEEP_PADDING = 3;
/** Must match the padding / gap values in viewer.css. */
const PAGE_PADDING = 12;
const PAGE_GAP = 12;
/** Percentages offered by the zoom preset dropdown. */
const ZOOM_PERCENT_PRESETS = [50, 75, 100, 125, 150, 200] as const;

type PageSize = { width: number; height: number };

type PageRenderState = {
  canvas: HTMLCanvasElement | null;
  task: RenderTask | null;
  key: string | null;
};

/** One pdf.js text layer (selectable text) belonging to a page element. */
type PageTextState = {
  layer: TextLayer | null;
  container: HTMLDivElement | null;
  key: string | null;
  pending: Promise<HTMLDivElement | null> | null;
};

type StatusState =
  | { kind: 'hidden' }
  | { kind: 'loading'; percent: number | null }
  | { kind: 'error'; code: PdfErrorCode; detail: string };

type Anchor = { index: number; yRatio: number; xRatio: number };

type MenuAction = 'copy-selection' | 'select-page' | 'copy-page' | 'copy-document';

const TOOLS_LABELS_EN: Readonly<PdfToolsLabels> = Object.freeze({
  toolbar: 'Viewer tools',
  zoomPreset: 'Zoom preset',
  presetCustom: 'Custom',
  presetFitWidth: 'Fit width',
  presetFitPage: 'Fit page',
  presetActual: 'Actual size',
  viewMode: 'Page layout',
  viewSingle: 'Single page view',
  viewSpread: 'Two-page view',
  tool: 'Pointer tool',
  toolSelect: 'Text selection tool',
  toolHand: 'Hand tool (drag to pan)',
  menu: 'Page actions',
  menuCopy: 'Copy selected text',
  menuSelectAllPage: 'Select all on this page',
  menuCopyPage: 'Copy page text',
  menuCopyDocument: 'Copy all text',
  shortcutCopy: 'Ctrl+C',
});

const TOOLS_LABELS_ZH: Readonly<PdfToolsLabels> = Object.freeze({
  toolbar: '查看工具',
  zoomPreset: '缩放比例',
  presetCustom: '自定义',
  presetFitWidth: '适合宽度',
  presetFitPage: '适合页面',
  presetActual: '实际大小',
  viewMode: '页面视图',
  viewSingle: '单页视图',
  viewSpread: '双页视图',
  tool: '指针工具',
  toolSelect: '文本选择工具',
  toolHand: '抓手工具（拖动平移）',
  menu: '页面操作',
  menuCopy: '复制所选文本',
  menuSelectAllPage: '全选本页文本',
  menuCopyPage: '复制本页文本',
  menuCopyDocument: '复制全文',
  shortcutCopy: 'Ctrl+C',
});

/**
 * Pick built in Chinese tool labels for Chinese documents (the MarkFlow shell
 * is `zh-CN`) and English labels otherwise. Hosts can still override them.
 */
export function defaultToolsLabels(lang?: string): PdfToolsLabels {
  let language = lang;
  if (language === undefined) {
    language =
      typeof document !== 'undefined' && document.documentElement
        ? document.documentElement.lang
        : '';
  }
  const source = /^zh/i.test(language || '') ? TOOLS_LABELS_ZH : TOOLS_LABELS_EN;
  return { ...source };
}

function mergeToolsLabels(patch: Partial<PdfToolsLabels> | null | undefined): PdfToolsLabels {
  const labels = defaultToolsLabels();
  if (!patch) {
    return labels;
  }
  for (const key of Object.keys(labels) as (keyof PdfToolsLabels)[]) {
    const value = patch[key];
    if (typeof value === 'string' && value) {
      labels[key] = value;
    }
  }
  return { ...labels };
}

type IconKind = 'text' | 'hand' | 'single' | 'spread';

function createToolIcon(kind: IconKind): SVGSVGElement {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const addPath = (data: string): SVGPathElement => {
    const path = document.createElementNS(namespace, 'path');
    path.setAttribute('d', data);
    svg.appendChild(path);
    return path;
  };
  if (kind === 'hand') {
    // Material "pan tool" glyph, filled with the current text color.
    svg.setAttribute('fill', 'currentColor');
    addPath(
      'M10 11.5V3.5a1.5 1.5 0 0 1 3 0V10h.5V2.5a1.5 1.5 0 0 1 3 0V10h.5V4.5a1.5 1.5 0 0 1 3 0V10h.5V7a1.5 1.5 0 0 1 3 0v9.5A5.5 5.5 0 0 1 18 22h-3.2a5 5 0 0 1-3.6-1.5l-4.6-4.6a1.6 1.6 0 0 1 2.3-2.3L10 14.5V11.5z',
    );
    return svg;
  }
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (kind === 'text') {
    addPath('M8 4h8M12 4v16M8 20h8M14.5 11h-5M12 8.5v5');
  } else if (kind === 'single') {
    addPath('M5 3.5h14v17H5zM9 3.5v17');
  } else {
    addPath('M3 3.5h8v17H3zM13 3.5h8v17h-8z');
  }
  return svg;
}

/**
 * Self contained continuous scrolling PDF viewer built on pdf.js.
 *
 * The class owns a DOM subtree inside the given host element and never
 * touches the rest of the document. All host capabilities (file bytes,
 * asset URLs, labels, theme) are injected.
 */
export class PdfViewer {
  private readonly host: HTMLElement;
  private readonly assets: PdfAssetUrls;
  private readonly callbacks: PdfViewerCallbacks;

  private readonly root: HTMLDivElement;
  private readonly scrollEl: HTMLDivElement;
  private readonly pagesEl: HTMLDivElement;
  private readonly hud: HTMLDivElement;
  private readonly pageIndicator: HTMLSpanElement;
  private readonly zoomOutButton: HTMLButtonElement;
  private readonly zoomValue: HTMLSpanElement;
  private readonly zoomInButton: HTMLButtonElement;
  private readonly presetSelect: HTMLSelectElement;
  private readonly presetCustomOption: HTMLOptionElement;
  private readonly viewToggleButton: HTMLButtonElement;
  private readonly toolGroup: HTMLDivElement;
  private readonly selectToolButton: HTMLButtonElement;
  private readonly handToolButton: HTMLButtonElement;
  private readonly menu: HTMLDivElement;
  private menuItems: HTMLButtonElement[] = [];
  private readonly status: HTMLDivElement;
  private readonly statusText: HTMLDivElement;
  private readonly statusDetail: HTMLDivElement;
  private readonly progressTrack: HTMLDivElement;
  private readonly progressBar: HTMLDivElement;

  private labels: PdfLabels = { ...DEFAULT_LABELS };
  private toolsLabels: PdfToolsLabels = defaultToolsLabels();
  private statusState: StatusState = { kind: 'hidden' };

  private destroyed = false;
  private generation = 0;
  private renderToken = 0;
  private file: PdfHostFile | null = null;
  private loadingTask: PDFDocumentLoadingTask | null = null;
  private doc: PDFDocumentProxy | null = null;
  private transport: HostRangeTransport | null = null;
  private pages = 0;
  private currentPage = 0;
  private zoom = 1;
  private dpr = 1;
  private viewMode: PdfViewMode = 'single';
  private tool: PdfViewerTool = 'select';
  /** Preset currently reflected by the dropdown; `null` means custom zoom. */
  private activePreset: PdfZoomPreset | null = null;

  private baseWidth = 612;
  private baseHeight = 792;
  private readonly pageSizes: PageSize[] = [];
  private readonly offsets: number[] = [];
  private maxPageWidth = 0;

  private readonly pageEls: HTMLDivElement[] = [];
  private readonly pageStates: PageRenderState[] = [];
  private readonly textStates: PageTextState[] = [];
  private readonly spreadRows: HTMLDivElement[] = [];
  private readonly visiblePages = new Set<number>();
  private readonly pendingRenders = new Set<number>();

  private observer: IntersectionObserver | null = null;
  private renderRange: [number, number] = [0, 0];
  private renderPumping = false;
  private renderIdle: ReturnType<typeof requestIdle> | null = null;
  private scrollRaf = 0;
  private anchorRaf = 0;

  private dprMedia: MediaQueryList | null = null;
  private dprListener: (() => void) | null = null;

  private thumbHost: HTMLElement | null = null;
  private thumbStrip: ThumbnailStrip | null = null;

  private menuOpen = false;
  private menuDismissBound = false;
  private panning = false;
  private panPointerId = -1;
  private panStart = { x: 0, y: 0, left: 0, top: 0 };

  private progress = { loaded: 0, total: null as number | null };

  constructor(host: HTMLElement, assets: PdfAssetUrls, callbacks: PdfViewerCallbacks = {}) {
    this.host = host;
    this.assets = assets;
    this.callbacks = callbacks;
    this.dpr = window.devicePixelRatio || 1;

    host.classList.add('mdre-pdf-host');
    this.root = createElement('div', 'mdre-pdf-viewer');
    this.scrollEl = createElement('div', 'mdre-pdf-scroll', this.root);
    this.scrollEl.tabIndex = 0;
    this.pagesEl = createElement('div', 'mdre-pdf-pages', this.scrollEl);

    this.hud = createElement('div', 'mdre-pdf-hud', this.root);
    this.hud.hidden = true;
    this.hud.setAttribute('role', 'toolbar');
    this.hud.setAttribute('aria-label', this.toolsLabels.toolbar);
    this.pageIndicator = createElement('span', 'mdre-pdf-page-indicator', this.hud);
    this.pageIndicator.setAttribute('aria-live', 'polite');
    this.zoomOutButton = createElement('button', 'mdre-pdf-zoom-button', this.hud);
    this.zoomOutButton.type = 'button';
    this.zoomOutButton.textContent = '\u2212';
    this.zoomValue = createElement('span', 'mdre-pdf-zoom-value', this.hud);
    this.zoomInButton = createElement('button', 'mdre-pdf-zoom-button', this.hud);
    this.zoomInButton.type = 'button';
    this.zoomInButton.textContent = '+';

    this.presetSelect = createElement('select', 'mdre-pdf-select', this.hud);
    this.presetSelect.setAttribute('aria-label', this.toolsLabels.zoomPreset);
    this.presetCustomOption = document.createElement('option');
    this.presetCustomOption.value = 'custom';
    this.presetCustomOption.textContent = this.toolsLabels.presetCustom;
    this.presetSelect.appendChild(this.presetCustomOption);
    const presetOptions: Array<{ value: string; label: string }> = [
      { value: 'fit-width', label: this.toolsLabels.presetFitWidth },
      { value: 'fit-page', label: this.toolsLabels.presetFitPage },
      { value: 'actual', label: this.toolsLabels.presetActual },
    ];
    for (const item of presetOptions) {
      const option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.label;
      this.presetSelect.appendChild(option);
    }
    for (const percent of ZOOM_PERCENT_PRESETS) {
      const option = document.createElement('option');
      option.value = String(percent);
      option.textContent = `${percent}%`;
      this.presetSelect.appendChild(option);
    }

    createElement('span', 'mdre-pdf-tool-separator', this.hud);
    this.viewToggleButton = this.createToolButton('mdre-pdf-view-toggle', 'spread', 'viewMode');
    createElement('span', 'mdre-pdf-tool-separator', this.hud);
    this.toolGroup = createElement('div', 'mdre-pdf-tool-group', this.hud);
    this.toolGroup.setAttribute('role', 'group');
    this.toolGroup.setAttribute('aria-label', this.toolsLabels.tool);
    this.selectToolButton = this.createToolButton(
      'mdre-pdf-tool-button',
      'text',
      'toolSelect',
      this.toolGroup,
    );
    this.handToolButton = this.createToolButton(
      'mdre-pdf-tool-button',
      'hand',
      'toolHand',
      this.toolGroup,
    );

    this.menu = createElement('div', 'mdre-pdf-menu', this.root);
    this.menu.hidden = true;
    this.menu.setAttribute('role', 'menu');
    this.menu.setAttribute('aria-label', this.toolsLabels.menu);
    this.menu.addEventListener('click', this.handleMenuClick);
    this.menu.addEventListener('mousedown', this.handleMenuMouseDown);
    this.menu.addEventListener('keydown', this.handleMenuKeyDown);
    this.buildMenuItems();

    this.status = createElement('div', 'mdre-pdf-status', this.root);
    this.status.hidden = true;
    this.status.setAttribute('role', 'status');
    createElement('div', 'mdre-pdf-spinner', this.status);
    this.statusText = createElement('div', 'mdre-pdf-status-text', this.status);
    this.statusDetail = createElement('div', 'mdre-pdf-status-detail', this.status);
    this.progressTrack = createElement('div', 'mdre-pdf-progress', this.status);
    this.progressBar = createElement('div', 'mdre-pdf-progress-bar', this.progressTrack);

    host.appendChild(this.root);

    this.root.addEventListener('wheel', this.handleWheel, { passive: false });
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.scrollEl.addEventListener('contextmenu', this.handleContextMenu);
    this.scrollEl.addEventListener('pointerdown', this.handlePointerDown);
    this.scrollEl.addEventListener('pointermove', this.handlePointerMove);
    this.scrollEl.addEventListener('pointerup', this.handlePointerUp);
    this.scrollEl.addEventListener('pointercancel', this.handlePointerUp);
    this.zoomInButton.addEventListener('click', this.handleZoomIn);
    this.zoomOutButton.addEventListener('click', this.handleZoomOut);
    this.presetSelect.addEventListener('change', this.handlePresetChange);
    this.viewToggleButton.addEventListener('click', this.handleViewToggle);
    this.selectToolButton.addEventListener('click', this.handleSelectTool);
    this.handToolButton.addEventListener('click', this.handleHandTool);
    this.watchDevicePixelRatio();
    this.updateHud();
    this.updateToolsUi();
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /**
   * Open a PDF file. Resolves once the document is ready. Document level
   * failures (invalid / encrypted PDFs, read errors) are reported through
   * `callbacks.onError` and do not reject the returned promise.
   */
  async open(file: PdfHostFile, opts: PdfOpenOptions = {}): Promise<void> {
    if (this.destroyed) {
      throw new PdfViewerError('destroyed', 'PdfViewer has been destroyed.');
    }
    this.close();
    const generation = ++this.generation;
    this.file = file;
    const total = Number(file && file.length);
    if (!file || !Number.isFinite(total) || total <= 0) {
      this.failOpen(generation, new PdfViewerError('invalid', this.labels.errorInvalid));
      return;
    }
    const requestedZoom =
      typeof opts.zoom === 'number' && Number.isFinite(opts.zoom)
        ? clamp(opts.zoom, MIN_ZOOM, MAX_ZOOM)
        : clamp(this.zoom, MIN_ZOOM, MAX_ZOOM);
    this.zoom = requestedZoom;
    this.progress = { loaded: 0, total: null };
    this.statusState = { kind: 'loading', percent: null };
    this.renderStatus();

    try {
      const task = await this.createLoadingTask(file, total, generation);
      if (!task || generation !== this.generation) {
        return;
      }
      this.loadingTask = task;
      task.onProgress = (params: { loaded: number; total: number }) => {
        if (generation !== this.generation) {
          return;
        }
        this.reportProgress(params.loaded, params.total);
      };
      let doc: PDFDocumentProxy;
      try {
        doc = await task.promise;
      } catch (error) {
        if (generation === this.generation) {
          this.failOpen(generation, error);
        }
        return;
      }
      if (generation !== this.generation) {
        void doc.destroy().catch(() => undefined);
        return;
      }
      this.doc = doc;
      this.pages = doc.numPages;
      const firstPage = await doc.getPage(1);
      if (generation !== this.generation || !this.doc) {
        return;
      }
      const firstViewport = firstPage.getViewport({ scale: 1 });
      this.baseWidth = firstViewport.width;
      this.baseHeight = firstViewport.height;
      this.pageSizes.length = 0;
      for (let i = 0; i < this.pages; i += 1) {
        this.pageSizes.push({ width: this.baseWidth, height: this.baseHeight });
      }
      this.buildPageElements();
      this.layoutPages();
      this.currentPage = 0;
      this.activePreset = Math.abs(this.zoom - 1) < 1e-6 ? 'actual' : null;
      this.statusState = { kind: 'hidden' };
      this.renderStatus();
      this.attachObserver();
      this.goToPage(opts.page ?? 1);
      this.updateHud();
      this.startThumbnails();
      this.callbacks.onDocumentReady?.({ pages: this.pages });
      this.callbacks.onZoomChange?.(this.zoom);
      // `goToPage` above already reported the initial page through onPageChange.
      this.refreshRenderWindow();
      this.queueAroundCurrent();
    } catch (error) {
      if (generation === this.generation) {
        this.failOpen(generation, error);
      }
    }
  }

  /** Close the current document but keep the viewer instance usable. */
  close(): void {
    if (this.destroyed) {
      return;
    }
    const hadDocument = this.doc !== null || this.pages > 0;
    this.generation += 1;
    this.stopPageWork();
    this.closeMenu();
    this.stopPanning();
    this.thumbStrip?.destroy();
    this.thumbStrip = null;
    const doc = this.doc;
    this.doc = null;
    if (doc) {
      void doc.destroy().catch(() => undefined);
    }
    const task = this.loadingTask;
    this.loadingTask = null;
    if (task) {
      void task.destroy().catch(() => undefined);
    }
    this.transport?.abort();
    this.transport = null;
    this.file = null;
    this.pages = 0;
    this.currentPage = 0;
    this.pageSizes.length = 0;
    this.offsets.length = 0;
    this.pageEls.length = 0;
    this.pageStates.length = 0;
    this.textStates.length = 0;
    this.spreadRows.length = 0;
    this.visiblePages.clear();
    this.pendingRenders.clear();
    this.pagesEl.replaceChildren();
    this.progress = { loaded: 0, total: null };
    this.statusState = { kind: 'hidden' };
    this.activePreset = null;
    this.renderStatus();
    this.hud.hidden = true;
    this.updateToolsUi();
    if (hadDocument) {
      this.callbacks.onPageChange?.(0, 0);
    }
  }

  /** Tear down the viewer completely: no listeners, observers or DOM remain. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.close();
    this.unmountThumbnails();
    this.unwatchDevicePixelRatio();
    this.root.removeEventListener('wheel', this.handleWheel);
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.scrollEl.removeEventListener('contextmenu', this.handleContextMenu);
    this.scrollEl.removeEventListener('pointerdown', this.handlePointerDown);
    this.scrollEl.removeEventListener('pointermove', this.handlePointerMove);
    this.scrollEl.removeEventListener('pointerup', this.handlePointerUp);
    this.scrollEl.removeEventListener('pointercancel', this.handlePointerUp);
    this.zoomInButton.removeEventListener('click', this.handleZoomIn);
    this.zoomOutButton.removeEventListener('click', this.handleZoomOut);
    this.presetSelect.removeEventListener('change', this.handlePresetChange);
    this.viewToggleButton.removeEventListener('click', this.handleViewToggle);
    this.selectToolButton.removeEventListener('click', this.handleSelectTool);
    this.handToolButton.removeEventListener('click', this.handleHandTool);
    this.menu.removeEventListener('click', this.handleMenuClick);
    this.menu.removeEventListener('mousedown', this.handleMenuMouseDown);
    this.menu.removeEventListener('keydown', this.handleMenuKeyDown);
    this.menu.remove();
    if (this.scrollRaf) {
      window.cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = 0;
    }
    if (this.anchorRaf) {
      window.cancelAnimationFrame(this.anchorRaf);
      this.anchorRaf = 0;
    }
    this.root.remove();
    this.host.classList.remove('mdre-pdf-host');
    this.destroyed = true;
  }

  /** Set the zoom factor (clamped to 0.1 - 4). */
  setZoom(zoom: number): void {
    if (this.destroyed || !Number.isFinite(zoom)) {
      return;
    }
    const next = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    this.activePreset = null;
    if (Math.abs(next - this.zoom) < 1e-6) {
      this.updateHud();
      return;
    }
    const anchor = this.pages > 0 ? this.captureAnchor() : null;
    this.zoom = next;
    if (this.pages > 0) {
      this.layoutPages();
      this.invalidateRenders();
      this.updateHud();
      this.restoreAnchorSoon(anchor);
      this.refreshRenderWindow();
      this.queueAroundCurrent();
    }
    this.callbacks.onZoomChange?.(this.zoom);
  }

  /** Fit the current page width into the viewer width. */
  fitWidth(): void {
    if (this.destroyed || !this.baseWidth || !this.scrollEl) return;
    const available = Math.max(120, this.scrollEl.clientWidth - PAGE_PADDING * 2);
    const pageWidth = this.viewMode === 'spread' ? (available - PAGE_GAP) / 2 : available;
    this.setZoom(clamp(pageWidth / this.baseWidth, MIN_ZOOM, MAX_ZOOM));
    this.activePreset = 'fit-width';
    this.updateHud();
  }

  /** Fit the current page (height and width) into the viewer. */
  fitPage(): void {
    if (this.destroyed || !this.baseWidth || !this.baseHeight || !this.scrollEl) return;
    const availableWidth = Math.max(120, this.scrollEl.clientWidth - PAGE_PADDING * 2);
    const availableHeight = Math.max(120, this.scrollEl.clientHeight - PAGE_PADDING * 2);
    const pageWidth =
      this.viewMode === 'spread' ? (availableWidth - PAGE_GAP) / 2 : availableWidth;
    const scale = Math.min(pageWidth / this.baseWidth, availableHeight / this.baseHeight);
    this.setZoom(clamp(scale, MIN_ZOOM, MAX_ZOOM));
    this.activePreset = 'fit-page';
    this.updateHud();
  }

  /** Apply one of the zoom preset values offered by the toolbar dropdown. */
  setZoomPreset(preset: PdfZoomPreset): void {
    if (this.destroyed) {
      return;
    }
    if (preset === 'fit-width') {
      this.fitWidth();
      return;
    }
    if (preset === 'fit-page') {
      this.fitPage();
      return;
    }
    if (preset === 'actual') {
      this.setZoom(1);
      this.activePreset = 'actual';
      this.updateHud();
      return;
    }
    if (typeof preset === 'number' && Number.isFinite(preset)) {
      this.setZoom(preset / 100);
      this.activePreset = preset;
      this.updateHud();
    }
  }

  /** Zoom in by 5 percentage points. */
  zoomIn(): void {
    this.setZoom(roundZoom(this.zoom + ZOOM_BUTTON_STEP));
  }

  /** Zoom out by 5 percentage points. */
  zoomOut(): void {
    this.setZoom(roundZoom(this.zoom - ZOOM_BUTTON_STEP));
  }

  /** Switch the continuous layout between one and two pages per row. */
  setViewMode(mode: PdfViewMode): void {
    if (this.destroyed || (mode !== 'single' && mode !== 'spread')) {
      return;
    }
    if (this.viewMode === mode) {
      return;
    }
    this.closeMenu();
    this.stopPanning();
    this.viewMode = mode;
    this.syncViewModeDom();
    if (this.pages > 0) {
      const target = clamp(this.currentPage || 1, 1, this.pages);
      const preset = this.activePreset;
      this.layoutPages();
      // Park the scroll position on the current page in the new layout so a
      // "fit" preset computes its zoom anchor from the right place.
      this.scrollEl.scrollTop = Math.max(0, (this.offsets[target - 1] ?? 0) - PAGE_PADDING);
      // A "fit width / fit page" preset keeps its meaning after the layout
      // change: recompute it for one or two pages per row.
      if (preset === 'fit-width') {
        this.fitWidth();
      } else if (preset === 'fit-page') {
        this.fitPage();
      }
      // Keep the current page in view (and keep it reported as current).
      this.scrollEl.scrollTop = Math.max(0, (this.offsets[target - 1] ?? 0) - PAGE_PADDING);
      if (this.viewMode === 'spread') {
        this.setCurrentPage(target);
      }
      this.updateCurrentPage();
      this.updateHud();
      this.refreshRenderWindow();
      this.queueAroundCurrent();
    } else {
      this.updateHud();
    }
    this.callbacks.onViewModeChange?.(mode);
  }

  /** Current layout mode (`single` or `spread`). */
  getViewMode(): PdfViewMode {
    return this.viewMode;
  }

  /** Switch between the text selection tool and the hand (pan) tool. */
  setTool(tool: PdfViewerTool): void {
    if (this.destroyed || (tool !== 'select' && tool !== 'hand')) {
      return;
    }
    if (this.tool === tool) {
      return;
    }
    this.closeMenu();
    this.stopPanning();
    this.tool = tool;
    if (tool === 'hand') {
      this.clearViewerSelection();
    }
    this.root.classList.toggle('is-hand-tool', tool === 'hand');
    this.updateToolsUi();
    this.callbacks.onToolChange?.(tool);
  }

  /** Active pointer tool (`select` or `hand`). */
  getTool(): PdfViewerTool {
    return this.tool;
  }

  /** Merge host provided labels over the built in English defaults. */
  setLabels(labels: PdfLabelPatch): void {
    this.labels = mergeLabels(labels);
    for (let i = 0; i < this.pageEls.length; i += 1) {
      this.pageEls[i].setAttribute('aria-label', formatLabel(this.labels.page, { page: i + 1 }));
    }
    this.thumbStrip?.updateLabels(this.labels);
    this.updateHud();
    this.renderStatus();
  }

  /**
   * Merge host provided tool labels (toolbar and context menu) over the
   * language dependent defaults.
   */
  setToolsLabels(labels: Partial<PdfToolsLabels>): void {
    this.toolsLabels = mergeToolsLabels(labels);
    this.applyToolsLabels();
  }

  /**
   * Copy the current viewer text selection to the clipboard. Resolves `false`
   * when there is no selection inside the viewer or the clipboard is blocked.
   */
  async copySelectedText(): Promise<boolean> {
    const text = this.viewerSelectionText();
    if (!text.trim()) {
      return false;
    }
    return this.copyText(text);
  }

  /**
   * Select the whole text layer of the current page, so that Ctrl+C (or the
   * context menu) copies it. The page text layer is created on demand.
   */
  async selectAllOnPage(): Promise<boolean> {
    if (this.pages <= 0) {
      return false;
    }
    const index = clamp((this.currentPage || 1) - 1, 0, this.pages - 1);
    const container = await this.ensureTextLayer(index);
    if (!container || this.destroyed) {
      return false;
    }
    const selection = window.getSelection();
    if (!selection) {
      return false;
    }
    this.scrollEl.focus({ preventScroll: true });
    const range = document.createRange();
    // Select from the first to the last text run so the highlight does not
    // cover the empty padding of the text layer container.
    const runs = container.querySelectorAll('span[role="presentation"]');
    if (runs.length > 0) {
      range.setStartBefore(runs[0]);
      range.setEndAfter(runs[runs.length - 1]);
    } else {
      range.selectNodeContents(container);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }

  /** Copy the text of the current page (independent from the DOM selection). */
  async copyPageText(): Promise<boolean> {
    if (this.pages <= 0) {
      return false;
    }
    const index = clamp((this.currentPage || 1) - 1, 0, this.pages - 1);
    const text = await this.extractPageText(index);
    if (!text) {
      return false;
    }
    return this.copyText(text);
  }

  /** Copy the text of every page, separated by blank lines (async). */
  async copyDocumentText(): Promise<boolean> {
    const doc = this.doc;
    if (!doc || this.pages <= 0) {
      return false;
    }
    const chunks: string[] = [];
    for (let i = 0; i < this.pages; i += 1) {
      if (this.destroyed || this.doc !== doc) {
        return false;
      }
      const text = await this.extractPageText(i);
      if (text) {
        chunks.push(text);
      }
    }
    if (chunks.length === 0) {
      return false;
    }
    return this.copyText(chunks.join('\n\n'));
  }

  /** Scroll to a 1-based page. */
  goToPage(page: number): void {
    if (this.pages <= 0) {
      return;
    }
    // An explicit jump wins over a pending zoom anchor restore.
    if (this.anchorRaf) {
      window.cancelAnimationFrame(this.anchorRaf);
      this.anchorRaf = 0;
    }
    const target = clamp(Math.round(page), 1, this.pages);
    const top = this.offsets[target - 1] ?? 0;
    this.scrollEl.scrollTop = Math.max(0, top - PAGE_PADDING);
    if (this.viewMode === 'spread' && target !== this.currentPage) {
      // Two pages share a scroll offset: keep the requested page current.
      this.setCurrentPage(target);
    }
    this.updateCurrentPage();
    this.queueAroundCurrent();
  }

  /** Current page, 1-based; 0 when no document is open. */
  getPage(): number {
    return this.currentPage;
  }

  /** Number of pages of the open document; 0 when no document is open. */
  getPages(): number {
    return this.pages;
  }

  /** Current zoom factor (0.1 - 4). */
  getZoom(): number {
    return this.zoom;
  }

  /** Mount the thumbnail sidebar into the given host element. */
  mountThumbnails(host: HTMLElement): void {
    if (this.destroyed) {
      return;
    }
    if (host === this.thumbHost && this.thumbStrip) {
      this.thumbStrip.updateLabels(this.labels);
      this.thumbStrip.setActive(this.currentPage || 1);
      return;
    }
    this.unmountThumbnails();
    this.thumbHost = host;
    host.classList.add('mdre-pdf-thumbs-host');
    this.startThumbnails();
  }

  /** Remove the thumbnail sidebar and stop all thumbnail work. */
  unmountThumbnails(): void {
    this.thumbStrip?.destroy();
    this.thumbStrip = null;
    if (this.thumbHost) {
      this.thumbHost.classList.remove('mdre-pdf-thumbs-host');
      this.thumbHost = null;
    }
  }

  // ------------------------------------------------------------------
  // Loading
  // ------------------------------------------------------------------

  private async createLoadingTask(
    file: PdfHostFile,
    total: number,
    generation: number,
  ): Promise<PDFDocumentLoadingTask | null> {
    if (this.assets.worker) {
      GlobalWorkerOptions.workerSrc = this.assets.worker;
    }
    const base = {
      cMapUrl: this.assets.cMap ? withTrailingSlash(this.assets.cMap) : undefined,
      cMapPacked: true,
      standardFontDataUrl: this.assets.standardFonts
        ? withTrailingSlash(this.assets.standardFonts)
        : undefined,
      isEvalSupported: false,
      rangeChunkSize: 1024 * 1024,
    };
    if (total <= WHOLE_FILE_LIMIT) {
      const data = await this.readWholeFile(file, total, generation);
      if (!data || generation !== this.generation) {
        return null;
      }
      return getDocument({ ...base, data, length: total });
    }
    const initialLength = Math.min(MAX_RANGE_READ, total);
    let initialData: Uint8Array | null = null;
    try {
      const chunk = await file.readRange(0, initialLength);
      if (generation !== this.generation) {
        return null;
      }
      if (chunk instanceof Uint8Array && chunk.length > 0) {
        initialData = chunk;
        this.reportProgress(chunk.length, total);
      }
    } catch (error) {
      throw new PdfViewerError('read', this.labels.errorRead, { cause: error });
    }
    const transport = new HostRangeTransport(file, initialData, {
      onProgress: (loaded, bytesTotal) => {
        if (generation === this.generation) {
          this.reportProgress(loaded, bytesTotal);
        }
      },
      onError: (error) => {
        if (generation === this.generation) {
          this.failOpen(generation, new PdfViewerError('read', this.labels.errorRead, { cause: error }));
        }
      },
    });
    this.transport = transport;
    return getDocument({
      ...base,
      range: transport,
      length: total,
      disableAutoFetch: true,
    });
  }

  private async readWholeFile(
    file: PdfHostFile,
    total: number,
    generation: number,
  ): Promise<Uint8Array | null> {
    const data = new Uint8Array(total);
    let offset = 0;
    while (offset < total) {
      if (generation !== this.generation) {
        return null;
      }
      const size = Math.min(MAX_RANGE_READ, total - offset);
      let chunk: Uint8Array;
      try {
        chunk = await file.readRange(offset, offset + size);
      } catch (error) {
        throw new PdfViewerError('read', this.labels.errorRead, { cause: error });
      }
      if (!(chunk instanceof Uint8Array) || chunk.length === 0) {
        throw new PdfViewerError('read', this.labels.errorRead);
      }
      if (generation !== this.generation) {
        return null;
      }
      const copyLength = Math.min(chunk.length, size);
      data.set(chunk.subarray(0, copyLength), offset);
      offset += copyLength;
      this.reportProgress(offset, total);
    }
    return data;
  }

  private reportProgress(loaded: number, total: number | null | undefined): void {
    if (!Number.isFinite(loaded)) {
      return;
    }
    const normalizedTotal =
      typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total) : null;
    let normalizedLoaded = Math.max(0, Math.floor(loaded));
    if (normalizedTotal !== null) {
      normalizedLoaded = Math.min(normalizedLoaded, normalizedTotal);
    }
    const previous = this.progress;
    if (previous.total === normalizedTotal && normalizedLoaded <= previous.loaded) {
      return;
    }
    this.progress = { loaded: normalizedLoaded, total: normalizedTotal };
    if (this.statusState.kind === 'loading') {
      this.statusState = {
        kind: 'loading',
        percent: normalizedTotal ? normalizedLoaded / normalizedTotal : null,
      };
      this.renderStatus();
    }
    this.callbacks.onProgress?.(normalizedLoaded, normalizedTotal);
  }

  private failOpen(generation: number, error: unknown): void {
    if (generation !== this.generation) {
      return;
    }
    const wrapped = this.toViewerError(error);
    this.statusState = { kind: 'error', code: wrapped.code, detail: wrapped.message };
    this.renderStatus();
    this.hud.hidden = true;
    this.pages = 0;
    this.currentPage = 0;
    this.doc = null;
    this.pageEls.length = 0;
    this.pageStates.length = 0;
    this.textStates.length = 0;
    this.spreadRows.length = 0;
    this.pageSizes.length = 0;
    this.offsets.length = 0;
    this.visiblePages.clear();
    this.pendingRenders.clear();
    this.pagesEl.replaceChildren();
    const task = this.loadingTask;
    this.loadingTask = null;
    if (task) {
      void task.destroy().catch(() => undefined);
    }
    this.transport?.abort();
    this.transport = null;
    this.callbacks.onError?.(wrapped);
  }

  private toViewerError(error: unknown): PdfViewerError {
    if (error instanceof PdfViewerError) {
      return error;
    }
    const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : '';
    let code: PdfErrorCode = 'unknown';
    let message = this.labels.errorUnknown;
    if (name === 'PasswordException') {
      code = 'password';
      message = this.labels.errorPassword;
    } else if (
      name === 'InvalidPDFException' ||
      name === 'MissingPDFException' ||
      name === 'UnexpectedResponseException'
    ) {
      code = 'invalid';
      message = this.labels.errorInvalid;
    } else if (name === 'AbortException') {
      code = 'unknown';
      message = this.labels.errorUnknown;
    }
    const wrapped = new PdfViewerError(code, message, { cause: error });
    return wrapped;
  }

  // ------------------------------------------------------------------
  // Layout
  // ------------------------------------------------------------------

  private buildPageElements(): void {
    this.pageEls.length = 0;
    this.pageStates.length = 0;
    this.textStates.length = 0;
    for (let i = 0; i < this.pages; i += 1) {
      const el = document.createElement('div');
      el.className = 'mdre-pdf-page';
      el.dataset.page = String(i + 1);
      el.setAttribute('role', 'region');
      el.setAttribute('aria-label', formatLabel(this.labels.page, { page: i + 1 }));
      this.pageEls.push(el);
      this.pageStates.push({ canvas: null, task: null, key: null });
      this.textStates.push({ layer: null, container: null, key: null, pending: null });
    }
    this.syncViewModeDom();
    this.offsets.length = this.pages;
  }

  /** Rebuild the page DOM for the current layout mode (single / spread). */
  private syncViewModeDom(): void {
    this.spreadRows.length = 0;
    this.pagesEl.dataset.viewMode = this.viewMode;
    if (this.pages <= 0) {
      this.pagesEl.replaceChildren();
      return;
    }
    const fragment = document.createDocumentFragment();
    if (this.viewMode === 'spread') {
      for (let i = 0; i < this.pages; i += 2) {
        const row = document.createElement('div');
        row.className = 'mdre-pdf-spread';
        row.dataset.spread = String(i / 2);
        row.setAttribute('role', 'presentation');
        row.append(this.pageEls[i]);
        if (i + 1 < this.pages) {
          row.append(this.pageEls[i + 1]);
        }
        fragment.appendChild(row);
        this.spreadRows.push(row);
      }
    } else {
      for (const el of this.pageEls) {
        fragment.appendChild(el);
      }
    }
    this.pagesEl.replaceChildren(fragment);
  }

  private layoutPages(): void {
    const zoom = this.zoom;
    let top = PAGE_PADDING;
    let maxWidth = 0;
    const applySize = (index: number, width: number, height: number): void => {
      const el = this.pageEls[index];
      if (el) {
        el.style.width = `${width}px`;
        el.style.height = `${height}px`;
      }
    };
    if (this.viewMode === 'spread') {
      for (let row = 0; row < this.spreadRows.length; row += 1) {
        const first = row * 2;
        const last = Math.min(this.pages - 1, first + 1);
        let rowWidth = 0;
        let rowHeight = 0;
        for (let i = first; i <= last; i += 1) {
          const size = this.pageSizes[i];
          if (!size) {
            continue;
          }
          const width = size.width * zoom;
          const height = size.height * zoom;
          this.offsets[i] = top;
          applySize(i, width, height);
          rowWidth += (i === first ? 0 : PAGE_GAP) + width;
          if (height > rowHeight) {
            rowHeight = height;
          }
        }
        top += rowHeight + PAGE_GAP;
        if (rowWidth > maxWidth) {
          maxWidth = rowWidth;
        }
      }
    } else {
      for (let i = 0; i < this.pages; i += 1) {
        const size = this.pageSizes[i];
        if (!size) {
          continue;
        }
        const width = size.width * zoom;
        const height = size.height * zoom;
        this.offsets[i] = top;
        applySize(i, width, height);
        top += height + PAGE_GAP;
        if (width > maxWidth) {
          maxWidth = width;
        }
      }
    }
    this.maxPageWidth = maxWidth;
  }

  /** Top offset and height of the row (a single page or a spread) at `index`. */
  private rowTopAndHeight(index: number): { top: number; height: number } {
    if (this.viewMode === 'spread') {
      const row = Math.floor(index / 2);
      const first = row * 2;
      const last = Math.min(this.pages - 1, first + 1);
      let height = 0;
      for (let i = first; i <= last; i += 1) {
        const size = this.pageSizes[i];
        if (size) {
          height = Math.max(height, size.height * this.zoom);
        }
      }
      return { top: this.offsets[first] ?? 0, height: height || this.baseHeight * this.zoom };
    }
    const size = this.pageSizes[index];
    return {
      top: this.offsets[index] ?? 0,
      height: (size?.height ?? this.baseHeight) * this.zoom,
    };
  }

  /**
   * A page reported a different size than assumed from page 1. Update the
   * layout, keeping the current scroll position anchored when the changed
   * page is above the viewport.
   */
  private syncPageSize(index: number, width: number, height: number): boolean {
    const size = this.pageSizes[index];
    if (!size || (Math.abs(size.width - width) < 0.01 && Math.abs(size.height - height) < 0.01)) {
      return false;
    }
    const oldHeight = size.height * this.zoom;
    size.width = width;
    size.height = height;
    const newHeight = height * this.zoom;
    const el = this.pageEls[index];
    if (el) {
      el.style.width = `${width * this.zoom}px`;
      el.style.height = `${newHeight}px`;
    }
    // The text layer copies the old page dimensions through `--scale-factor`;
    // drop it and let the render window rebuild it with the new size.
    this.releaseTextLayer(index);
    const anchorPage = this.currentPage - 1;
    if (this.viewMode !== 'spread' && index < anchorPage) {
      this.scrollEl.scrollTop = Math.max(0, this.scrollEl.scrollTop + newHeight - oldHeight);
    }
    this.layoutPages();
    return true;
  }

  private pageIndexAt(contentY: number): number {
    if (this.pages <= 0) {
      return 0;
    }
    let low = 0;
    let high = this.pages - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.offsets[mid] <= contentY) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return low;
  }

  private captureAnchor(): Anchor | null {
    if (this.pages <= 0) {
      return null;
    }
    const center = this.scrollEl.scrollTop + this.scrollEl.clientHeight / 2;
    const index = this.pageIndexAt(center);
    const { top, height } = this.rowTopAndHeight(index);
    const yRatio = height > 0 ? clamp((center - top) / height, 0, 1) : 0;
    const contentWidth = Math.max(this.scrollEl.clientWidth, this.maxPageWidth + PAGE_PADDING * 2);
    const xRatio =
      contentWidth > 0
        ? clamp((this.scrollEl.scrollLeft + this.scrollEl.clientWidth / 2) / contentWidth, 0, 1)
        : 0;
    return { index, yRatio, xRatio };
  }

  private restoreAnchorSoon(anchor: Anchor | null): void {
    if (!anchor) {
      return;
    }
    if (this.anchorRaf) {
      window.cancelAnimationFrame(this.anchorRaf);
    }
    this.anchorRaf = window.requestAnimationFrame(() => {
      this.anchorRaf = 0;
      if (this.pages <= 0 || !this.pageSizes[anchor.index]) {
        return;
      }
      const { top, height } = this.rowTopAndHeight(anchor.index);
      this.scrollEl.scrollTop = Math.max(
        0,
        top + anchor.yRatio * height - this.scrollEl.clientHeight / 2,
      );
      const contentWidth = Math.max(this.scrollEl.clientWidth, this.maxPageWidth + PAGE_PADDING * 2);
      this.scrollEl.scrollLeft = Math.max(
        0,
        anchor.xRatio * contentWidth - this.scrollEl.clientWidth / 2,
      );
      this.updateCurrentPage();
      this.refreshRenderWindow();
    });
  }

  // ------------------------------------------------------------------
  // Visibility / current page
  // ------------------------------------------------------------------

  private attachObserver(): void {
    this.observer?.disconnect();
    if (typeof IntersectionObserver === 'undefined') {
      return;
    }
    this.observer = new IntersectionObserver(this.handleIntersections, {
      root: this.scrollEl,
      threshold: [0, 0.01, 0.5],
    });
    for (const el of this.pageEls) {
      this.observer.observe(el);
    }
  }

  private handleIntersections = (entries: IntersectionObserverEntry[]): void => {
    for (const entry of entries) {
      const target = entry.target as HTMLElement;
      const index = Number(target.dataset.page) - 1;
      if (!Number.isFinite(index) || index < 0) {
        continue;
      }
      if (entry.isIntersecting) {
        this.visiblePages.add(index);
      } else {
        this.visiblePages.delete(index);
      }
    }
    this.refreshRenderWindow();
  };

  private handleScroll = (): void => {
    if (this.menuOpen) {
      this.closeMenu();
    }
    if (this.scrollRaf) {
      return;
    }
    this.scrollRaf = window.requestAnimationFrame(() => {
      this.scrollRaf = 0;
      this.updateCurrentPage();
    });
  };

  private updateCurrentPage(): void {
    if (this.pages <= 0) {
      return;
    }
    const center = this.scrollEl.scrollTop + this.scrollEl.clientHeight / 2;
    const index = this.pageIndexAt(center);
    let page: number;
    if (this.viewMode === 'spread') {
      const rowStart = Math.floor(index / 2) * 2;
      const rowEnd = Math.min(rowStart + 1, this.pages - 1);
      const previous = this.currentPage - 1;
      // Both pages of a spread share one offset: keep the page that was
      // already current when it belongs to the visible spread.
      page = previous >= rowStart && previous <= rowEnd ? this.currentPage : rowStart + 1;
    } else {
      page = index + 1;
    }
    this.setCurrentPage(page);
  }

  private setCurrentPage(page: number): void {
    if (page === this.currentPage) {
      return;
    }
    this.currentPage = page;
    this.updateHud();
    this.thumbStrip?.setActive(page);
    this.callbacks.onPageChange?.(page, this.pages);
    this.queueAroundCurrent();
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  private renderKey(): string {
    return `${this.zoom}|${this.dpr}`;
  }

  private refreshRenderWindow(): void {
    if (this.pages <= 0) {
      return;
    }
    let min = Number.POSITIVE_INFINITY;
    let max = -1;
    for (const index of this.visiblePages) {
      if (index < min) {
        min = index;
      }
      if (index > max) {
        max = index;
      }
    }
    if (max < 0) {
      const fallback = Math.max(0, Math.min(this.pages - 1, (this.currentPage || 1) - 1));
      min = fallback;
      max = fallback;
    }
    const from = Math.max(0, min - RENDER_PADDING);
    const to = Math.min(this.pages - 1, max + RENDER_PADDING);
    this.renderRange = [from, to];
    const keepFrom = Math.max(0, min - KEEP_PADDING);
    const keepTo = Math.min(this.pages - 1, max + KEEP_PADDING);
    const key = this.renderKey();
    for (let i = 0; i < this.pages; i += 1) {
      const state = this.pageStates[i];
      if (!state) {
        continue;
      }
      if (i < keepFrom || i > keepTo) {
        this.releasePage(i);
        continue;
      }
      if (state.task && (i < from || i > to)) {
        state.task.cancel();
      }
    }
    for (let i = from; i <= to; i += 1) {
      const state = this.pageStates[i];
      if (!state || state.task || state.key === key) {
        continue;
      }
      this.pendingRenders.add(i);
    }
    // Pages whose canvas survived a layout change may still miss a text layer
    // (for example after a page size correction released it).
    for (let i = from; i <= to; i += 1) {
      const pageState = this.pageStates[i];
      if (pageState?.canvas && pageState.key === key && !this.textStates[i]?.container) {
        void this.ensureTextLayer(i);
      }
    }
    this.pumpRenders();
  }

  private queueAroundCurrent(): void {
    if (this.pages <= 0 || !this.doc) {
      return;
    }
    const key = this.renderKey();
    const center = Math.max(0, Math.min(this.pages - 1, (this.currentPage || 1) - 1));
    const from = Math.max(0, center - RENDER_PADDING);
    const to = Math.min(this.pages - 1, center + RENDER_PADDING);
    for (let i = from; i <= to; i += 1) {
      const state = this.pageStates[i];
      if (!state || state.task || state.key === key) {
        continue;
      }
      this.pendingRenders.add(i);
    }
    this.pumpRenders();
  }

  private pumpRenders(): void {
    if (this.destroyed || !this.doc || this.renderPumping || this.pendingRenders.size === 0) {
      return;
    }
    this.renderPumping = true;
    this.renderIdle = requestIdle(() => {
      this.renderIdle = null;
      if (this.destroyed || !this.doc) {
        this.renderPumping = false;
        return;
      }
      const index = this.takeNextRender();
      if (index < 0) {
        this.renderPumping = false;
        return;
      }
      void this.renderPage(index, this.renderToken).finally(() => {
        this.renderPumping = false;
        this.pumpRenders();
      });
    }, 120);
  }

  private takeNextRender(): number {
    const key = this.renderKey();
    const center = Math.max(0, (this.currentPage || 1) - 1);
    let best = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const index of this.pendingRenders) {
      const state = this.pageStates[index];
      const inRange = index >= this.renderRange[0] && index <= this.renderRange[1];
      if (!state || state.task || state.key === key || !inRange) {
        this.pendingRenders.delete(index);
        continue;
      }
      const distance = Math.abs(index - center);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = index;
      }
    }
    if (best >= 0) {
      this.pendingRenders.delete(best);
    }
    return best;
  }

  private async renderPage(index: number, token: number): Promise<void> {
    const doc = this.doc;
    const state = this.pageStates[index];
    const el = this.pageEls[index];
    if (!doc || !state || !el || this.destroyed) {
      return;
    }
    let page: PDFPageProxy;
    try {
      page = await doc.getPage(index + 1);
    } catch (error) {
      if (!isRenderingCancelled(error)) {
        this.reportRenderError(error);
      }
      return;
    }
    if (token !== this.renderToken || this.destroyed || !this.doc) {
      return;
    }
    const baseViewport = page.getViewport({ scale: 1 });
    if (this.syncPageSize(index, baseViewport.width, baseViewport.height)) {
      this.refreshRenderWindow();
    }
    const viewport = page.getViewport({ scale: this.zoom });
    const outputScale = canvasOutputScale(viewport, this.dpr);
    // A fresh canvas per render avoids pdf.js' "same canvas in use" guard when
    // a previous render was cancelled but has not settled yet, and it keeps
    // the old bitmap visible until the new one is ready (no blank flash).
    const canvas = document.createElement('canvas');
    canvas.className = 'mdre-pdf-canvas';
    canvas.width = Math.max(1, Math.round(viewport.width * outputScale));
    canvas.height = Math.max(1, Math.round(viewport.height * outputScale));
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    const context = canvas.getContext('2d');
    if (!context) {
      return;
    }
    const key = this.renderKey();
    let task: RenderTask;
    try {
      task = page.render({
        canvasContext: context,
        viewport,
        transform: outputScale === 1 ? undefined : [outputScale, 0, 0, outputScale, 0, 0],
        background: 'rgba(0, 0, 0, 0)',
      });
    } catch (error) {
      if (!isRenderingCancelled(error)) {
        this.reportRenderError(error);
      }
      return;
    }
    el.appendChild(canvas);
    state.task = task;
    try {
      await task.promise;
    } catch (error) {
      if (!isRenderingCancelled(error)) {
        this.reportRenderError(error);
      }
      return;
    } finally {
      if (state.task === task) {
        state.task = null;
      }
      if (!canvas.isConnected || token !== this.renderToken || this.destroyed) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
        return;
      }
    }
    if (token !== this.renderToken || this.destroyed) {
      canvas.remove();
      return;
    }
    const previous = state.canvas;
    state.canvas = canvas;
    if (previous && previous !== canvas) {
      previous.width = 0;
      previous.height = 0;
      previous.remove();
    }
    state.key = key;
    el.classList.add('is-rendered');
    this.enforceCanvasBudget(index);
    // The selectable text layer shares the page viewport; building it after
    // the canvas keeps first paint fast while selection stays available.
    void this.ensureTextLayer(index);
  }

  private reportRenderError(error: unknown): void {
    const wrapped = new PdfViewerError('render', this.labels.errorRender, { cause: error });
    this.statusState = { kind: 'error', code: 'render', detail: this.labels.errorRender };
    this.renderStatus();
    this.callbacks.onError?.(wrapped);
  }

  private invalidateRenders(): void {
    this.renderToken += 1;
    cancelIdle(this.renderIdle);
    this.renderIdle = null;
    this.renderPumping = false;
    for (const state of this.pageStates) {
      if (state.task) {
        state.task.cancel();
        state.task = null;
      }
      state.key = null;
    }
    for (let i = 0; i < this.textStates.length; i += 1) {
      this.releaseTextLayer(i);
    }
    this.pendingRenders.clear();
  }

  private releasePage(index: number): void {
    const state = this.pageStates[index];
    const el = this.pageEls[index];
    if (!state) {
      return;
    }
    if (state.task) {
      state.task.cancel();
      state.task = null;
    }
    if (el) {
      // A render started after the last committed canvas may still be attached.
      for (const canvas of el.querySelectorAll('canvas')) {
        canvas.width = 0;
        canvas.height = 0;
        canvas.remove();
      }
      el.classList.remove('is-rendered');
    }
    state.canvas = null;
    state.key = null;
    this.releaseTextLayer(index);
    this.pendingRenders.delete(index);
  }

  private enforceCanvasBudget(focusIndex: number): void {
    let total = 0;
    for (const state of this.pageStates) {
      if (state.canvas) {
        total += state.canvas.width * state.canvas.height;
      }
    }
    if (total <= TOTAL_CANVAS_PIXELS) {
      return;
    }
    const [from, to] = this.renderRange;
    const candidates: number[] = [];
    for (let i = 0; i < this.pageStates.length; i += 1) {
      if (i !== focusIndex && this.pageStates[i]?.canvas) {
        candidates.push(i);
      }
    }
    const center = Math.max(0, (this.currentPage || 1) - 1);
    candidates.sort((a, b) => {
      const aInRange = a >= from && a <= to ? 0 : 1;
      const bInRange = b >= from && b <= to ? 0 : 1;
      if (aInRange !== bInRange) {
        return bInRange - aInRange;
      }
      return Math.abs(b - center) - Math.abs(a - center);
    });
    for (const index of candidates) {
      if (total <= TOTAL_CANVAS_PIXELS) {
        break;
      }
      const canvas = this.pageStates[index]?.canvas;
      if (!canvas) {
        continue;
      }
      total -= canvas.width * canvas.height;
      this.releasePage(index);
    }
  }

  private stopPageWork(): void {
    this.renderToken += 1;
    cancelIdle(this.renderIdle);
    this.renderIdle = null;
    this.renderPumping = false;
    this.observer?.disconnect();
    this.observer = null;
    this.pendingRenders.clear();
    this.visiblePages.clear();
    if (this.scrollRaf) {
      window.cancelAnimationFrame(this.scrollRaf);
      this.scrollRaf = 0;
    }
    if (this.anchorRaf) {
      window.cancelAnimationFrame(this.anchorRaf);
      this.anchorRaf = 0;
    }
    for (let i = 0; i < this.pageStates.length; i += 1) {
      this.releasePage(i);
    }
  }

  // ------------------------------------------------------------------
  // HUD / status
  // ------------------------------------------------------------------

  private updateHud(): void {
    if (this.pages <= 0) {
      this.hud.hidden = true;
      this.updateToolsUi();
      return;
    }
    this.hud.hidden = false;
    this.pageIndicator.textContent = formatLabel(this.labels.pageOf, {
      page: this.currentPage || 1,
      pages: this.pages,
    });
    const percent = formatPercent(this.zoom);
    this.zoomValue.textContent = `${percent}%`;
    this.zoomOutButton.setAttribute('aria-label', this.labels.zoomOut);
    this.zoomOutButton.title = this.labels.zoomOut;
    this.zoomInButton.setAttribute('aria-label', this.labels.zoomIn);
    this.zoomInButton.title = this.labels.zoomIn;
    this.zoomValue.setAttribute('aria-label', formatLabel(this.labels.zoomLevel, { percent }));
    this.zoomValue.title = formatLabel(this.labels.zoomLevel, { percent });
    this.zoomOutButton.disabled = this.zoom <= MIN_ZOOM + 1e-9;
    this.zoomInButton.disabled = this.zoom >= MAX_ZOOM - 1e-9;
    this.presetSelect.value =
      this.activePreset === null ? 'custom' : String(this.activePreset);
    this.presetSelect.title = this.toolsLabels.zoomPreset;
    this.updateToolsUi();
  }

  /** Refresh pressed / disabled states and labels of the tool controls. */
  private updateToolsUi(): void {
    const spread = this.viewMode === 'spread';
    this.viewToggleButton.classList.toggle('is-active', spread);
    this.viewToggleButton.setAttribute('aria-pressed', spread ? 'true' : 'false');
    this.viewToggleButton.setAttribute('aria-label', this.toolsLabels.viewMode);
    this.viewToggleButton.title = spread
      ? this.toolsLabels.viewSingle
      : this.toolsLabels.viewSpread;
    this.selectToolButton.classList.toggle('is-active', this.tool === 'select');
    this.selectToolButton.setAttribute('aria-pressed', this.tool === 'select' ? 'true' : 'false');
    this.selectToolButton.setAttribute('aria-label', this.toolsLabels.toolSelect);
    this.selectToolButton.title = this.toolsLabels.toolSelect;
    this.handToolButton.classList.toggle('is-active', this.tool === 'hand');
    this.handToolButton.setAttribute('aria-pressed', this.tool === 'hand' ? 'true' : 'false');
    this.handToolButton.setAttribute('aria-label', this.toolsLabels.toolHand);
    this.handToolButton.title = this.toolsLabels.toolHand;
    this.selectToolButton.disabled = this.pages <= 0;
    this.handToolButton.disabled = this.pages <= 0;
    this.viewToggleButton.disabled = this.pages <= 0;
    this.presetSelect.disabled = this.pages <= 0;
  }

  /** Re-apply tool labels to every toolbar / menu element. */
  private applyToolsLabels(): void {
    this.hud.setAttribute('aria-label', this.toolsLabels.toolbar);
    this.toolGroup.setAttribute('aria-label', this.toolsLabels.tool);
    this.menu.setAttribute('aria-label', this.toolsLabels.menu);
    this.presetSelect.setAttribute('aria-label', this.toolsLabels.zoomPreset);
    this.presetCustomOption.textContent = this.toolsLabels.presetCustom;
    for (const option of this.presetSelect.options) {
      const value = option.value;
      if (value === 'fit-width') {
        option.textContent = this.toolsLabels.presetFitWidth;
      } else if (value === 'fit-page') {
        option.textContent = this.toolsLabels.presetFitPage;
      } else if (value === 'actual') {
        option.textContent = this.toolsLabels.presetActual;
      }
    }
    this.buildMenuItems();
    this.updateHud();
  }

  private renderStatus(): void {
    const state = this.statusState;
    if (state.kind === 'hidden') {
      this.status.hidden = true;
      return;
    }
    this.status.hidden = false;
    this.status.classList.toggle('is-error', state.kind === 'error');
    if (state.kind === 'loading') {
      this.statusText.textContent =
        state.percent === null
          ? this.labels.loading
          : formatLabel(this.labels.loadingPercent, {
              percent: Math.round(state.percent * 100),
            });
      this.statusDetail.textContent = '';
      this.statusDetail.hidden = true;
      this.progressTrack.hidden = state.percent === null;
      const value = state.percent === null ? 0 : clamp(state.percent, 0, 1);
      this.progressBar.style.transform = `scaleX(${value})`;
      return;
    }
    this.statusText.textContent = this.labels.errorTitle;
    this.statusDetail.textContent = state.detail;
    this.statusDetail.hidden = false;
    this.progressTrack.hidden = true;
  }

  // ------------------------------------------------------------------
  // Thumbnails
  // ------------------------------------------------------------------

  private startThumbnails(): void {
    this.thumbStrip?.destroy();
    this.thumbStrip = null;
    if (!this.thumbHost || !this.doc || this.destroyed) {
      return;
    }
    const aspect = this.baseWidth > 0 ? this.baseHeight / this.baseWidth : 1.4;
    this.thumbStrip = new ThumbnailStrip(this.thumbHost, {
      doc: this.doc,
      labels: this.labels,
      currentPage: this.currentPage || 1,
      baseAspect: aspect,
      onSelect: (page) => {
        this.goToPage(page);
      },
    });
  }

  // ------------------------------------------------------------------
  // Viewer tools (toolbar, context menu, hand tool)
  // ------------------------------------------------------------------

  private createToolButton(
    className: string,
    icon: IconKind,
    labelKey: 'viewMode' | 'toolSelect' | 'toolHand',
    parent: HTMLElement = this.hud,
  ): HTMLButtonElement {
    const button = createElement('button', className, parent);
    button.type = 'button';
    button.appendChild(createToolIcon(icon));
    button.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-label', this.toolsLabels[labelKey]);
    button.title = this.toolsLabels[labelKey];
    return button;
  }

  private buildMenuItems(): void {
    this.menu.replaceChildren();
    this.menuItems = [];
    const add = (action: MenuAction, label: string, hint?: string): void => {
      const button = createElement('button', 'mdre-pdf-menu-item', this.menu);
      button.type = 'button';
      button.dataset.action = action;
      button.setAttribute('role', 'menuitem');
      const text = createElement('span', 'mdre-pdf-menu-label', button);
      text.textContent = label;
      if (hint) {
        const shortcut = createElement('span', 'mdre-pdf-menu-shortcut', button);
        shortcut.textContent = hint;
      }
      this.menuItems.push(button);
    };
    add('copy-selection', this.toolsLabels.menuCopy, this.toolsLabels.shortcutCopy);
    add('select-page', this.toolsLabels.menuSelectAllPage);
    add('copy-page', this.toolsLabels.menuCopyPage);
    add('copy-document', this.toolsLabels.menuCopyDocument);
  }

  private refreshMenuState(): void {
    const hasSelection = this.viewerSelectionText().trim().length > 0;
    for (const item of this.menuItems) {
      const action = item.dataset.action;
      item.disabled = action === 'copy-selection' ? !hasSelection : this.pages <= 0;
    }
  }

  private openMenu(clientX: number, clientY: number): void {
    if (this.destroyed || this.pages <= 0) {
      return;
    }
    this.buildMenuItems();
    this.refreshMenuState();
    this.menu.hidden = false;
    const rootRect = this.root.getBoundingClientRect();
    const menuWidth = this.menu.offsetWidth;
    const menuHeight = this.menu.offsetHeight;
    const x = clamp(clientX - rootRect.left, 4, Math.max(4, rootRect.width - menuWidth - 4));
    const y = clamp(clientY - rootRect.top, 4, Math.max(4, rootRect.height - menuHeight - 4));
    this.menu.style.left = `${x}px`;
    this.menu.style.top = `${y}px`;
    this.menuOpen = true;
    this.addMenuDismissListeners();
    const first = this.menuItems.find((item) => !item.disabled);
    first?.focus({ preventScroll: true });
  }

  private closeMenu(): void {
    if (!this.menuOpen) {
      this.menu.hidden = true;
      return;
    }
    this.menuOpen = false;
    this.menu.hidden = true;
    this.removeMenuDismissListeners();
  }

  private addMenuDismissListeners(): void {
    if (this.menuDismissBound) {
      return;
    }
    this.menuDismissBound = true;
    document.addEventListener('pointerdown', this.handleMenuDismissPointer, true);
    document.addEventListener('keydown', this.handleMenuDismissKey, true);
    window.addEventListener('resize', this.handleMenuDismissWindow);
    window.addEventListener('blur', this.handleMenuDismissWindow);
  }

  private removeMenuDismissListeners(): void {
    if (!this.menuDismissBound) {
      return;
    }
    this.menuDismissBound = false;
    document.removeEventListener('pointerdown', this.handleMenuDismissPointer, true);
    document.removeEventListener('keydown', this.handleMenuDismissKey, true);
    window.removeEventListener('resize', this.handleMenuDismissWindow);
    window.removeEventListener('blur', this.handleMenuDismissWindow);
  }

  private handleMenuDismissPointer = (event: PointerEvent): void => {
    const target = event.target as Node | null;
    if (target && this.menu.contains(target)) {
      return;
    }
    this.closeMenu();
  };

  /**
   * Keep the current text selection (and focus) while clicking the menu: a
   * plain mousedown on a button would collapse the document selection, which
   * would empty "copy selected text" before its click handler runs.
   */
  private handleMenuMouseDown = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private handleMenuDismissKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') {
      return;
    }
    event.preventDefault();
    this.closeMenu();
    this.scrollEl.focus({ preventScroll: true });
  };

  private handleMenuDismissWindow = (): void => {
    this.closeMenu();
  };

  private handleMenuClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest('.mdre-pdf-menu-item') as HTMLButtonElement | null;
    if (!button || button.disabled || !this.menu.contains(button)) {
      return;
    }
    const action = button.dataset.action as MenuAction | undefined;
    this.closeMenu();
    switch (action) {
      case 'copy-selection':
        void this.copySelectedText();
        break;
      case 'select-page':
        void this.selectAllOnPage();
        break;
      case 'copy-page':
        void this.copyPageText();
        break;
      case 'copy-document':
        void this.copyDocumentText();
        break;
      default:
        break;
    }
  };

  private handleMenuKeyDown = (event: KeyboardEvent): void => {
    if (!this.menuOpen) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.closeMenu();
      this.scrollEl.focus({ preventScroll: true });
      return;
    }
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    event.preventDefault();
    const enabled = this.menuItems.filter((item) => !item.disabled);
    if (enabled.length === 0) {
      return;
    }
    const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
    let next = current;
    if (event.key === 'ArrowDown') {
      next = (current + 1) % enabled.length;
    } else if (event.key === 'ArrowUp') {
      next = (current - 1 + enabled.length) % enabled.length;
    } else if (event.key === 'Home') {
      next = 0;
    } else {
      next = enabled.length - 1;
    }
    enabled[next]?.focus({ preventScroll: true });
  };

  private handleContextMenu = (event: MouseEvent): void => {
    if (this.destroyed || this.pages <= 0) {
      return;
    }
    event.preventDefault();
    this.openMenu(event.clientX, event.clientY);
  };

  private handlePresetChange = (): void => {
    const value = this.presetSelect.value;
    if (value === 'fit-width') {
      this.fitWidth();
      return;
    }
    if (value === 'fit-page') {
      this.fitPage();
      return;
    }
    if (value === 'actual') {
      this.setZoomPreset('actual');
      return;
    }
    const percent = Number(value);
    if (Number.isFinite(percent) && value !== '') {
      this.setZoomPreset(percent);
    }
  };

  private handleViewToggle = (): void => {
    this.setViewMode(this.viewMode === 'spread' ? 'single' : 'spread');
  };

  private handleSelectTool = (): void => {
    this.setTool('select');
  };

  private handleHandTool = (): void => {
    this.setTool('hand');
  };

  private handlePointerDown = (event: PointerEvent): void => {
    if (this.tool !== 'hand' || this.pages <= 0 || event.button !== 0) {
      return;
    }
    // Leave native scrollbar dragging alone: only pan inside the content box.
    const rect = this.scrollEl.getBoundingClientRect();
    if (
      event.clientX - rect.left >= this.scrollEl.clientWidth ||
      event.clientY - rect.top >= this.scrollEl.clientHeight
    ) {
      return;
    }
    event.preventDefault();
    this.panning = true;
    this.panPointerId = event.pointerId;
    this.panStart = {
      x: event.clientX,
      y: event.clientY,
      left: this.scrollEl.scrollLeft,
      top: this.scrollEl.scrollTop,
    };
    this.root.classList.add('is-panning');
    try {
      this.scrollEl.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best effort (older WebView2 builds).
    }
  };

  private handlePointerMove = (event: PointerEvent): void => {
    if (!this.panning || event.pointerId !== this.panPointerId) {
      return;
    }
    event.preventDefault();
    this.scrollEl.scrollTop = this.panStart.top - (event.clientY - this.panStart.y);
    this.scrollEl.scrollLeft = this.panStart.left - (event.clientX - this.panStart.x);
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (!this.panning || event.pointerId !== this.panPointerId) {
      return;
    }
    this.stopPanning();
  };

  private stopPanning(): void {
    if (!this.panning) {
      return;
    }
    this.panning = false;
    const pointerId = this.panPointerId;
    this.panPointerId = -1;
    this.root.classList.remove('is-panning');
    if (pointerId >= 0) {
      try {
        this.scrollEl.releasePointerCapture(pointerId);
      } catch {
        // Already released / never captured.
      }
    }
  }

  // ------------------------------------------------------------------
  // Text layer / clipboard
  // ------------------------------------------------------------------

  private viewerSelectionRange(): Range | null {
    if (typeof window === 'undefined') {
      return null;
    }
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null;
    }
    const range = selection.getRangeAt(0);
    return this.root.contains(range.commonAncestorContainer) ? range : null;
  }

  private viewerSelectionText(): string {
    if (!this.viewerSelectionRange()) {
      return '';
    }
    return window.getSelection()?.toString() ?? '';
  }

  private clearViewerSelection(): void {
    if (!this.viewerSelectionRange()) {
      return;
    }
    window.getSelection()?.removeAllRanges();
  }

  private async extractPageText(index: number): Promise<string> {
    const doc = this.doc;
    if (!doc) {
      return '';
    }
    try {
      const page = await doc.getPage(index + 1);
      const content = await page.getTextContent();
      return textContentToString(content);
    } catch (error) {
      console.warn('[mdre-pdf] text extraction failed', toError(error));
      return '';
    }
  }

  private async copyText(text: string): Promise<boolean> {
    if (!text) {
      return false;
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(text);
        return true;
      } catch {
        // Clipboard API blocked: fall back to the legacy copy command.
      }
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText =
        'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
      this.root.appendChild(area);
      area.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      area.remove();
      return ok;
    } catch (error) {
      console.warn('[mdre-pdf] copy failed', toError(error));
      return false;
    }
  }

  private ensureTextLayer(index: number): Promise<HTMLDivElement | null> {
    const state = this.textStates[index];
    if (!state) {
      return Promise.resolve(null);
    }
    if (state.pending) {
      return state.pending;
    }
    if (state.container) {
      return Promise.resolve(state.container);
    }
    const pending: Promise<HTMLDivElement | null> = this.renderTextLayer(index).finally(() => {
      if (state.pending === pending) {
        state.pending = null;
      }
    });
    state.pending = pending;
    return pending;
  }

  private async renderTextLayer(index: number): Promise<HTMLDivElement | null> {
    const doc = this.doc;
    const state = this.textStates[index];
    const el = this.pageEls[index];
    if (!doc || !state || !el || this.destroyed) {
      return null;
    }
    const key = this.renderKey();
    let page: PDFPageProxy;
    try {
      page = await doc.getPage(index + 1);
    } catch (error) {
      if (!isRenderingCancelled(error)) {
        console.warn('[mdre-pdf] text layer page load failed', toError(error));
      }
      return null;
    }
    if (this.destroyed || this.doc !== doc) {
      return null;
    }
    if (state.container) {
      return state.container;
    }
    const viewport = page.getViewport({ scale: this.zoom });
    const container = document.createElement('div');
    container.className = 'mdre-pdf-text-layer';
    container.setAttribute('role', 'presentation');
    container.style.setProperty('--scale-factor', String(viewport.scale));
    const layer = new TextLayer({
      textContentSource: page.streamTextContent(),
      container,
      viewport,
    });
    state.key = key;
    state.layer = layer;
    state.container = container;
    try {
      await layer.render();
    } catch (error) {
      if (!isRenderingCancelled(error)) {
        console.warn('[mdre-pdf] text layer render failed', toError(error));
      }
      this.releaseTextLayer(index, layer);
      return null;
    }
    if (
      this.destroyed ||
      this.doc !== doc ||
      state.layer !== layer ||
      state.key !== this.renderKey() ||
      !el.isConnected
    ) {
      this.releaseTextLayer(index, layer);
      return null;
    }
    el.appendChild(container);
    return container;
  }

  private releaseTextLayer(index: number, layer?: TextLayer): void {
    const state = this.textStates[index];
    if (!state) {
      return;
    }
    if (layer && state.layer !== layer) {
      // A newer text layer already owns this slot; keep it.
      return;
    }
    state.layer?.cancel();
    state.layer = null;
    state.container?.remove();
    state.container = null;
    state.key = null;
  }

  // ------------------------------------------------------------------
  // Events
  // ------------------------------------------------------------------

  private handleWheel = (event: WheelEvent): void => {
    if (!event.ctrlKey) {
      return;
    }
    event.preventDefault();
    const direction = event.deltaY > 0 ? -1 : event.deltaY < 0 ? 1 : 0;
    if (direction === 0) {
      return;
    }
    this.setZoom(roundZoom(this.zoom + direction * ZOOM_WHEEL_STEP));
  };

  private handleZoomIn = (): void => {
    this.zoomIn();
  };

  private handleZoomOut = (): void => {
    this.zoomOut();
  };

  private watchDevicePixelRatio(): void {
    if (typeof window.matchMedia !== 'function') {
      return;
    }
    this.unwatchDevicePixelRatio();
    const media = window.matchMedia(`(resolution: ${this.dpr}dppx)`);
    this.dprMedia = media;
    this.dprListener = () => {
      this.dpr = window.devicePixelRatio || 1;
      this.watchDevicePixelRatio();
      if (this.pages > 0) {
        this.invalidateRenders();
        this.refreshRenderWindow();
        this.queueAroundCurrent();
      }
    };
    media.addEventListener('change', this.dprListener);
  }

  private unwatchDevicePixelRatio(): void {
    if (this.dprMedia && this.dprListener) {
      this.dprMedia.removeEventListener('change', this.dprListener);
    }
    this.dprMedia = null;
    this.dprListener = null;
  }
}

function withTrailingSlash(url: string): string {
  if (!url) {
    return url;
  }
  return url.endsWith('/') ? url : `${url}/`;
}

function roundZoom(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Flatten a pdf.js text content object into plain text with line breaks. */
function textContentToString(content: { items: readonly unknown[] }): string {
  let output = '';
  for (const item of content.items) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const textItem = item as { str?: unknown; hasEOL?: unknown };
    if (typeof textItem.str !== 'string') {
      continue;
    }
    output += textItem.str;
    if (textItem.hasEOL === true) {
      output += '\n';
    }
  }
  return output
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function canvasOutputScale(viewport: PageViewport, dpr: number): number {
  const cssPixels = viewport.width * viewport.height;
  if (!(cssPixels > 0)) {
    return 1;
  }
  const requested = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  let scale = Math.min(
    requested,
    Math.sqrt(MAX_CANVAS_PIXELS / cssPixels),
    MAX_CANVAS_SIDE / viewport.width,
    MAX_CANVAS_SIDE / viewport.height,
  );
  if (!Number.isFinite(scale) || scale <= 0) {
    scale = 1;
  }
  // Keep at least half resolution so downsampled pages stay legible.
  return clamp(scale, 0.5, requested);
}

export type { PdfAssetUrls, PdfHostFile, PdfViewerCallbacks, PdfOpenOptions, PdfLabelPatch };
export type {
  PdfToolsLabels,
  PdfViewerTool,
  PdfViewMode,
  PdfZoomPreset,
} from './types';
export type { PdfLabels } from './labels';
