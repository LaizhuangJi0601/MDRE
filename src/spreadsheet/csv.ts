/**
 * CSV / TSV parsing, serialization and a lightweight editable grid.
 *
 * The module never imports project files, CSS, Tauri or VS Code APIs. All UI
 * strings come from `TableLabels` (English defaults) and styling is provided
 * by the host through `spreadsheet.css` or its own sheet.
 */
import type { TableLabels } from './labels';
import { mergeTableLabels } from './labels';

export type CsvDelimiter = ',' | '\t';

const BOM = '\uFEFF';

/** Guess the delimiter from the first record (tabs win ties only when present). */
export function detectDelimiter(text: string): CsvDelimiter {
  const source = text.startsWith(BOM) ? text.slice(1) : text;
  let commas = 0;
  let tabs = 0;
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') index++;
        else quoted = false;
      }
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === ',' ) commas++;
    else if (char === '\t') tabs++;
    else if (char === '\n' || char === '\r') break;
  }
  return tabs > commas ? '\t' : ',';
}

/** Line ending used by the source text (CRLF when nothing can be detected). */
export function detectEol(text: string): '\r\n' | '\n' | '\r' {
  const crlf = text.indexOf('\r\n');
  const lf = text.indexOf('\n');
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) return '\r\n';
  if (lf >= 0) return '\n';
  const cr = text.indexOf('\r');
  return cr >= 0 ? '\r' : '\r\n';
}

/**
 * RFC 4180 style CSV parser. Handles quoted fields, doubled quotes, embedded
 * delimiters and embedded line breaks. Rows are padded to a rectangular grid;
 * an empty input yields a single empty cell so the editor always has a grid.
 */
export function parseCsv(text: string, delimiter: CsvDelimiter = ','): string[][] {
  let source = typeof text === 'string' ? text : '';
  if (source.startsWith(BOM)) source = source.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 2; continue; }
        quoted = false;
        index++;
        continue;
      }
      field += char;
      index++;
      continue;
    }
    if (char === '"' && field === '') { quoted = true; index++; continue; }
    if (char === delimiter) { row.push(field); field = ''; index++; continue; }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index += 2;
      else index++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      continue;
    }
    field += char;
    index++;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  } else if (rows.length === 0) {
    rows.push(['']);
  }
  let columns = 1;
  for (const candidate of rows) columns = Math.max(columns, candidate.length);
  for (const candidate of rows) while (candidate.length < columns) candidate.push('');
  return rows;
}

/** Serialize a rectangular grid back to RFC 4180 text (CRLF by default). */
export function serializeCsv(rows: readonly (readonly string[])[], delimiter: CsvDelimiter = ',', eol: '\r\n' | '\n' | '\r' = '\r\n'): string {
  const needsQuote = (value: string): boolean => value.includes('"') || value.includes(delimiter) || /[\r\n]/.test(value);
  return rows
    .map(row => row
      .map(value => {
        const text = typeof value === 'string' ? value : value == null ? '' : String(value);
        return needsQuote(text) ? `"${text.replace(/"/g, '""')}"` : text;
      })
      .join(delimiter))
    .join(eol);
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

// ── Pure grid helpers (selection / clipboard / structural edits / find) ──────

/** A zero based grid position. */
export interface CsvCellPosition { row: number; column: number; }

/** Rectangular selection from `anchor` (where it started, also the active cell) to `focus`. */
export interface CsvSelection { anchor: CsvCellPosition; focus: CsvCellPosition; }

/** Normalized inclusive bounds of a selection (top/left <= bottom/right). */
export interface CsvSelectionBounds { top: number; left: number; bottom: number; right: number; }

export interface CsvPasteResult {
  rows: string[][];
  selection: CsvSelection;
}

export interface CsvFindOptions {
  /** Default false: searching ignores ASCII/Unicode letter case. */
  caseSensitive?: boolean;
}

/** Optional localized strings for the CSV editor's extra affordances (find bar). */
export interface CsvEditorExtraLabels {
  findPlaceholder: string;
  findNext: string;
  findEmpty: string;
  closeFind: string;
}

export const DEFAULT_CSV_EXTRA_LABELS: Readonly<CsvEditorExtraLabels> = Object.freeze({
  findPlaceholder: 'Find in sheet',
  findNext: 'Find next',
  findEmpty: 'No matches',
  closeFind: 'Close find',
});

function clampIndex(value: number, max: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(Math.max(0, max), Math.floor(value)));
}

function gridDimensions(rows: readonly (readonly string[])[]): { rows: number; columns: number } {
  let columns = 1;
  for (const row of rows) {
    const length = row?.length ?? 0;
    if (length > columns) columns = length;
  }
  return { rows: Math.max(1, rows.length), columns };
}

function cloneRect(rows: readonly (readonly string[])[], rowCount: number, columnCount: number): string[][] {
  const next: string[][] = [];
  for (let row = 0; row < rowCount; row++) {
    const source = rows[row] ?? [];
    const line: string[] = [];
    for (let column = 0; column < columnCount; column++) {
      const value = source[column];
      line.push(typeof value === 'string' ? value : value == null ? '' : String(value));
    }
    next.push(line);
  }
  return next;
}

/** Clamp both ends of a selection to the current grid, keeping anchor/focus order. */
export function normalizeSelection(selection: CsvSelection | null | undefined, rowCount: number, columnCount: number): CsvSelection {
  const rows = Math.max(1, Math.floor(Number.isFinite(rowCount) ? rowCount : 1));
  const columns = Math.max(1, Math.floor(Number.isFinite(columnCount) ? columnCount : 1));
  return {
    anchor: {
      row: clampIndex(selection?.anchor?.row ?? 0, rows - 1),
      column: clampIndex(selection?.anchor?.column ?? 0, columns - 1),
    },
    focus: {
      row: clampIndex(selection?.focus?.row ?? 0, rows - 1),
      column: clampIndex(selection?.focus?.column ?? 0, columns - 1),
    },
  };
}

