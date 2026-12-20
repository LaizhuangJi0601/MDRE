/**
 * Read-only XLSX workbook viewer backed by the xlsx "mini" build.
 *
 * The xlsx module is imported lazily (only when a workbook is opened) so the
 * 250 KB mini build becomes its own async chunk. Values are normalized to
 * display strings (string / number / boolean / date / error); merged ranges
 * keep the top-left value with rowspan/colspan so nothing is duplicated or
 * shifted. Sheets larger than 5000 rows or 200 columns are paged with a
 * "Show more" button.
 */
import type { WorkBook, WorkSheet, WorkSheetCell } from 'xlsx/dist/xlsx.mini.min.js';
import type { TableLabels } from './labels';
import { formatTableLabel, mergeTableLabels } from './labels';
import { CellEditHistory, displayCellForEdit, parseCellInput, suggestCopyName } from './xlsx/edit';
import { buildEditedWorkbookCopy } from './xlsx/edit-export';
import {
  extrasFor,
  readWorkbookExtras,
  richCellKey,
  WEB_RENDERABLE_IMAGE_MIMES,
} from './xlsx/ooxml';
import type { CellStyle, RichTextRun, SheetExtras, SheetImage } from './xlsx/ooxml';

export type { CellStyle, RichTextRun, SheetImage } from './xlsx/ooxml';

export const MAX_DISPLAY_ROWS = 5000;
export const MAX_DISPLAY_COLUMNS = 200;
/** Safety net for inflated `!ref` ranges: beyond this many cells the used range wins. */
const MAX_MODEL_CELLS = 4_000_000;

export type CellKind = 'string' | 'number' | 'boolean' | 'date' | 'error' | 'empty';

export interface DisplayCell {
  text: string;
  kind: CellKind;
  /** Formula source without the leading `=`; the cached value is in `text`. */
  formula?: string;
  /** Formula without a cached/calculated value (e.g. freshly typed or from an exported copy). */
  formulaUncached?: true;
  /** Font/fill/alignment formatting mapped from the workbook styles part. */
  style?: CellStyle;
  /** Formatted runs for rich text; only set when the cell actually has runs. */
  runs?: RichTextRun[];
  /** Hyperlink target (external URLs decoded from XML entities). */
  link?: CellLink;
}

export interface CellLink {
  target: string;
  /** True for in-workbook targets such as `#Sheet2!A1`. */
  internal?: true;
}

export interface MergeRange {
  /** Zero based row of the top-left cell. */
  row: number;
  /** Zero based column of the top-left cell. */
  column: number;
  rowSpan: number;
  columnSpan: number;
}

export interface SheetData {
  name: string;
  rows: number;
  columns: number;
  /** Sparse cell map keyed by `row * columns + column`. */
  cells: Map<number, DisplayCell>;
  merges: MergeRange[];
  /** Pictures anchored to cells (drawingML two/one-cell anchors). */
  images: SheetImage[];
}

export interface WorkbookData {
  sheets: SheetData[];
}

/** A..Z, AA..ZZ column label for a zero based column index. */
export function columnLabel(index: number): string {
  let value = Math.max(0, Math.floor(index));
  let label = '';
  do {
    label = String.fromCharCode(65 + (value % 26)) + label;
    value = Math.floor(value / 26) - 1;
  } while (value >= 0);
  return label;
}

export const sheetCellKey = (row: number, column: number, columns: number): number => row * columns + column;

/** Read a display cell from a sheet model; returns undefined for empty cells. */
export function getSheetCell(sheet: SheetData, row: number, column: number): DisplayCell | undefined {
  if (row < 0 || column < 0 || row >= sheet.rows || column >= sheet.columns) return undefined;
  return sheet.cells.get(sheetCellKey(row, column, sheet.columns));
}

export interface FormulaBarInfo {
  /** A1 style reference, e.g. `B2`. */
  reference: string;
  /** Formula source without `=` when the cell holds a formula. */
  formula?: string;
  /** Cached / computed display value (same as the grid cell text). */
  value: string;
  /** True when the formula has no calculated value yet. */
  uncached?: true;
}

/** Describe the selected cell for the formula bar. */
export function describeSheetCell(sheet: SheetData, row: number, column: number): FormulaBarInfo | null {
  if (row < 0 || column < 0 || row >= sheet.rows || column >= sheet.columns) return null;
  const cell = getSheetCell(sheet, row, column);
  const info: FormulaBarInfo = { reference: `${columnLabel(column)}${row + 1}`, value: cell?.text ?? '' };
  if (cell?.formula) {
    info.formula = cell.formula;
    if (cell.formulaUncached) info.uncached = true;
  }
  return info;
}

const XML_ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decode the XML entities xlsx leaves in hyperlink targets (`&amp;` etc.). */
function decodeLinkTarget(target: string): string {
  return target.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (entity[0] === '#') {
      const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    }
    return XML_ENTITY[entity] ?? '';
  });
}

/** Only web/mail links and in-workbook `#Sheet!A1` targets may become anchors. */
export function isSafeLinkTarget(target: string): boolean {
  const value = typeof target === 'string' ? target.trim() : '';
  if (!value) return false;
  if (value.startsWith('#')) return true;
  return /^(https?:|mailto:|tel:)/i.test(value);
}

function readCellLink(cell: WorkSheetCell): CellLink | undefined {
  // The mini build attaches hyperlinks at runtime but its bundled typings omit `l`.
  const hyperlink = (cell as WorkSheetCell & { l?: { Target?: unknown } }).l;
  const raw = hyperlink && typeof hyperlink.Target === 'string' ? decodeLinkTarget(hyperlink.Target).trim() : '';
  if (!raw) return undefined;
  if (raw.startsWith('#')) return { target: raw, internal: true };
  return { target: raw };
}

const ERROR_TEXT: Record<number, string> = {
  0x00: '#NULL!',
  0x07: '#DIV/0!',
  0x0f: '#VALUE!',
  0x17: '#REF!',
  0x1d: '#NAME?',
  0x24: '#NUM!',
  0x2a: '#N/A',
  0x2b: '#GETTING_DATA',
};

const pad = (value: number): string => String(value).padStart(2, '0');

/** Built-in date rendering: `YYYY-MM-DD`, plus ` HH:MM` when the cell has a time. */
export function formatBuiltInDate(date: Date): string {
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const hours = date.getHours();
  const minutes = date.getMinutes();
  return hours || minutes ? `${day} ${pad(hours)}:${pad(minutes)}` : day;
}

