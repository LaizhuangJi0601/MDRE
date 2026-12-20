/**
 * Lightweight XLSX export for the editable viewer.
 *
 * The full SheetJS build (`xlsx`, NOT the read-only mini build) is loaded
 * lazily. It rewrites the whole package from the original buffer + the current
 * in-memory edits. This keeps cell values, formulas and number formats but is
 * NOT lossless: fonts/fills/alignment, pictures, charts, comments, macros and
 * other package parts are not guaranteed to survive. The original buffer is
 * never modified and bytes are verified by reading them back before returning.
 */
import type { CellObject, WorkBook, WorkSheet } from 'xlsx';
import type { CellEdit } from './edit';

export type FullXlsxApi = typeof import('xlsx');

let fullXlsxLoader: Promise<FullXlsxApi> | null = null;

/** Lazily import the full (non-mini) xlsx build; a failed load may be retried. */
export function loadFullXlsx(): Promise<FullXlsxApi> {
  if (!fullXlsxLoader) {
    const pending = import('xlsx').then(module => {
      const candidate = module as unknown as FullXlsxApi & { default?: FullXlsxApi };
      if (typeof candidate.read === 'function' && typeof candidate.write === 'function') return candidate;
      if (candidate.default && typeof candidate.default.read === 'function') return candidate.default;
      throw new Error('The full xlsx build is unavailable.');
    });
    fullXlsxLoader = pending;
    pending.catch(() => { if (fullXlsxLoader === pending) fullXlsxLoader = null; });
  }
  return fullXlsxLoader;
}

function copyBytes(source: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
  const view = source as ArrayBufferView;
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy;
}

function outputBytes(output: unknown): Uint8Array {
  if (output instanceof ArrayBuffer) return new Uint8Array(output.slice(0));
  if (ArrayBuffer.isView(output)) {
    const view = output as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy;
  }
  if (Array.isArray(output)) return new Uint8Array(output as number[]);
  throw new Error('The xlsx writer returned an unsupported output type.');
}

/**
 * Apply one edit to a SheetJS worksheet in place.
 * - value edits replace the content but keep the previous style object and,
 *   for numbers, the previous number format;
 * - formula edits store the formula source without `=` and drop the cached
 *   value so the viewer/exporter never pretends to have recalculated it;
 * - clearing removes the value (a style-only stub is kept when available).
 */
export function applyEditToWorksheet(xlsx: FullXlsxApi, sheet: WorkSheet, edit: CellEdit): void {
  const address = xlsx.utils.encode_cell({ r: edit.row, c: edit.column });
  const existing = sheet[address] as CellObject | undefined;
  const input = edit.value;
  if (input.kind === 'empty') {
    if (!existing) return;
    if (existing.s !== undefined) sheet[address] = { t: 'z', s: existing.s } as CellObject;
    else delete sheet[address];
    return;
  }
  let cell: CellObject;
  switch (input.kind) {
    case 'number':
      cell = { t: 'n', v: input.value };
      break;
    case 'boolean':
      cell = { t: 'b', v: input.value };
      break;
    case 'text':
      cell = { t: 's', v: input.value };
      break;
    case 'formula':
      cell = { t: 'n', f: input.formula };
      break;
  }
  if (existing) {
    if (existing.s !== undefined) cell.s = existing.s;
    if (input.kind === 'number' && existing.z !== undefined) cell.z = existing.z;
  }
  sheet[address] = cell;
  // Grow the used range when a previously empty cell got content.
  let range: { s: { r: number; c: number }; e: { r: number; c: number } };
  try {
    range = sheet['!ref'] ? xlsx.utils.decode_range(sheet['!ref']) : { s: { r: edit.row, c: edit.column }, e: { r: edit.row, c: edit.column } };
  } catch {
    range = { s: { r: edit.row, c: edit.column }, e: { r: edit.row, c: edit.column } };
  }
  range.s.r = Math.min(range.s.r, edit.row);
  range.s.c = Math.min(range.s.c, edit.column);
  range.e.r = Math.max(range.e.r, edit.row);
  range.e.c = Math.max(range.e.c, edit.column);
  sheet['!ref'] = xlsx.utils.encode_range(range);
}

/**
 * Read the exported bytes back and make sure every edit is present with the
 * expected type/value/formula. Throws on the first mismatch.
 */
