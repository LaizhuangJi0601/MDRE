/**
 * In-memory editing model for the XLSX viewer.
 *
 * Everything here is pure (no DOM / Tauri / Node API) so the behaviour can be
 * unit tested under tsx. Edits never touch the original workbook buffer; they
 * are kept as an overlay that the viewer renders and the lightweight exporter
 * replays onto a copy.
 */
import type { CellStyle } from './ooxml';
import type { DisplayCell } from '../workbook';

/** Normalized user input for one edited cell. */
export type CellInput =
  | { kind: 'number'; value: number }
  | { kind: 'text'; value: string }
  | { kind: 'boolean'; value: boolean }
  /** Formula source without the leading `=` (never recalculated by the viewer). */
  | { kind: 'formula'; formula: string }
  /** Explicitly cleared cell. */
  | { kind: 'empty' };

export interface CellEdit {
  sheet: number;
  row: number;
  column: number;
  value: CellInput;
}

export interface EditLocation {
  sheet: number;
  row: number;
  column: number;
}

interface EditOperation extends EditLocation {
  /** Previous edited value; undefined means the cell was still the original one. */
  before: CellInput | undefined;
  after: CellInput;
}

const MAX_HISTORY = 200;
const editKey = (sheet: number, row: number, column: number): string => `${sheet}:${row}:${column}`;

/**
 * Parse the raw text the user typed into the cell editor.
 *
 * - `=...` → formula source (kept verbatim without `=`, never evaluated).
 * - `TRUE` / `FALSE` (case-insensitive, surrounding spaces ignored) → boolean.
 * - plain decimal / scientific numbers → number.
 * - empty string → empty cell.
 * - everything else (including `1,234` and `50%`) → literal text, spaces kept.
 */
export function parseCellInput(input: string): CellInput {
  if (typeof input !== 'string' || input === '') return { kind: 'empty' };
  const trimmed = input.trim();
  if (trimmed === '') return { kind: 'text', value: input };
  if (trimmed.startsWith('=')) {
    const formula = trimmed.slice(1);
    if (formula.trim().length > 0) return { kind: 'formula', formula };
    return { kind: 'text', value: input };
  }
  const upper = trimmed.toUpperCase();
  if (upper === 'TRUE') return { kind: 'boolean', value: true };
  if (upper === 'FALSE') return { kind: 'boolean', value: false };
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    const value = Number(trimmed);
    if (Number.isFinite(value)) return { kind: 'number', value };
  }
  return { kind: 'text', value: input };
}

export function cellInputsEqual(left: CellInput | undefined, right: CellInput | undefined): boolean {
  if (!left || !right) return left === right;
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case 'number': return right.kind === 'number' && left.value === right.value;
    case 'boolean': return right.kind === 'boolean' && left.value === right.value;
    case 'text': return right.kind === 'text' && left.value === right.value;
    case 'formula': return right.kind === 'formula' && left.formula === right.formula;
    case 'empty': return true;
  }
}

/**
 * Build the display cell for an edited value. The previous cell's style is
 * kept (formatting is untouched in the viewer); runs/links/formula cache of
 * the original cell are intentionally dropped because the content changed.
 */
export function displayCellForEdit(input: CellInput, style?: CellStyle): DisplayCell | undefined {
  const withStyle = style ? { style } : {};
  switch (input.kind) {
    case 'empty':
      return undefined;
    case 'number':
      return { text: String(input.value), kind: 'number', ...withStyle };
    case 'boolean':
      return { text: input.value ? 'TRUE' : 'FALSE', kind: 'boolean', ...withStyle };
    case 'text':
      return { text: input.value, kind: 'string', ...withStyle };
    case 'formula':
      return {
        text: `=${input.formula}`,
        kind: 'string',
        formula: input.formula,
        formulaUncached: true,
        ...withStyle,
      };
  }
}

/**
 * Undo/redo history plus the current overlay of edits keyed by sheet + cell.
 * One instance belongs to one opened workbook; `reset()` clears everything.
 */
export class CellEditHistory {
  private undoStack: EditOperation[] = [];
  private redoStack: EditOperation[] = [];
  private current = new Map<string, CellEdit>();

  reset(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.current.clear();
  }

  /** True when at least one cell differs from the opened original. */
  get dirty(): boolean {
    return this.current.size > 0;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get(sheet: number, row: number, column: number): CellInput | undefined {
    return this.current.get(editKey(sheet, row, column))?.value;
  }

  /** Current edits in application order (does not expose internal state). */
  entries(): CellEdit[] {
    return Array.from(this.current.values(), edit => ({ ...edit }));
  }

  /**
   * Record one committed edit. Returns false for invalid coordinates or when
   * the cell already holds the same edited value (no history entry then).
   */
  commit(sheet: number, row: number, column: number, input: CellInput): boolean {
    if (!Number.isInteger(sheet) || !Number.isInteger(row) || !Number.isInteger(column) || sheet < 0 || row < 0 || column < 0) return false;
    const key = editKey(sheet, row, column);
    const existing = this.current.get(key);
    if (existing && cellInputsEqual(existing.value, input)) return false;
    const operation: EditOperation = { sheet, row, column, before: existing?.value, after: input };
    this.undoStack.push(operation);
    if (this.undoStack.length > MAX_HISTORY) this.undoStack.shift();
    this.redoStack = [];
    this.current.set(key, { sheet, row, column, value: input });
    return true;
  }

  /** Revert the latest edit; returns the affected cell so the UI can reveal it. */
  undo(): EditLocation | null {
    const operation = this.undoStack.pop();
    if (!operation) return null;
    this.redoStack.push(operation);
    const key = editKey(operation.sheet, operation.row, operation.column);
    if (operation.before === undefined) this.current.delete(key);
    else this.current.set(key, { sheet: operation.sheet, row: operation.row, column: operation.column, value: operation.before });
    return { sheet: operation.sheet, row: operation.row, column: operation.column };
  }

  redo(): EditLocation | null {
    const operation = this.redoStack.pop();
    if (!operation) return null;
    this.undoStack.push(operation);
    this.current.set(editKey(operation.sheet, operation.row, operation.column), {
      sheet: operation.sheet, row: operation.row, column: operation.column, value: operation.after,
    });
    return { sheet: operation.sheet, row: operation.row, column: operation.column };
  }
}

/**
 * Suggested name for the exported copy. The original extension (xlsm/xltx/…)
 * is replaced by `.xlsx` because the lightweight export is always a plain
 * macro-free workbook. Never returns the original name for an `.xlsx` input.
 */
export function suggestCopyName(original: string | null | undefined): string {
  const base = String(original ?? '').trim().replace(/^.*[\\/]/, '');
  const stem = base.replace(/\.(xlsx|xlsm|xltx|xltm)$/i, '').replace(/[. ]+$/g, '');
  return `${stem || 'workbook'} - 副本.xlsx`;
}

/** Normalize a workbook path for the "never overwrite the original" guard. */
export function normalizeWorkbookPath(path: string | null | undefined): string {
  let value = String(path ?? '').trim().replace(/^\\\\\?\\/, '');
  value = value.replace(/\//g, '\\').replace(/\\+/g, '\\').replace(/\\+$/, '');
  return value.toLowerCase();
}

export function isSameWorkbookPath(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  const a = normalizeWorkbookPath(left);
  const b = normalizeWorkbookPath(right);
  return a.length > 0 && a === b;
}
