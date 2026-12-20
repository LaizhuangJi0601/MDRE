/**
 * Minimal type declarations for the xlsx "mini" browser build.
 *
 * MarkFlow AW imports `xlsx/dist/xlsx.mini.min.js` (about 250 KB) instead of the
 * package main entry (about 900 KB) to keep the shipped bundle small. The
 * npm package only types the main entry, so this file describes the small
 * subset of the SheetJS API used by src/spreadsheet.
 */
declare module 'xlsx/dist/xlsx.mini.min.js' {
  export interface CellAddress {
    r: number;
    c: number;
  }

  export interface Range {
    s: CellAddress;
    e: CellAddress;
  }

  export interface WorkSheetCell {
    /** Cell type: `b` boolean, `n` number, `e` error, `s` string, `d` date, `z` stub. */
    t?: string;
    /** Raw value (string / number / boolean / Date). */
    v?: unknown;
    /** Formatted text as displayed by spreadsheet applications. */
    w?: string;
    /** Number format string. */
    z?: string;
    /** Formula (without leading `=`). */
    f?: string;
  }

  export interface WorkSheet {
    '!ref'?: string;
    '!merges'?: Range[];
    '!cols'?: unknown;
    '!rows'?: unknown;
    [cell: string]: unknown;
  }

  export interface WorkBook {
    SheetNames: string[];
    Sheets: Record<string, WorkSheet>;
    Workbook?: {
      WBProps?: {
        date1904?: boolean;
      };
    };
  }

  export interface ParsingOptions {
    type?: 'array' | 'binary' | 'base64' | 'buffer' | 'file' | 'string';
    cellDates?: boolean;
    cellNF?: boolean;
    cellText?: boolean;
    cellFormula?: boolean;
    sheetStubs?: boolean;
    dense?: boolean;
    raw?: boolean;
  }

  export interface WritingOptions {
    type?: 'array' | 'binary' | 'base64' | 'buffer' | 'file' | 'string';
    bookType?: string;
    cellDates?: boolean;
  }

  export interface Sheet2JSONOptions {
    header?: number | string[] | Record<string, unknown>;
    range?: string | number;
    blankrows?: boolean;
    raw?: boolean;
    defval?: unknown;
  }

  export interface Utils {
    decode_cell(address: string): CellAddress;
    decode_range(range: string): Range;
    encode_cell(address: CellAddress): string;
    encode_col(column: number): string;
    book_new(): WorkBook;
    book_append_sheet(workbook: WorkBook, sheet: WorkSheet, name: string): void;
    aoa_to_sheet(data: unknown[][]): WorkSheet;
    json_to_sheet(data: unknown[]): WorkSheet;
    sheet_to_json<T = unknown>(sheet: WorkSheet, options?: Sheet2JSONOptions): T[];
    sheet_to_csv(sheet: WorkSheet): string;
  }

  export interface SSF {
    is_date(format: string): boolean;
    parse_date_code(value: number, options?: { date1904?: boolean }): { y: number; m: number; d: number; H: number; M: number; S: number } | null;
    format(format: string, value: number): string;
  }

  export interface XLSXStatic {
    version: string;
    read(data: ArrayBuffer | Uint8Array | string, options?: ParsingOptions): WorkBook;
    write(workbook: WorkBook, options?: WritingOptions): ArrayBuffer;
    utils: Utils;
    SSF: SSF;
  }

  const xlsx: XLSXStatic;
  export default xlsx;
}