export async function verifyEditedWorkbook(bytes: Uint8Array, edits: CellEdit[]): Promise<void> {
  const xlsx = await loadFullXlsx();
  let workbook: WorkBook;
  try {
    workbook = xlsx.read(copyBytes(bytes), {
      type: 'array',
      cellFormula: true,
      sheetStubs: true,
      cellDates: false,
      cellNF: false,
      cellText: false,
      cellStyles: false,
    } as Parameters<FullXlsxApi['read']>[1]);
  } catch (reason) {
    throw new Error(`The exported workbook could not be read back: ${reason instanceof Error ? reason.message : String(reason)}`);
  }
  for (const edit of edits) {
    const name = workbook.SheetNames?.[edit.sheet];
    const sheet = name ? workbook.Sheets?.[name] : undefined;
    const address = xlsx.utils.encode_cell({ r: edit.row, c: edit.column });
    if (!sheet) throw new Error(`Exported workbook is missing sheet ${edit.sheet} (${address}).`);
    const cell = sheet[address] as CellObject | undefined;
    const input = edit.value;
    let ok = false;
    switch (input.kind) {
      case 'empty':
        ok = !cell || ((cell.v === undefined || cell.v === null || cell.v === '') && !cell.f);
        break;
      case 'number':
        ok = !!cell && cell.t === 'n' && typeof cell.v === 'number' && cell.v === input.value;
        break;
      case 'boolean':
        ok = !!cell && cell.t === 'b' && !!cell.v === input.value;
        break;
      case 'text':
        ok = !!cell && (String(cell.t) === 's' || String(cell.t) === 'str') && String(cell.v ?? '') === input.value;
        break;
      case 'formula':
        ok = !!cell && typeof cell.f === 'string' && cell.f.replace(/^=/, '') === input.formula;
        break;
    }
    if (!ok) throw new Error(`The exported workbook failed read-back verification at ${name}!${address}.`);
  }
}

/**
 * Build a new .xlsx byte array from the original buffer and the current edits.
 * Resolves with verified bytes; rejects with a readable error on failure. The
 * original array/buffer is never mutated, and any failure leaves the caller's
 * edit state untouched.
 */
export async function buildEditedWorkbookCopy(original: ArrayBuffer | ArrayBufferView, edits: CellEdit[]): Promise<Uint8Array> {
  const source = copyBytes(original);
  if (source.byteLength === 0) throw new Error('The original workbook is empty.');
  const zipSignature = source[0] === 0x50 && source[1] === 0x4b
    && ((source[2] === 0x03 && source[3] === 0x04) || (source[2] === 0x05 && source[3] === 0x06) || (source[2] === 0x07 && source[3] === 0x08));
  if (!zipSignature) throw new Error('The original workbook is not an XLSX package.');
  const xlsx = await loadFullXlsx();
  let workbook: WorkBook;
  try {
    workbook = xlsx.read(source, {
      type: 'array',
      cellDates: true,
      cellNF: true,
      cellText: true,
      cellFormula: true,
      cellStyles: true,
      cellHTML: false,
      sheetStubs: false,
    } as Parameters<FullXlsxApi['read']>[1]);
  } catch (reason) {
    throw new Error(`The original workbook could not be read for export: ${reason instanceof Error ? reason.message : String(reason)}`);
  }
  if (!workbook || !Array.isArray(workbook.SheetNames) || workbook.SheetNames.length === 0) {
    throw new Error('The original workbook has no sheets.');
  }
  for (const edit of edits) {
    if (!Number.isInteger(edit.sheet) || !Number.isInteger(edit.row) || !Number.isInteger(edit.column) || edit.sheet < 0 || edit.row < 0 || edit.column < 0) {
      throw new Error('The workbook copy received an invalid edit address.');
    }
    const name = workbook.SheetNames[edit.sheet];
    const sheet = name ? workbook.Sheets?.[name] : undefined;
    if (!sheet) throw new Error(`The workbook copy could not find sheet index ${edit.sheet}.`);
    applyEditToWorksheet(xlsx, sheet, edit);
  }
  let written: unknown;
  try {
    written = xlsx.write(workbook, { type: 'array', bookType: 'xlsx', cellStyles: true, compression: true } as Parameters<FullXlsxApi['write']>[1]);
  } catch (reason) {
    throw new Error(`The workbook copy could not be written: ${reason instanceof Error ? reason.message : String(reason)}`);
  }
  const bytes = outputBytes(written);
  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new Error('The workbook copy is not a valid XLSX package.');
  }
  await verifyEditedWorkbook(bytes, edits);
  return bytes;
}