/**
 * Normalize one xlsx cell into its display text and kind.
 * Formatted text (`w`) wins for numbers/booleans/errors; dates use the built-in
 * `YYYY-MM-DD[ HH:MM]` form requested by the viewer spec.
 */
export function formatCellText(cell: WorkSheetCell | null | undefined): DisplayCell {
  if (!cell || typeof cell !== 'object') return { text: '', kind: 'empty' };
  switch (cell.t) {
    case 'b': {
      const text = cell.w ?? (cell.v ? 'TRUE' : 'FALSE');
      return { text, kind: 'boolean' };
    }
    case 'e': {
      const code = typeof cell.v === 'number' ? cell.v : NaN;
      const text = cell.w ?? ERROR_TEXT[code] ?? '#ERROR';
      return { text, kind: 'error' };
    }
    case 'd': {
      const date = cell.v instanceof Date ? cell.v : typeof cell.v === 'string' ? new Date(cell.v) : null;
      if (date && !Number.isNaN(date.getTime())) return { text: formatBuiltInDate(date), kind: 'date' };
      return { text: cell.w ?? (cell.v == null ? '' : String(cell.v)), kind: 'string' };
    }
    case 'n': {
      if (cell.v == null && !cell.w) return { text: '', kind: 'empty' };
      const text = cell.w ?? (typeof cell.v === 'number' ? String(cell.v) : String(cell.v ?? ''));
      return { text, kind: 'number' };
    }
    case 's':
    case 'str': {
      const text = cell.w ?? (cell.v == null ? '' : String(cell.v));
      return text ? { text, kind: 'string' } : { text: '', kind: 'empty' };
    }
    case 'z':
      return { text: cell.w ?? '', kind: 'empty' };
    default: {
      const text = cell.w ?? (cell.v == null ? '' : String(cell.v));
      return text ? { text, kind: 'string' } : { text: '', kind: 'empty' };
    }
  }
}

type XlsxApi = typeof import('xlsx/dist/xlsx.mini.min.js')['default'];

let xlsxLoader: Promise<XlsxApi> | null = null;

function loadXlsx(): Promise<XlsxApi> {
  if (!xlsxLoader) {
    xlsxLoader = import('xlsx/dist/xlsx.mini.min.js').then(module => module.default);
  }
  return xlsxLoader;
}

function safeDecodeRange(xlsx: XlsxApi, ref: string | undefined): { rows: number; columns: number } | null {
  if (!ref || typeof ref !== 'string') return null;
  try {
    const range = xlsx.utils.decode_range(ref);
    const rows = Math.max(0, range.e.r + 1);
    const columns = Math.max(0, range.e.c + 1);
    return rows > 0 && columns > 0 ? { rows, columns } : null;
  } catch {
    return null;
  }
}

function parseSheet(xlsx: XlsxApi, workbook: WorkBook, name: string, extras: SheetExtras): SheetData {
  const sheet = (workbook.Sheets?.[name] ?? {}) as WorkSheet;
  const entries: { row: number; column: number; cell: WorkSheetCell }[] = [];
  let actualRows = 0;
  let actualColumns = 0;
  for (const key of Object.keys(sheet)) {
    if (key.startsWith('!')) continue;
    let address: { r: number; c: number };
    try {
      address = xlsx.utils.decode_cell(key);
    } catch {
      continue;
    }
    if (!Number.isFinite(address.r) || !Number.isFinite(address.c) || address.r < 0 || address.c < 0) continue;
    const cell = sheet[key] as WorkSheetCell | undefined;
    if (!cell || typeof cell !== 'object') continue;
    entries.push({ row: address.r, column: address.c, cell });
    actualRows = Math.max(actualRows, address.r + 1);
    actualColumns = Math.max(actualColumns, address.c + 1);
  }
  const declared = safeDecodeRange(xlsx, sheet['!ref']);
  let rows = Math.max(actualRows, declared?.rows ?? 0);
  let columns = Math.max(actualColumns, declared?.columns ?? 0);
  // Closed ranges from heavily formatted sheets can be enormous; keep memory bounded.
  if (rows * columns > MAX_MODEL_CELLS) {
    rows = actualRows;
    columns = actualColumns;
  }
  if (rows <= 0 || columns <= 0) {
    return { name, rows: 0, columns: 0, cells: new Map(), merges: [], images: extras.images };
  }
  const date1904 = workbook.Workbook?.WBProps?.date1904 === true;
  const cells = new Map<number, DisplayCell>();
  for (const entry of entries) {
    if (entry.row >= rows || entry.column >= columns) continue;
    const source = entry.cell;
    let cell = entry.cell;
    if (cell.t === 'n' && typeof cell.v === 'number' && cell.z && xlsx.SSF.is_date(cell.z)) {
      const parsed = xlsx.SSF.parse_date_code(cell.v, { date1904 });
      if (parsed) {
        const date = new Date(parsed.y, parsed.m - 1, parsed.d, parsed.H, parsed.M, Math.round(parsed.S));
        cell = { t: 'd', v: date, w: cell.w, z: cell.z };
      }
    }
    const display: DisplayCell = { ...formatCellText(cell) };
    if (typeof source.f === 'string' && source.f.length > 0) {
      display.formula = source.f;
      // Formula cells written without a cached value read back as empty; show
      // the formula text instead of pretending the value is blank or zero.
      if (display.kind === 'empty' && source.t === 'z') {
        display.text = `=${source.f}`;
        display.kind = 'string';
        display.formulaUncached = true;
      }
    }
    const extraKey = richCellKey(entry.row, entry.column);
    const style = extras.styles.get(extraKey);
    if (style) display.style = style;
    const runs = extras.rich.get(extraKey);
    if (runs && runs.length > 0) display.runs = runs;
    const link = readCellLink(source);
    if (link) display.link = link;
    if (display.kind !== 'empty' || display.text || display.formula || display.style || display.runs || display.link) {
      cells.set(sheetCellKey(entry.row, entry.column, columns), display);
    }
  }
  const merges: MergeRange[] = [];
  for (const range of sheet['!merges'] ?? []) {
    if (!range || !range.s || !range.e) continue;
    const row = Math.min(range.s.r, range.e.r);
    const column = Math.min(range.s.c, range.e.c);
    const rowSpan = Math.abs(range.e.r - range.s.r) + 1;
    const columnSpan = Math.abs(range.e.c - range.s.c) + 1;
    if (row < 0 || column < 0 || row >= rows || column >= columns) continue;
    merges.push({ row, column, rowSpan, columnSpan });
  }
  return { name, rows, columns, cells, merges, images: extras.images };
}

