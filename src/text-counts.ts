import MarkdownIt from 'markdown-it';

export type TextCounts = { zi: number; fu: number };

const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const HAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LETTER = /\p{L}/u;
const DIGIT = /\p{Nd}/u;
const EMOJI = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator})/u;

/**
 * 字：每个汉字（及日韩表意/音节字）1 个；连续英文字母算 1 个英文单词；连续数字算 1 个。
 * 符：标点、空白（空格/制表符/换行）及其他不属于文字的可见符号。
 * 英文撇号夹在字母中间（don't）不拆词；emoji 每个字素算 1 个字。
 */
export function countText(text: string): TextCounts {
  let zi = 0, fu = 0;
  let kind: 'word' | 'number' | null = null;
  let pendingApostrophe = false;
  for (const { segment } of graphemes.segment(text)) {
    if (pendingApostrophe) {
      pendingApostrophe = false;
      if (LETTER.test(segment) && !HAN.test(segment)) { kind = 'word'; continue; }
      fu++;
      kind = null;
    }
    if (HAN.test(segment)) { zi++; kind = null; continue; }
    if (EMOJI.test(segment)) { zi++; kind = null; continue; }
    if (LETTER.test(segment)) {
      if (kind !== 'word') zi++;
      kind = 'word';
      continue;
    }
    if (DIGIT.test(segment)) {
      if (kind !== 'number') zi++;
      kind = 'number';
      continue;
    }
    if ((segment === "'" || segment === '’') && kind === 'word') {
      pendingApostrophe = true;
      continue;
    }
    kind = null;
    fu++;
  }
  if (pendingApostrophe) fu++;
  return { zi, fu };
}

const visibleMarkdown = new MarkdownIt('commonmark', { html: false, linkify: false, typographer: false, xhtmlOut: false }).enable(['table', 'strikethrough']);

function inlineText(tokens: readonly any[] | null | undefined): string {
  if (!tokens) return '';
  let output = '';
  for (const token of tokens) {
    if (token.type === 'text' || token.type === 'code_inline') output += token.content;
    else if (token.type === 'softbreak' || token.type === 'hardbreak') output += '\n';
    else if (token.children?.length) output += inlineText(token.children);
  }
  return output;
}

/** 取 Markdown 渲染后真正显示的文字；#、**、链接地址等源码标记不进入统计。 */
export function markdownVisibleText(source: string): string {
  const output: string[] = [];
  for (const token of visibleMarkdown.parse(source, {})) {
    if (token.type === 'inline') output.push(inlineText(token.children));
    else if (token.type === 'fence' || token.type === 'code_block') output.push(token.content);
  }
  // 块与块之间的排版分隔不是用户输入的换行符；真正的软/硬换行由 inlineText 保留。
  return output.join('');
}

export function countMarkdown(source: string): TextCounts {
  // 空格、换行和制表符无论位于正文还是块之间都属于用户实际输入的“符”，
  // 但 #、**、链接地址等 Markdown 标记本身不计。词边界仍由可见文字保留；
  // 把可见文字里的空白先扣除，再按 Unicode 字素统计源文档里的全部空白字符（CRLF 只算一个换行）。
  const visible = markdownVisibleText(source);
  const counts = countText(visible);
  let visibleWhitespace = 0, sourceWhitespace = 0;
  for (const { segment } of graphemes.segment(visible)) if (/^\s+$/u.test(segment)) visibleWhitespace++;
  for (const { segment } of graphemes.segment(source)) if (/^\s+$/u.test(segment)) sourceWhitespace++;
  return { zi: counts.zi, fu: counts.fu - visibleWhitespace + sourceWhitespace };
}
