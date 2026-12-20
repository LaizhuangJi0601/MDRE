import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs';
import { Schema, Node as PMNode, Mark } from 'prosemirror-model';
import { decodeHTML } from 'entities';
import { sanitizeHtml, htmlInlineTags } from './render/html';
import { absoluteImagePath } from './image-path';
import { alignedCell } from './table-alignment';

export type Range = { from: number; to: number };
export type Character = Range & { pos: number; text: string; marks: readonly Mark[]; block: string };
// 行内原子节点（图片、内联 HTML）同样保留源码区间，供源码弹窗与图片宽度手柄使用。
export type Atom = Range & { pos: number; block: string; kind: 'image' | 'html' | 'math' | 'footnote' };
export type Block = Range & { id: string; type: string; pos: number; node: PMNode; parent: string | null };
export type Model = { source: string; doc: PMNode; chars: Character[]; atoms: Atom[]; blocks: Block[]; offsets: number[]; nextId: number };

const blockAttrs = { id: { default: '' } };

// S-1：标题 slug 只有一份实现：自动锚点、目录、导出与链接解析共用，避免预览与导出出现两套写法。
// v0.2.7：链接可以直接写 `#中文标题`（GFM/GitHub 习惯），由 resolveAnchor 归一到真实标题 id。
export function headingSlug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
}
// S-1：显式标题 ID 原样保留（不做 slug 规范化），自动锚点只做保守归一。
export function headingAnchor(text: string, explicit: string | null, index: number): string {
  if (explicit) return explicit;
  return `sec-${headingSlug(text) || 'section'}-${index}`;
}
// 标题源码末尾的显式 ID：`## 方法 {#sec-method}`。只匹配行尾，避免误判正文花括号。
const headingIdPattern = /\s*\{#([^\s}]+)\}\s*$/;
export function splitHeadingId(raw: string): { text: string; anchor: string | null } {
  const match = headingIdPattern.exec(raw.replace(/(?:\r\n|\r|\n)[ \t]*$/, ''));
  if (!match) return { text: raw, anchor: null };
  return { text: raw.slice(0, match.index), anchor: match[1] };
}

// v0.2.7 链接/锚点：目标片段先去掉 `#` 再安全解码；畸形编码（如 `#100%`）不抛异常。
export function decodeAnchorTarget(target: string): string {
  const raw = target.startsWith('#') ? target.slice(1) : target;
  try { return decodeURIComponent(raw).trim(); } catch { return raw.trim(); }
}
export type AnchorRecord = { anchor: string; explicit: string | null; text: string; level: number; index: number };
// 页内锚点解析顺序：精确 id → 大小写 → GitHub 风格 slug → 标题文字 → 去掉自动锚点序号。
// 重复标题（同名、无后缀）按 GitHub 习惯指向第一个；显式 ID 永远优先精确匹配。
export function matchAnchorRecord(records: readonly AnchorRecord[], target: string): AnchorRecord | null {
  const wanted = decodeAnchorTarget(target);
  if (!wanted) return null;
  const lower = wanted.toLowerCase();
  const slug = headingSlug(wanted);
  const exact = records.find(record => record.anchor === wanted);
  if (exact) return exact;
  const insensitive = records.find(record => record.anchor.toLowerCase() === lower);
  if (insensitive) return insensitive;
  const slashed = slug ? records.find(record => headingSlug(record.text) === slug) : undefined;
  if (slashed) return slashed;
  const text = records.find(record => record.text === wanted) ?? records.find(record => record.text.toLowerCase() === lower);
  if (text) return text;
  return records.find(record => record.anchor.toLowerCase().replace(/-\d+$/, '') === lower) ?? null;
}
export type AnchorMatch = { blockId: string; from: number; anchor: string; level: number; text: string; parent: string | null };
// 预览点击、大纲与导出共用：把 `#中文标题` / `#sec-...` / `#%E4...` 解析到标题块。
export function resolveAnchor(model: Model, target: string): AnchorMatch | null {
  const headings = model.blocks.filter(block => block.type === 'heading');
  const records: AnchorRecord[] = headings.map((block, position) => {
    const text = (block.node.textContent || '').trim();
    return { anchor: String(block.node.attrs.anchor ?? headingAnchor(text, null, position + 1)), explicit: (block.node.attrs.explicitAnchor as string | null) ?? null, text, level: Math.min(6, Math.max(1, Number(block.node.attrs.level ?? 1))), index: position + 1 };
  });
  const record = matchAnchorRecord(records, target);
  if (!record) return null;
  const block = headings[record.index - 1];
  return { blockId: block.id, from: block.from, anchor: record.anchor, level: record.level, text: record.text || '（空标题）', parent: block.parent };
}
// v0.2.7 跨文件链接：识别相对 .md 目标（可带 #锚点），供点击时交给宿主打开。
export function markdownDocumentTarget(href: string): { path: string; fragment: string | null } | null {
  if (!href || href.startsWith('#') || href.startsWith('//') || href.startsWith('\\')) return null;
  // URL 协议、Windows 盘符（C:\）都不属于相对文档链接。
  if (/^[a-z][a-z\d+.-]*:/i.test(href)) return null;
  const hash = href.indexOf('#');
  const rawPath = (hash >= 0 ? href.slice(0, hash) : href).split('?')[0];
  if (!/\.(?:md|markdown|mdown|mkd)$/i.test(rawPath)) return null;
  let path = rawPath;
  try { path = decodeURIComponent(rawPath); } catch { /* 保留原始相对路径 */ }
  let fragment: string | null = null;
  if (hash >= 0 && hash + 1 < href.length) {
    const rawFragment = href.slice(hash + 1);
    try { fragment = decodeURIComponent(rawFragment); } catch { fragment = rawFragment; }
  }
  return { path, fragment };
}

export const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block', attrs: blockAttrs, toDOM: n => ['p', { 'data-block': n.attrs.id }, 0] },
    heading: { content: 'inline*', group: 'block', attrs: { ...blockAttrs, level: { default: 1 }, anchor: { default: null }, explicitAnchor: { default: null } }, toDOM: n => [`h${n.attrs.level}`, { 'data-block': n.attrs.id, ...(n.attrs.anchor ? { id: n.attrs.anchor } : {}) }, 0] },
    blockquote: { content: 'block+', group: 'block', attrs: blockAttrs, toDOM: n => ['blockquote', { 'data-block': n.attrs.id }, 0] },
    bullet_list: { content: 'list_item+', group: 'block', attrs: blockAttrs, toDOM: n => ['ul', { 'data-block': n.attrs.id }, 0] },
    ordered_list: { content: 'list_item+', group: 'block', attrs: { ...blockAttrs, order: { default: 1 } }, toDOM: n => ['ol', { start: n.attrs.order, 'data-block': n.attrs.id }, 0] },
    list_item: { content: 'block+', attrs: { ...blockAttrs, checked: { default: null } }, toDOM: n => ['li', { 'data-block': n.attrs.id, 'data-item': n.attrs.id, 'data-checked': n.attrs.checked }, 0] },
    // v0.2.5：表格支持 gfm/html 两种格式、百分比列宽与合并单元格跨度。
    table: {
      content: 'table_row+', group: 'block',
      attrs: { ...blockAttrs, format: { default: 'gfm' }, widths: { default: null }, widthMismatch: { default: false } },
      toDOM: n => {
        const widths = normalizeWidths(n.attrs.widths as number[] | null | undefined);
        const attrs: Record<string, unknown> = { 'data-block': n.attrs.id, 'data-format': n.attrs.format };
        const children: unknown[] = [];
        if (widths) {
          attrs.style = 'table-layout:fixed';
          children.push(['colgroup', ...widths.map((width: number) => ['col', { style: `width:${width}%` }])]);
        }
        children.push(['tbody', 0]);
        return ['table', attrs, ...children] as never;
      },
    },
    table_row: { content: 'table_cell*', attrs: { ...blockAttrs, header: { default: false } }, toDOM: n => ['tr', { 'data-block': n.attrs.id }, 0] },
    table_cell: {
      content: 'inline*', isolating: true,
      attrs: { ...blockAttrs, header: { default: false }, align: { default: '' }, cellAlign: { default: null }, rowspan: { default: 1 }, colspan: { default: 1 }, vAlign: { default: '' } },
      toDOM: n => {
        const attrs: Record<string, unknown> = { 'data-block': n.attrs.id, 'data-cell': n.attrs.id };
        if (Number(n.attrs.rowspan ?? 1) > 1) attrs.rowspan = n.attrs.rowspan;
        if (Number(n.attrs.colspan ?? 1) > 1) attrs.colspan = n.attrs.colspan;
        const styles: string[] = [];
        if (n.attrs.cellAlign || n.attrs.align) styles.push(`text-align:${n.attrs.cellAlign || n.attrs.align}`);
        if (n.attrs.vAlign) styles.push(`vertical-align:${n.attrs.vAlign}`);
        if (styles.length) attrs.style = styles.join(';');
        return [n.attrs.header ? 'th' : 'td', attrs, 0] as never;
      },
    },
    opaque: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, raw: { default: '' }, kind: { default: 'source' }, content: { default: '' }, info: { default: '' } }, toDOM: n => ['div', { class: 'opaque', 'data-block': n.attrs.id }, `${n.attrs.kind} · 双击编辑源码`] },
    image: { inline: true, group: 'inline', atom: true, attrs: { src: {}, alt: { default: '' }, title: { default: '' }, width: { default: null }, dimensions: { default: null } }, toDOM: n => ['img', { src: n.attrs.src, alt: n.attrs.alt, title: n.attrs.title, ...(n.attrs.width ? { width: n.attrs.width } : {}) }] },
    raw_inline: { inline: true, group: 'inline', atom: true, attrs: { raw: {} }, toDOM: n => ['code', { class: 'raw-inline' }, n.attrs.raw] },
    // S-2：数学公式。行内与块级分开，便于块级参与顶层结构操作。
    math_inline: { inline: true, group: 'inline', atom: true, attrs: { latex: {} }, toDOM: n => ['span', { class: 'math-inline' }, n.attrs.latex] },
    math_block: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, latex: { default: '' } }, toDOM: n => ['div', { class: 'math-block', 'data-block': n.attrs.id }, n.attrs.latex] },
    // S-3：文档内目录块，内容由标题层级在渲染时生成。
    toc_block: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, title: { default: '目录' } }, toDOM: n => ['nav', { class: 'toc-block', 'data-block': n.attrs.id }, n.attrs.title] },
    // S-4：脚注引用与定义。定义按源码顺序渲染为文末列表并带回链。
    footnote_ref: { inline: true, group: 'inline', atom: true, attrs: { label: {}, index: { default: 0 } }, toDOM: n => ['sup', { class: 'footnote-ref', 'data-label': n.attrs.label }, String(n.attrs.index)] },
    footnote_def: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, label: { default: '' }, text: { default: '' } }, toDOM: n => ['div', { class: 'footnote-def', 'data-block': n.attrs.id, 'data-label': n.attrs.label }, n.attrs.text] },
    footnote_defs: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, items: { default: [] } }, toDOM: n => ['ol', { class: 'footnote-defs', 'data-block': n.attrs.id }] },
    // S-5：文首 YAML 元数据，渲染为折叠条，导出时不输出。
    front_matter: { group: 'block', atom: true, selectable: true, attrs: { ...blockAttrs, raw: { default: '' }, fields: { default: [] } }, toDOM: n => ['div', { class: 'front-matter', 'data-block': n.attrs.id }, n.attrs.raw] },
    hard_break: { inline: true, group: 'inline', selectable: false, toDOM: () => ['br'] },
    text: { group: 'inline' },
  },
  marks: {
    strong: { toDOM: () => ['strong', 0] }, em: { toDOM: () => ['em', 0] },
    strike: { toDOM: () => ['s', 0] }, code: { toDOM: () => ['code', 0] },
    underline: { toDOM: () => ['u', 0] },
    highlight: { toDOM: () => ['mark', 0] },
    // C-14/C-15/C-16：颜色、背景色、字号与上下标。参数经同一套白名单校验后进入受控样式。
    color: { attrs: { color: {} }, toDOM: m => ['span', { style: `color:${m.attrs.color}` }, 0] },
    bg: { attrs: { bg: {} }, toDOM: m => ['mark', { class: 'bg', style: `background-color:${m.attrs.bg}` }, 0] },
    size: { attrs: { size: {} }, toDOM: m => ['span', { style: `font-size:${m.attrs.size}` }, 0] },
    sup: { toDOM: () => ['sup', 0] },
    sub: { toDOM: () => ['sub', 0] },
    // HTML 保留原始属性；工具栏颜色和高亮仍使用 MarkFlow AW 自定义标签。
    html: { attrs: { open: {}, close: {} }, excludes: '', toDOM: mark => {
      const template = document.createElement('template');
      template.innerHTML = sanitizeHtml(String(mark.attrs.open));
      const element = template.content.firstElementChild;
      return [element?.tagName.toLowerCase() || 'span', element ? Object.fromEntries([...element.attributes].map(attr => [attr.name, attr.value])) : {}, 0];
    } },
    link: { attrs: { href: {}, title: { default: '' } }, inclusive: false, toDOM: m => ['a', { ...m.attrs, rel: 'noopener noreferrer' }, 0] },
  },
});

