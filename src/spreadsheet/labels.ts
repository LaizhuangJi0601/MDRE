/**
 * Labels for the shared spreadsheet UI. Every string defaults to English; the
 * host calls `setLabels()` (or passes `labels`) with translated values.
 * Placeholders: `{rows}`, `{columns}`, `{row}`, `{column}`.
 */
export type TableLabels = {
  sheets: string;
  rows: string;
  columns: string;
  loading: string;
  error: string;
  empty: string;
  addRow: string;
  addColumn: string;
  deleteRow: string;
  deleteColumn: string;
  save: string;
  moreRows: string;
  cell: string;
  /** XLSX editing / lightweight copy export. */
  modified: string;
  editHint: string;
  saveCopy: string;
  savingCopy: string;
  copyNotice: string;
  copySaved: string;
  copyFailed: string;
  copyUnavailable: string;
  copyEditFirst: string;
  notRecalculated: string;
};

export const DEFAULT_TABLE_LABELS: Readonly<TableLabels> = Object.freeze({
  sheets: 'Sheets',
  rows: 'Rows',
  columns: 'Columns',
  loading: 'Loading…',
  error: 'Unable to read this spreadsheet.',
  empty: 'Empty sheet',
  addRow: 'Add row',
  addColumn: 'Add column',
  deleteRow: 'Delete row',
  deleteColumn: 'Delete column',
  save: 'Save',
  moreRows: 'Show more',
  cell: 'Cell',
  modified: 'Modified (unsaved)',
  editHint: 'Double-click a cell or press Enter/F2 to edit · Enter/Tab commits · Esc cancels · Ctrl+Z/Ctrl+Y undo/redo',
  saveCopy: 'Save copy…',
  savingCopy: 'Saving copy…',
  copyNotice: 'Lightweight export: keeps cell values and formula text (formulas are not recalculated). Fonts, fills, alignment and other styling, pictures, charts, comments and macros may not be preserved. The original file is never modified.',
  copySaved: 'Copy saved: {path} (the original file is unchanged)',
  copyFailed: 'Could not save the copy: {error}',
  copyUnavailable: 'Saving a copy is not available here.',
  copyEditFirst: 'Edit a cell first, then save a copy.',
  notRecalculated: 'not recalculated',
});

/** Merge a partial (host provided) label set over the defaults. */
export function mergeTableLabels(patch?: Partial<TableLabels> | null): TableLabels {
  const labels: TableLabels = { ...DEFAULT_TABLE_LABELS };
  if (!patch) return labels;
  for (const key of Object.keys(DEFAULT_TABLE_LABELS) as (keyof TableLabels)[]) {
    const value = patch[key];
    if (typeof value === 'string') labels[key] = value;
  }
  return labels;
}

/** Format `{name}` placeholders in a label template. */
export function formatTableLabel(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
  );
}
