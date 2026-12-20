/**
 * Shared spreadsheet module for MarkFlow AW 0.3.1: read-only XLSX viewer and a
 * lightweight editable CSV/TSV grid.
 *
 * The module never imports project files, CSS, Tauri or VS Code APIs. All UI
 * strings come from `TableLabels` (English defaults); the host imports
 * `spreadsheet.css` (optional) and injects localized labels/theme variables.
 *
 * Usage:
 * ```ts
 * import { WorkbookViewer, CsvEditor, isTablePath, delimiterFor } from './spreadsheet';
 * import './spreadsheet/spreadsheet.css';
 *
 * const kind = isTablePath(path);            // 'xlsx' | 'csv' | 'tsv' | null
 * if (kind === 'xlsx') await new WorkbookViewer(host, labels).open(buffer, name);
 * else new CsvEditor(host, { text, delimiter: delimiterFor(path), onChange });
 * ```
 */

export {
  WorkbookViewer,
  parseWorkbook,
  formatCellText,
  formatBuiltInDate,
  getSheetCell,
  sheetCellKey,
  columnLabel,
  MAX_DISPLAY_ROWS,
  MAX_DISPLAY_COLUMNS,
} from './workbook';
export type { CellKind, DisplayCell, MergeRange, SheetData, WorkbookData } from './workbook';

export {
  CsvEditor,
  parseCsv,
  serializeCsv,
  detectDelimiter,
  detectEol,
} from './csv';
export type { CsvDelimiter, CsvEditorOptions } from './csv';

export { DEFAULT_TABLE_LABELS, mergeTableLabels, formatTableLabel } from './labels';
export type { TableLabels } from './labels';

export type TableKind = 'xlsx' | 'csv' | 'tsv';

const XLSX_EXTENSIONS = new Set(['xlsx', 'xlsm', 'xltx', 'xltm']);
const CSV_EXTENSIONS = new Set(['csv']);
const TSV_EXTENSIONS = new Set(['tsv', 'tab']);

function baseName(path: string): string {
  const value = typeof path === 'string' ? path.trim() : '';
  const cut = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  return cut >= 0 ? value.slice(cut + 1) : value;
}

function extensionOf(path: string): string | null {
  const name = baseName(path);
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  return name.slice(dot + 1).toLowerCase();
}

/**
 * Classify a file path as a supported table document.
 *
 * Only OOXML spreadsheet files are accepted for the read-only viewer; the xlsx
 * mini build does not support legacy binary `.xls`, `.xlsb` or ODS files, so
 * those return `null` (the host should treat them as unsupported).
 */
export function isTablePath(path: string): TableKind | null {
  const extension = extensionOf(path);
  if (!extension) return null;
  if (XLSX_EXTENSIONS.has(extension)) return 'xlsx';
  if (CSV_EXTENSIONS.has(extension)) return 'csv';
  if (TSV_EXTENSIONS.has(extension)) return 'tsv';
  return null;
}

/** Delimiter to use for a path: tab for `.tsv`/`.tab`, comma otherwise. */
export function delimiterFor(path: string): ',' | '\t' {
  return isTablePath(path) === 'tsv' ? '\t' : ',';
}