type Trace = { range: Range; units: Range[] | null; uniform: number | null };
type Traced = Token & { meta: Trace | null };
// v0.2.7 性能：行内 token 的字符映射只在「不可整段平移」时才建逐字数组；
// 纯文本（占大文档绝大多数）记录起始偏移 uniform，模型构建时直接 base + index。
function uniformRange(src: string, from: number, to: number, content: string): boolean {
  if (to - from !== content.length) return false;
  for (let i = 0; i < content.length; i++) {
    const code = src.charCodeAt(from + i);
    if ((code === 10 ? 32 : code) !== content.charCodeAt(i)) return false;
  }
  return true;
}

// v0.2.5：表格列宽与原始 HTML 表格的解析。列宽统一存百分比数值。
export type TableAlignValue = 'left' | 'center' | 'right' | '';
export type TableVAlignValue = 'top' | 'middle' | 'bottom' | '';
/** 渲染用：把任意正数权重归一化为总和 100 的百分比（两位小数）。 */
export function normalizeWidths(widths: number[] | null | undefined): number[] | null {
  if (!widths?.length) return null;
  const values = widths.map(Number);
  if (!values.every(value => Number.isFinite(value) && value > 0)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  return values.map(value => Math.round(value * 10000 / total) / 100);
}
/** 源码写回用：保留存储值，只做两位小数格式化。 */
export function formatWidthList(widths: number[]): string[] {
  return widths.map(width => `${Math.round(width * 100) / 100}%`);
}
export function parseWidthList(text: string): number[] | null {
  const parts = text.split(/[,，]/).map(part => part.trim()).filter(part => part !== '');
  if (!parts.length) return null;
  const values: number[] = [];
  for (const part of parts) {
    const match = /^(\d+(?:\.\d+)?)[ \t]*%?$/.exec(part);
    if (!match) return null;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return null;
    values.push(value);
  }
  return values;
}

export type HtmlTableSource = {
  bodyStart: number;
  rows: { from: number; to: number; cells: { header: boolean; attrs: Record<string, string>; innerFrom: number; innerTo: number; rowspan: number; colspan: number; align: TableAlignValue; vAlign: TableVAlignValue }[] }[];
  widths: number[] | null;
  widthMismatch: boolean;
  columns: number;
};
type HtmlTag = { closing: boolean; name: string; attrs: Record<string, string>; start: number; end: number; selfClosing: boolean };
function htmlTags(text: string): HtmlTag[] {
  const tags: HtmlTag[] = [];
  const pattern = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    tags.push({ closing: !!match[1], name: match[2].toLowerCase(), attrs: htmlAttributes(match[3]), start: match.index, end: pattern.lastIndex, selfClosing: /\/\s*$/.test(match[3]) });
  }
  return tags;
}
function htmlAttributes(text: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    attrs[match[1].toLowerCase()] = decodeHTML(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return attrs;
}
function htmlSpan(attrs: Record<string, string>, name: string): number {
  const value = Number.parseInt(attrs[name] ?? '', 10);
  return Number.isFinite(value) && value > 1 ? value : 1;
}
function htmlAlign(attrs: Record<string, string>): TableAlignValue {
  const inline = /(?:^|;)\s*text-align\s*:\s*(left|center|right)/i.exec(attrs.style ?? '')?.[1].toLowerCase();
  const value = inline ?? (attrs.align ?? '').toLowerCase();
  return value === 'left' || value === 'center' || value === 'right' ? value : '';
}
function htmlVAlign(attrs: Record<string, string>): TableVAlignValue {
  const inline = /(?:^|;)\s*vertical-align\s*:\s*(top|middle|bottom|center)/i.exec(attrs.style ?? '')?.[1].toLowerCase();
  const value = inline ?? (attrs.valign ?? '').toLowerCase();
  if (value === 'center') return 'middle';
  return value === 'top' || value === 'middle' || value === 'bottom' ? value : '';
}
function htmlColWidth(attrs: Record<string, string>): number | null {
  const percent = /(?:^|;)\s*width\s*:\s*([\d.]+)\s*%/i.exec(attrs.style ?? '')?.[1]
    ?? /^([\d.]+)\s*%$/.exec(attrs.width ?? '')?.[1];
  const value = Number(percent);
  return Number.isFinite(value) && value > 0 ? value : null;
}
// 顶层 HTML 表格块 → 可编辑结构；无法确定归属（嵌套/未闭合）时返回 null 由源码块降级处理。
export function parseHtmlTableSource(raw: string): HtmlTableSource | null {
  const open = /^[ \t]*<table\b(?:"[^"]*"|'[^']*'|[^>"'])*>/i.exec(raw);
  if (!open) return null;
  const start = open[0].length;
  const close = /<\/table\s*>[ \t]*(?:\n)?$/i.exec(raw);
  if (!close || close.index < start) return null;
  const body = raw.slice(start, close.index);
  const tags = htmlTags(body);
  const rows: HtmlTableSource['rows'] = [];
  const colWidths: (number | null)[] = [];
  let hasColgroup = false;
  let depth = 0, row: HtmlTableSource['rows'][number] | null = null, cell: HtmlTableSource['rows'][number]['cells'][number] | null = null;
  for (const tag of tags) {
    if (tag.name === 'table') {
      depth += tag.closing ? -1 : 1;
      if (depth < 0) return null;
      continue;
    }
    if (depth > 0) continue;
    if (tag.name === 'colgroup' && !tag.closing) { hasColgroup = true; continue; }
    if (tag.name === 'col' && !tag.closing) { colWidths.push(htmlColWidth(tag.attrs)); continue; }
    if (tag.name === 'tr') {
      if (!tag.closing) { row = { from: tag.start, to: tag.end, cells: [] }; rows.push(row); }
      else if (row) { row.to = tag.end; row = null; }
      continue;
    }
    if (tag.name === 'td' || tag.name === 'th') {
      if (!tag.closing && row) {
        cell = { header: tag.name === 'th', attrs: tag.attrs, innerFrom: tag.end, innerTo: tag.end, rowspan: htmlSpan(tag.attrs, 'rowspan'), colspan: htmlSpan(tag.attrs, 'colspan'), align: htmlAlign(tag.attrs), vAlign: htmlVAlign(tag.attrs) };
        row.cells.push(cell);
      } else if (tag.closing && cell) { cell.innerTo = tag.start; cell = null; }
      continue;
    }
  }
  if (depth !== 0 || row || cell || !rows.length) return null;
  const columns = htmlGridColumns(rows);
  let widths: number[] | null = null, widthMismatch = false;
  if (hasColgroup) {
    if (colWidths.length && colWidths.length === columns && colWidths.every((value): value is number => value !== null)) widths = colWidths;
    else if (colWidths.length) widthMismatch = true;
  }
  return { bodyStart: start, rows, widths, widthMismatch, columns };
}
function htmlGridColumns(rows: HtmlTableSource['rows']): number {
  const slots: (boolean | undefined)[][] = [];
  let columns = 0;
  rows.forEach((row, r) => {
    let column = 0;
    for (const cell of row.cells) {
      slots[r] ??= [];
      while (slots[r][column]) column++;
      for (let dr = 0; dr < cell.rowspan && r + dr < rows.length; dr++) {
        slots[r + dr] ??= [];
        for (let dc = 0; dc < cell.colspan; dc++) slots[r + dr][column + dc] = true;
      }
      column += cell.colspan;
      columns = Math.max(columns, column);
    }
  });
  return columns;
}

export const markdown = new MarkdownIt('commonmark', { html: true, linkify: false, typographer: false, xhtmlOut: false }).enable(['table', 'strikethrough']);
(markdown.options as typeof markdown.options & { maxNesting: number }).maxNesting = 100;
const validateLink = markdown.validateLink.bind(markdown);
// 列表内的空段无法仅用空行表达；显式 HTML 空段可往返且仍是标准 HTML。
markdown.block.ruler.before('html_block', 'editable_empty_paragraph', (state, start, _end, silent) => {
  const from = state.bMarks[start] + state.tShift[start], to = state.eMarks[start];
  const raw = state.src.slice(from, to), content = state.parentType === 'list' ? raw.replace(/^\[[ xX]\][ \t]+/, '') : raw;
  if (state.sCount[start] - state.blkIndent >= 4 || !/^<p><\/p>[ \t]*$/.test(content)) return false;
  if (silent) return true;
  const open = state.push('paragraph_open', 'p', 1); open.map = [start, start + 1];
  state.push('paragraph_close', 'p', -1); state.line = start + 1; return true;
}, { alt: ['paragraph', 'reference'] });
markdown.validateLink = value => /^file:/i.test(value) && !!absoluteImagePath(value) || validateLink(value);
const colors = /^(?:red|blue|green|yellow|orange|purple|black|white|gray|grey|#[0-9a-f]{3}(?:[0-9a-f]{3})?)$/i;
// S-38：字号只接受正有限数值加 em 或 px，与 C.2 的字号参数约束一致。
const sizes = /^(?:\d+(?:\.\d+)?|\.\d+)(?:em|px)$/;
// C-14/C-15/C-16：颜色、背景色、字号共用同一套「成对标签 + 参数白名单」机制。
type TagSpec = { opening: RegExp; closing: string; validate: (value: string) => boolean };
const tagSpecs: Record<string, TagSpec> = {
  // CommonMark 没有下划线标记，使用通用 HTML <u>，并纳入富文本字符映射。
  underline: { opening: /^<u>()/, closing: '</u>', validate: () => true },
  color: { opening: /^\{color:([^}]+)\}/, closing: '{/color}', validate: value => colors.test(value) },
  bg: { opening: /^\{bg:([^}]+)\}/, closing: '{/bg}', validate: value => colors.test(value) },
  size: { opening: /^\{size:([^}]+)\}/, closing: '{/size}', validate: value => sizes.test(value) },
};
const parameterTags = Object.keys(tagSpecs);