/**
 * Parse an xlsx/xlsm buffer into a display model.
 * Rejects with a readable (label based) error for empty, corrupt or non-xlsx
 * input. The xlsx mini build is loaded on first use and cached.
 */
export async function parseWorkbook(buffer: ArrayBuffer, labels?: Partial<TableLabels>): Promise<WorkbookData> {
  const merged = mergeTableLabels(labels);
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) throw new Error(merged.error);
  // OOXML spreadsheets are ZIP packages. Rejecting other bytes up front keeps
  // the reader from silently parsing garbage as a one-cell CSV sheet.
  const signature = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  const zipSignature = signature[0] === 0x50 && signature[1] === 0x4b
    && ((signature[2] === 0x03 && signature[3] === 0x04) || (signature[2] === 0x05 && signature[3] === 0x06) || (signature[2] === 0x07 && signature[3] === 0x08));
  if (!zipSignature) throw new Error(merged.error);
  const xlsx = await loadXlsx();
  let workbook: WorkBook;
  try {
    workbook = xlsx.read(buffer, {
      type: 'array',
      cellDates: true,
      cellNF: true,
      cellText: true,
      cellFormula: true,
      cellStyles: true,
      cellHTML: false,
      sheetStubs: false,
      // Raw OOXML parts are used for fonts/alignment/rich text/drawings that
      // the community mini build does not expose on cell objects.
      bookFiles: true,
      bookVBA: false,
    } as Parameters<XlsxApi['read']>[1]);
  } catch (reason) {
    const detail = reason instanceof Error ? reason.message : String(reason);
    throw new Error(detail ? `${merged.error} ${detail}` : merged.error);
  }
  if (!workbook || !Array.isArray(workbook.SheetNames) || workbook.SheetNames.length === 0) throw new Error(merged.error);
  const extras = readWorkbookExtras(workbook);
  const sheets = workbook.SheetNames.map(name => parseSheet(xlsx, workbook, name, extrasFor(extras, name)));
  // The mini build accepts arbitrary bytes and returns an empty Sheet1; a tiny
  // all-empty payload is treated as an unreadable file instead of a blank sheet.
  const allEmpty = sheets.every(sheet => sheet.cells.size === 0);
  if (allEmpty && buffer.byteLength < 1024) throw new Error(merged.error);
  return { sheets };
}

const columnLabelOf = columnLabel;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]!));
}

const escapeAttribute = escapeHtml;

interface PageState {
  rows: number;
  columns: number;
}

/** Host wiring for the XLSX viewer's in-memory editing and copy export. */
export interface WorkbookViewerOptions {
  /** Called whenever the in-memory dirty state changes (commit / undo / redo / open). */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Show a save dialog and write the verified copy bytes. Resolve with the
   * written path, or null when the user cancelled (no state may change then).
   * Reject on failure; the viewer keeps every edit in memory.
   */
  saveCopy?: (bytes: Uint8Array, suggestedName: string) => Promise<string | null>;
  notify?: (message: string) => void;
  fail?: (reason: unknown) => void;
}

/**
 * Multi-sheet workbook viewer with bounded in-memory editing. Edits never
 * touch the opened file; "Save copy" exports a verified lightweight .xlsx
 * through the host callback. The host element is owned by the viewer.
 */
export class WorkbookViewer {
  private readonly host: HTMLElement;
  private labels: TableLabels;
  private readonly options: WorkbookViewerOptions;
  private data: WorkbookData | null = null;
  /** Untouched bytes of the opened file; the export source and never modified. */
  private source: ArrayBuffer | null = null;
  private documentName = '';
  private readonly history = new CellEditHistory();
  private active = 0;
  private pages = new Map<number, PageState>();
  private state: 'idle' | 'loading' | 'error' | 'ready' = 'idle';
  private lastError = '';
  private generation = 0;
  private selected: { row: number; column: number } | null = null;
  private mediaUrls = new Map<Uint8Array, string>();
  private mediaUrlList: string[] = [];
  /** Rows forced to render every cell so trailing filler cells become editable. */
  private expandedRows = new Set<number>();
  private editing: { sheet: number; row: number; column: number; initial: string } | null = null;
  private editor: HTMLInputElement | null = null;
  private savingCopy = false;
  private saveMessage = '';
  private saveError = '';
  private readonly onKeyDown = (event: KeyboardEvent) => this.handleKeyDown(event);

  constructor(host: HTMLElement, labels?: Partial<TableLabels>, options?: WorkbookViewerOptions) {
    if (!host) throw new Error('WorkbookViewer requires a host element.');
    this.host = host;
    this.labels = mergeTableLabels(labels);
    this.options = options ?? {};
    this.host.classList.add('mdre-sheet-host');
    // Capture at window so global document shortcuts cannot swallow Ctrl+Z/Y after an inline edit commits.
    window.addEventListener('keydown', this.onKeyDown, true);
    this.render();
  }

  setLabels(patch?: Partial<TableLabels> | null): void {
    this.labels = mergeTableLabels({ ...this.labels, ...(patch ?? {}) });
    this.render();
  }

  /**
   * Read a workbook and render the first sheet.
   * Resolves with all sheet names plus the dimensions of the first sheet.
   */
  async open(buffer: ArrayBuffer, name?: string): Promise<{ sheets: string[]; rows: number; columns: number }> {
    const generation = ++this.generation;
    this.releaseMedia();
    this.selected = null;
    this.editing = null;
    this.editor = null;
    this.expandedRows.clear();
    this.history.reset();
    this.saveMessage = '';
    this.saveError = '';
    this.savingCopy = false;
    this.state = 'loading';
    this.lastError = '';
    this.host.title = name ?? '';
    this.documentName = name ?? '';
    this.render();
    try {
      const data = await parseWorkbook(buffer, this.labels);
      if (generation !== this.generation) return { sheets: [], rows: 0, columns: 0 };
      this.data = data;
      this.source = buffer;
      this.active = 0;
      this.pages.clear();
      this.state = 'ready';
      this.options.onDirtyChange?.(false);
      this.render();
      const first = data.sheets[0];
      return { sheets: data.sheets.map(sheet => sheet.name), rows: first?.rows ?? 0, columns: first?.columns ?? 0 };
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      if (generation === this.generation) {
        this.state = 'error';
        this.lastError = message;
        this.render();
      }
      throw reason instanceof Error ? reason : new Error(message);
    }
  }

