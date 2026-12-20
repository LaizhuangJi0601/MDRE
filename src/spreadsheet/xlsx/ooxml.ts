/**
 * Extra read-only richness for the XLSX viewer.
 *
 * The SheetJS community "mini" build only exposes fills through `cell.s`
 * (`cellStyles: true`). Fonts, alignment, rich-text runs and embedded drawings
 * are recovered here from the raw OOXML parts that `bookFiles: true` keeps on
 * the parsed workbook. Everything is best-effort: a part that is missing or
 * malformed is skipped and never fails the workbook itself.
 *
 * This module is pure (no DOM / Node API) and is safe to unit test under tsx.
 */
import type { WorkBook } from 'xlsx/dist/xlsx.mini.min.js';

/** Subset of cell formatting that maps cleanly onto HTML table cells. */
export interface CellStyle {
  bold?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  /** `#rrggbb` text colour. */
  color?: string;
  /** `#rrggbb` solid fill colour. */
  background?: string;
  /** Font size in points (Excel's unit). */
  fontSize?: number;
  fontFamily?: string;
  horizontal?: 'left' | 'center' | 'right' | 'justify';
  vertical?: 'top' | 'middle' | 'bottom';
  wrap?: true;
  indent?: number;
}

/** One formatted run of rich text inside a cell. */
export interface RichTextRun {
  text: string;
  bold?: true;
  italic?: true;
  underline?: true;
  strike?: true;
  color?: string;
}

/** An image anchored to a worksheet cell (drawingML two/one-cell anchor). */
export interface SheetImage {
  /** Zero based anchor row / column of the top-left corner. */
  row: number;
  column: number;
  /** How many rows / columns the picture spans (at least 1). */
  rowSpan: number;
  columnSpan: number;
  /** Pixel size for one-cell anchors (converted from EMU); spans use cells. */
  width?: number;
  height?: number;
  alt: string;
  mime: string;
  data: Uint8Array;
}

export interface SheetExtras {
  /** Cell formatting keyed by `${row}:${column}`; shared objects per style index. */
  styles: Map<string, CellStyle>;
  /** Rich-text runs keyed by `${row}:${column}`; only present when formatted. */
  rich: Map<string, RichTextRun[]>;
  images: SheetImage[];
}

interface PackageFile { content?: Uint8Array }
type PackageFiles = Record<string, PackageFile | undefined>;

interface StyleXf { fontId: number; fillId: number; alignment: AlignmentAttrs }
interface AlignmentAttrs {
  horizontal?: string;
  vertical?: string;
  wrapText?: boolean;
  indent?: number;
}
interface FontInfo {
  bold?: true; italic?: true; underline?: true; strike?: true;
  color?: string; size?: number; name?: string;
}
interface FillInfo { color?: string }
interface Relationship { target: string; mode?: string }

const cellKey = (row: number, column: number): string => `${row}:${column}`;
export const richCellKey = cellKey;

/** Decode the five XML entities plus numeric character references. */
export function decodeXmlEntities(text: string): string {
  if (!text || text.indexOf('&') < 0) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (_match, entity: string) => {
    switch (entity) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'nbsp': return '\u00a0';
      default: {
        const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
    }
  });
}

function decodeText(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.length === 0) return '';
  try {
    return new TextDecoder('utf-8').decode(bytes);
  } catch {
    return '';
  }
}

/** Read one XML attribute (double or single quoted); entities are decoded. */
function attr(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

interface XmlBlock { attrs: string; inner: string }

/** Match `<tag .../>` or `<tag ...>...</tag>`, tolerating namespace prefixes. */
function blocks(xml: string, tag: string): XmlBlock[] {
  const result: XmlBlock[] = [];
  if (!xml) return result;
  const re = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${tag}>)`, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    result.push({ attrs: match[1] ?? '', inner: match[2] ?? '' });
    if (match[0].length === 0) re.lastIndex++;
  }
  return result;
}

function firstTag(xml: string, tag: string): string | undefined {
  return new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*>`).exec(xml)?.[0];
}

function onOff(xml: string, tag: string): boolean {
  if (!xml) return false;
  const tagText = firstTag(xml, tag);
  if (!tagText) return false;
  const val = attr(tagText, 'val');
  return val !== '0' && val !== 'false';
}