function extensionEnd(state: StateInline, kind: string, length: number): number {
  const start = state.pos, stack = [{ kind, from: start + length }];
  state.pos += length;
  try {
    while (state.pos < state.posMax) {
      const pos = state.pos, equal = state.src.startsWith('==', pos);
      let opened: { kind: string; size: number; value?: string } | null = null;
      for (const name of parameterTags) {
        const match = tagSpecs[name].opening.exec(state.src.slice(pos, state.posMax));
        if (match && tagSpecs[name].validate(match[1])) { opened = { kind: name, size: match[0].length, value: match[1] }; break; }
      }
      let closed = '';
      for (const name of parameterTags) if (state.src.startsWith(tagSpecs[name].closing, pos)) { closed = name; break; }
      if (!closed) closed = equal && stack.some(item => item.kind === 'highlight') ? 'highlight' : '';
      if (closed) {
        const top = stack.at(-1)!;
        if (top.kind !== closed || top.from === pos) return -1;
        stack.pop();
        if (!stack.length) return pos;
        state.pos += closed === 'highlight' ? 2 : tagSpecs[closed].closing.length;
      } else if (opened || equal) {
        if (stack.length + state.level >= thisMax(state)) return -1;
        const size = opened ? opened.size : 2;
        stack.push({ kind: opened ? opened.kind : 'highlight', from: pos + size }); state.pos += size;
      } else if (/[\\`<!\[&]/.test(state.src[pos])) {
        // 与原生规则共用代码、转义、HTML 和链接边界，内部的标记不参与外层配对。
        state.md.inline.skipToken(state);
      } else state.pos++;
    }
    return -1;
  } finally { state.pos = start; }
}

// 扩展与 Markdown 共用同一行内规则链；未闭合标签按字面量解析。
markdown.inline.ruler.before('text', 'extensions', (state, silent) => {
  const start = state.pos;
  // 性能：只有 `<`（<u>）、`{`（颜色/背景/字号）与 `=`（==高亮）可能开启扩展标签；
  // 先按首字符剪枝，避免在每个行内位置复制剩余源码并跑四个正则（大文档下是主要热点之一）。
  const code = state.src.charCodeAt(start);
  if (code !== 0x3c && code !== 0x7b && code !== 0x3d) return false;
  let opening: { kind: string; text: string; closing: string; value?: string } | null = null;
  for (const name of parameterTags) {
    const match = tagSpecs[name].opening.exec(state.src.slice(start, state.posMax));
    if (match && tagSpecs[name].validate(match[1])) { opening = { kind: name, text: match[0], closing: tagSpecs[name].closing, value: match[1] }; break; }
  }
  if (!opening && state.src.startsWith('==', start)) opening = { kind: 'highlight', text: '==', closing: '==' };
  if (!opening) return false;
  const end = extensionEnd(state, opening.kind, opening.text.length);
  if (end < 0) return false;
  if (!silent) {
    const kind = opening.kind;
    const oldMax = state.posMax;
    const token = state.push(`${kind}_open`, kind === 'highlight' ? 'mark' : kind === 'underline' ? 'u' : 'span', 1) as Traced;
    if (kind === 'color') token.attrSet('color', opening.value!);
    else if (kind === 'bg') token.attrSet('bg', opening.value!);
    else if (kind === 'size') token.attrSet('size', opening.value!);
    token.meta = { range: { from: start, to: start + opening.text.length }, units: [], uniform: null };
    state.pos = start + opening.text.length;
    state.posMax = end;
    state.md.inline.tokenize(state);
    const close = state.push(`${kind}_close`, kind === 'highlight' ? 'mark' : kind === 'underline' ? 'u' : 'span', -1) as Traced;
    close.meta = { range: { from: end, to: end + opening.closing.length }, units: [], uniform: null };
    state.posMax = oldMax;
  }
  state.pos = end + opening.closing.length;
  return true;
});

// S-38：上标 `^x^` 与下标 `~x~`。成对同字符、内容非空且不含未转义空白；
// `~~` 仍优先判为删除线，代码与转义优先于装饰语法。
markdown.inline.ruler.before('text', 'sup_sub', (state, silent) => {
  // 性能：逐字符规则先用字符码剪枝，避免每个位置生成子串。
  const markerCode = state.src.charCodeAt(state.pos);
  if (markerCode !== 0x5e && markerCode !== 0x7e) return false;
  const marker = state.src[state.pos];
  if (marker === '~' && state.src[state.pos + 1] === '~') return false;
  const kind = marker === '^' ? 'sup' : 'sub';
  let end = state.pos + 1;
  while (end < state.posMax) {
    const at = state.src.indexOf(marker, end);
    if (at < 0 || at >= state.posMax) return false;
    if (state.src[at - 1] === '\\') { end = at + 1; continue; }
    const content = state.src.slice(state.pos + 1, at);
    if (!content || /[\s]/.test(content)) return false;
    // 链接、图片及扩展配对会以 silent 模式预扫描；成功时仍须消费整个上下标。
    if (silent) { state.pos = at + 1; return true; }
    const token = state.push(`${kind}_open`, kind, 1) as Traced;
    token.meta = { range: { from: state.pos, to: at + 1 }, units: [], uniform: null };
    const inner = state.push('text', '', 0) as Traced;
    inner.content = content;
    inner.meta = { range: { from: state.pos + 1, to: at }, units: Array.from({ length: content.length }, (_, index) => ({ from: state.pos + 1 + index, to: state.pos + 2 + index })), uniform: null };
    const close = state.push(`${kind}_close`, kind, -1) as Traced;
    close.meta = { range: { from: at, to: at + 1 }, units: [], uniform: null };
    state.pos = at + 1;
    return true;
  }
  return false;
});

// 原生 text 规则不会在 = / { 处停下，增加终止符而不改变其它语法。
// 性能：逐字符扫描代替「复制剩余源码 + 正则 search」，避免长段落上的 O(n²) 复制。
const textStop = new Uint8Array(128);
for (const character of '\n\\`*[]!<&_~={}$^') textStop[character.charCodeAt(0)] = 1;
markdown.inline.ruler.before('text', 'extension_text', (state, silent) => {
  if (silent) return false;
  const start = state.pos, max = state.posMax, src = state.src;
  let cursor = start;
  while (cursor < max) { const code = src.charCodeAt(cursor); if (code < 128 && textStop[code] === 1) break; cursor++; }
  if (cursor === start) return false;
  state.pending += src.slice(start, cursor);
  state.pos = cursor;
  return true;
});

// S-2：行内公式 `$...$`。`$$` 交由块级规则处理；转义、代码与行内 HTML 优先。
markdown.inline.ruler.before('escape', 'math_inline', (state, silent) => {
  if (state.src.charCodeAt(state.pos) !== 0x24 /* $ */ || state.src.charCodeAt(state.pos + 1) === 0x24) return false;
  if (/\s/.test(state.src[state.pos + 1] ?? '')) return false;
  let end = state.pos + 1;
  while (end < state.posMax) {
    const at = state.src.indexOf('$', end);
    if (at < 0 || at >= state.posMax) return false;
    if (state.src[at - 1] === '\\') { end = at + 1; continue; }
    if (at === state.pos + 1) return false;
    const latex = state.src.slice(state.pos + 1, at);
    // `$4\\times4$` 是合法公式；金额 `$5 和 $10` 由结束符后的数字及空白边界消歧。
    if (/\s$/.test(latex) || /[0-9]/.test(state.src[at + 1] ?? '')) return false;
    if (!silent) {
      const token = state.push('math_inline', 'span', 0) as Traced;
      token.content = latex;
      token.meta = { range: { from: state.pos, to: at + 1 }, units: [], uniform: null };
    }
    state.pos = at + 1;
    return true;
  }
  return false;
});

// S-4：脚注引用 `[^label]`，必须先于原生 link 规则。
markdown.inline.ruler.before('link', 'footnote_ref', (state, silent) => {
  if (!state.src.startsWith('[^', state.pos)) return false;
  const match = /^\[\^([^\]\s]+)\]/.exec(state.src.slice(state.pos, state.posMax));
  if (!match) return false;
  if (!silent) {
    const token = state.push('footnote_ref', 'sup', 0) as Traced;
    token.content = match[1];
    token.meta = { range: { from: state.pos, to: state.pos + match[0].length }, units: [], uniform: null };
  }
  state.pos += match[0].length;
  return true;
});

type BlockItem = { label: string; text: string; from: number; to: number };
type BlockState = { src: string; bMarks: number[]; eMarks: number[]; tShift: number[]; sCount: number[]; line: number; lineMax: number };
type CoreState = { tokens: Traced[]; env: Record<string, unknown>; src: string };

// S-5：文首 YAML front matter 必须位于文件第 0 字节，且首尾均为恰好三个连字符。
// 规则用数组语法注册：本项目 style 是「规则函数 + 规则名」，与 ruler 的 alt 约定一致。
markdown.block.ruler.before('table', 'front_matter', (state) => {
  const start = (state as unknown as BlockState).bMarks[(state as unknown as BlockState).line];
  if (start !== 0) return false;
  if (!/^---[ \t]*(?:\r?\n|$)/.test((state as unknown as BlockState).src)) return false;
  const lines = (state as unknown as BlockState).src.split('\n');
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) { end = i; break; }
  if (end < 0) return false;
  // 没有 YAML 字段的分隔线/Setext 标题组合仍是 CommonMark 正文。
  if (!lines.slice(1, end).some(line => /^[A-Za-z_][\w.-]*\s*:/.test(line))) return false;
  const token = state.push('front_matter', 'div', 0) as Traced;
  const offsets = (state as unknown as BlockState);
  token.content = lines.slice(0, end + 1).join('\n');
  token.map = [0, end + 1];
  token.meta = { range: { from: 0, to: offsets.bMarks[Math.min(end + 1, offsets.bMarks.length - 1)] ?? (state as unknown as BlockState).src.length }, units: [], uniform: null };
  (state as unknown as BlockState).line = end + 1;
  return true;
}, { alt: ['paragraph', 'reference'] });

type BlockToken = Traced & { map?: number[]; content: string; type: string };
// S-3 / S-2 / S-4：目录段落、块级公式、脚注定义三种独立成段的块。前置扫描避免与原段落规则产生“终止规则”歧义。
markdown.block.ruler.before('table', 'special_blocks', (state, startLine, endLine, silent) => {
  const s = state as unknown as BlockState;
  const from = s.bMarks[startLine] + s.tShift[startLine];
  const to = s.eMarks[startLine];
  const line = state.src.slice(from, to).trim();
  // S-3：[toc] 必须独占一个段落。
  if (/^\[toc\]$/i.test(line)) {
    if (silent) return true;
    const token = state.push('toc_block', 'nav', 0) as BlockToken;
    token.map = [startLine, startLine + 1];
    token.content = 'toc';
    state.line = startLine + 1;
    return true;
  }
  // S-4：连续的 `[^label]: 文本` 行合成一个定义组。
  const first = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(line);
  if (first) {
    if (silent) return true;
    const items: BlockItem[] = [];
    let cursor = startLine;
    // 定义块在第一个空行处结束，避免把后文误并入脚注。
    while (cursor < endLine) {
      const lineFrom = s.bMarks[cursor] + s.tShift[cursor];
      const raw = state.src.slice(lineFrom, s.eMarks[cursor]);
      if (!raw.trim()) break;
      const match = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/.exec(raw.trim());
      if (!match) break;
      const textParts = [match[2]];
      if (cursor + 1 < endLine) {
        const rawNext = state.src.slice(s.bMarks[cursor + 1], s.eMarks[cursor + 1]);
        // 缩进续行属于同一条脚注。
        if (/^(?: {2,}|\t)/.test(rawNext) && rawNext.trim()) {
          cursor++;
          textParts.push(rawNext.trim());
        }
      }
      items.push({ label: match[1], text: textParts.join(' '), from: lineFrom, to: s.eMarks[cursor] });
      cursor++;
    }
    const token = state.push('footnote_defs', 'ol', 0) as BlockToken;
    token.map = [startLine, cursor];
    token.content = JSON.stringify(items);
    state.line = cursor;
    return true;
  }
  // S-2：`$$` 独占一行时按块级公式处理，直到闭合的 `$$`。
  if (/^\$\$[ \t]*$/.test(line)) {
    let cursor = startLine + 1, body: string[] = [], closed = false;
    while (cursor < endLine) {
      const raw = state.src.slice(s.bMarks[cursor] + s.tShift[cursor], s.eMarks[cursor]);
      if (/^\$\$[ \t]*$/.test(raw.trim())) { closed = true; break; }
      body.push(raw.trim());
      cursor++;
    }
    if (!closed) return false;
    if (silent) return true;
    const token = state.push('math_block', 'div', 0) as BlockToken;
    token.map = [startLine, cursor + 1];
    token.content = body.join('\n');
    state.line = cursor + 1;
    return true;
  }
  return false;
}, { alt: ['paragraph', 'reference'] });

// S-5：把 front matter 内 `key: value` 解析成字段表，供导出命名与展示使用。
export function frontMatterFields(raw: string): { key: string; value: string }[] {
  const lines = raw.replace(/\r\n|\r/g, '\n').split('\n');
  const fields: { key: string; value: string }[] = [];
  for (const line of lines.slice(1)) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(line)) break;
    const match = /^([A-Za-z_][\w.-]*)\s*:\s*(.*)$/.exec(line);
    if (match && match[2] !== '') fields.push({ key: match[1], value: match[2].replace(/^["']|["']$/g, '') });
  }
  return fields;
}

const tracedInlineStates = new WeakSet<StateInline>();
// 中文紧贴标点时允许粗体边界；其余分隔符配对仍走 markdown-it 原规则。
function cjkStrongDelimiters(state: StateInline) {
  if (tracedInlineStates.has(state)) return;
  tracedInlineStates.add(state);
  const scan = state.scanDelims;
  state.scanDelims = function (start, canSplitWord) {
    const result = scan.call(this, start, canSplitWord);
    if (result.length !== 2 || !/[*_]/.test(this.src[start])) return result;
    const before = this.src[start - 1] ?? '', after = this.src[start + result.length] ?? '';
    if (/\p{Script=Han}/u.test(after) && /\p{P}/u.test(before)) result.can_close = true;
    if (/\p{Script=Han}/u.test(before) && /\p{P}/u.test(after)) result.can_open = true;
    return result;
  };
}

// 仅替换 markdown-it 的分词循环以附加位置；所有语法仍由原规则判定。
markdown.inline.tokenize = function (state) {
  cjkStrongDelimiters(state);
  const rules = this.ruler.getRules('');
  while (state.pos < state.posMax) {
    const start = state.pos;
    const pendingFrom = start - state.pending.length;
    const first = state.tokens.length;
    let matched = false;
    if (state.level < thisMax(state)) {
      for (const rule of rules) if (rule(state, false)) { matched = true; break; }
    }
    if (!matched) state.pending += state.src[state.pos++];
    const end = state.pos;
    let cursor = pendingFrom;
    // 性能：不再为每个 token 复制一次新增 token 数组。
    for (let index = first; index < state.tokens.length; index++) {
      const token = state.tokens[index] as Traced;
      if (token.meta) continue;
      let from = cursor, to = end;
      if (token.type === 'link_open') { from = start; to = start + 1; }
      else if (token.type === 'link_close') { from = state.src.lastIndexOf(']', end - 1); to = end; }
      else if (token.type === 'softbreak' || token.type === 'hardbreak') { from = start; to = start + 1; }
      else if (token.type === 'code_inline') {
        from = start + token.markup.length;
        to = end - token.markup.length;
        if (state.src.slice(from, to).startsWith(' ') && state.src.slice(from, to).endsWith(' ') && token.content.trim()) { from++; to--; }
      } else if (token.type === 'text') to = from + token.content.length;
      const uniform = uniformRange(state.src, from, to, token.content);
      token.meta = uniform
        ? { range: { from, to }, units: null, uniform: from }
        : { range: { from, to }, units: Array.from({ length: token.content.length }, () => ({ from, to })), uniform: null };
      cursor = to;
    }
  }
  if (state.pending) {
    const from = state.pos - state.pending.length, token = state.pushPending() as Traced;
    token.meta = { range: { from, to: state.pos }, units: null, uniform: from };
  }
};
function thisMax(state: { md: MarkdownIt }) { return (state.md.options as { maxNesting: number }).maxNesting; }
// 不合并相邻 token，否则实体和转义的精确映射会被抹掉。
markdown.inline.ruler2.disable('fragments_join');
// 图片尺寸只接受明确的长度单位。Pandoc 属性保留原文，渲染时换算为 CSS 像素。
export function imageDimensions(text: string): { raw: string; width: number | null } | null {
  const short = /^\{w:(\d+)\}/.exec(text);
  if (short && Number(short[1]) > 0) return { raw: short[0], width: Number(short[1]) };
  const attributes = /^\{((?:\s*(?:width|height)="[\d.]+(?:px|in|cm|mm|pt)"\s*)+)\}/.exec(text);
  if (!attributes) return null;
  let width: number | null = null;
  const units: Record<string, number> = { px: 1, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, pt: 96 / 72 };
  for (const attribute of attributes[1].matchAll(/(width|height)="([\d.]+)(px|in|cm|mm|pt)"/g)) {
    const value = Number(attribute[2]) * units[attribute[3]];
    if (!Number.isFinite(value) || value <= 0) return null;
    if (attribute[1] === 'width') width = value;
  }
  return { raw: attributes[0], width };
}
// C.1 / Pandoc 图片尺寸参数不进入正文文本，只作为图片属性。
markdown.inline.ruler2.push('image_width', state => {
  for (let i = 0; i < state.tokens.length - 1; i++) {
    const image = state.tokens[i] as Traced, text = state.tokens[i + 1] as Traced;
    if (image.type !== 'image' || text.type !== 'text' || !text.meta) continue;
    const match = imageDimensions(text.content);
    if (!match) continue;
    if (match.width) image.attrSet('width', String(match.width));
    if (!match.raw.startsWith('{w:')) image.attrSet('dimensions', match.raw);
    text.content = text.content.slice(match.raw.length);
    text.meta.range.from += match.raw.length;
    if (text.meta.units) text.meta.units = text.meta.units.slice(match.raw.length);
    else if (text.meta.uniform !== null) text.meta.uniform += match.raw.length;
    if (!text.content) state.tokens.splice(i + 1, 1);
  }
  return false;
});
markdown.core.ruler.at('text_join', state => {
  for (const block of state.tokens) for (const child of block.children || []) if (child.type === 'text_special') child.type = 'text';
});
// S-1：剥离标题末尾的 `{#id}`，让锚点不进入正文文本；同时为每个标题确定唯一锚点。
// 必须早于 text_join，否则子 token 已被合并。
markdown.core.ruler.before('text_join', 'heading_anchor', state => {
  const tokens = state.tokens as Traced[];
  const records: AnchorRecord[] = [];
  // v0.2.7：标题锚点表写入 env，供 link_anchor 与导出渲染复用，避免各处理一套 slug。
  (state.env as { headingAnchors?: AnchorRecord[] }).headingAnchors = records;
  let hasHeading = false;
  for (const token of tokens) if (token.type === 'heading_open') { hasHeading = true; break; }
  if (!hasHeading) return;
  const lines = state.src.split('\n');
  const used = new Set<string>();
  let index = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'heading_open' || !token.map) continue;
    index++;
    const at = headingIdPattern.exec((lines[token.map[0]] ?? '').replace(/\r$/, ''));
    const inline = tokens[i + 1];
    if (at && inline?.type === 'inline' && inline.children) {
      let excess = at[0].length;
      for (let j = inline.children.length - 1; j >= 0 && excess > 0; j--) {
        const child = inline.children[j] as Traced;
        if (child.type !== 'text' || !child.meta) continue;
        const remove = Math.min(excess, child.content.length);
        child.content = child.content.slice(0, child.content.length - remove);
        if (child.meta.units) child.meta.units = child.meta.units.slice(0, child.meta.units.length - remove);
        child.meta.range.to = child.meta.range.from + child.content.length;
        excess -= remove;
      }
      inline.children = inline.children.filter(child => child.type !== 'text' || child.content.length > 0);
    }
    const text = inline?.type === 'inline'
      ? (inline.children ?? []).map(child => child.type === 'hardbreak' || child.type === 'softbreak' ? ' ' : child.type === 'image' ? (child.content || '') : child.type.endsWith('_close') ? '' : child.content).join('')
        // 与 ProseMirror 的 textContent 对齐：实体解码后参与锚点归一。
        .replace(/<[^>]*>/g, '').replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (whole, dec, hex, name) => {
          if (dec) return String.fromCodePoint(Number(dec));
          if (hex) return String.fromCodePoint(parseInt(hex, 16));
          const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
          return named[String(name).toLowerCase()] ?? whole;
        })
      : '';
    const explicit = at ? at[1] : null;
    let anchor = headingAnchor(text, explicit, index);
    if (used.has(anchor)) { const base = anchor; let suffix = 1; while (used.has(anchor)) anchor = `${base}-${++suffix}`; }
    used.add(anchor);
    token.attrSet('anchor', anchor);
    if (explicit) token.attrSet('explicit-anchor', explicit);
    records.push({ anchor, explicit, text: text.trim(), level: Number(token.tag.slice(1)) || 1, index });
  }
});
// v0.2.7 链接/锚点：把页内链接 `#中文标题`、`#%E4...`、`#INTRO` 归一到标题真实 id。
// 只处理以 `#` 开头的片段；跨文件链接（`other.md#x`）与未解析锚点保持源码原样。
markdown.core.ruler.after('heading_anchor', 'link_anchor', state => {
  const records = (state.env as { headingAnchors?: AnchorRecord[] }).headingAnchors;
  if (!records?.length) return;
  const rewrite = (tokens: Token[]) => {
    for (const token of tokens) {
      if (token.type === 'link_open') {
        const href = token.attrGet('href');
        if (href && href.length > 1 && href.startsWith('#')) {
          const match = matchAnchorRecord(records, href);
          if (match && match.anchor !== href.slice(1)) token.attrSet('href', `#${match.anchor}`);
        }
      }
      if (token.children) rewrite(token.children);
    }
  };
  rewrite(state.tokens as Token[]);
});
// 新块级 token 在静态导出中的占位与语义输出；公式与脚注在导出管线中重建。
markdown.renderer.rules.math_inline = (tokens, i) => `<span class="math-inline" data-latex="${markdown.utils.escapeHtml(tokens[i].content)}"></span>`;
markdown.renderer.rules.math_block = (tokens, i) => `<div class="math-block" data-latex="${markdown.utils.escapeHtml(tokens[i].content)}"></div>\n`;
markdown.renderer.rules.toc_block = () => `<nav class="toc-block" data-toc="1"></nav>\n`;
markdown.renderer.rules.front_matter = () => '';
// S-4：脚注引用与定义组共用同一套编号（按首次引用顺序），导出与预览结果一致。
markdown.renderer.rules.footnote_ref = (tokens, i, _options, env) => {
  const labels = (env.footnoteOrder ??= [] as string[]) as string[];
  const label = tokens[i].content;
  if (!labels.includes(label)) labels.push(label);
  const index = labels.indexOf(label) + 1;
  return `<sup class="footnote-ref" id="footnote-ref-${escapeAttr(label)}"><a href="#footnote-def-${index}">${index}</a></sup>`;
};
markdown.renderer.rules.footnote_defs = (tokens, i, _options, env) => {
  const items = JSON.parse(tokens[i].content || '[]') as { label: string; text: string }[];
  const order = (env.footnoteOrder ??= [] as string[]) as string[];
  for (const item of items) if (!order.includes(item.label)) order.push(item.label);
  const index = (label: string) => order.indexOf(label) + 1;
  const sorted = items.slice().sort((a, b) => index(a.label) - index(b.label));
  return `<div class="footnote-defs"><hr class="footnote-defs-hr"><ol class="footnote-defs-ol">${sorted.map(item => `<li id="footnote-def-${index(item.label)}">${markdown.renderInline(item.text)} <a class="footnote-backref" href="#footnote-ref-${escapeAttr(item.label)}">↩</a></li>`).join('')}</ol></div>\n`;
};
const escapeAttr = (text: string) => markdown.utils.escapeHtml(text);
// S-1：标题输出锚点 id，供文档内跳转、目录与导出 HTML 使用。
markdown.renderer.rules.heading_open = (tokens, i, options, _env, renderer) => {
  const token = tokens[i];
  const anchor = token.attrGet('anchor');
  // `anchor` 是内部属性，不出现在 HTML 中，只映射为 `id`。
  if (token.attrs) token.attrs = token.attrs.filter(attr => attr[0] !== 'anchor' && attr[0] !== 'explicit-anchor');
  if (anchor) token.attrSet('id', anchor);
  return renderer.renderToken(tokens, i, options);
};
markdown.renderer.rules.underline_open = () => '<u>';
markdown.renderer.rules.underline_close = () => '</u>';
markdown.renderer.rules.highlight_open = () => '<mark>';
markdown.renderer.rules.highlight_close = () => '</mark>';
for (const kind of ['color', 'bg', 'size']) {
  markdown.renderer.rules[`${kind}_open`] = (tokens, i) => {
    if (kind === 'color') return `<span style="color:${tokens[i].attrGet('color')}">`;
    if (kind === 'bg') return `<mark class="bg" style="background-color:${tokens[i].attrGet('bg')}">`;
    return `<span style="font-size:${tokens[i].attrGet('size')}">`;
  };
  markdown.renderer.rules[`${kind}_close`] = () => kind === 'bg' ? '</mark>' : '</span>';
}
for (const kind of ['sup', 'sub']) {
  markdown.renderer.rules[`${kind}_open`] = () => `<${kind}>`;
  markdown.renderer.rules[`${kind}_close`] = () => `</${kind}>`;
}
markdown.renderer.rules.html_block = (tokens, i) => sanitizeHtml(tokens[i].content);
markdown.renderer.rules.html_inline = (tokens, i) => sanitizeHtml(tokens[i].content);

// 源码 ↔ 视图偏移映射是纯函数；大文档下每次按键会被反复调用，按同一字符串记忆化。
let cachedNormalize: { source: string; value: { text: string; offsets: number[] } } | null = null;
export function normalize(source: string): { text: string; offsets: number[] } {
  if (cachedNormalize && cachedNormalize.source === source) return cachedNormalize.value;
  let text = '';
  const offsets: number[] = [];
  for (let i = 0; i < source.length; i++) {
    offsets.push(i);
    if (source[i] === '\r') { text += '\n'; if (source[i + 1] === '\n') i++; }
    else text += source[i];
  }
  offsets.push(source.length);
  const value = { text, offsets };
  cachedNormalize = { source, value };
  return value;
}

// 与 markdown-it 表格规则一致：去掉引用前缀与首尾空白后，按未转义 `|` 切分并返回每个单元格内容的源码区间。
export function cellSpans(text: string, start: number, end: number): Range[] {
  const line = text.slice(start, end).replace(/(?:\r\n|\r|\n)$/, '');
  const quote = /^(?:[ \t]*>[ \t]?)+/.exec(line)?.[0] ?? '';
  const content = line.slice(quote.length);
  const lead = content.length - content.replace(/^[ \t]+/, '').length;
  const body = content.replace(/[ \t]+$/, '');
  const base = start + quote.length + lead;
  const parts: Range[] = [];
  let from = 0;
  for (let i = 0; i < body.length; i++) if (body[i] === '|' && body[i - 1] !== '\\') { parts.push({ from, to: i }); from = i + 1; }
  parts.push({ from, to: body.length });
  if (parts.length && body.slice(parts[0].from, parts[0].to) === '') parts.shift();
  if (parts.length && body.slice(parts.at(-1)!.from, parts.at(-1)!.to) === '') parts.pop();
  return parts.map(part => {
    let a = part.from, b = part.to;
    while (a < b && /[ \t]/.test(body[a])) a++;
    while (b > a && /[ \t]/.test(body[b - 1])) b--;
    return { from: base + a, to: base + b };
  });
}

// v0.2.7 性能：块范围末尾连续空行的处理热点。
// 等价于 /(?:[ \t]*(?:\r\n|\r|\n))+$/ 找到第一行换行后的位置，但直接在源码上倒序扫描，
// 避免为每个引用/列表块复制整段源码（大文档下是主要分配来源之一）。
function trailingBreakEnd(text: string, from: number, to: number): number | null {
  if (to <= from) return null;
  // 正则的每一段都以换行结束，因此范围末尾必须是换行才可能匹配。
  const last = text.charCodeAt(to - 1);
  if (last !== 10 && last !== 13) return null;
  let start = to;
  while (start > from) {
    const code = text.charCodeAt(start - 1);
    if (code === 32 || code === 9 || code === 10 || code === 13) start--; else break;
  }
  for (let i = start; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code === 10) return i + 1;
    if (code === 13) return i + (i + 1 < to && text.charCodeAt(i + 1) === 10 ? 2 : 1);
  }
  return null;
}

export function parse(source: string, previous?: Model, edit?: Range & { insert: string }): Model {
  const view = normalize(source);
  // BOM 属于原文件编码，解析时略过；编辑器偏移仍包含它。
  const normalized = source.startsWith('\uFEFF') ? { text: view.text.slice(1), offsets: view.offsets.slice(1) } : view;
  const lines = [0];
  for (let i = 0; i < normalized.text.length; i++) if (normalized.text[i] === '\n') lines.push(i + 1);
  lines.push(normalized.text.length);
  const tokens = markdown.parse(normalized.text, {});
  const chars: Character[] = [], atoms: Atom[] = [], blocks: Block[] = [];
  type Frame = { type: string; attrs: Record<string, unknown>; nodes: PMNode[]; range: Range; parent: string | null };
  const stack: Frame[] = [{ type: 'doc', attrs: {}, nodes: [], range: { from: 0, to: source.length }, parent: null }];
  let sequence = 0;
  function addBlock(type: string, token: Token, attrs: Record<string, unknown> = {}, bounds?: Range) {
    const map = token.map!;
    const range = bounds ?? { from: normalized.offsets[lines[map[0]]], to: normalized.offsets[lines[map[1]]] };
    const id = `b${sequence++}`;
    const parent = stack.at(-1)!.attrs.id as string || null;
    stack.push({ type, attrs: { id, ...attrs }, nodes: [], range, parent });
  }
  function finish() {
    const f = stack.pop()!;
    // markdown-it 的空引用范围可能包含后续裸空行；这些空行属于顶层段落。
    if (f.type === 'blockquote') {
      const end = trailingBreakEnd(source, f.range.from, f.range.to);
      if (end !== null) f.range.to = end;
    }
    if (f.type === 'blockquote') {
      const children = f.nodes.slice(); f.nodes = [];
      const childBlocks = new Map(blocks.filter(b => b.parent === f.attrs.id).map(b => [b.id, b]));
      let end = f.range.from;
      const addEmpty = (at: number) => { const id = `b${sequence++}`, node = schema.nodes.paragraph.create({ id }); f.nodes.push(node); blocks.push({ id, type: 'paragraph', from: at, to: at, pos: 0, node, parent: f.attrs.id as string }); };
      for (const child of children) {
        const block = childBlocks.get(child.attrs.id)!;
        const gap = source.slice(end, block.from).replace(/^[ \t]*(?:>[ \t]?)+/gm, '');
        const count = /^\s*$/.test(gap) ? Math.floor(((gap.match(/\n/g) ?? []).length + (end > f.range.from ? 1 : 0) - 2) / 2) : 0;
        for (let i = 0; i < count; i++) addEmpty(end);
        f.nodes.push(child); end = block.to;
      }
      const tail = source.slice(end, f.range.to).replace(/^[ \t]*(?:>[ \t]?)+/gm, '');
      const count = /^\s*$/.test(tail) ? Math.floor(((tail.match(/\n/g) ?? []).length + (children.length ? 1 : 0)) / 2) : 0;
      for (let i = 0; i < count; i++) addEmpty(end);
      if (!f.nodes.length) addEmpty(f.range.from);
    }
    if (f.type === 'list_item' || f.type === 'bullet_list' || f.type === 'ordered_list') {
      const end = trailingBreakEnd(source, f.range.from, f.range.to);
      if (end !== null) f.range.to = end;
      // 空列表项在 Markdown 中合法；补一个空段落使其可继续输入，与 M3 的空段一致。
      if (f.type === 'list_item' && !f.nodes.length) {
        const id = `b${sequence++}`, node = schema.nodes.paragraph.create({ id });
        f.nodes.push(node);
        blocks.push({ ...f.range, id, type: 'paragraph', pos: 0, node, parent: f.attrs.id as string });
      }
    }
    const node = schema.nodes[f.type].create(f.attrs, f.nodes);
    stack.at(-1)!.nodes.push(node);
    blocks.push({ ...f.range, id: f.attrs.id as string, type: f.type, pos: 0, node, parent: f.parent });
  }
  let table: { header: boolean; line: number; spans: Range[]; index: number } | null = null;
  // S-4：脚注编号按首次引用顺序，而不是定义顺序。
  // 性能：没有 `[^` 的常见文档直接跳过整棵 token 树遍历。
  const footnoteOrder: string[] = [];
  if (normalized.text.includes('[^')) {
    const collectFootnotes = (list: Token[]) => {
      for (const token of list) {
        if (token.type === 'footnote_ref' && !footnoteOrder.includes(token.content)) footnoteOrder.push(token.content);
        if (token.children) collectFootnotes(token.children);
      }
    };
    collectFootnotes(tokens);
  }
  // v0.2.5：GFM 表格后的列宽注释（允许隔空行，取表格后首个）与原始 HTML 表格块。
  let pendingWidths: { startNorm: number; endNorm: number; widths: number[] | null } | null = null;
  let absorbedCommentStart: number | null = null;
  function scanWidthComment(at: number): { startNorm: number; endNorm: number; widths: number[] | null } | null {
    // 性能：先跳过空白再判断注释开头，避免为每张表复制整段剩余源码。
    let cursor = at;
    while (cursor < normalized.text.length) {
      const code = normalized.text.charCodeAt(cursor);
      if (code === 32 || code === 9 || code === 10 || code === 13) cursor++; else break;
    }
    if (!normalized.text.startsWith('<!--', cursor)) return null;
    const startNorm = cursor;
    const rest = normalized.text.slice(startNorm);
    const match = /^<!--[ \t]*mdre:table-widths[ \t]*:[ \t]*([^>]*?)[ \t]*-->/.exec(rest);
    if (!match) return null;
    const after = /^[ \t]*(?:\n)?/.exec(rest.slice(match[0].length))![0];
    return { startNorm, endNorm: startNorm + match[0].length + after.length, widths: parseWidthList(match[1]) };
  }
  function htmlCellContent(inner: string, baseNorm: number): { nodes: PMNode[]; chars: Character[]; atoms: Atom[] } {
    let text = inner, prefix = 0;
    // 整格被 <p>/<div> 包裹时拆到内层，保留可编辑的行内 Markdown。
    for (let depth = 0; depth < 4; depth++) {
      const wrapped = /^[ \t]*<(p|div)(?:\s[^>]*)?>([\s\S]*?)<\/\1>[ \t]*$/i.exec(text);
      if (!wrapped) break;
      const opening = /^[ \t]*<(?:p|div)(?:\s[^>]*)?>/i.exec(text)![0];
      text = wrapped[2]; prefix += opening.length;
    }
    const content = parse(text);
    const first = content.doc.firstChild;
    if (first?.isTextblock) {
      const map = (offset: number) => normalized.offsets[baseNorm + prefix + offset];
      const chars: Character[] = content.chars.filter(char => char.pos < first.nodeSize).map(char => ({ ...char, from: map(char.from), to: map(char.to), pos: char.pos - 1 }));
      const atoms: Atom[] = content.atoms.filter(atom => atom.pos < first.nodeSize).map(atom => ({ ...atom, from: map(atom.from), to: map(atom.to), pos: atom.pos - 1 }));
      return { nodes: Array.from({ length: first.childCount }, (_, index) => first.child(index)), chars, atoms };
    }
    // 单元格内是块级 HTML 时退化为纯文本，保证内容不丢。
    const plain = decodeHTML(text.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    return { nodes: plain ? [schema.text(plain)] : [], chars: [], atoms: [] };
  }
  function addHtmlTableBlock(token: Token): boolean {
    const startNorm = lines[token.map![0]], endNorm = lines[token.map![1]];
    const raw = normalized.text.slice(startNorm, endNorm);
    const parsed = parseHtmlTableSource(raw);
    if (!parsed) return false;
    addBlock('table', token, { format: 'html', widths: parsed.widths, widthMismatch: parsed.widthMismatch }, { from: normalized.offsets[startNorm], to: normalized.offsets[endNorm] });
    const at = (offset: number) => normalized.offsets[startNorm + parsed.bodyStart + offset];
    for (const row of parsed.rows) {
      addBlock('table_row', { map: [0, 0] } as unknown as Token, { header: row.cells.every(cell => cell.header) }, { from: at(row.from), to: at(row.to) });
      for (const cell of row.cells) {
        addBlock('table_cell', { map: [0, 0] } as unknown as Token, {
          header: cell.header, align: cell.align, cellAlign: null, rowspan: cell.rowspan, colspan: cell.colspan, vAlign: cell.vAlign,
        }, { from: at(cell.innerFrom), to: at(cell.innerTo) });
        const frame = stack.at(-1)!;
        const content = htmlCellContent(raw.slice(parsed.bodyStart + cell.innerFrom, parsed.bodyStart + cell.innerTo), startNorm + parsed.bodyStart + cell.innerFrom);
        const id = frame.attrs.id as string;
        frame.nodes.push(...content.nodes);
        for (const char of content.chars) chars.push({ ...char, block: id });
        for (const atom of content.atoms) atoms.push({ ...atom, block: id });
        finish();
      }
      finish();
    }
    finish();
    return true;
  }
  function isHtmlTableBlock(token: Token): boolean {
    if (token.type !== 'html_block') return false;
    const raw = normalized.text.slice(lines[token.map![0]], lines[token.map![1]]).trim();
    return /^<table\b/i.test(raw) && /<\/table\s*>$/i.test(raw)
      && (raw.match(/<table\b/gi) ?? []).length === (raw.match(/<\/table\s*>/gi) ?? []).length;
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'table_open') {
      addBlock('table', token);
      pendingWidths = scanWidthComment(lines[token.map![1]]);
      table = { header: false, line: token.map![0], spans: [], index: 0 };
      continue;
    }
    if (table) {
      if (token.type === 'thead_open') { table.header = true; continue; }
      if (token.type === 'tbody_open') { table.header = false; continue; }
      if (token.type === 'tr_open') {
        table.line = token.map![0]; table.spans = cellSpans(normalized.text, lines[table.line], lines[table.line + 1]); table.index = 0;
        addBlock('table_row', token, { header: table.header }); continue;
      }
      if (token.type === 'th_open' || token.type === 'td_open') {
        const caret = lines[table.line + 1] - 1;
        const span = table.spans[table.index++] ?? { from: caret, to: caret };
        addBlock('table_cell', { map: [table.line, table.line + 1] } as Token, { header: token.type === 'th_open', align: /text-align:(\w+)/.exec(token.attrGet('style') || '')?.[1] ?? '', cellAlign: alignedCell(normalized.text.slice(span.from, span.to)).align, cell: span }, { from: normalized.offsets[span.from], to: normalized.offsets[span.to] });
        continue;
      }
      if (token.type === 'th_close' || token.type === 'td_close' || token.type === 'tr_close') { finish(); continue; }
      if (token.type === 'table_close') {
        const frame = stack.at(-1)!;
        const columns = frame.nodes[0]?.childCount ?? 0;
        if (pendingWidths) {
          // 数量与列数不符时保持源码不动，只标记失配并回退自动布局。
          if (pendingWidths.widths && pendingWidths.widths.length === columns) frame.attrs.widths = pendingWidths.widths;
          else frame.attrs.widthMismatch = true;
          frame.range.to = normalized.offsets[pendingWidths.endNorm];
          absorbedCommentStart = pendingWidths.startNorm;
          pendingWidths = null;
        }
        finish(); table = null; continue;
      }
      if (token.type === 'thead_close' || token.type === 'tbody_close') continue;
    }
    if (token.nesting === 1) {
      const type = token.type.replace(/_open$/, '');
      const attrs: Record<string, unknown> = type === 'heading' ? { level: Number(token.tag.slice(1)) } : type === 'ordered_list' ? { order: Number(token.attrGet('start') || 1) } : {};
      if (type === 'list_item') {
        const raw = normalized.text.slice(lines[token.map![0]], lines[token.map![1]]);
        const task = /^\s*(?:[-+*]|\d+[.)])\s+\[([ xX])\](?:\s|$)/.exec(raw);
        attrs.checked = task ? task[1] !== ' ' : null;
      }
      if (type === 'heading') {
        // S-1：锚点由 heading_anchor / heading_anchor_auto 核心规则写在 token 属性上。
        attrs.anchor = token.attrGet('anchor') || null;
        attrs.explicitAnchor = token.attrGet('explicit-anchor') || null;
      }      addBlock(type, token, attrs);
    } else if (token.nesting === -1) finish();
    else if (token.type === 'front_matter') {
      addBlock('front_matter', token, { raw: token.content, fields: frontMatterFields(token.content) });
      finish();
    } else if (token.type === 'math_block') {
      addBlock('math_block', token, { latex: token.content });
      finish();
    } else if (token.type === 'toc_block') {
      addBlock('toc_block', token, { title: '目录' });
      finish();
    } else if (token.type === 'footnote_defs') {
      const items = JSON.parse(token.content || '[]') as BlockItem[];
      addBlock('footnote_defs', token, { items });
      finish();
    } else if (token.type === 'inline') {
      const frame = stack.at(-1)!;
      const cell = frame.attrs.cell as Range | undefined;
      // token.content 已去除列表/引用前缀；逐行定位到原始行内内容。
      const inlineOffsets: number[] = [];
      let taskPrefix = 0;
      if (cell) {
        // 表格单元格的 inline token 无 map，直接按已扫描到的单元格源码范围逐字映射。
        const width = cell.to - cell.from;
        for (let c = 0; c < token.content.length; c++) inlineOffsets.push(normalized.offsets[width === token.content.length ? cell.from + c : cell.from]);
        inlineOffsets.push(normalized.offsets[cell.to]);
      } else {
        const firstLine = token.map![0];
        const lastLine = token.map![1];
        let unmapped = false;
        // 性能：单行行内内容（大文档里绝大多数段落/标题/列表项）直接定位一次，
        // 省去 split 与逐行 indexOf。
        if (lastLine - firstLine === 1 && token.content.indexOf('\n') < 0) {
          const lineStart = lines[firstLine];
          const rawLine = normalized.text.slice(lineStart, lines[lastLine]).replace(/\n$/, '');
          const column = rawLine.indexOf(token.content);
          if (column < 0) unmapped = true;
          else {
            const start = lineStart + column;
            for (let c = 0; c < token.content.length; c++) inlineOffsets.push(normalized.offsets[start + c]);
            inlineOffsets.push(normalized.offsets[start + token.content.length]);
          }
        } else {
          const contentLines = token.content.split('\n');
          let line = firstLine;
          for (const part of contentLines) {
            const rawLine = normalized.text.slice(lines[line], lines[line + 1]).replace(/\n$/, '');
            const column = rawLine.indexOf(part);
            if (column < 0) { unmapped = true; break; }
            for (let c = 0; c < part.length; c++) inlineOffsets.push(normalized.offsets[lines[line] + column + c]);
            if (line + 1 < lastLine) inlineOffsets.push(normalized.offsets[lines[line + 1] - 1]);
            line++;
          }
          if (!unmapped) inlineOffsets.push(normalized.offsets[lines[lastLine - 1] + normalized.text.slice(lines[lastLine - 1], lines[lastLine]).replace(/\n$/, '').length]);
        }
        if (unmapped) {
          frame.type = 'opaque'; frame.attrs = { ...frame.attrs, kind: 'source', raw: source.slice(frame.range.from, frame.range.to) }; frame.nodes = [];
          continue;
        }
        taskPrefix = frame.type === 'paragraph' && stack.at(-2)?.type === 'list_item' && stack.at(-2)?.attrs.checked !== null
          ? /^\[[ xX]\](?:[ \t]+|$)/.exec(token.content)?.[0].length ?? 0 : 0;
      }
      let marks: readonly Mark[] = [], local = 0;
      const markStack: Mark[] = [];
      // 单格对齐的外层 span 属于单元格属性，文字偏移仍对应完整源码。
      const children = frame.type === 'table_cell' && frame.attrs.cellAlign ? (token.children || []).slice(1, -1) : token.children || [];
      // 成对的行内 HTML 包住实际可编辑文字，两个标签不再显示成源码框。
      const htmlStack: { token: Token; tag: string }[] = [];
      const pairs = new Map<Token, { open: string; close: string; opening: boolean }>();
      for (const html of children) {
        if (html.type !== 'html_inline') continue;
        const open = /^<([a-z][a-z0-9]*)(?:\s[^>]*)?>$/i.exec(html.content);
        const close = /^<\/(\w+)\s*>$/.exec(html.content);
        if (open && htmlInlineTags.has(open[1].toLowerCase())) htmlStack.push({ token: html, tag: open[1].toLowerCase() });
        else if (close && htmlStack.at(-1)?.tag === close[1].toLowerCase()) {
          const first = htmlStack.pop()!.token;
          const attrs = { open: first.content, close: html.content };
          pairs.set(first, { ...attrs, opening: true }); pairs.set(html, { ...attrs, opening: false });
        }
      }
      for (let childIndex = 0; childIndex < children.length; childIndex++) {
        const child = children[childIndex] as Traced;
        const component = child.type === 'html_inline' && /^<(svg|math|picture|audio|video|select|textarea|button|meter|progress|datalist)(?:\s[^>]*)?>$/i.exec(child.content);
        if (component) {
          let depth = 1, end = childIndex + 1;
          for (; end < children.length; end++) {
            const item = children[end]; if (item.type !== 'html_inline') continue;
            if (new RegExp(`^<${component[1]}(?:\\s[^>]*)?>$`, 'i').test(item.content)) depth++;
            if (new RegExp(`^</${component[1]}\\s*>$`, 'i').test(item.content) && --depth === 0) break;
          }
          if (depth === 0) {
            const range = { from: child.meta!.range.from, to: (children[end] as Traced).meta!.range.to };
            frame.nodes.push(schema.nodes.raw_inline.create({ raw: token.content.slice(range.from, range.to) }, null, marks));
            atoms.push({ from: inlineOffsets[range.from], to: inlineOffsets[range.to], pos: local++, block: frame.attrs.id as string, kind: 'html' });
            childIndex = end; continue;
          }
        }
        const html = pairs.get(child);
        if (html) {
          const mark = schema.marks.html.create({ open: html.open, close: html.close });
          if (html.opening) markStack.push(mark);
          else { let index = markStack.length - 1; while (index >= 0 && !markStack[index].eq(mark)) index--; if (index >= 0) markStack.splice(index, 1); }
          marks = markStack.reduce((active, mark) => mark.addToSet(active), [] as readonly Mark[]);
          continue;
        }
        const name = child.type.replace(/_(open|close)$/, '');
        const kind = name === 's' ? 'strike' : name;
        if (child.nesting === 1 && schema.marks[kind]) {
          const attrs = kind === 'link' ? { href: child.attrGet('href'), title: child.attrGet('title') || '' }
            : kind === 'color' ? { color: child.attrGet('color') }
            : kind === 'bg' ? { bg: child.attrGet('bg') }
            : kind === 'size' ? { size: child.attrGet('size') }
            : {};
          markStack.push(schema.marks[kind].create(attrs));
          marks = markStack.reduce((active, mark) => mark.addToSet(active), [] as readonly Mark[]);
        } else if (child.nesting === -1 && schema.marks[kind]) {
          let index = markStack.length - 1;
          while (index >= 0 && markStack[index].type !== schema.marks[kind]) index--;
          if (index >= 0) markStack.splice(index, 1);
          marks = markStack.reduce((active, mark) => mark.addToSet(active), [] as readonly Mark[]);
        }
        else if (child.type === 'text' || child.type === 'code_inline' || child.type === 'softbreak') {
          const content = child.type === 'softbreak' ? '\n' : child.content;
          const active = child.type === 'code_inline' ? schema.marks.code.create().addToSet(marks) : marks;
          const blockId = frame.attrs.id as string;
          const meta = child.meta!;
          // 性能：任务清单前缀是全文档最常见的「有偏移」场景；无前缀时直接整段建字，避免逐字符拼串。
          // uniform 表示该 token 与源码逐字符对应，可直接用 base + index，无需 unit 对象。
          if (taskPrefix === 0) {
            if (meta.uniform !== null) {
              const base = meta.uniform;
              for (let c = 0; c < content.length; c++) chars.push({ from: inlineOffsets[base + c], to: inlineOffsets[base + c + 1], pos: local++, text: content[c], marks: active, block: blockId });
            } else {
              const entries = meta.units ?? [];
              for (let c = 0; c < content.length; c++) { const unit = entries[c] || meta.range; chars.push({ from: inlineOffsets[unit.from], to: inlineOffsets[unit.to], pos: local++, text: content[c], marks: active, block: blockId }); }
            }
            if (content) frame.nodes.push(schema.text(content, active));
          } else {
            let output = '';
            if (meta.uniform !== null) {
              const base = meta.uniform;
              for (let c = 0; c < content.length; c++) {
                if (base + c < taskPrefix) continue;
                chars.push({ from: inlineOffsets[base + c], to: inlineOffsets[base + c + 1], pos: local++, text: content[c], marks: active, block: blockId });
                output += content[c];
              }
            } else {
              const entries = meta.units ?? [];
              for (let c = 0; c < content.length; c++) { const unit = entries[c] || meta.range; if (unit.from < taskPrefix) continue; chars.push({ from: inlineOffsets[unit.from], to: inlineOffsets[unit.to], pos: local++, text: content[c], marks: active, block: blockId }); output += content[c]; }
            }
            if (output) frame.nodes.push(schema.text(output, active));
          }
        } else if (child.type === 'hardbreak') { frame.nodes.push(schema.nodes.hard_break.create(null, null, marks)); local++; }
        else if (child.type === 'image') {
          const width = child.attrGet('width');
          frame.nodes.push(schema.nodes.image.create({ src: child.attrGet('src'), alt: child.content, title: child.attrGet('title') || '', width: width ? Number(width) : null, dimensions: child.attrGet('dimensions') || null }, null, marks));
          const range = child.meta!.range;
          atoms.push({ from: inlineOffsets[range.from], to: inlineOffsets[range.to], pos: local++, block: frame.attrs.id as string, kind: 'image' });
        } else if (child.type === 'math_inline') {
          frame.nodes.push(schema.nodes.math_inline.create({ latex: child.content }, null, marks));
          const range = child.meta!.range;
          atoms.push({ from: inlineOffsets[range.from], to: inlineOffsets[range.to], pos: local++, block: frame.attrs.id as string, kind: 'math' });
        } else if (child.type === 'footnote_ref') {
          const index = footnoteOrder.indexOf(child.content) + 1;
          frame.nodes.push(schema.nodes.footnote_ref.create({ label: child.content, index }, null, marks));
          const range = child.meta!.range;
          atoms.push({ from: inlineOffsets[range.from], to: inlineOffsets[range.to], pos: local++, block: frame.attrs.id as string, kind: 'footnote' });
        } else if (child.type === 'html_inline') {
          if (/^<br\s*\/?>$/i.test(child.content)) { frame.nodes.push(schema.nodes.hard_break.create(null, null, marks)); local++; continue; }
          frame.nodes.push(schema.nodes.raw_inline.create({ raw: child.content }, null, marks));
          const range = child.meta!.range;
          atoms.push({ from: inlineOffsets[range.from], to: inlineOffsets[range.to], pos: local++, block: frame.attrs.id as string, kind: 'html' });
        }
      }
    } else if (token.type === 'html_block') {
      // 已并入 GFM 表格块的列宽注释不再生成源码块。
      if (absorbedCommentStart !== null && lines[token.map![0]] === absorbedCommentStart) { absorbedCommentStart = null; continue; }
      if (isHtmlTableBlock(token) && addHtmlTableBlock(token)) continue;
      const range = token.map!;
      addBlock('opaque', token, { kind: 'html', raw: source.slice(normalized.offsets[lines[range[0]]], normalized.offsets[lines[range[1]]]), content: token.content, info: token.info }); finish();
    } else if (['fence', 'code_block', 'hr'].includes(token.type)) {
      const range = token.map!;
      addBlock('opaque', token, { kind: token.type === 'fence' ? token.info.trim() === 'mermaid' ? 'mermaid' : 'code' : token.type === 'code_block' ? 'code' : token.type, raw: source.slice(normalized.offsets[lines[range[0]]], normalized.offsets[lines[range[1]]]), content: token.content, info: token.info }); finish();
    }
  }
  if (!stack[0].nodes.length) {
    const node = schema.nodes.paragraph.create({ id: 'empty' }); stack[0].nodes.push(node);
    blocks.push({ id: 'empty', type: 'paragraph', from: source.length, to: source.length, pos: 0, node, parent: null });
  } else if (/\n[ \t]*\n$/.test(normalized.text)) {
    // 末尾空段是可继续输入的编辑位置；导出仍由原始 Markdown 生成。
    const count = Math.floor((/\n(?:[ \t]*\n)*$/.exec(normalized.text)![0].match(/\n/g) ?? []).length / 2);
    for (let i = 0; i < count; i++) {
      const id = `b${sequence++}`, node = schema.nodes.paragraph.create({ id }); stack[0].nodes.push(node);
      blocks.push({ id, type: 'paragraph', from: source.length, to: source.length, pos: 0, node, parent: null });
    }
  }
  // 连续四个换行表示编辑中的一个空段；普通 Markdown 的双换行仍只是块分隔。
  const roots = stack[0].nodes.slice(); stack[0].nodes = [];
  const rootBlocks = new Map(blocks.filter(b => b.parent === null).map(b => [b.id, b]));
  let previousEnd = normalized.text.startsWith('\n') ? 0 : -1;
  for (const node of roots) {
    const block = rootBlocks.get(node.attrs.id)!;
    const gap = source.slice(Math.max(0, previousEnd), block.from);
    const breaks = Array.from(gap.matchAll(/\r\n|\r|\n/g));
    const count = block.from < source.length && /^\s*$/.test(gap) ? Math.floor((breaks.length + (previousEnd > 0 ? 1 : 0) - 2) / 2) : 0;
    for (let i = 0; i < count; i++) {
      const id = `b${sequence++}`, empty = schema.nodes.paragraph.create({ id });
      // 空段的输入位置落在完整换行之后，不能把 CRLF 切半，也不能忽略文首 BOM。
      const boundary = breaks[(previousEnd > 0 ? 1 : 2) + i * 2 - 1];
      const at = Math.max(0, previousEnd) + boundary.index! + boundary[0].length;
      stack[0].nodes.push(empty); blocks.push({ id, type: 'paragraph', from: at, to: at, pos: 0, node: empty, parent: null });
    }
    stack[0].nodes.push(node); previousEnd = block.to;
  }
  const doc = schema.nodes.doc.create(null, stack[0].nodes);
  const headings = blocks.filter(block => block.type === 'heading').sort((a, b) => a.from - b.from);
  const anchors = new Map<string, string>();
  const usedAnchors = new Set<string>();
  let needsAnchorRebuild = false;
  for (let index = 0; index < headings.length; index++) {
    const block = headings[index];
    // 锚点由 heading_anchor 核心规则唯一确定，导出与预览不会出现两套 slug。
    const current = (block.node.attrs.anchor as string | null) ?? null;
    let anchor = current ?? headingAnchor(block.node.textContent || '', null, index + 1);
    if (usedAnchors.has(anchor)) { const base = anchor; let suffix = 1; while (usedAnchors.has(anchor)) anchor = `${base}-${++suffix}`; }
    usedAnchors.add(anchor);
    if (anchor !== current) needsAnchorRebuild = true;
    anchors.set(block.id, anchor);
  }
  // 性能：正常情况下 token 规则已给出唯一锚点，无需为整篇文档重建 ProseMirror 节点树。
  const rebuildAnchors = (node: PMNode): PMNode => node.isText ? node
    : node.type.create(node.type.name === 'heading' ? { ...node.attrs, anchor: anchors.get(node.attrs.id as string) ?? node.attrs.anchor } : node.attrs,
      Array.from({ length: node.childCount }, (_, i) => rebuildAnchors(node.child(i))), node.marks);
  const doc0 = needsAnchorRebuild ? rebuildAnchors(doc) : doc;
  const positions = new Map<string, number>();
  const nodes = new Map<string, PMNode>();
  // 性能：一次 descendants 同时收集位置与节点，避免对大文档遍历两遍。
  doc0.descendants((node, pos) => {
    const id = node.attrs.id as string | undefined;
    if (id) { positions.set(id, pos); nodes.set(id, node); }
  });
  for (const block of blocks) { block.pos = positions.get(block.id)!; block.node = nodes.get(block.id) ?? block.node; }
  // 性能：chars 按块连续生成，位置按块缓存，避免逐字符做 Map 查询。
  let charBlock = '', charBase = 0;
  for (const char of chars) {
    if (char.block !== charBlock) { charBlock = char.block; charBase = positions.get(charBlock)! + 1; }
    char.pos += charBase;
  }
  let atomBlock = '', atomBase = 0;
  for (const atom of atoms) {
    if (atom.block !== atomBlock) { atomBlock = atom.block; atomBase = positions.get(atomBlock)! + 1; }
    atom.pos += atomBase;
  }
  const model = { source, doc: doc0, chars, atoms, blocks, offsets: view.offsets, nextId: sequence };
  return previous && edit ? retainBlockIds(previous, model, edit) : model;
}

function retainBlockIds(before: Model, next: Model, edit: Range & { insert: string }): Model {
  const family = (b: Block) => b.node.isTextblock ? 'text' : b.type;
  const delta = edit.insert.length - (edit.to - edit.from);
  const mapped = (offset: number) => offset <= edit.from ? offset : offset >= edit.to ? offset + delta : edit.from;
  // 性能：连续输入时绝大多数块既未移动也未改写，先按「编辑映射后的源码区间」直接匹配，
  // 只有真正落在编辑区或内容变化的块才回退到按原文内容分组，避免为每个块复制整段源码。
  const byRange = new Map<string, Block>();
  for (const block of before.blocks) byRange.set(`${family(block)}:${block.from}:${block.to}`, block);
  const ids = new Map<string, string>(), used = new Set<string>();
  const unmatched: Block[] = [];
  for (const block of next.blocks) {
    const length = block.to - block.from;
    let from: number;
    if (block.to <= edit.from) from = block.from;
    else if (block.from >= edit.to) from = block.from - delta;
    else { unmatched.push(block); continue; }
    const candidate = byRange.get(`${family(block)}:${from}:${from + length}`);
    // 编辑区间之外的块内容必然未被修改（区间已按源码映射平移），无需再比较源码切片。
    if (candidate && !used.has(candidate.id)) {
      ids.set(block.id, candidate.id); used.add(candidate.id); continue;
    }
    unmatched.push(block);
  }
  // 整块移动、被编辑或分段的块：按原文内容分组匹配（仅对未匹配的少量块建索引）。
  if (unmatched.length) {
    const originals = new Map<string, Block[]>();
    for (const block of before.blocks) {
      if (used.has(block.id)) continue;
      const key = `${family(block)}:${before.source.slice(block.from, block.to)}`;
      const group = originals.get(key); if (group) group.push(block); else originals.set(key, [block]);
    }
    for (const block of unmatched) {
      const candidates = originals.get(`${family(block)}:${next.source.slice(block.from, block.to)}`)?.filter(candidate => {
        if (used.has(candidate.id)) return false;
        if (candidate.to <= edit.from) return candidate.from === block.from && candidate.to === block.to;
        if (candidate.from >= edit.to) return candidate.from + delta === block.from && candidate.to + delta === block.to;
        return true;
      });
      const match = candidates?.sort((a, b) => Math.abs(mapped(a.from) - block.from) - Math.abs(mapped(b.from) - block.from))[0];
      if (match) { ids.set(block.id, match.id); used.add(match.id); }
    }
  }
  for (const block of [...next.blocks].sort((a, b) => a.pos - b.pos || b.node.nodeSize - a.node.nodeSize)) {
    if (ids.has(block.id)) continue;
    const match = before.blocks.find(b => !used.has(b.id) && family(b) === family(block) && mapped(b.from) === block.from);
    const id = match?.id ?? `b${next.nextId = Math.max(next.nextId, before.nextId) + 1}`;
    ids.set(block.id, id); if (match) used.add(match.id);
  }
  next.nextId = Math.max(next.nextId, before.nextId);
  // 性能：结构未变化时映射是恒等的，节点、块、字符与原子全部原样保留，无需重建文档树。
  let identity = true;
  for (const [beforeId, afterId] of ids) if (beforeId !== afterId) { identity = false; break; }
  if (!identity) {
    const rebuild = (node: PMNode): PMNode => node.isText ? node : node.type.create(node.attrs.id ? { ...node.attrs, id: ids.get(node.attrs.id) } : node.attrs, Array.from({ length: node.childCount }, (_, i) => rebuild(node.child(i))), node.marks);
    next.doc = rebuild(next.doc);
    const nodes = new Map<string, PMNode>(); next.doc.descendants(node => { if (node.attrs.id) nodes.set(node.attrs.id, node); });
    for (const block of next.blocks) { block.id = ids.get(block.id)!; block.parent = block.parent ? ids.get(block.parent)! : null; block.node = nodes.get(block.id)!; }
    for (const char of next.chars) char.block = ids.get(char.block)!;
    for (const atom of next.atoms) atom.block = ids.get(atom.block)!;
  }
  return next;
}

export function semantics(doc: PMNode): unknown {
  const value: Record<string, unknown> = { type: doc.type.name };
  const attrs = { ...doc.attrs }; delete attrs.id;
  // 自动锚点随正文和标题顺序重算，不是用户编辑事务中的语义；显式 ID 仍参与校验。
  if (doc.type.name === 'heading') delete attrs.anchor;
  if (doc.type.name === 'footnote_ref') delete attrs.index;
  if (doc.type.name === 'footnote_defs') attrs.items = (attrs.items as { label: string; text: string }[]).map(({ label, text }) => ({ label, text }));
  if (Object.keys(attrs).length) value.attrs = attrs;
  if (doc.isText) value.text = doc.marks.some(mark => mark.type.name === 'code') ? doc.text!.replace(/\n/g, ' ') : doc.text;
  if (doc.marks.length) value.marks = doc.marks.map(m => m.toJSON());
  if (doc.childCount) value.children = Array.from({ length: doc.childCount }, (_, i) => semantics(doc.child(i)));
  return value;
}
