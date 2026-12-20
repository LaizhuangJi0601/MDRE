/**
 * Pure notebook rendering: nbformat JSON -> safe HTML string.
 *
 * - Markdown cells are rendered with markdown-it (`html: false`, so raw HTML is
 *   escaped) and headings receive stable `nb-*` ids for the outline.
 * - Code cells are highlighted with highlight.js (a small registered grammar
 *   subset; unknown languages fall back to escaped plain text).
 * - Outputs: stream text, text/plain, PNG/JPEG base64 images and error
 *   tracebacks are rendered; anything else shows its MIME/output type name.
 * - Nothing is executed and no host API is touched.
 */
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js/lib/core';
import type { LanguageFn } from 'highlight.js';
import python from 'highlight.js/lib/languages/python';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import sql from 'highlight.js/lib/languages/sql';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import java from 'highlight.js/lib/languages/java';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import go from 'highlight.js/lib/languages/go';
import rust from 'highlight.js/lib/languages/rust';
import ruby from 'highlight.js/lib/languages/ruby';
import php from 'highlight.js/lib/languages/php';
import yaml from 'highlight.js/lib/languages/yaml';
import r from 'highlight.js/lib/languages/r';
import julia from 'highlight.js/lib/languages/julia';
import { formatNotebookLabel, mergeNotebookLabels } from './labels';

/** Outputs longer than this many lines are collapsed behind an "Expand" toggle. */
export const MAX_OUTPUT_LINES = 200;

const GRAMMARS: readonly (readonly [string, LanguageFn])[] = [
  ['python', python], ['javascript', javascript], ['typescript', typescript], ['json', json],
  ['bash', bash], ['sql', sql], ['xml', xml], ['css', css], ['java', java], ['c', c],
  ['cpp', cpp], ['csharp', csharp], ['go', go], ['rust', rust], ['ruby', ruby],
  ['php', php], ['yaml', yaml], ['r', r], ['julia', julia],
];
for (const [name, grammar] of GRAMMARS) {
  if (!hljs.getLanguage(name)) hljs.registerLanguage(name, grammar);
}

const LANGUAGE_ALIASES: Record<string, string> = {
  python3: 'python', python2: 'python', ipython: 'python', py: 'python',
  js: 'javascript', node: 'javascript', nodejs: 'javascript',
  ts: 'typescript',
  shell: 'bash', sh: 'bash', zsh: 'bash', console: 'bash',
  html: 'xml', xhtml: 'xml', svg: 'xml',
  cxx: 'cpp', 'c++': 'cpp', objc: 'objectivec',
  'c#': 'csharp', cs: 'csharp',
  golang: 'go', rs: 'rust',
  rb: 'ruby', jl: 'julia',
  yml: 'yaml',
};

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false, typographer: false });

export interface NotebookHeading {
  level: number;
  text: string;
  id: string;
}

export interface BuildNotebookResult {
  html: string;
  headings: NotebookHeading[];
  warnings: string[];
}

export interface NotebookOutput {
  output_type?: string;
  name?: string;
  text?: string | string[];
  data?: Record<string, unknown>;
  ename?: string;
  evalue?: string;
  traceback?: string[];
  [key: string]: unknown;
}

export interface NotebookCell {
  cell_type?: string;
  source?: string | string[];
  outputs?: NotebookOutput[];
  execution_count?: number | null;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface NotebookDocument {
  cells?: NotebookCell[];
  metadata?: {
    language_info?: { name?: string };
    kernelspec?: { language?: string };
    [key: string]: unknown;
  };
  nbformat?: number;
  [key: string]: unknown;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char]!));

const escapeAttribute = escapeHtml;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  '#39': "'", '#x27': "'", '#x2F': '/', '#47': '/',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (match, body: string) => {
    const named = NAMED_ENTITIES[body] ?? NAMED_ENTITIES[body.toLowerCase()];
    if (named) return named;
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return match; }
      }
    }
    return match;
  });
}