// ── Colours ────────────────────────────────────────────────────────────────
const DEFAULT_THEME = [
  'ffffff', '000000', 'e7e6e6', '44546a',
  '4472c4', 'ed7d31', 'a5a5a5', 'ffc000', '5b9bd5', '70ad47',
  '0563c1', '954f72',
];

/** Legacy indexed palette (first 24 entries cover almost all real files). */
const INDEXED_COLORS: Record<number, string> = {
  0: '000000', 1: 'ffffff', 2: 'ff0000', 3: '00ff00', 4: '0000ff', 5: 'ffff00',
  6: 'ff00ff', 7: '00ffff', 8: '000000', 9: 'ffffff', 10: 'ff0000', 11: '00ff00',
  12: '0000ff', 13: 'ffff00', 14: 'ff00ff', 15: '00ffff', 16: '800000', 17: '008000',
  18: '000080', 19: '808000', 20: '800080', 21: '008080', 22: 'c0c0c0', 23: '808080',
  24: '9999ff', 25: '993366', 26: 'ffffcc', 27: 'ccffff', 28: '660066', 29: 'ff8080',
  30: '0066cc', 31: 'ccccff', 32: '000080', 33: 'ff00ff', 34: 'ffff00', 35: '00ffff',
  36: '800080', 37: '800000', 38: '008080', 39: '0000ff', 40: '00ccff', 41: 'ccffff',
  42: 'ccffcc', 43: 'ffff99', 44: '99ccff', 45: 'ff99cc', 46: 'cc99ff', 47: 'ffcc99',
  48: '3366ff', 49: '33cccc', 50: '99cc00', 51: 'ffcc00', 52: 'ff9900', 53: 'ff6600',
  54: '666699', 55: '969696', 56: '003366', 57: '339966', 58: '003300', 59: '333300',
  60: '993300', 61: '993366', 62: '333399', 63: '333333',
};

function readTheme(xml: string): string[] {
  if (!xml) return DEFAULT_THEME;
  const scheme = /<a:clrScheme\b[^>]*>([\s\S]*?)<\/a:clrScheme>/.exec(xml)?.[1];
  if (!scheme) return DEFAULT_THEME;
  const order = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
  const colors = order.map(key => {
    const holder = new RegExp(`<(?:[\\w.-]+:)?${key}\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${key}>`).exec(scheme)?.[1] ?? '';
    const srgb = /<(?:[\w.-]+:)?srgbClr\b[^>]*\bval="([0-9a-fA-F]{6})"/.exec(holder)?.[1];
    const sys = /<(?:[\w.-]+:)?sysClr\b[^>]*\blastClr="([0-9a-fA-F]{6})"/.exec(holder)?.[1];
    return (srgb ?? sys ?? '').toLowerCase();
  });
  return colors.every(Boolean) ? colors : colors.map((color, index) => color || DEFAULT_THEME[index]);
}

function tintChannel(value: number, tint: number): number {
  const next = tint < 0 ? value * (1 + tint) : value + (255 - value) * tint;
  return Math.max(0, Math.min(255, Math.round(next)));
}

function parseColor(tag: string | undefined, theme: string[]): string | undefined {
  if (!tag) return undefined;
  const rgb = attr(tag, 'rgb');
  if (rgb) {
    const hex = rgb.replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(hex)) return `#${hex.toLowerCase()}`;
    if (/^[0-9a-fA-F]{8}$/.test(hex)) return `#${hex.slice(2).toLowerCase()}`;
  }
  const themeIndex = attr(tag, 'theme');
  if (themeIndex != null) {
    const base = theme[Number(themeIndex)];
    if (base) {
      const tint = Number(attr(tag, 'tint') ?? 0);
      if (!tint) return `#${base}`;
      const channels = [0, 2, 4].map(offset => tintChannel(parseInt(base.slice(offset, offset + 2), 16), tint));
      return `#${channels.map(value => value.toString(16).padStart(2, '0')).join('')}`;
    }
  }
  const indexed = attr(tag, 'indexed');
  if (indexed != null) {
    const base = INDEXED_COLORS[Number(indexed)];
    if (base) return `#${base}`;
  }
  return undefined;
}