/** Normalized, inclusive rectangle covered by a selection. */
export function selectionBounds(selection: CsvSelection | null | undefined, rowCount: number, columnCount: number): CsvSelectionBounds {
  const normalized = normalizeSelection(selection, rowCount, columnCount);
  return {
    top: Math.min(normalized.anchor.row, normalized.focus.row),
    left: Math.min(normalized.anchor.column, normalized.focus.column),
    bottom: Math.max(normalized.anchor.row, normalized.focus.row),
    right: Math.max(normalized.anchor.column, normalized.focus.column),
  };
}

/**
 * Insert `count` blank rows before zero based `index` (index === row count appends).
 * Returns a new rectangular grid and never mutates the input.
 */
export function insertRowsAt(rows: readonly (readonly string[])[], index: number, count = 1): string[][] {
  const { rows: rowCount, columns } = gridDimensions(rows);
  const base = cloneRect(rows, rowCount, columns);
  const total = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (total === 0) return base;
  const at = clampIndex(index, rowCount);
  const blank = new Array<string>(columns).fill('');
  base.splice(at, 0, ...Array.from({ length: total }, () => blank.slice()));
  return base;
}

/**
 * Insert `count` blank columns before zero based `index` (index === column count appends).
 * Returns a new rectangular grid and never mutates the input.
 */
export function insertColumnsAt(rows: readonly (readonly string[])[], index: number, count = 1): string[][] {
  const { rows: rowCount, columns } = gridDimensions(rows);
  const base = cloneRect(rows, rowCount, columns);
  const total = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  if (total === 0) return base;
  const at = clampIndex(index, columns);
  for (const row of base) row.splice(at, 0, ...new Array<string>(total).fill(''));
  return base;
}

/**
 * Delete `count` rows starting at zero based `index`. Out of range deletes are a
 * no-op; deleting every row leaves a single blank row so the grid never vanishes.
 */
export function deleteRowsAt(rows: readonly (readonly string[])[], index: number, count = 1): string[][] {
  const { rows: rowCount, columns } = gridDimensions(rows);
  const base = cloneRect(rows, rowCount, columns);
  const total = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  const at = Math.floor(index);
  if (!Number.isFinite(index) || at < 0 || at >= rowCount || total === 0) return base;
  base.splice(at, Math.min(total, rowCount - at));
  if (base.length === 0) base.push(new Array<string>(columns).fill(''));
  return base;
}

/**
 * Delete `count` columns starting at zero based `index`. Out of range deletes
 * are a no-op; deleting every column leaves one blank column.
 */
export function deleteColumnsAt(rows: readonly (readonly string[])[], index: number, count = 1): string[][] {
  const { rows: rowCount, columns } = gridDimensions(rows);
  const base = cloneRect(rows, rowCount, columns);
  const total = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  const at = Math.floor(index);
  if (!Number.isFinite(index) || at < 0 || at >= columns || total === 0) return base;
  const removed = Math.min(total, columns - at);
  for (const row of base) row.splice(at, removed);
  if ((base[0]?.length ?? 0) === 0) for (const row of base) row.push('');
  return base;
}

/**
 * Serialize a rectangular block as clipboard TSV (CRLF between rows, no trailing
 * newline). Fields containing tab, line break or double quote are quoted with
 * doubled inner quotes so spreadsheets and our own paste round-trip them.
 */
export function serializeClipboardGrid(rows: readonly (readonly string[])[]): string {
  return rows
    .map(row => (row ?? [])
      .map(value => {
        const text = value == null ? '' : String(value);
        return /["\t\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
      })
      .join('\t'))
    .join('\r\n');
}

/**
 * Parse clipboard text as a TSV grid. Accepts CRLF/LF/CR row separators, quoted
 * fields with embedded tabs/newlines/doubled quotes, ragged rows and a single
 * trailing row terminator (the convention spreadsheet apps put on copy).
 * Comma separated text is intentionally NOT split: a plain line stays one cell.
 */
export function parseClipboardGrid(text: string): string[][] {
  const source = typeof text === 'string' ? text : '';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') { field += '"'; index += 2; continue; }
        quoted = false;
        index++;
        continue;
      }
      field += char;
      index++;
      continue;
    }
    if (char === '"' && field === '') { quoted = true; index++; continue; }
    if (char === '\t') { row.push(field); field = ''; index++; continue; }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index += 2;
      else index++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
      continue;
    }
    field += char;
    index++;
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.length > 0 ? rows : [['']];
}

/** Clipboard TSV for the cells covered by `selection`. */
export function selectionToClipboardText(rows: readonly (readonly string[])[], selection: CsvSelection): string {
  const { rows: rowCount, columns } = gridDimensions(rows);
  const bounds = selectionBounds(selection, rowCount, columns);
  const matrix: string[][] = [];
  for (let row = bounds.top; row <= bounds.bottom; row++) {
    const line: string[] = [];
    for (let column = bounds.left; column <= bounds.right; column++) {
      const value = rows[row]?.[column];
      line.push(typeof value === 'string' ? value : value == null ? '' : String(value));
    }
    matrix.push(line);
  }
  return serializeClipboardGrid(matrix);
}

/**
 * Paste a clipboard block starting at `startRow`/`startColumn`, expanding rows
 * and columns as needed. Existing values are overwritten only inside the block;
 * every new row/column is padded with blank cells. Returns a new grid plus the
 * selection covering the pasted rectangle (anchor = start = active cell).
 */