function headingText(innerHtml: string): string {
  return decodeEntities(innerHtml.replace(/<\/?[a-zA-Z][^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

function slugify(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

const HEADING_PATTERN = /<h([1-6])((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/h\1\s*>/gi;

function annotateHeadings(html: string, headings: NotebookHeading[], used: Map<string, number>): string {
  return html.replace(HEADING_PATTERN, (_match, levelText: string, _attributes: string, inner: string) => {
    const level = Math.max(1, Math.min(6, Number(levelText)));
    const text = headingText(inner);
    const base = `nb-${slugify(text) || 'heading'}`;
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count + 1}`;
    headings.push({ level, text, id });
    return `<h${level} id="${escapeAttribute(id)}">${inner}</h${level}>`;
  });
}

function normalizeSource(source: unknown): string {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) return source.map(part => (typeof part === 'string' ? part : String(part ?? ''))).join('');
  return '';
}

function notebookLanguage(document: NotebookDocument): string | null {
  const name = document.metadata?.language_info?.name ?? document.metadata?.kernelspec?.language;
  return typeof name === 'string' && name ? name : null;
}

function resolveGrammar(language: string | null): string | null {
  if (!language) return null;
  const normalized = language.trim().toLowerCase();
  if (!normalized) return null;
  const alias = LANGUAGE_ALIASES[normalized] ?? normalized;
  return hljs.getLanguage(alias) ? alias : null;
}

function highlightCode(code: string, grammar: string | null): string {
  if (!grammar) return escapeHtml(code);
  try {
    return hljs.highlight(code, { language: grammar, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}

function imageDataUri(mime: 'image/png' | 'image/jpeg', value: unknown): string | null {
  const text = Array.isArray(value) ? value.join('') : typeof value === 'string' ? value : '';
  const compact = text.replace(/\s+/g, '');
  if (!compact || !/^[A-Za-z0-9+/=]+$/.test(compact)) return null;
  return `data:${mime};base64,${compact}`;
}

function textBlock(text: string, className: string, labels: Record<string, string>): string {
  const lines = text.split('\n').length;
  const pre = `<pre class="mdre-nb-text ${className}">${escapeHtml(text)}</pre>`;
  if (lines <= MAX_OUTPUT_LINES) return pre;
  return `<details class="mdre-nb-long"><summary>${escapeHtml(labels['notebook.expand'])}</summary>${pre}</details>`;
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(part => String(part ?? '')).join('');
  return '';
}

function renderDisplayData(data: Record<string, unknown>, labels: Record<string, string>, warnings: string[]): string {
  if (!data || typeof data !== 'object') return '';
  const parts: string[] = [];
  let rendered = false;
  const png = data['image/png'] === undefined ? null : imageDataUri('image/png', data['image/png']);
  const jpeg = data['image/jpeg'] === undefined ? null : imageDataUri('image/jpeg', data['image/jpeg']);
  if (data['image/png'] !== undefined && !png) warnings.push(labels['notebook.invalidImage']);
  if (data['image/jpeg'] !== undefined && !jpeg) warnings.push(labels['notebook.invalidImage']);
    if (png) { parts.push(`<div class="mdre-nb-image"><img src="${png}" alt="" loading="lazy" decoding="async"></div>`); rendered = true; }
    if (jpeg) { parts.push(`<div class="mdre-nb-image"><img src="${jpeg}" alt="" loading="lazy" decoding="async"></div>`); rendered = true; }
  if (!rendered) {
    const plain = textValue(data['text/plain']);
    if (plain) { parts.push(textBlock(plain, 'is-plain', labels)); rendered = true; }
  }
  // text/html would require injecting host-authored markup; it is never rendered,
  // only its type name is shown (as for any unsupported representation).
  if (data['text/html'] !== undefined) {
    warnings.push(formatNotebookLabel(labels['notebook.unsupportedOutput'], { type: 'text/html' }));
    parts.push('<div class="mdre-nb-unknown">text/html</div>');
    rendered = true;
  }
  const unknownTypes: string[] = [];
  for (const key of Object.keys(data)) {
    if (key === 'image/png' || key === 'image/jpeg' || key === 'text/plain' || key === 'text/html') continue;
    unknownTypes.push(key);
  }
  for (const type of unknownTypes) parts.push(`<div class="mdre-nb-unknown">${escapeHtml(type)}</div>`);
  if (unknownTypes.length > 0) rendered = true;
  return rendered ? parts.join('') : '';
}

function renderOutput(output: NotebookOutput, labels: Record<string, string>, warnings: string[]): string {
  const type = typeof output?.output_type === 'string' ? output.output_type : 'unknown';
  switch (type) {
    case 'stream': {
      const text = normalizeSource(output.text);
      if (!text) return '';
      const name = output.name === 'stderr' ? 'is-stderr' : 'is-stdout';
      return `<div class="mdre-nb-output is-stream ${name}">${textBlock(text, 'is-stream', labels)}</div>`;
    }
    case 'execute_result':
    case 'display_data': {
      const body = renderDisplayData(output.data ?? {}, labels, warnings);
      return body ? `<div class="mdre-nb-output is-data">${body}</div>` : '';
    }
    case 'error': {
      const traceback = Array.isArray(output.traceback) ? output.traceback.map(line => String(line)).join('\n') : '';
      const fallback = `${output.ename ?? 'Error'}: ${output.evalue ?? ''}`.trim();
      const text = traceback || fallback;
      return `<div class="mdre-nb-output is-error">${textBlock(text, 'is-traceback', labels)}</div>`;
    }
    default: {
      warnings.push(formatNotebookLabel(labels['notebook.unknownOutput'], { type }));
      return `<div class="mdre-nb-output is-unknown"><div class="mdre-nb-unknown">${escapeHtml(type)}</div></div>`;
    }
  }
}

function renderCell(cell: NotebookCell, index: number, language: string | null, labels: Record<string, string>, headings: NotebookHeading[], used: Map<string, number>, warnings: string[]): string {
  const cellType = typeof cell?.cell_type === 'string' ? cell.cell_type : 'unknown';
  const source = normalizeSource(cell?.source);
  if (cellType === 'markdown') {
    let html = '';
    try {
      html = markdown.render(source);
    } catch {
      html = `<pre>${escapeHtml(source)}</pre>`;
    }
    html = annotateHeadings(html, headings, used);
    return `<section class="mdre-nb-cell mdre-nb-cell-markdown" data-cell-type="markdown" data-cell-index="${index}"><div class="mdre-nb-markdown">${html}</div></section>`;
  }
  if (cellType === 'code') {
    const grammar = resolveGrammar(language);
    const highlighted = highlightCode(source, grammar);
    const count = typeof cell.execution_count === 'number' ? cell.execution_count : null;
    const prompt = count === null ? `${labels['notebook.in']} [ ]:` : `${labels['notebook.in']} [${count}]:`;
    const outputs = Array.isArray(cell.outputs) ? cell.outputs : [];
    const outputsHtml = outputs
      .map(output => renderOutput(output, labels, warnings))
      .filter(part => part.length > 0)
      .join('');
    return `<section class="mdre-nb-cell mdre-nb-cell-code" data-cell-type="code" data-cell-index="${index}">`
      + `<div class="mdre-nb-input"><div class="mdre-nb-prompt" aria-hidden="true">${escapeHtml(prompt)}</div>`
      + `<pre class="mdre-nb-code"><code class="hljs${grammar ? ` language-${escapeAttribute(grammar)}` : ''}">${highlighted}</code></pre></div>`
      + (outputsHtml ? `<div class="mdre-nb-outputs">${outputsHtml}</div>` : '')
      + '</section>';
  }
  if (cellType === 'raw') {
    return `<section class="mdre-nb-cell mdre-nb-cell-raw" data-cell-type="raw" data-cell-index="${index}"><pre class="mdre-nb-raw">${escapeHtml(source)}</pre></section>`;
  }
  warnings.push(formatNotebookLabel(labels['notebook.unknownCell'], { type: cellType }));
  return '';
}

function parseDocument(json: string | object, labels: Record<string, string>): NotebookDocument {
  let parsed: unknown = json;
  if (typeof json === 'string') {
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new Error(labels['notebook.error.json']);
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(labels['notebook.error.structure']);
  const document = parsed as NotebookDocument;
  if (!Array.isArray(document.cells)) throw new Error(labels['notebook.error.structure']);
  return document;
}

/** Render notebook JSON (string or already parsed object) to a safe HTML string. */
export function buildNotebook(json: string | object, labels?: Record<string, string>): BuildNotebookResult {
  const merged = mergeNotebookLabels(labels);
  const document = parseDocument(json, merged);
  const cells = document.cells ?? [];
  const language = notebookLanguage(document);
  const headings: NotebookHeading[] = [];
  const used = new Map<string, number>();
  const warnings: string[] = [];
  const parts: string[] = ['<div class="mdre-nb">'];
  if (cells.length === 0) parts.push(`<div class="mdre-nb-empty">${escapeHtml(merged['notebook.empty'])}</div>`);
  cells.forEach((cell, index) => {
    parts.push(renderCell(cell, index, language, merged, headings, used, warnings));
  });
  parts.push('</div>');
  return { html: parts.join(''), headings, warnings };
}