function readFonts(xml: string, theme: string[]): FontInfo[] {
  return blocks(xml, 'font').map(block => {
    const inner = block.inner;
    const font: FontInfo = {};
    if (onOff(inner, 'b')) font.bold = true;
    if (onOff(inner, 'i')) font.italic = true;
    const underlineTag = firstTag(inner, 'u');
    if (underlineTag && attr(underlineTag, 'val') !== 'none') font.underline = true;
    if (onOff(inner, 'strike')) font.strike = true;
    const color = parseColor(firstTag(inner, 'color'), theme);
    if (color) font.color = color;
    const sz = firstTag(inner, 'sz');
    if (sz) {
      const size = Number(attr(sz, 'val'));
      if (Number.isFinite(size) && size > 0 && size <= 400) font.size = size;
    }
    const name = firstTag(inner, 'name') ?? firstTag(inner, 'rFont');
    const family = name ? attr(name, 'val') : undefined;
    if (family) font.name = family;
    return font;
  });
}

function readFills(xml: string, theme: string[]): FillInfo[] {
  return blocks(xml, 'fill').map(block => {
    const pattern = firstTag(block.inner, 'patternFill');
    if (!pattern) return {};
    const type = attr(pattern, 'patternType');
    if (type !== 'solid') return {};
    return { color: parseColor(firstTag(block.inner, 'fgColor') ?? firstTag(block.inner, 'bgColor'), theme) };
  });
}

function readAlignment(inner: string): AlignmentAttrs | undefined {
  const tag = firstTag(inner, 'alignment');
  if (!tag) return undefined;
  const alignment: AlignmentAttrs = {};
  const horizontal = attr(tag, 'horizontal');
  if (horizontal) alignment.horizontal = horizontal;
  const vertical = attr(tag, 'vertical');
  if (vertical) alignment.vertical = vertical;
  const wrap = attr(tag, 'wrapText');
  if (wrap === '1' || wrap === 'true') alignment.wrapText = true;
  const indent = Number(attr(tag, 'indent'));
  if (Number.isFinite(indent) && indent > 0) alignment.indent = Math.min(16, Math.round(indent));
  return alignment;
}

function readXfs(stylesXml: string, theme: string[]): CellStyle[] {
  const fonts = readFonts(stylesXml, theme);
  const fills = readFills(stylesXml, theme);
  const cellXfs = blocks(stylesXml, 'cellXfs')[0]?.inner ?? '';
  const xfList = blocks(cellXfs, 'xf');
  const baseFont = fonts[Number(attr(xfList[0]?.attrs ?? '', 'fontId') ?? 0)] ?? fonts[0] ?? {};
  const result: CellStyle[] = [];
  for (const xf of xfList) {
    const fontId = Number(attr(xf.attrs, 'fontId') ?? 0);
    const fillId = Number(attr(xf.attrs, 'fillId') ?? 0);
    const font = fonts[fontId];
    const fill = fills[fillId];
    const style: CellStyle = {};
    if (font?.bold) style.bold = true;
    if (font?.italic) style.italic = true;
    if (font?.underline) style.underline = true;
    if (font?.strike) style.strike = true;
    // Font family/size/colour equal to the Normal style are the baseline, not
    // per-cell formatting; omitting them keeps plain workbooks lightweight.
    if (font?.color && font.color !== baseFont.color) style.color = font.color;
    if (font?.size && font.size !== baseFont.size) style.fontSize = font.size;
    if (font?.name && font.name !== baseFont.name) style.fontFamily = font.name;
    if (fill?.color) style.background = fill.color;
    const alignment = readAlignment(xf.inner);
    if (alignment) {
      if (alignment.horizontal) {
        const horizontal = alignment.horizontal;
        if (horizontal === 'left' || horizontal === 'center' || horizontal === 'right' || horizontal === 'justify') style.horizontal = horizontal;
        else if (horizontal === 'centerContinuous') style.horizontal = 'center';
        else if (horizontal === 'fill') style.horizontal = 'left';
        else if (horizontal === 'distributed') style.horizontal = 'justify';
      }
      if (alignment.vertical === 'top' || alignment.vertical === 'bottom') style.vertical = alignment.vertical;
      else if (alignment.vertical === 'center') style.vertical = 'middle';
      if (alignment.wrapText) style.wrap = true;
      if (alignment.indent) style.indent = alignment.indent;
    }
    result.push(style);
  }
  return result;
}

