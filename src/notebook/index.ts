/**
 * Shared read-only Jupyter Notebook renderer for MarkFlow AW 0.3.1.
 *
 * The module never imports project files, CSS (the host imports
 * `notebook.css` optionally), Tauri or VS Code APIs. Labels are injected as a
 * plain record (English defaults); nothing is executed.
 *
 * Usage:
 * ```ts
 * import { renderNotebook } from './notebook';
 * import './notebook/notebook.css';
 * const handle = renderNotebook(jsonText, host, labels);  // { destroy, headings, warnings }
 * ```
 */
import { buildNotebook, type NotebookHeading } from './render';

export interface NotebookHandle {
  /** Remove the rendered DOM and host class. */
  destroy(): void;
  /** Markdown headings in document order; ids match the rendered `hN` anchors. */
  headings: NotebookHeading[];
  /** Non-fatal issues (unsupported cells/output types, invalid embedded images). */
  warnings: string[];
}

/**
 * Render a notebook (nbformat JSON text or an already parsed object) into `host`.
 * Throws a readable (label based) error when the JSON/structure is invalid.
 */
export function renderNotebook(json: string | object, host: HTMLElement, labels?: Record<string, string>): NotebookHandle {
  if (!host) throw new Error('renderNotebook requires a host element.');
  const built = buildNotebook(json, labels);
  host.classList.add('mdre-nb-host');
  host.innerHTML = built.html;
  return {
    headings: built.headings,
    warnings: built.warnings,
    destroy() {
      host.innerHTML = '';
      host.classList.remove('mdre-nb-host');
    },
  };
}

/** Merge host labels over the English defaults (exposed for hosts that cache labels). */
export { mergeNotebookLabels } from './labels';
export { buildNotebook, MAX_OUTPUT_LINES } from './render';
export { DEFAULT_NOTEBOOK_LABELS, formatNotebookLabel } from './labels';
export type { BuildNotebookResult, NotebookCell, NotebookDocument, NotebookOutput } from './render';
export type { NotebookHeading } from './render';
