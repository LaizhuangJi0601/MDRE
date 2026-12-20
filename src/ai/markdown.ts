// v0.3.2：AI 会话消息的 Markdown 渲染。输出走应用统一白名单清洗；
// 公式用 KaTeX，代码用 highlight.js，链接点击交给外部浏览器/现有查看器。
import MarkdownIt from 'markdown-it';
import katex from 'katex';
import hljs from '../render/highlight';
import { sanitizeHtml } from '../render/html';
import { parseFileCitation, type FileCitation } from './experience';

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
markdown.enable(['table', 'strikethrough']);

type MdToken = { type: string; content: string; children?: MdToken[] | null };
type TokenCtor = new (type: string, tag: string, nesting: number) => MdToken;

// 纯文本中的工作区相对文件引用（可带 :行[:列]）。空格/中文路径请写作行内代码或 Markdown 链接。
const PLAIN_FILE_CITATION = /(^|[\s(（\[【"'，。；：、])([\p{L}\p{N}_.-]+(?:[\\/][\p{L}\p{N}_.-]+)*\.[A-Za-z][A-Za-z0-9]{0,11}(?::\d{1,7}(?::\d{1,5})?)?)(?=$|[\s)）\]】"'，。；;,.!?！？、])/gu;

function fileAnchorOpen(citation: FileCitation): string {
  const line = citation.line ? ` data-line="${citation.line}"` : '';
  const column = citation.column ? ` data-column="${citation.column}"` : '';
  return `<a class="ai-file-link" href="#" data-file="${escapeAttribute(citation.relative)}"${line}${column} title="打开 ${escapeAttribute(citation.relative)}">`;
}

function fileAnchor(citation: FileCitation, label: string, code = false): string {
  const content = code ? `<code>${escapeHtml(label)}</code>` : escapeHtml(label);
  return `${fileAnchorOpen(citation)}${content}</a>`;
}

// 在 inline 解析完成后，把普通文本里的安全相对路径就地替换为可点击引用；
// 链接内部不重复嵌套，代码/公式块不受影响，未知协议与越界路径保持原文。
markdown.core.ruler.push('file_citations', state => {
  const core = state as unknown as { tokens: MdToken[]; Token: TokenCtor };
  for (const block of core.tokens) {
    if (block.type !== 'inline' || !block.children) continue;
    let linkDepth = 0;
    let changed = false;
    const next: MdToken[] = [];
    for (const child of block.children) {
      if (child.type === 'link_open') { linkDepth++; next.push(child); continue; }
      if (child.type === 'link_close') { linkDepth = Math.max(0, linkDepth - 1); next.push(child); continue; }
      if (linkDepth === 0 && child.type === 'text' && /[.\\/]/.test(child.content)) {
        const parts: MdToken[] = [];
        let last = 0;
        PLAIN_FILE_CITATION.lastIndex = 0;
        for (let match = PLAIN_FILE_CITATION.exec(child.content); match; match = PLAIN_FILE_CITATION.exec(child.content)) {
          const start = match.index + match[1].length;
          const candidate = match[2];
          const citation = parseFileCitation(candidate);
          if (!citation) continue;
          if (start > last) { const text = new core.Token('text', '', 0); text.content = child.content.slice(last, start); parts.push(text); }
          const html = new core.Token('html_inline', '', 0);
          html.content = fileAnchor(citation, candidate);
          parts.push(html);
          last = start + candidate.length;
          changed = true;
        }
        if (parts.length) {
          if (last < child.content.length) { const tail = new core.Token('text', '', 0); tail.content = child.content.slice(last); parts.push(tail); }
          next.push(...parts);
          continue;
        }
      }
      next.push(child);
    }
    if (changed) block.children = next;
  }
});

// 行内公式：$...$（跳过转义与空内容）。
markdown.inline.ruler.before('escape', 'math_inline', (state, silent) => {
  if (state.src[state.pos] !== '$' || state.src[state.pos + 1] === '$') return false;
  // 常见货币写法（$5 与 $10）不能当成公式：开头后不能是空白；结尾前不能是空白、结尾后不能紧跟数字。
  const first = state.src[state.pos + 1];
  if (!first || /\s/.test(first)) return false;
  let cursor = state.pos + 1;
  let end = -1;
  while (cursor < state.src.length) {
    const next = state.src.indexOf('$', cursor);
    if (next < 0) break;
    const before = state.src[next - 1];
    const after = state.src[next + 1] ?? '';
    if (next > state.pos + 1 && before !== '\\' && !/\s/.test(before) && !/\d/.test(after)) { end = next; break; }
    cursor = next + 1;
  }
  if (end < 0) return false;
  const content = state.src.slice(state.pos + 1, end);
  if (!content.trim()) return false;
  if (!silent) { const token = state.push('math_inline', 'math', 0); token.content = content; token.markup = '$'; }
  state.pos = end + 1;
  return true;
});
markdown.renderer.rules.math_inline = (tokens, index) => renderMath(tokens[index].content, false);

// AI 常用输出还会写成 \(...\)；识别为行内公式，避免公式区域变成空白。
markdown.inline.ruler.before('escape', 'math_inline_paren', (state, silent) => {
  if (state.src[state.pos] !== '\\' || state.src[state.pos + 1] !== '(') return false;
  let cursor = state.pos + 2;
  let end = -1;
  while (cursor < state.src.length) {
    const next = state.src.indexOf('\\)', cursor);
    if (next < 0) break;
    if (state.src[next - 1] !== '\\') { end = next; break; }
    cursor = next + 2;
  }
  if (end < 0) return false;
  const content = state.src.slice(state.pos + 2, end);
  if (!content.trim()) return false;
  if (!silent) { const token = state.push('math_inline_paren', 'math', 0); token.content = content; }
  state.pos = end + 2;
  return true;
});
markdown.renderer.rules.math_inline_paren = (tokens, index) => renderMath(tokens[index].content, false);

// 块级公式：整行 $$...$$（可跨行）。
markdown.block.ruler.before('fence', 'math_block', (state, start, end, silent) => {
  const begin = state.bMarks[start] + state.tShift[start];
  const lineEnd = state.eMarks[start];
  const line = state.src.slice(begin, lineEnd).trim();
  if (!line.startsWith('$$')) return false;
  if (line.length >= 4 && line.endsWith('$$') && line !== '$$' && line !== '$$$$') {
    if (silent) return true;
    const token = state.push('math_block', 'math', 0);
    token.content = line.slice(2, -2).trim();
    token.map = [start, start + 1];
    state.line = start + 1;
    return true;
  }
  const collected: string[] = [];
  let next = start + 1;
  const first = line.slice(2);
  if (first.trim()) collected.push(first);
  while (next < end) {
    const text = state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]);
    const close = text.indexOf('$$');
    if (close >= 0) {
      collected.push(text.slice(0, close));
      if (!silent) {
        const token = state.push('math_block', 'math', 0);
        token.content = collected.join('\n').trim();
        token.map = [start, next + 1];
        state.line = next + 1;
      }
      return true;
    }
    collected.push(text);
    next++;
  }
  return false;
});

// 块级 \[...\] 和 \begin{...}...\end{...}，AI 输出中也很常见。
markdown.block.ruler.before('fence', 'math_block_bracket', (state, start, end, silent) => {
  const begin = state.bMarks[start] + state.tShift[start];
  const line = state.src.slice(begin, state.eMarks[start]).trim();
  if (line.startsWith('\\[')) {
    const inline = line.match(/^\\\[([\s\S]*?)\\\]$/);
    if (inline) {
      if (silent) return true;
      const token = state.push('math_block', 'math', 0);
      token.content = inline[1].trim(); token.map = [start, start + 1]; state.line = start + 1;
      return true;
    }
    const collected: string[] = [];
    const first = line.slice(2);
    if (first.trim()) collected.push(first);
    for (let next = start + 1; next < end; next++) {
      const text = state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]);
      const close = text.indexOf('\\]');
      if (close >= 0) {
        collected.push(text.slice(0, close));
        if (!silent) {
          const token = state.push('math_block', 'math', 0);
          token.content = collected.join('\n').trim(); token.map = [start, next + 1]; state.line = next + 1;
        }
        return true;
      }
      collected.push(text);
    }
  }
  const environment = line.match(/^\\begin\{([A-Za-z*]+)\}/);
  if (environment) {
    const close = `\\end{${environment[1]}}`;
    const collected: string[] = [];
    for (let next = start; next < end; next++) {
      const text = state.src.slice(state.bMarks[next] + state.tShift[next], state.eMarks[next]);
      collected.push(text);
      if (text.includes(close)) {
        if (!silent) {
          const token = state.push('math_block', 'math', 0);
          token.content = collected.join('\n').trim(); token.map = [start, next + 1]; state.line = next + 1;
        }
        return true;
      }
    }
  }
  return false;
});