function readSharedRich(sharedXml: string, theme: string[]): (RichTextRun[] | undefined)[] {
  if (!sharedXml) return [];
  const sst = /<(?:[\w.-]+:)?sst\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?sst>/.exec(sharedXml)?.[1];
  if (!sst) return [];
  return blocks(sst, 'si').map(item => parseStringRuns(item.inner, theme));
}

function runStyle(rPr: string | undefined, theme: string[]): Omit<RichTextRun, 'text'> {
  if (!rPr) return {};
  const style: Omit<RichTextRun, 'text'> = {};
  if (onOff(rPr, 'b')) style.bold = true;
  if (onOff(rPr, 'i')) style.italic = true;
  const underlineTag = firstTag(rPr, 'u');
  if (underlineTag && attr(underlineTag, 'val') !== 'none') style.underline = true;
  if (onOff(rPr, 'strike')) style.strike = true;
  const color = parseColor(firstTag(rPr, 'color'), theme);
  if (color) style.color = color;
  return style;
}

/** Parse `<si>`/`<is>` payload into formatted runs; undefined when unformatted. */
function parseStringRuns(inner: string, theme: string[]): RichTextRun[] | undefined {
  const runs = blocks(inner, 'r');
  const result: RichTextRun[] = [];
  if (runs.length > 0) {
    for (const run of runs) {
      const rPr = /<(?:[\w.-]+:)?rPr\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?rPr>/.exec(run.inner)?.[1];
      const t = /<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/.exec(run.inner)?.[1];
      if (t == null) continue;
      const text = decodeXmlEntities(t);
      if (!text) continue;
      result.push({ text, ...runStyle(rPr, theme) });
    }
  } else {
    const t = /<(?:[\w.-]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?t>/.exec(inner)?.[1];
    if (t == null) return undefined;
    result.push({ text: decodeXmlEntities(t) });
  }
  if (result.length === 0) return undefined;
  const formatted = result.some(run => run.bold || run.italic || run.underline || run.strike || run.color);
  return formatted ? result : undefined;
}

// ── Package paths / relationships ──────────────────────────────────────────
function dirname(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? '' : path.slice(0, cut);
}

function basename(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut < 0 ? path : path.slice(cut + 1);
}

function normalizePart(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

function resolvePart(baseDir: string, target: string): string {
  const raw = target.replace(/\\/g, '/');
  if (raw.startsWith('/')) return normalizePart(raw);
  const parts = `${baseDir ? `${baseDir}/` : ''}${raw}`.split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

function readRels(files: PackageFiles, partPath: string): Map<string, Relationship> {
  const map = new Map<string, Relationship>();
  const relsPath = `${dirname(partPath) ? `${dirname(partPath)}/` : ''}_rels/${basename(partPath)}.rels`;
  const xml = decodeText(bytesOf(files, relsPath));
  if (!xml) return map;
  for (const block of blocks(xml, 'Relationship')) {
    const id = attr(block.attrs, 'Id');
    const target = attr(block.attrs, 'Target');
    if (!id || !target) continue;
    map.set(id, { target, mode: attr(block.attrs, 'TargetMode') });
  }
  return map;
}

function bytesOf(files: PackageFiles, path: string): Uint8Array | undefined {
  const direct = files[path]?.content;
  if (direct) return direct;
  const decoded = (() => { try { return decodeURIComponent(path); } catch { return path; } })();
  if (decoded !== path && files[decoded]?.content) return files[decoded]?.content;
  return undefined;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jpe: 'image/jpeg',
  gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml',
  tif: 'image/tiff', tiff: 'image/tiff', emf: 'image/x-emf', wmf: 'image/x-wmf',
  ico: 'image/x-icon',
};

/** Image types a browser can render directly from a blob URL. */
export const WEB_RENDERABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/bmp', 'image/webp', 'image/svg+xml', 'image/x-icon',
]);

function mimeFor(path: string): string | undefined {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  if (dot < 0) return undefined;
  return MIME_BY_EXTENSION[name.slice(dot + 1).toLowerCase()];
}

function intChild(xml: string, tag: string): number | undefined {
  const value = new RegExp(`<(?:[\\w.-]+:)?${tag}\\b[^>]*>\\s*(-?\\d+(?:\\.\\d+)?)\\s*<\\/(?:[\\w.-]+:)?${tag}>`).exec(xml)?.[1];
  if (value == null) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

const MAX_SHEET_IMAGES = 500;

function readDrawingImages(files: PackageFiles, sheetPath: string, drawingId: string): SheetImage[] {
  const sheetRels = readRels(files, sheetPath);
  const rel = sheetRels.get(drawingId);
  if (!rel) return [];
  const drawingPath = resolvePart(dirname(sheetPath), rel.target);
  const drawingXml = decodeText(bytesOf(files, drawingPath));
  if (!drawingXml) return [];
  const drawingRels = readRels(files, drawingPath);
  const images: SheetImage[] = [];
  for (const anchorTag of ['twoCellAnchor', 'oneCellAnchor'] as const) {
    for (const anchor of blocks(drawingXml, anchorTag)) {
      if (images.length >= MAX_SHEET_IMAGES) return images;
      const inner = anchor.inner;
      const from = /<(?:[\w.-]+:)?from\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?from>/.exec(inner)?.[1];
      if (!from) continue;
      const column = intChild(from, 'col');
      const row = intChild(from, 'row');
      if (column == null || row == null || column < 0 || row < 0) continue;
      const blip = firstTag(inner, 'blip');
      if (!blip) continue;
      const embed = attr(blip, 'r:embed') ?? attr(blip, 'embed') ?? /embed="([^"]+)"/.exec(blip)?.[1];
      if (!embed) continue;
      const imageRel = drawingRels.get(embed);
      if (!imageRel) continue;
      const mediaPath = resolvePart(dirname(drawingPath), imageRel.target);
      const data = bytesOf(files, mediaPath);
      if (!data || data.byteLength === 0) continue;
      const mime = mimeFor(mediaPath);
      if (!mime) continue;
      let rowSpan = 1;
      let columnSpan = 1;
      let width: number | undefined;
      let height: number | undefined;
      if (anchorTag === 'twoCellAnchor') {
        const to = /<(?:[\w.-]+:)?to\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?to>/.exec(inner)?.[1];
        if (to) {
          const endRow = intChild(to, 'row');
          const endColumn = intChild(to, 'col');
          if (endRow != null) rowSpan = Math.max(1, Math.round(endRow) - Math.round(row));
          if (endColumn != null) columnSpan = Math.max(1, Math.round(endColumn) - Math.round(column));
        }
      } else {
        const ext = firstTag(inner, 'ext');
        if (ext) {
          const cx = Number(attr(ext, 'cx'));
          const cy = Number(attr(ext, 'cy'));
          if (Number.isFinite(cx) && cx > 0) width = Math.round(cx / 9525);
          if (Number.isFinite(cy) && cy > 0) height = Math.round(cy / 9525);
        }
      }
      const cNvPr = firstTag(inner, 'cNvPr');
      const alt = (cNvPr ? attr(cNvPr, 'descr') : undefined) || (cNvPr ? attr(cNvPr, 'name') : undefined) || basename(mediaPath);
      images.push({
        row: Math.round(row), column: Math.round(column), rowSpan, columnSpan, width, height, alt, mime,
        data,
      });
    }
  }
  return images;
}