  destroy(): void {
    this.generation++;
    window.removeEventListener('keydown', this.onKeyDown, true);
    this.releaseMedia();
    this.selected = null;
    this.editing = null;
    this.editor = null;
    this.expandedRows.clear();
    this.history.reset();
    this.source = null;
    this.documentName = '';
    this.data = null;
    this.state = 'idle';
    this.lastError = '';
    this.host.innerHTML = '';
    this.host.classList.remove('mdre-sheet-host');
    this.host.removeAttribute('title');
  }

  private render(): void {
    if (this.state === 'idle') {
      this.host.innerHTML = '';
      return;
    }
    if (this.state === 'loading') {
      this.host.innerHTML = `<div class="mdre-sheet-loading" role="status">${escapeHtml(this.labels.loading)}</div>`;
      return;
    }
    if (this.state === 'error') {
      this.host.innerHTML = `<div class="mdre-sheet-error" role="alert">${escapeHtml(this.lastError || this.labels.error)}</div>`;
      return;
    }
    this.renderWorkbook();
  }

  private pageFor(index: number, sheet: SheetData): PageState {
    const existing = this.pages.get(index);
    if (existing) return existing;
    const page = { rows: Math.min(sheet.rows, MAX_DISPLAY_ROWS), columns: Math.min(sheet.columns, MAX_DISPLAY_COLUMNS) };
    this.pages.set(index, page);
    return page;
  }

  private renderWorkbook(): void {
    const data = this.data;
    if (!data || data.sheets.length === 0) {
      this.host.innerHTML = `<div class="mdre-sheet-empty">${escapeHtml(this.labels.empty)}</div>`;
      return;
    }
    const sheet = data.sheets[Math.max(0, Math.min(this.active, data.sheets.length - 1))];
    const page = this.pageFor(this.active, sheet);
    const parts: string[] = [];
    parts.push(`<div class="mdre-sheet" role="region" aria-label="${escapeAttribute(sheet.name || this.labels.sheets)}">`);
    if (data.sheets.length > 1) {
      parts.push(`<div class="mdre-sheet-tabs" role="tablist" aria-label="${escapeAttribute(this.labels.sheets)}">`);
      data.sheets.forEach((candidate, index) => {
        const active = index === this.active;
        parts.push(`<button type="button" role="tab" aria-selected="${active}" class="mdre-sheet-tab${active ? ' is-active' : ''}" data-sheet-index="${index}">${escapeHtml(candidate.name || this.labels.sheets)}</button>`);
      });
      parts.push('</div>');
    }
    if (sheet.rows === 0 || sheet.columns === 0) {
      parts.push(`<div class="mdre-sheet-empty">${escapeHtml(this.labels.empty)}</div></div>`);
      this.host.innerHTML = parts.join('');
      return;
    }
    parts.push(this.formulaBarShellHtml());
    parts.push(this.tableHtml(sheet, page, this.active));
    parts.push(this.statusHtml(sheet, page));
    parts.push('</div>');
    this.host.innerHTML = parts.join('');
    this.bind();
  }

  private formulaBarShellHtml(): string {
    return `<div class="mdre-sheet-formula" role="status" aria-live="polite" style="display:flex;align-items:center;gap:8px;flex:0 0 auto;min-height:26px;padding:3px 8px;overflow:hidden;white-space:nowrap;border-bottom:1px solid var(--mdre-sheet-border, #d0d0d0);font:12px/1.5 ui-monospace,Consolas,'Courier New',monospace;background:var(--mdre-sheet-bg, transparent)">${this.formulaBarHtml()}</div>`;
  }

  private formulaBarHtml(): string {
    const data = this.data;
    let reference = '';
    let body = '';
    if (data && this.selected) {
      const sheet = data.sheets[this.active];
      const info = sheet ? this.describeCell(this.active, sheet, this.selected.row, this.selected.column) : null;
      if (info) {
        reference = info.reference;
        if (info.formula) {
          if (info.uncached) {
            body = `<span class="mdre-sheet-formula-source" title="=${escapeAttribute(info.formula)}">=${escapeHtml(info.formula)}</span><span class="mdre-sheet-formula-uncached" title="${escapeAttribute(this.labels.notRecalculated)}">(${escapeHtml(this.labels.notRecalculated)})</span>`;
          } else {
            body = `<span class="mdre-sheet-formula-source" title="=${escapeAttribute(info.formula)}">=${escapeHtml(info.formula)}</span><span class="mdre-sheet-formula-arrow" aria-hidden="true" style="color:var(--mdre-sheet-muted, #777)">→</span><span class="mdre-sheet-formula-value" title="${escapeAttribute(info.value)}">${escapeHtml(info.value)}</span>`;
          }
        } else {
          body = `<span class="mdre-sheet-formula-value" title="${escapeAttribute(info.value)}">${escapeHtml(info.value)}</span>`;
        }
      }
    }
    return `<span class="mdre-sheet-fx" aria-hidden="true" style="color:var(--mdre-sheet-muted, #777);font-style:italic">ƒx</span><span class="mdre-sheet-formula-ref" style="min-width:44px;color:var(--mdre-sheet-muted, #777)">${escapeHtml(reference)}</span><span class="mdre-sheet-formula-body" style="display:flex;align-items:center;gap:8px;min-width:0;overflow:hidden">${body}</span>`;
  }

  /** Display cell for a sheet index, applying the in-memory edit overlay. */
  private cellAt(sheetIndex: number, sheet: SheetData, row: number, column: number): DisplayCell | undefined {
    const original = getSheetCell(sheet, row, column);
    const edit = this.history.get(sheetIndex, row, column);
    if (edit === undefined) return original;
    return displayCellForEdit(edit, original?.style);
  }

  /** Formula-bar information for a cell, including in-memory edits. */
  private describeCell(sheetIndex: number, sheet: SheetData, row: number, column: number): FormulaBarInfo | null {
    if (row < 0 || column < 0 || row >= sheet.rows || column >= sheet.columns) return null;
    const cell = this.cellAt(sheetIndex, sheet, row, column);
    const info: FormulaBarInfo = { reference: `${columnLabel(column)}${row + 1}`, value: cell?.text ?? '' };
    if (cell?.formula) {
      info.formula = cell.formula;
      if (cell.formulaUncached) info.uncached = true;
    }
    return info;
  }

