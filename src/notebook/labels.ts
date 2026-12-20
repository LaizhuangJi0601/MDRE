/**
 * Labels for the read-only notebook renderer. Every string defaults to English;
 * the host passes translated values as a plain record (the contract of
 * `renderNotebook` uses `Record<string, string>`).
 *
 * Keys: notebook.error.json, notebook.error.structure, notebook.unknownCell,
 * notebook.unknownOutput, notebook.unsupportedOutput, notebook.invalidImage,
 * notebook.expand, notebook.in, notebook.empty.
 * Placeholders: `{type}`, `{message}`.
 */
export const DEFAULT_NOTEBOOK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  'notebook.error.json': 'The notebook file is not valid JSON.',
  'notebook.error.structure': 'The notebook does not contain a cells array.',
  'notebook.unknownCell': 'Unsupported cell type: {type}',
  'notebook.unknownOutput': 'Unsupported output type: {type}',
  'notebook.unsupportedOutput': 'Output type {type} cannot be displayed.',
  'notebook.invalidImage': 'An embedded image could not be displayed.',
  'notebook.expand': 'Expand',
  'notebook.in': 'In',
  'notebook.empty': 'This notebook has no cells.',
});

/** Merge host provided labels over the English defaults. */
export function mergeNotebookLabels(patch?: Record<string, string> | null): Record<string, string> {
  const labels: Record<string, string> = { ...DEFAULT_NOTEBOOK_LABELS };
  if (!patch) return labels;
  for (const [key, value] of Object.entries(patch)) {
    if (typeof value === 'string' && value.length > 0) labels[key] = value;
  }
  return labels;
}

/** Format `{name}` placeholders in a label template. */
export function formatNotebookLabel(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match,
  );
}