interface SheetTarget { name: string; path: string }

function readSheetTargets(files: PackageFiles): SheetTarget[] {
  const workbookXml = decodeText(bytesOf(files, 'xl/workbook.xml'));
  if (!workbookXml) return [];
  const rels = readRels(files, 'xl/workbook.xml');
  const targets: SheetTarget[] = [];
  for (const sheet of blocks(workbookXml, 'sheet')) {
    const name = attr(sheet.attrs, 'name');
    const rid = attr(sheet.attrs, 'r:id') ?? attr(sheet.attrs, 'id');
    if (!name || !rid) continue;
    const rel = rels.get(rid);
    if (!rel) continue;
    targets.push({ name, path: resolvePart('xl', rel.target) });
  }
  return targets;
}

/**
 * Read rich cell formatting, hyperlink-independent rich text and anchored
 * pictures for every worksheet. Never throws: unsupported/malformed parts
 * simply produce no extras for that sheet.
 */
export function readWorkbookExtras(workbook: WorkBook): Map<string, SheetExtras> {
  const result = new Map<string, SheetExtras>();
  let files: PackageFiles | undefined;
  try {
    files = (workbook as unknown as { files?: PackageFiles }).files;
    if (!files) return result;
    const stylesXml = decodeText(bytesOf(files, 'xl/styles.xml'));
    const themeXml = decodeText(bytesOf(files, 'xl/theme/theme1.xml'));
    const theme = readTheme(themeXml);
    const xfStyles: CellStyle[] = stylesXml ? readXfs(stylesXml, theme) : [];
    const hasAnyStyle = xfStyles.some(style => Object.keys(style).length > 0);
    const sharedRich = readSharedRich(decodeText(bytesOf(files, 'xl/sharedStrings.xml')), theme);
    const hasSharedRich = sharedRich.some(Boolean);
    const targets = readSheetTargets(files);
    for (const target of targets) {
      const extras: SheetExtras = { styles: new Map(), rich: new Map(), images: [] };
      result.set(target.name, extras);
      const sheetXml = decodeText(bytesOf(files, target.path));
      if (!sheetXml) continue;
      // Drawings
      try {
        const drawingTags = [...sheetXml.matchAll(/<(?:[\w.-]+:)?drawing\b[^>]*>/g)];
        for (const match of drawingTags) {
          const rid = attr(match[0], 'r:id') ?? attr(match[0], 'id');
          if (!rid) continue;
          extras.images.push(...readDrawingImages(files, target.path, rid));
        }
      } catch {
        // ignore broken drawings
      }
      const hasInlineRich = /<(?:[\w.-]+:)?is\b[^>]*>[\s\S]*?<(?:[\w.-]+:)?r\b/.test(sheetXml);
      if (!hasAnyStyle && !hasSharedRich && !hasInlineRich) continue;
      let match: RegExpExecArray | null;
      const cellRe = /<(?:[\w.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[\w.-]+:)?c>)/g;
      while ((match = cellRe.exec(sheetXml)) !== null) {
        const attrs = match[1] ?? '';
        const inner = match[2] ?? '';
        const ref = attr(attrs, 'r');
        if (!ref) continue;
        const addr = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(ref);
        if (!addr) continue;
        let column = 0;
        for (let index = 0; index < addr[1].length; index++) column = column * 26 + (addr[1].charCodeAt(index) & 0x1f);
        column -= 1;
        const row = parseInt(addr[2], 10) - 1;
        if (row < 0 || column < 0) continue;
        const key = cellKey(row, column);
        if (hasAnyStyle) {
          const styleIndex = Number(attr(attrs, 's') ?? 0);
          const style = Number.isInteger(styleIndex) ? xfStyles[styleIndex] : undefined;
          if (style && Object.keys(style).length > 0) extras.styles.set(key, style);
        }
        if (hasSharedRich || hasInlineRich) {
          const type = attr(attrs, 't');
          if (type === 's' && hasSharedRich) {
            const v = /<(?:[\w.-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?v>/.exec(inner)?.[1];
            const index = v == null ? NaN : parseInt(v.trim(), 10);
            const runs = Number.isInteger(index) ? sharedRich[index] : undefined;
            if (runs) extras.rich.set(key, runs);
          } else if (type === 'inlineStr' && hasInlineRich) {
            const is = /<(?:[\w.-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?is>/.exec(inner)?.[1];
            const runs = is == null ? undefined : parseStringRuns(is, theme);
            if (runs) extras.rich.set(key, runs);
          }
        }
      }
    }
  } catch {
    // Best effort only: the base cell values already parsed by xlsx are intact.
  }
  return result;
}

const EMPTY_EXTRAS: SheetExtras = { styles: new Map(), rich: new Map(), images: [] };

export function extrasFor(extras: Map<string, SheetExtras> | undefined, sheetName: string): SheetExtras {
  return extras?.get(sheetName) ?? EMPTY_EXTRAS;
}