export function pasteIntoGrid(
  rows: readonly (readonly string[])[],
  startRow: number,
  startColumn: number,
  block: readonly (readonly string[])[],
): CsvPasteResult {
  const source = gridDimensions(rows);
  const blockRows = block ? block.length : 0;
  let blockColumns = 1;
  for (const line of block ?? []) blockColumns = Math.max(blockColumns, line?.length ?? 0);
  const rowStart = Math.max(0, Number.isFinite(startRow) ? Math.floor(startRow) : 0);
  const columnStart = Math.max(0, Number.isFinite(startColumn) ? Math.floor(startColumn) : 0);
  const targetRows = Math.max(source.rows, rowStart + blockRows);
  const targetColumns = Math.max(source.columns, columnStart + blockColumns);
  const next = cloneRect(rows, targetRows, targetColumns);
  if (blockRows > 0) {
    for (let row = 0; row < blockRows; row++) {
      const line = block[row] ?? [];
      for (let column = 0; column < line.length; column++) {
        const value = line[column];
        next[rowStart + row][columnStart + column] = typeof value === 'string' ? value : value == null ? '' : String(value);
      }
    }
  }
  const selection: CsvSelection = blockRows > 0
    ? {
        anchor: { row: rowStart, column: columnStart },
        focus: { row: rowStart + blockRows - 1, column: columnStart + blockColumns - 1 },
      }
    : {
        anchor: { row: rowStart, column: columnStart },
        focus: { row: rowStart, column: columnStart },
      };
  return { rows: next, selection };
}

/**
 * Find the next cell containing `query` in row-major order starting strictly
 * after `from` and wrapping around. Returns null for an empty query or no match.
 */
export function findNextCell(
  rows: readonly (readonly string[])[],
  query: string,
  from: CsvCellPosition | null | undefined,
  options: CsvFindOptions = {},
): CsvCellPosition | null {
  const needle = typeof query === 'string' ? query : '';
  if (needle === '') return null;
  const { rows: rowCount, columns } = gridDimensions(rows);
  const target = options.caseSensitive ? needle : needle.toLowerCase();
  const startRow = clampIndex(from?.row ?? 0, rowCount - 1);
  const startColumn = clampIndex(from?.column ?? 0, columns - 1);
  const total = rowCount * columns;
  const start = startRow * columns + startColumn;
  for (let step = 1; step <= total; step++) {
    const index = (start + step) % total;
    const row = Math.floor(index / columns);
    const column = index % columns;
    const raw = rows[row]?.[column] ?? '';
    const text = options.caseSensitive ? raw : raw.toLowerCase();
    if (text.includes(target)) return { row, column };
  }
  return null;
}

export interface CsvEditorOptions {
  text: string;
  delimiter?: CsvDelimiter;
  labels?: CsvEditorLabels;
  /** 可选：把行/列操作按钮渲染到外部标题行容器；编辑器自身不再单独占一行。 */
  toolbarHost?: HTMLElement | null;
  /** Called with the complete serialized text after every edit. */
  onChange?(text: string): void;
}

/** `TableLabels` plus optional strings used by the CSV editor's extra controls. */
export type CsvEditorLabels = Partial<TableLabels> & Partial<CsvEditorExtraLabels>;

function mergeExtraLabels(patch?: Partial<CsvEditorExtraLabels> | null): CsvEditorExtraLabels {
  const merged: CsvEditorExtraLabels = { ...DEFAULT_CSV_EXTRA_LABELS };
  if (!patch) return merged;
  for (const key of Object.keys(DEFAULT_CSV_EXTRA_LABELS) as (keyof CsvEditorExtraLabels)[]) {
    const value = (patch as Record<string, unknown>)[key];
    if (typeof value === 'string') merged[key] = value;
  }
  return merged;
}

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/**
 * Lightweight CSV/TSV grid editor built on a contenteditable table.
 * Keyboard: Tab / Shift+Tab / Enter / arrow keys move between cells.
 * Selection: mouse drag, Shift+click, Shift+arrows, row/column/corner headers.
 * Clipboard: Ctrl+C copies the selection as TSV, Ctrl+X cuts, Ctrl+V pastes a
 * TSV block from the active cell and expands rows/columns as needed.
 * Find: Ctrl+F opens a small find bar (Enter / Next finds the next match).
 * Typing, selection painting and toolbar actions keep the external onChange
 * contract (one call per edit) and never re-render while the caret is typing.
 */
export class CsvEditor {
  private readonly host: HTMLElement;
  private readonly toolbarHost: HTMLElement | null;
  private readonly onChange?: (text: string) => void;
  private readonly explicitDelimiter: CsvDelimiter | null;
  private labels: TableLabels;
  private extraLabels: CsvEditorExtraLabels;
  private rows: string[][];
  private delimiter: CsvDelimiter;
  private eol: '\r\n' | '\n' | '\r';
  private active = { row: 0, column: 0 };
  private selection: CsvSelection = {
    anchor: { row: 0, column: 0 },
    focus: { row: 0, column: 0 },
  };
  private paintedSelection: CsvSelectionBounds | null = null;
  private drag: { anchor: CsvCellPosition; moved: boolean } | null = null;
  private internalFocus = false;
  private findBar: HTMLElement | null = null;
  private findInput: HTMLInputElement | null = null;
  private findStatus: HTMLElement | null = null;
  private findQuery = '';
  private destroyed = false;
  private root: HTMLElement | null = null;

  private readonly handleWindowMouseMove = (event: MouseEvent): void => { this.onWindowMouseMove(event); };
  private readonly handleWindowMouseUp = (event: MouseEvent): void => { this.onWindowMouseUp(event); };
  private readonly handleWindowBlur = (): void => { this.endDrag(); };