  private releaseMedia(): void {
    const urls = this.mediaUrlList;
    this.mediaUrlList = [];
    this.mediaUrls.clear();
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      for (const url of urls) {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
      }
    }
  }

  private mediaUrl(data: Uint8Array, mime: string): string | null {
    if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob === 'undefined') return null;
    const existing = this.mediaUrls.get(data);
    if (existing) return existing;
    try {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      const url = URL.createObjectURL(new Blob([copy], { type: mime }));
      this.mediaUrls.set(data, url);
      this.mediaUrlList.push(url);
      return url;
    } catch {
      return null;
    }
  }

  private imageHtml(image: SheetImage): string {
    const alt = image.alt || 'image';
    const title = escapeAttribute(alt);
    const url = WEB_RENDERABLE_IMAGE_MIMES.has(image.mime) ? this.mediaUrl(image.data, image.mime) : null;
    if (!url) return `<span class="mdre-sheet-image-fallback" title="${title}">[${escapeHtml(alt)}]</span>`;
    return `<img class="mdre-sheet-image" src="${escapeAttribute(url)}" alt="${escapeAttribute(alt)}" title="${title}" loading="lazy" decoding="async" style="display:block;max-width:100%;max-height:120px;width:auto;height:auto;object-fit:contain;margin-top:2px">`;
  }

  private runsHtml(runs: RichTextRun[]): string {
    return runs.map(run => {
      const rules: string[] = [];
      if (run.bold) rules.push('font-weight:700');
      if (run.italic) rules.push('font-style:italic');
      const decoration: string[] = [];
      if (run.underline) decoration.push('underline');
      if (run.strike) decoration.push('line-through');
      if (decoration.length) rules.push(`text-decoration:${decoration.join(' ')}`);
      if (run.color) rules.push(`color:${run.color}`);
      const text = escapeHtml(run.text);
      return rules.length ? `<span style="${rules.join(';')}">${text}</span>` : text;
    }).join('');
  }

  private cellContentHtml(cell: DisplayCell | undefined): string {
    if (!cell) return '';
    let textHtml = escapeHtml(cell.text);
    if (cell.runs && cell.runs.length > 0 && cell.runs.map(run => run.text).join('') === cell.text) textHtml = this.runsHtml(cell.runs);
    const link = cell.link;
    if (link && cell.text && isSafeLinkTarget(link.target)) {
      const external = !link.target.startsWith('#');
      const target = external ? ' target="_blank" rel="noopener noreferrer"' : '';
      return `<a class="mdre-sheet-link" href="${escapeAttribute(link.target)}"${target} title="${escapeAttribute(link.target)}">${textHtml}</a>`;
    }
    return textHtml;
  }

  private cellStyleAttribute(cell: DisplayCell | undefined, selected: boolean): string {
    const rules: string[] = [];
    const style = cell?.style;
    if (style) {
      if (style.bold) rules.push('font-weight:700');
      if (style.italic) rules.push('font-style:italic');
      const decoration: string[] = [];
      if (style.underline) decoration.push('underline');
      if (style.strike) decoration.push('line-through');
      if (decoration.length) rules.push(`text-decoration:${decoration.join(' ')}`);
      if (style.color) rules.push(`color:${style.color}`);
      if (style.background) rules.push(`background-color:${style.background}`);
      if (style.fontSize) rules.push(`font-size:${style.fontSize}pt`);
      if (style.fontFamily) rules.push(`font-family:'${style.fontFamily.replace(/['"\\;{}<>]/g, '')}', var(--font-body, sans-serif)`);
      if (style.horizontal) rules.push(`text-align:${style.horizontal}`);
      if (style.vertical) rules.push(`vertical-align:${style.vertical}`);
      if (style.wrap) rules.push('white-space:pre-wrap', 'overflow-wrap:anywhere');
      if (style.indent) rules.push(`padding-left:${7 + style.indent * 8}px`);
    }
    if (selected) rules.push('outline:2px solid var(--mdre-sheet-accent, Highlight)', 'outline-offset:-2px');
    return rules.join(';');
  }

  private tableHtml(sheet: SheetData, page: PageState, sheetIndex: number): string {
    const rowLimit = Math.max(0, Math.min(page.rows, sheet.rows));
    const columnLimit = Math.max(0, Math.min(page.columns, sheet.columns));
    const merges = sheet.merges.filter(merge => merge.row < rowLimit && merge.column < columnLimit);
    const imagesByCell = new Map<number, SheetImage[]>();
    const lastImageColumn = new Map<number, number>();
    for (const image of sheet.images) {
      if (image.row >= rowLimit || image.column >= columnLimit) continue;
      let row = image.row;
      let column = image.column;
      const merge = merges.find(candidate => row >= candidate.row && row < candidate.row + candidate.rowSpan && column >= candidate.column && column < candidate.column + candidate.columnSpan);
      if (merge) {
        row = merge.row;
        column = merge.column;
      }
      if (row >= rowLimit || column >= columnLimit) continue;
      const key = sheetCellKey(row, column, sheet.columns);
      const list = imagesByCell.get(key);
      if (list) list.push(image);
      else imagesByCell.set(key, [image]);
      lastImageColumn.set(row, Math.max(lastImageColumn.get(row) ?? -1, column));
    }
    const parts: string[] = [];
    parts.push('<div class="mdre-sheet-scroll" tabindex="0"><table class="mdre-sheet-table">');
    parts.push('<thead><tr><th class="mdre-sheet-corner" scope="col"></th>');
    for (let column = 0; column < columnLimit; column++) {
      parts.push(`<th class="mdre-sheet-column" scope="col">${columnLabelOf(column)}</th>`);
    }
    parts.push('</tr></thead><tbody>');
    for (let row = 0; row < rowLimit; row++) {
      const rowParts: string[] = [];
      let lastContent = -1;
      for (let column = 0; column < columnLimit; column++) {
        if (this.cellAt(sheetIndex, sheet, row, column)) lastContent = column;
      }
      const rowMerges = merges.filter(merge => row >= merge.row && row < merge.row + merge.rowSpan);
      for (const merge of rowMerges) lastContent = Math.max(lastContent, Math.min(columnLimit - 1, merge.column + merge.columnSpan - 1));
      lastContent = Math.max(lastContent, lastImageColumn.get(row) ?? -1);
      const forceFull = this.expandedRows.has(row);
      if (lastContent < 0 && !forceFull) {
        rowParts.push(`<td class="mdre-sheet-cell is-empty" colspan="${columnLimit}" data-row="${row}" data-column="0" data-span="${columnLimit}"></td>`);
      } else {
        if (forceFull) lastContent = columnLimit - 1;
        const covered = new Set<number>();
        const starts = new Map<number, MergeRange>();
        for (const merge of rowMerges) {
          if (merge.column > lastContent) continue;
          const endRow = Math.min(merge.row + merge.rowSpan, rowLimit);
          const endColumn = Math.min(merge.column + merge.columnSpan, columnLimit);
          if (merge.row >= endRow || merge.column >= endColumn) continue;
          starts.set(merge.column, { ...merge, rowSpan: endRow - merge.row, columnSpan: endColumn - merge.column });
          for (let coveredRow = merge.row; coveredRow < endRow; coveredRow++) {
            for (let coveredColumn = merge.column; coveredColumn < endColumn; coveredColumn++) {
              if (coveredRow === merge.row && coveredColumn === merge.column) continue;
              if (coveredRow === row) covered.add(coveredColumn);
            }
          }
        }
        for (let column = 0; column <= lastContent; column++) {
          if (covered.has(column)) continue;
          const merge = starts.get(column);
          const cell = this.cellAt(sheetIndex, sheet, row, column);
          const images = imagesByCell.get(sheetCellKey(row, column, sheet.columns));
          const selected = this.selected?.row === row && this.selected?.column === column;
          const classes = ['mdre-sheet-cell'];
          if (cell?.kind) classes.push(`is-${cell.kind}`);
          if (merge) classes.push('is-merged');
          if (images?.length) classes.push('has-image');
          if (selected) classes.push('is-selected');
          const attributes: string[] = [];
          if (merge && merge.rowSpan > 1) attributes.push(`rowspan="${merge.rowSpan}"`);
          if (merge && merge.columnSpan > 1) attributes.push(`colspan="${merge.columnSpan}"`);
          if (cell && cell.text.length > 24) attributes.push(`title="${escapeAttribute(cell.text.length > 400 ? `${cell.text.slice(0, 397)}…` : cell.text)}"`);
          attributes.push(`data-row="${row}"`, `data-column="${column}"`, 'data-span="1"');
          const style = this.cellStyleAttribute(cell, selected);
          if (style) attributes.push(`style="${escapeAttribute(style)}"`);
          const content = this.cellContentHtml(cell) + (images?.length ? images.map(image => this.imageHtml(image)).join('') : '');
          rowParts.push(`<td class="${classes.join(' ')}"${attributes.length ? ` ${attributes.join(' ')}` : ''}>${content}</td>`);
        }
        const filler = forceFull ? 0 : columnLimit - (lastContent + 1);
        if (filler > 0) rowParts.push(`<td class="mdre-sheet-cell is-empty" colspan="${filler}" data-row="${row}" data-column="${lastContent + 1}" data-span="${filler}"></td>`);
      }
      parts.push(`<tr><th class="mdre-sheet-row" scope="row">${row + 1}</th>${rowParts.join('')}</tr>`);
    }
    parts.push('</tbody></table></div>');
    return parts.join('');
  }

  private statusHtml(sheet: SheetData, page: PageState): string {
    const shownRows = Math.min(page.rows, sheet.rows);
    const shownColumns = Math.min(page.columns, sheet.columns);
    const truncated = shownRows < sheet.rows || shownColumns < sheet.columns;
    const status = `${shownRows} / ${sheet.rows} ${escapeHtml(this.labels.rows)} · ${shownColumns} / ${sheet.columns} ${escapeHtml(this.labels.columns)}`;
    const parts = [`<div class="mdre-sheet-status">${status}`];
    if (truncated) {
      parts.push(`<button type="button" class="mdre-sheet-more" data-action="more">${escapeHtml(this.labels.moreRows)}</button>`);
    }
    parts.push('</div>');
    return parts.join('');
  }

  private bind(): void {
    const tabs = this.host.querySelectorAll<HTMLButtonElement>('button[data-sheet-index]');
    tabs.forEach(tab => {
      tab.addEventListener('click', () => {
        const index = Number(tab.dataset.sheetIndex);
        if (!Number.isFinite(index) || !this.data || index === this.active) return;
        if (this.editing) this.commitEdit(undefined, false);
        if (!this.data) return;
        this.active = Math.max(0, Math.min(this.data.sheets.length - 1, index));
        this.selected = null;
        this.expandedRows.clear();
        this.render();
      });
    });
    const more = this.host.querySelector<HTMLButtonElement>('button[data-action="more"]');
    more?.addEventListener('click', () => {
      if (this.editing) this.commitEdit(undefined, false);
      const data = this.data;
      if (!data) return;
      const sheet = data.sheets[this.active];
      if (!sheet) return;
      const page = this.pageFor(this.active, sheet);
      page.rows = Math.min(sheet.rows, page.rows + MAX_DISPLAY_ROWS);
      page.columns = Math.min(sheet.columns, page.columns + MAX_DISPLAY_COLUMNS);
      const scroll = this.host.querySelector<HTMLElement>('.mdre-sheet-scroll');
      const scrollTop = scroll?.scrollTop ?? 0;
      const scrollLeft = scroll?.scrollLeft ?? 0;
      this.render();
      const next = this.host.querySelector<HTMLElement>('.mdre-sheet-scroll');
      if (next) { next.scrollTop = scrollTop; next.scrollLeft = scrollLeft; }
    });
    const table = this.host.querySelector<HTMLTableElement>('.mdre-sheet-table');
    table?.addEventListener('click', event => {
      const target = event.target as HTMLElement | null;
      if (!target || typeof target.closest !== 'function') return;
      if (target.closest('.mdre-sheet-editor')) return;
      const anchor = target.closest('a.mdre-sheet-link');
      if (anchor) {
        const href = anchor.getAttribute('href') ?? '';
        if (href.startsWith('#')) {
          event.preventDefault();
          this.followInternalLink(href);
          return;
        }
      }
      const location = this.locateCell(target, event instanceof MouseEvent ? event.clientX : NaN);
      if (!location) return;
      this.selectCell(location.row, location.column);
    });
  }

  /** Resolve a mouse target to the logical cell (handles filler/multi-column cells). */
  private locateCell(target: HTMLElement, clientX: number): { row: number; column: number } | null {
    const td = target.closest('td.mdre-sheet-cell') as HTMLElement | null;
    if (!td) return null;
    const row = Number(td.dataset.row);
    const start = Number(td.dataset.column);
    const span = Math.max(1, Number(td.dataset.span ?? '1') || 1);
    if (!Number.isFinite(row) || !Number.isFinite(start)) return null;
    let column = start;
    if (span > 1 && Number.isFinite(clientX)) {
      const rect = td.getBoundingClientRect();
      const width = rect.width / span;
      const offset = clientX - rect.left;
      if (Number.isFinite(offset) && width > 0) column = start + Math.max(0, Math.min(span - 1, Math.floor(offset / width)));
    }
    return { row, column: Math.round(column) };
  }

  /** Find the table cell element covering a logical cell, including filler spans. */
  private tdFor(row: number, column: number): HTMLElement | null {
    const candidates = this.host.querySelectorAll<HTMLElement>(`.mdre-sheet-cell[data-row="${row}"]`);
    for (const element of Array.from(candidates)) {
      const start = Number(element.dataset.column);
      const span = Math.max(1, Number(element.dataset.span ?? '1') || 1);
      if (Number.isFinite(start) && column >= start && column < start + span) return element;
    }
    return null;
  }

  /** Select a cell after a click; updates only the highlight and formula bar. */
  private selectCell(row: number, column: number, focus = true): void {
    const data = this.data;
    if (!data) return;
    const sheet = data.sheets[this.active];
    if (!sheet || row < 0 || column < 0 || row >= sheet.rows || column >= sheet.columns) return;
    const previous = this.selected;
    this.selected = { row, column };
    if (previous && previous.row === row && previous.column === column) {
      if (focus) this.focusTable();
      return;
    }
    this.host.querySelectorAll<HTMLElement>('.mdre-sheet-cell.is-selected').forEach(element => {
      element.classList.remove('is-selected');
      element.style.outline = '';
      element.style.outlineOffset = '';
    });
    const next = this.tdFor(row, column);
    if (next) {
      next.classList.add('is-selected');
      next.style.outline = '2px solid var(--mdre-sheet-accent, Highlight)';
      next.style.outlineOffset = '-2px';
    }
    const bar = this.host.querySelector<HTMLElement>('.mdre-sheet-formula');
    if (bar) bar.innerHTML = this.formulaBarHtml();
    if (focus) this.focusTable();
  }

  private focusTable(): void {
    const scroll = this.host.querySelector<HTMLElement>('.mdre-sheet-scroll');
    if (!scroll) return;
    try { scroll.focus({ preventScroll: true }); } catch { scroll.focus(); }
  }

  /** Re-render the ready viewer while keeping scroll position (and optionally focus). */
  private renderInPlace(focus = true): void {
    if (this.state !== 'ready') { this.render(); return; }
    const scroll = this.host.querySelector<HTMLElement>('.mdre-sheet-scroll');
    const top = scroll?.scrollTop ?? 0;
    const left = scroll?.scrollLeft ?? 0;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const hadFocus = !!active && this.host.contains(active);
    this.render();
    const next = this.host.querySelector<HTMLElement>('.mdre-sheet-scroll');
    if (next) { next.scrollTop = top; next.scrollLeft = left; }
    if (focus || hadFocus) this.focusTable();
  }

  /** Enter edit mode for one rendered cell (double-click, F2 or Enter). */
  private beginEdit(row: number, column: number): void {
    if (this.editing) return;
    const data = this.data;
    if (!data || this.state !== 'ready') return;
    const sheetIndex = this.active;
    const sheet = data.sheets[sheetIndex];
    if (!sheet || row < 0 || column < 0 || row >= sheet.rows || column >= sheet.columns) return;
    const page = this.pageFor(sheetIndex, sheet);
    if (row >= page.rows || column >= page.columns) return;
    let td = this.tdFor(row, column);
    if (!td || td.dataset.span !== '1') {
      // The trailing filler cell covers many columns; expand this row once so
      // the selected empty cell gets its own editable cell element.
      this.expandedRows.add(row);
      this.renderInPlace(false);
      td = this.tdFor(row, column);
    }
    if (!td || td.dataset.span !== '1') return;
    const cell = this.cellAt(sheetIndex, sheet, row, column);
    const initial = cell ? (cell.formula ? `=${cell.formula}` : cell.text) : '';
    this.editing = { sheet: sheetIndex, row, column, initial };
    this.selected = { row, column };
    this.host.querySelectorAll<HTMLElement>('.mdre-sheet-cell.is-selected').forEach(element => element.classList.remove('is-selected'));
    td.classList.add('is-selected', 'is-editing');
    td.style.outline = '2px solid var(--mdre-sheet-accent, Highlight)';
    td.style.outlineOffset = '-2px';
    td.replaceChildren();
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'mdre-sheet-editor';
    input.value = initial;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', `${this.labels.cell} ${columnLabel(column)}${row + 1}`);
    input.style.cssText = 'width:100%;min-width:72px;box-sizing:border-box;font:inherit;color:inherit;background:var(--mdre-sheet-edit-bg, var(--mdre-sheet-bg, #fff));border:1px solid var(--mdre-sheet-accent, Highlight);padding:1px 4px;margin:0;outline:none';
    input.addEventListener('keydown', event => this.handleEditorKeyDown(event));
    // Commit on blur after the current click finishes: clicking "Save copy"
    // or another cell must not lose the click when the editor re-renders.
    input.addEventListener('blur', () => {
      setTimeout(() => { if (this.editor === input) this.commitEdit(undefined, false); }, 0);
    });
    td.append(input);
    this.editor = input;
    const bar = this.host.querySelector<HTMLElement>('.mdre-sheet-formula');
    if (bar) bar.innerHTML = this.formulaBarHtml();
    input.focus();
    input.select();
  }

  private handleEditorKeyDown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.cancelEdit();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      this.commitEdit();
      return;
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      event.stopPropagation();
      this.commitEdit(event.shiftKey ? 'left' : 'right');
    }
  }

  private cancelEdit(): void {
    if (!this.editing) return;
    this.editing = null;
    this.editor = null;
    this.renderInPlace(true);
  }

  /** Commit the open editor: parse raw input into the in-memory history. */
  private commitEdit(move?: 'left' | 'right', refocus = true): void {
    const editing = this.editing;
    if (!editing) return;
    const value = this.editor?.value ?? editing.initial;
    this.editing = null;
    this.editor = null;
    let changed = false;
    if (value !== editing.initial) {
      changed = this.history.commit(editing.sheet, editing.row, editing.column, parseCellInput(value));
    }
    if (move && editing.sheet === this.active) {
      const sheet = this.data?.sheets[this.active];
      if (sheet) {
        const next = editing.column + (move === 'right' ? 1 : -1);
        const page = this.pageFor(this.active, sheet);
        if (next >= 0 && next < Math.min(sheet.columns, page.columns)) this.selected = { row: editing.row, column: next };
      }
    }
    if (changed) this.options.onDirtyChange?.(this.history.dirty);
    this.renderInPlace(refocus);
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (!this.host.isConnected || !this.host.getClientRects().length) return;
    const active = document.activeElement;
    if (active && active !== document.body && !this.host.contains(active)) return;
    if (event.defaultPrevented || event.isComposing || this.state !== 'ready' || !this.data || this.editing) return;
    const target = event.target as HTMLElement | null;
    if (target && typeof target.closest === 'function' && target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const lower = event.key.toLowerCase();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey && lower === 'z') {
      event.preventDefault();
      event.stopPropagation();
      if (event.shiftKey) this.applyHistory('redo'); else this.applyHistory('undo');
      return;
    }
    if (mod && !event.altKey && lower === 'y') {
      event.preventDefault();
      event.stopPropagation();
      this.applyHistory('redo');
      return;
    }
    // Read-only viewer: F2/Enter no longer opens a cell editor.
  }

  /** Undo or redo one in-memory edit and reveal the affected cell. */
  private applyHistory(step: 'undo' | 'redo'): void {
    const data = this.data;
    if (!data) return;
    const location = step === 'undo' ? this.history.undo() : this.history.redo();
    if (!location) return;
    const sheet = data.sheets[location.sheet];
    if (!sheet) return;
    if (this.active !== location.sheet) { this.active = location.sheet; this.expandedRows.clear(); }
    const page = this.pageFor(location.sheet, sheet);
    if (location.row >= page.rows) page.rows = Math.min(sheet.rows, location.row + 1);
    if (location.column >= page.columns) page.columns = Math.min(sheet.columns, location.column + 1);
    this.expandedRows.add(location.row);
    this.selected = { row: location.row, column: location.column };
    this.options.onDirtyChange?.(this.history.dirty);
    this.renderInPlace(true);
  }

  private syncCopyControls(): void {
    const button = this.host.querySelector<HTMLButtonElement>('button[data-action="save-copy"]');
    if (button) {
      const dirty = this.history.dirty;
      button.disabled = this.savingCopy || !dirty;
      button.textContent = this.savingCopy ? this.labels.savingCopy : this.labels.saveCopy;
      button.title = dirty ? this.labels.copyNotice : this.labels.copyEditFirst;
    }
    const state = this.host.querySelector<HTMLElement>('.mdre-sheet-save-state');
    if (state) {
      state.textContent = this.saveError || this.saveMessage;
      state.classList.toggle('is-error', !!this.saveError);
    }
  }

  /**
   * Export the current in-memory edits as a lightweight .xlsx copy. The host
   * callback owns the save dialog and file write. Cancelling changes nothing;
   * a failure is reported but never clears the edits; the original file is
   * never written by the viewer. Resolves true only after a copy was written.
   */
  async saveCopy(): Promise<boolean> {
    if (this.savingCopy) return false;
    if (this.editing) this.commitEdit(undefined, false);
    const source = this.source;
    const data = this.data;
    if (this.state !== 'ready' || !data || !source || !this.history.dirty) return false;
    if (!this.options.saveCopy) {
      this.saveError = this.labels.copyUnavailable;
      this.saveMessage = '';
      this.syncCopyControls();
      return false;
    }
    const previousMessage = this.saveMessage;
    const previousError = this.saveError;
    this.savingCopy = true;
    this.saveError = '';
    this.syncCopyControls();
    try {
      const edits = this.history.entries();
      const bytes = await buildEditedWorkbookCopy(source, edits);
      if (this.state !== 'ready' || this.source !== source) return false;
      const path = await this.options.saveCopy(bytes, suggestCopyName(this.documentName || 'workbook.xlsx'));
      if (path === null) {
        // Cancelled: restore the previous status and leave every edit untouched.
        this.saveMessage = previousMessage;
        this.saveError = previousError;
        return false;
      }
      if (this.state !== 'ready' || this.source !== source) return false;
      this.saveMessage = formatTableLabel(this.labels.copySaved, { path });
      this.saveError = '';
      this.options.notify?.(this.saveMessage);
      return true;
    } catch (reason) {
      if (this.source === source && this.state === 'ready') {
        const detail = reason instanceof Error ? reason.message : String(reason);
        this.saveError = formatTableLabel(this.labels.copyFailed, { error: detail });
        this.saveMessage = '';
        this.options.fail?.(reason);
      }
      return false;
    } finally {
      this.savingCopy = false;
      if (this.source === source && this.state === 'ready') this.syncCopyControls();
    }
  }

  /** Follow `#Sheet!A1` hyperlinks inside the workbook without reloading it. */
  private followInternalLink(href: string): void {
    const data = this.data;
    if (!data) return;
    let target = href.startsWith('#') ? href.slice(1) : href;
    try { target = decodeURIComponent(target); } catch { /* keep the raw target */ }
    const bang = target.lastIndexOf('!');
    if (bang <= 0) return;
    let sheetName = target.slice(0, bang);
    if (sheetName.startsWith("'") && sheetName.endsWith("'")) sheetName = sheetName.slice(1, -1).replace(/''/g, "'");
    const index = data.sheets.findIndex(sheet => sheet.name === sheetName);
    if (index < 0) return;
    const reference = target.slice(bang + 1).trim();
    if (index !== this.active) {
      this.active = index;
      this.selected = null;
      this.render();
    }
    const match = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/.exec(reference);
    if (!match) return;
    let column = 0;
    for (let position = 0; position < match[1].length; position++) column = column * 26 + (match[1].charCodeAt(position) & 0x1f);
    column -= 1;
    const row = parseInt(match[2], 10) - 1;
    const sheet = data.sheets[index];
    if (column < 0 || row < 0 || column >= sheet.columns || row >= sheet.rows) return;
    const page = this.pageFor(index, sheet);
    if (row >= page.rows || column >= page.columns) {
      page.rows = Math.max(page.rows, Math.min(sheet.rows, row + 1));
      page.columns = Math.max(page.columns, Math.min(sheet.columns, column + 1));
      this.render();
    }
    this.selectCell(row, column);
  }
}