markdown.renderer.rules.math_block = tokens => `<div class="ai-math-block">${renderMath(tokens[0].content, true)}</div>\n`;

markdown.renderer.rules.fence = (tokens, index) => {
  const token = tokens[index];
  const language = (token.info || '').trim().split(/\s+/)[0];
  let html = '';
  if (language && hljs.getLanguage(language)) {
    try { html = hljs.highlight(token.content, { language }).value; } catch { html = escapeHtml(token.content); }
  } else html = escapeHtml(token.content);
  return `<pre class="ai-code"><code${language ? ` class="language-${escapeAttribute(language)}"` : ''}>${html}</code></pre>\n`;
};
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  const src = token.attrGet('src') ?? '';
  const alt = token.content ?? '';
  return `<span class="ai-image-ref">${escapeHtml(alt || '图片')}<span class="ai-image-src">${escapeHtml(src)}</span></span>`;
};
markdown.renderer.rules.code_inline = (tokens, index) => {
  const token = tokens[index];
  const citation = parseFileCitation(token.content);
  if (citation) return fileAnchor(citation, token.content, true);
  return `<code>${escapeHtml(token.content)}</code>`;
};
markdown.renderer.rules.link_open = (tokens, index) => {
  const token = tokens[index];
  const href = token.attrGet('href') ?? '';
  // 工作区内相对文件链接也走应用内打开；看起来像协议的 href 一律不当作文件。
  if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#') && !href.startsWith('//')) {
    let decoded = href;
    try { decoded = decodeURIComponent(href); } catch { /* 保留原值 */ }
    const citation = parseFileCitation(decoded);
    if (citation) return fileAnchorOpen(citation);
  }
  token.attrSet('target', '_blank');
  token.attrSet('rel', 'noreferrer');
  return markdown.renderer.renderToken(tokens, index, markdown.options);
};

function renderMath(latex: string, display: boolean): string {
  try { return katex.renderToString(latex, { displayMode: display, throwOnError: false, output: 'html', strict: 'ignore', trust: false }); }
  catch { return `<code class="ai-math-error">${escapeHtml(latex)}</code>`; }
}
const escapeHtml = (text: string) => text.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
const escapeAttribute = (text: string) => escapeHtml(text);

export function renderAssistantMarkdown(text: string): string {
  try { return sanitizeHtml(markdown.render(text)); }
  catch { return `<p>${escapeHtml(text)}</p>`; }
}

export function plainSummary(text: string, limit = 120): string {
  const plain = text.replace(/```[\s\S]*?```/g, ' ').replace(/[#>*_`$-]/g, ' ').replace(/\s+/g, ' ').trim();
  return plain.length > limit ? `${plain.slice(0, limit)}…` : plain;
}