  constructor(host: HTMLElement, options: CsvEditorOptions) {
    if (!host) throw new Error('CsvEditor requires a host element.');
    this.host = host;
    this.toolbarHost = options?.toolbarHost ?? null;
    this.labels = mergeTableLabels(options?.labels);
    this.extraLabels = mergeExtraLabels(options?.labels);
    this.onChange = options?.onChange;
    this.explicitDelimiter = options?.delimiter ?? null;
    const text = typeof options?.text === 'string' ? options.text : '';
    this.delimiter = options?.delimiter ?? detectDelimiter(text);
    this.eol = detectEol(text);
    this.rows = parseCsv(text, this.delimiter);
    host.classList.add('mdre-csv-host');
    window.addEventListener('mousemove', this.handleWindowMouseMove);
    window.addEventListener('mouseup', this.handleWindowMouseUp);
    window.addEventListener('blur', this.handleWindowBlur);
    this.render();
  }

  /** Current complete text (serialized with the editor's delimiter and line ending). */
  getText(): string {
    return serializeCsv(this.rows, this.delimiter, this.eol);
  }

  /** Replace the whole document. `silent` suppresses `onChange` (external sync). */
  setText(text: string, silent = false): void {
    if (this.destroyed) return;
    const source = typeof text === 'string' ? text : '';
    this.eol = detectEol(source);
    if (!this.explicitDelimiter) this.delimiter = detectDelimiter(source);
    this.rows = parseCsv(source, this.delimiter);
    this.active = { row: 0, column: 0 };
    this.selection = { anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } };
    this.render();
    if (!silent) this.emit();
  }

  setLabels(patch?: CsvEditorLabels | null): void {
    this.labels = mergeTableLabels({ ...this.labels, ...(patch ?? {}) });
    this.extraLabels = mergeExtraLabels({ ...this.extraLabels, ...(patch ?? {}) });
    this.render();
  }

  destroy(): void {
    window.removeEventListener('mousemove', this.handleWindowMouseMove);
    window.removeEventListener('mouseup', this.handleWindowMouseUp);
    window.removeEventListener('blur', this.handleWindowBlur);
    this.destroyed = true;
    this.toolbarHost?.replaceChildren();
    this.host.innerHTML = '';
    this.host.classList.remove('mdre-csv-host');
    this.root = null;
    this.findBar = null;
    this.findInput = null;
    this.findStatus = null;
    this.paintedSelection = null;
    this.drag = null;
    this.rows = [];
  }

  private emit(): void {
    if (!this.destroyed) this.onChange?.(this.getText());
  }

  private dimensions(): { rows: number; columns: number } {
    return { rows: Math.max(1, this.rows.length), columns: this.rows[0]?.length ?? 1 };
  }

  private render(): void {
    if (this.destroyed) return;
    this.findBar = null;
    this.findInput = null;
    this.findStatus = null;
    this.paintedSelection = null;
    this.drag = null;
    this.host.innerHTML = '';
    const root = element('div', 'mdre-csv');
    this.root = root;

    const toolbar = element('div', 'mdre-csv-toolbar');
    const rows = this.rows.length;
    const columns = this.rows[0]?.length ?? 1;
    // Existing add/delete buttons stay at the tail with their original
    // data-action names; the four compact insert buttons act on the active cell.
    const actions: { action: string; label: string; disabled?: boolean; extra?: boolean }[] = [
      { action: 'insert-row-above', label: `↑ ${this.labels.addRow}`, extra: true },
      { action: 'insert-row-below', label: `↓ ${this.labels.addRow}`, extra: true },
      { action: 'insert-column-left', label: `← ${this.labels.addColumn}`, extra: true },
      { action: 'insert-column-right', label: `→ ${this.labels.addColumn}`, extra: true },
      { action: 'add-row', label: this.labels.addRow },
      { action: 'add-column', label: this.labels.addColumn },
      { action: 'delete-row', label: this.labels.deleteRow, disabled: rows <= 1 },
      { action: 'delete-column', label: this.labels.deleteColumn, disabled: columns <= 1 },
    ];
    for (const item of actions) {
      const button = element('button', item.extra ? 'mdre-csv-button mdre-csv-button-insert' : 'mdre-csv-button', item.label);
      button.type = 'button';
      button.dataset.action = item.action;
      button.title = item.label;
      button.disabled = item.disabled === true;
      toolbar.append(button);
    }
    if (this.toolbarHost) this.toolbarHost.replaceChildren(toolbar);
    else root.append(toolbar);

    const scroll = element('div', 'mdre-csv-scroll');
    const table = element('table', 'mdre-csv-table');
    table.setAttribute('aria-label', this.labels.cell);
    const head = element('thead');
    const headRow = element('tr');
    const corner = element('th', 'mdre-csv-corner');
    corner.setAttribute('scope', 'col');
    headRow.append(corner);
    for (let column = 0; column < columns; column++) {
      const th = element('th', 'mdre-csv-column', columnLabel(column));
      th.setAttribute('scope', 'col');
      th.dataset.column = String(column);
      headRow.append(th);
    }
    head.append(headRow);
    table.append(head);

    const body = element('tbody');
    for (let row = 0; row < rows; row++) {
      const tr = element('tr');
      const number = element('th', 'mdre-csv-row', String(row + 1));
      number.setAttribute('scope', 'row');
      number.dataset.row = String(row);
      tr.append(number);
      for (let column = 0; column < columns; column++) {
        tr.append(this.cell(row, column));
      }
      body.append(tr);
    }
    table.append(body);
    scroll.append(table);
    root.append(scroll);

    // Event delegation: re-attached on every render (old DOM nodes are dropped).
    toolbar.addEventListener('click', event => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-action]');
      if (!button || button.disabled) return;
      this.applyAction(button.dataset.action ?? '');
    });
    body.addEventListener('input', event => {
      const cell = (event.target as HTMLElement | null)?.closest<HTMLTableCellElement>('td[data-row]');
      if (!cell) return;
      this.commitCell(cell);
      // Typing over a multi-cell selection edits the active cell and collapses
      // the range without re-rendering, so the caret and IME composition survive.
      if (!this.isCollapsedSelection()) {
        this.selection = {
          anchor: { row: this.active.row, column: this.active.column },
          focus: { row: this.active.row, column: this.active.column },
        };
        this.paintSelection();
      }
    });
    body.addEventListener('focusin', event => {
      if (this.internalFocus) return;
      const cell = (event.target as HTMLElement | null)?.closest<HTMLTableCellElement>('td[data-row]');
      if (!cell) return;
      const row = Number(cell.dataset.row);
      const column = Number(cell.dataset.column);
      this.active = { row, column };
      if (!this.drag) this.selection = { anchor: { row, column }, focus: { row, column } };
      this.paintSelection();
    });
    body.addEventListener('keydown', event => this.onKeyDown(event));
    root.addEventListener('keydown', event => this.onRootKeyDown(event));
    root.addEventListener('copy', event => this.onCopy(event));
    root.addEventListener('cut', event => this.onCut(event));
    root.addEventListener('paste', event => this.onPaste(event));
    root.addEventListener('mousedown', event => this.onMouseDown(event));
    root.addEventListener('dragstart', event => event.preventDefault());

    this.host.append(root);
    this.paintSelection();
  }

  private cell(row: number, column: number): HTMLTableCellElement {
    const td = element('td', 'mdre-csv-cell');
    td.contentEditable = 'true';
    td.spellcheck = false;
    td.dataset.row = String(row);
    td.dataset.column = String(column);
    td.textContent = this.rows[row]?.[column] ?? '';
    td.setAttribute('aria-label', `${this.labels.cell} ${columnLabel(column)}${row + 1}`);
    return td;
  }

  private cellAt(row: number, column: number): HTMLTableCellElement | null {
    if (!this.root) return null;
    const body = this.root.querySelector('tbody');
    const tr = body?.children[row] as HTMLTableRowElement | undefined;
    const td = tr?.children[column + 1] as HTMLTableCellElement | undefined;
    return td && td.tagName === 'TD' ? td : null;
  }

  private columnHeaderAt(column: number): HTMLTableCellElement | null {
    return this.root?.querySelector<HTMLTableCellElement>(`thead th.mdre-csv-column[data-column="${column}"]`) ?? null;
  }

  private rowHeaderAt(row: number): HTMLTableCellElement | null {
    return this.root?.querySelector<HTMLTableCellElement>(`tbody th.mdre-csv-row[data-row="${row}"]`) ?? null;
  }

  private focusDomCell(row: number, column: number, preventScroll = false): void {
    const target = this.cellAt(row, column);
    if (!target) return;
    this.internalFocus = true;
    try {
      try {
        target.focus(preventScroll ? { preventScroll: true } : undefined);
      } catch {
        target.focus();
      }
    } finally {
      this.internalFocus = false;
    }
  }

  private placeCaretAtEnd(cell: HTMLTableCellElement | null): void {
    if (!cell || document.activeElement !== cell) return;
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    range.selectNodeContents(cell);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  private focusCell(row: number, column: number): void {
    const { rows, columns } = this.dimensions();
    const point = { row: clampIndex(row, rows - 1), column: clampIndex(column, columns - 1) };
    this.active = { ...point };
    this.selection = { anchor: { ...point }, focus: { ...point } };
    this.focusDomCell(point.row, point.column);
    this.paintSelection();
  }

  private setSelection(
    anchor: CsvCellPosition,
    focus: CsvCellPosition,
    options: { active?: CsvCellPosition; focusDom?: boolean; preventScroll?: boolean } = {},
  ): void {
    const { rows, columns } = this.dimensions();
    this.selection = normalizeSelection({ anchor, focus }, rows, columns);
    const target = options.active ?? this.selection.anchor;
    this.active = {
      row: clampIndex(target.row, rows - 1),
      column: clampIndex(target.column, columns - 1),
    };
    if (options.focusDom !== false) this.focusDomCell(this.active.row, this.active.column, options.preventScroll === true);
    this.paintSelection();
  }

  private isCollapsedSelection(): boolean {
    return this.selection.anchor.row === this.selection.focus.row
      && this.selection.anchor.column === this.selection.focus.column;
  }

  private clampActive(): void {
    const { rows, columns } = this.dimensions();
    this.active.row = clampIndex(this.active.row, rows - 1);
    this.active.column = clampIndex(this.active.column, columns - 1);
  }

  private commitCell(cell: HTMLTableCellElement): void {
    const row = Number(cell.dataset.row);
    const column = Number(cell.dataset.column);
    const line = this.rows[row];
    if (!line) return;
    const value = cell.textContent ?? '';
    if (line[column] === value) return;
    line[column] = value;
    this.emit();
  }

  private paintSelection(): void {
    const root = this.root;
    if (!root) return;
    const { rows, columns } = this.dimensions();
    const previous = this.paintedSelection;
    if (previous) {
      for (let row = previous.top; row <= previous.bottom; row++) {
        for (let column = previous.left; column <= previous.right; column++) {
          const cell = this.cellAt(row, column);
          if (cell) cell.classList.remove('is-selected', 'is-active');
        }
      }
      if (previous.top === 0 && previous.bottom === rows - 1) {
        for (let column = previous.left; column <= previous.right; column++) this.columnHeaderAt(column)?.classList.remove('is-selected');
      }
      if (previous.left === 0 && previous.right === columns - 1) {
        for (let row = previous.top; row <= previous.bottom; row++) this.rowHeaderAt(row)?.classList.remove('is-selected');
      }
      root.querySelector('.mdre-csv-corner')?.classList.remove('is-selected');
    }
    const next = selectionBounds(this.selection, rows, columns);
    for (let row = next.top; row <= next.bottom; row++) {
      for (let column = next.left; column <= next.right; column++) {
        const cell = this.cellAt(row, column);
        if (!cell) continue;
        cell.classList.add('is-selected');
        if (row === this.active.row && column === this.active.column) cell.classList.add('is-active');
      }
    }
    const allRows = next.top === 0 && next.bottom === rows - 1;
    const allColumns = next.left === 0 && next.right === columns - 1;
    if (allRows) {
      for (let column = next.left; column <= next.right; column++) this.columnHeaderAt(column)?.classList.add('is-selected');
    }
    if (allColumns) {
      for (let row = next.top; row <= next.bottom; row++) this.rowHeaderAt(row)?.classList.add('is-selected');
    }
    if (allRows && allColumns) root.querySelector('.mdre-csv-corner')?.classList.add('is-selected');
    this.paintedSelection = next;
  }

  // ── Mouse selection ──────────────────────────────────────────────────────

  private onMouseDown(event: MouseEvent): void {
    const root = this.root;
    if (event.button !== 0 || !root) return;
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== 'function') return;
    const cell = target.closest<HTMLTableCellElement>('td[data-row]');
    if (cell && cell.closest('.mdre-csv') === root) {
      const { rows, columns } = this.dimensions();
      const point = {
        row: clampIndex(Number(cell.dataset.row), rows - 1),
        column: clampIndex(Number(cell.dataset.column), columns - 1),
      };
      if (event.shiftKey) {
        event.preventDefault();
        const current = normalizeSelection(this.selection, rows, columns);
        this.setSelection(current.anchor, point, { active: current.anchor });
        return;
      }
      // Plain click: keep native caret placement inside the active cell, and
      // start watching for a drag that leaves this cell.
      this.drag = { anchor: { ...point }, moved: false };
      this.active = { ...point };
      this.selection = { anchor: { ...point }, focus: { ...point } };
      this.paintSelection();
      return;
    }
    const header = target.closest<HTMLTableCellElement>('th');
    if (!header || header.closest('.mdre-csv') !== root) return;
    event.preventDefault();
    const { rows, columns } = this.dimensions();
    const lastRow = rows - 1;
    const lastColumn = columns - 1;
    const previous = normalizeSelection(this.selection, rows, columns);
    if (header.classList.contains('mdre-csv-corner')) {
      this.setSelection({ row: 0, column: 0 }, { row: lastRow, column: lastColumn }, { active: { row: 0, column: 0 }, preventScroll: true });
      return;
    }
    if (header.classList.contains('mdre-csv-column')) {
      const column = clampIndex(Number(header.dataset.column), lastColumn);
      const anchorColumn = event.shiftKey ? previous.anchor.column : column;
      this.setSelection(
        { row: 0, column: anchorColumn },
        { row: lastRow, column },
        { active: { row: 0, column: anchorColumn }, preventScroll: true },
      );
      return;
    }
    if (header.classList.contains('mdre-csv-row')) {
      const row = clampIndex(Number(header.dataset.row), lastRow);
      const anchorRow = event.shiftKey ? previous.anchor.row : row;
      this.setSelection(
        { row: anchorRow, column: 0 },
        { row, column: lastColumn },
        { active: { row: anchorRow, column: 0 }, preventScroll: true },
      );
    }
  }

  private extendDragTo(target: EventTarget | null): void {
    const drag = this.drag;
    const root = this.root;
    if (!drag || !root) return;
    const node = target as HTMLElement | null;
    const cell = node && typeof node.closest === 'function' ? node.closest<HTMLTableCellElement>('td[data-row]') : null;
    if (!cell || cell.closest('.mdre-csv') !== root) return;
    const point = { row: Number(cell.dataset.row), column: Number(cell.dataset.column) };
    if (!Number.isFinite(point.row) || !Number.isFinite(point.column)) return;
    if (point.row === drag.anchor.row && point.column === drag.anchor.column) return;
    drag.moved = true;
    root.classList.add('is-selecting');
    this.setSelection(drag.anchor, point, { active: drag.anchor, focusDom: false });
  }

  private onWindowMouseMove(event: MouseEvent): void {
    const drag = this.drag;
    if (!drag || this.destroyed) return;
    if ((event.buttons & 1) === 0) {
      this.endDrag();
      return;
    }
    this.extendDragTo(event.target);
    if (!drag.moved && (event.clientX || event.clientY)) {
      const under = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(event.clientX, event.clientY) : null;
      if (under) this.extendDragTo(under);
    }
    if (!drag.moved) return;
    event.preventDefault();
    const native = window.getSelection();
    if (native && native.rangeCount > 0) native.removeAllRanges();
  }

  private onWindowMouseUp(event: MouseEvent): void {
    if (!this.drag) return;
    this.endDrag(event);
  }

  private endDrag(event?: MouseEvent): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    this.root?.classList.remove('is-selecting');
    if (!drag.moved) return;
    if (event) this.extendDragToTarget(event.target);
    // Resolving the mouseup cell goes through `extendDragTo`, which re-adds the
    // dragging class; always clear it once the gesture is over.
    this.root?.classList.remove('is-selecting');
    const active = this.cellAt(this.active.row, this.active.column);
    if (active && document.activeElement !== active) this.focusDomCell(this.active.row, this.active.column);
    this.placeCaretAtEnd(active);
  }

  private extendDragToTarget(target: EventTarget | null): void {
    // `endDrag` has already cleared the drag state; temporarily restore it so the
    // shared extend helper can resolve the mouseup cell.
    const drag = { anchor: { ...this.active }, moved: true };
    this.drag = drag;
    this.extendDragTo(target);
    this.drag = null;
  }

  // ── Clipboard ────────────────────────────────────────────────────────────

  private clipboardTarget(event: ClipboardEvent): HTMLTableCellElement | null {
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.closest !== 'function') return null;
    const cell = target.closest<HTMLTableCellElement>('td[data-row]');
    if (!cell || !this.root || cell.closest('.mdre-csv') !== this.root) return null;
    return cell;
  }

  private hasNativeTextSelection(cell: HTMLTableCellElement): boolean {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
    const node = selection.anchorNode;
    return !!node && cell.contains(node);
  }

  private onCopy(event: ClipboardEvent): void {
    const cell = this.clipboardTarget(event);
    if (!cell) return;
    // Inside a single cell a non-collapsed native text selection keeps the
    // browser's normal copy; everything else copies the selected cell block.
    if (this.isCollapsedSelection() && this.hasNativeTextSelection(cell)) return;
    event.preventDefault();
    event.clipboardData?.setData('text/plain', selectionToClipboardText(this.rows, this.selection));
  }

  private onCut(event: ClipboardEvent): void {
    const cell = this.clipboardTarget(event);
    if (!cell) return;
    if (this.isCollapsedSelection() && this.hasNativeTextSelection(cell)) return;
    event.preventDefault();
    event.clipboardData?.setData('text/plain', selectionToClipboardText(this.rows, this.selection));
    if (this.clearSelectedValues()) this.emit();
  }

  private onPaste(event: ClipboardEvent): void {
    const cell = this.clipboardTarget(event);
    if (!cell) return;
    const text = event.clipboardData?.getData('text/plain') ?? '';
    event.preventDefault();
    this.applyPaste(parseClipboardGrid(text));
  }

  private clearSelectedValues(): boolean {
    const { rows, columns } = this.dimensions();
    const bounds = selectionBounds(this.selection, rows, columns);
    let changed = false;
    for (let row = bounds.top; row <= bounds.bottom; row++) {
      for (let column = bounds.left; column <= bounds.right; column++) {
        const line = this.rows[row];
        if (!line || line[column] === '') continue;
        line[column] = '';
        changed = true;
        const cell = this.cellAt(row, column);
        if (cell) cell.textContent = '';
      }
    }
    return changed;
  }

  private applyPaste(block: string[][]): void {
    const { rows: rowCount, columns } = this.dimensions();
    const startRow = clampIndex(this.active.row, rowCount - 1);
    const startColumn = clampIndex(this.active.column, columns - 1);
    const result = pasteIntoGrid(this.rows, startRow, startColumn, block);
    const nextColumns = result.rows[0]?.length ?? 1;
    const expanded = result.rows.length !== rowCount || nextColumns !== columns;
    this.rows = result.rows;
    this.selection = normalizeSelection(result.selection, result.rows.length, nextColumns);
    this.active = { row: startRow, column: startColumn };
    if (expanded) {
      this.render();
      this.focusDomCell(startRow, startColumn);
      this.paintSelection();
    } else {
      // Update only the overwritten cells so the focused cell keeps its caret.
      const bounds = selectionBounds(this.selection, result.rows.length, nextColumns);
      for (let row = bounds.top; row <= bounds.bottom; row++) {
        for (let column = bounds.left; column <= bounds.right; column++) {
          const cell = this.cellAt(row, column);
          if (cell) cell.textContent = this.rows[row]?.[column] ?? '';
        }
      }
      this.paintSelection();
    }
    this.placeCaretAtEnd(this.cellAt(startRow, startColumn));
    this.emit();
  }

  // ── Find bar ─────────────────────────────────────────────────────────────

  private onRootKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      this.openFind();
    }
  }

  private openFind(): void {
    const root = this.root;
    if (!root) return;
    if (this.findInput) {
      this.findInput.focus();
      this.findInput.select();
      return;
    }
    const bar = element('div', 'mdre-csv-find');
    bar.setAttribute('role', 'search');
    const input = element('input', 'mdre-csv-find-input');
    input.type = 'text';
    input.spellcheck = false;
    input.value = this.findQuery;
    input.placeholder = this.extraLabels.findPlaceholder;
    input.setAttribute('aria-label', this.extraLabels.findPlaceholder);
    const status = element('span', 'mdre-csv-find-status');
    status.setAttribute('aria-live', 'polite');
    const next = element('button', 'mdre-csv-button mdre-csv-find-next', this.extraLabels.findNext);
    next.type = 'button';
    const close = element('button', 'mdre-csv-button mdre-csv-find-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', this.extraLabels.closeFind);
    close.title = this.extraLabels.closeFind;
    input.addEventListener('input', () => { this.findQuery = input.value; status.textContent = ''; });
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        this.findNext(input.value, status);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        this.closeFind();
      }
    });
    next.addEventListener('click', () => {
      this.findNext(input.value, status);
      input.focus();
    });
    close.addEventListener('click', () => this.closeFind());
    bar.append(input, status, next, close);
    const scroll = root.querySelector('.mdre-csv-scroll');
    if (scroll) root.insertBefore(bar, scroll);
    else root.append(bar);
    this.findBar = bar;
    this.findInput = input;
    this.findStatus = status;
    input.focus();
    input.select();
  }

  private findNext(query: string, status: HTMLElement | null): void {
    const value = typeof query === 'string' ? query : '';
    this.findQuery = value;
    if (!value) {
      if (status) status.textContent = '';
      return;
    }
    const { rows, columns } = this.dimensions();
    const from = { row: clampIndex(this.active.row, rows - 1), column: clampIndex(this.active.column, columns - 1) };
    const match = findNextCell(this.rows, value, from);
    if (!match) {
      if (status) status.textContent = this.extraLabels.findEmpty;
      return;
    }
    if (status) status.textContent = '';
    this.active = { ...match };
    this.selection = { anchor: { ...match }, focus: { ...match } };
    this.paintSelection();
    const cell = this.cellAt(match.row, match.column);
    if (cell && typeof cell.scrollIntoView === 'function') cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  private closeFind(): void {
    this.findBar?.remove();
    this.findBar = null;
    this.findInput = null;
    this.findStatus = null;
    if (this.destroyed) return;
    this.focusDomCell(this.active.row, this.active.column);
  }

  // ── Keyboard ─────────────────────────────────────────────────────────────

  private onKeyDown(event: KeyboardEvent): void {
    if (event.isComposing || event.keyCode === 229) return;
    const cell = (event.target as HTMLElement | null)?.closest<HTMLTableCellElement>('td[data-row]');
    if (!cell) return;
    const { rows, columns } = this.dimensions();
    const cellRow = clampIndex(Number(cell.dataset.row), rows - 1);
    const cellColumn = clampIndex(Number(cell.dataset.column), columns - 1);
    if (this.active.row !== cellRow || this.active.column !== cellColumn) {
      this.active = { row: cellRow, column: cellColumn };
      this.selection = { anchor: { row: cellRow, column: cellColumn }, focus: { row: cellRow, column: cellColumn } };
    }
    // Leave Ctrl/Cmd/Alt shortcuts to the browser (copy/cut/paste, undo/redo).
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const row = this.active.row;
    const column = this.active.column;
    const selecting = !this.isCollapsedSelection();
    const current = normalizeSelection(this.selection, rows, columns);
    let nextRow = row;
    let nextColumn = column;
    switch (event.key) {
      case 'Tab':
        event.preventDefault();
        if (event.shiftKey) {
          if (column > 0) nextColumn = column - 1;
          else if (row > 0) { nextRow = row - 1; nextColumn = columns - 1; }
          else return;
        } else if (column < columns - 1) nextColumn = column + 1;
        else if (row < rows - 1) { nextRow = row + 1; nextColumn = 0; }
        else return;
        this.focusCell(nextRow, nextColumn);
        return;
      case 'Enter':
        event.preventDefault();
        if (event.shiftKey) { if (row === 0) return; nextRow = row - 1; }
        else { if (row >= rows - 1) return; nextRow = row + 1; }
        this.focusCell(nextRow, nextColumn);
        return;
      case 'ArrowUp':
      case 'ArrowDown':
      case 'ArrowLeft':
      case 'ArrowRight': {
        event.preventDefault();
        if (event.shiftKey) {
          const focus = { ...current.focus };
          if (event.key === 'ArrowUp') focus.row = Math.max(0, focus.row - 1);
          else if (event.key === 'ArrowDown') focus.row = Math.min(rows - 1, focus.row + 1);
          else if (event.key === 'ArrowLeft') focus.column = Math.max(0, focus.column - 1);
          else focus.column = Math.min(columns - 1, focus.column + 1);
          this.setSelection(current.anchor, focus, { active: current.anchor });
          return;
        }
        if (event.key === 'ArrowUp') { if (row === 0) return; nextRow = row - 1; }
        else if (event.key === 'ArrowDown') { if (row >= rows - 1) return; nextRow = row + 1; }
        else if (event.key === 'ArrowLeft') { if (column === 0) return; nextColumn = column - 1; }
        else { if (column >= columns - 1) return; nextColumn = column + 1; }
        this.focusCell(nextRow, nextColumn);
        return;
      }
      case 'Escape':
        if (selecting) {
          event.preventDefault();
          this.setSelection(current.anchor, current.anchor, { active: current.anchor });
        }
        if (this.findBar) {
          event.preventDefault();
          this.closeFind();
        }
        return;
      case 'Delete':
      case 'Backspace':
        // A single cell keeps native contenteditable deletion; a range clears
        // every selected cell at once (one onChange -> one undo step).
        if (selecting) {
          event.preventDefault();
          if (this.clearSelectedValues()) this.emit();
        }
        return;
      default:
        return;
    }
  }

  // ── Toolbar actions ──────────────────────────────────────────────────────

  private applyAction(action: string): void {
    const rows = this.rows.length;
    const columns = this.rows[0]?.length ?? 1;
    this.clampActive();
    let nextRow = this.active.row;
    let nextColumn = this.active.column;
    switch (action) {
      case 'add-row':
        this.rows.push(new Array(columns).fill(''));
        nextRow = this.rows.length - 1;
        break;
      case 'add-column':
        for (const row of this.rows) row.push('');
        nextColumn = columns;
        break;
      case 'insert-row-above':
        this.rows = insertRowsAt(this.rows, this.active.row, 1);
        break;
      case 'insert-row-below':
        this.rows = insertRowsAt(this.rows, this.active.row + 1, 1);
        nextRow = this.active.row + 1;
        break;
      case 'insert-column-left':
        this.rows = insertColumnsAt(this.rows, this.active.column, 1);
        break;
      case 'insert-column-right':
        this.rows = insertColumnsAt(this.rows, this.active.column + 1, 1);
        nextColumn = this.active.column + 1;
        break;
      case 'delete-row':
        if (rows <= 1) return;
        this.rows = deleteRowsAt(this.rows, this.active.row, 1);
        nextRow = Math.min(this.active.row, this.rows.length - 1);
        break;
      case 'delete-column':
        if (columns <= 1) return;
        this.rows = deleteColumnsAt(this.rows, this.active.column, 1);
        nextColumn = Math.min(this.active.column, (this.rows[0]?.length ?? 1) - 1);
        break;
      default:
        return;
    }
    this.active = { row: nextRow, column: nextColumn };
    this.selection = { anchor: { ...this.active }, focus: { ...this.active } };
    this.render();
    this.focusCell(this.active.row, this.active.column);
    this.emit();
  }
}
