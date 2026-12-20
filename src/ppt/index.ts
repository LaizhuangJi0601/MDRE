/**
 * Office 只读预览辅助模块（v0.3.4）。
 *
 * PowerPoint（.ppt/.pptx）与 Word（.doc/.docx/.docm）都由 Rust 转成 PDF 后交给既有
 * PDF 查看器显示；Word 的转换优先级为 Microsoft Word COM → WPS 文字 → LibreOffice。
 * 转换只读、不修改源文件。
 *
 * 缓存生命周期（v0.3.4 第 9 项）：
 * 1. Rust 把转换出的 PDF 放在 `<AI 数据根>/temp/office-preview/session-<pid>-<nonce>/` 下，
 *    本次运行期间一直保留。切换文件、关闭标签、隐藏/显示预览都**不会**删除缓存。
 * 2. 再次打开同一文件时 `ppt_to_pdf` / `word_to_pdf` 会先核对源文件内容指纹：内容未变直接
 *    返回同一个 PDF 路径（不重新转换）；外部修改/替换/重新保存后只重新渲染该文件并返回新路径。
 * 3. 应用正常退出时调用 `cleanupOfficePreviews()` 删除本次 session 目录；异常退出的残留由
 *    下次启动时的 `cleanup_stale_previews` 清理。缓存绝不写入源文件目录或工程目录。
 *
 * 前置条件（由 src-tauri/src/main.rs 统一注册）：`ppt_to_pdf`、`word_to_pdf`、
 * `office_cleanup_session`，以及复用的 `pdf_file_length`、`read_file_range`。
 */
import { invoke } from '@tauri-apps/api/core';
import { PdfViewer } from '../pdf';
import type { PdfAssetUrls, PdfViewerCallbacks, PdfOpenOptions } from '../pdf';

/** 允许预览的 PowerPoint 扩展名。 */
export const POWERPOINT_EXTENSIONS = ['.ppt', '.pptx'] as const;

/** 允许以原版式 PDF 预览的 Word 扩展名。 */
export const WORD_EXTENSIONS = ['.doc', '.docx', '.docm'] as const;

/** 与 Rust 侧 `pdf_file::read_file_range` 的单次读取上限一致。 */
const MAX_RANGE_BYTES = 4 * 1024 * 1024;

/** 路径是否为 PowerPoint 演示文稿（大小写不敏感，只看扩展名）。 */
export function isPowerPointPath(path: string): boolean {
  const lower = path.trim().toLowerCase();
  return POWERPOINT_EXTENSIONS.some(extension => lower.endsWith(extension));
}

/** 路径是否为可转 PDF 预览的 Word 文档（大小写不敏感，只看扩展名）。 */
export function isWordPreviewPath(path: string): boolean {
  const lower = path.trim().toLowerCase();
  return WORD_EXTENSIONS.some(extension => lower.endsWith(extension));
}

/**
 * 把 PowerPoint 演示文稿转换为会话级缓存的 PDF，返回 PDF 绝对路径。
 *
 * 同一文件内容未变时直接复用缓存；内容变化时只重新渲染该文件。
 * 失败时抛出包含 Microsoft PowerPoint / WPS 演示 / LibreOffice 各自原因的可读错误。
 */
export async function convertPptToPdf(path: string): Promise<string> {
  if (!isPowerPointPath(path)) throw new Error('只能预览 .ppt 或 .pptx 文件');
  const pdfPath = await invoke<string>('ppt_to_pdf', { path });
  if (!pdfPath.trim()) throw new Error('PowerPoint 转换没有返回 PDF 路径');
  return pdfPath;
}

/**
 * 把 Word 文档转换为会话级缓存的 PDF（保留原版式），返回 PDF 绝对路径。
 *
 * 转换失败时抛出包含 Microsoft Word / WPS 文字 / LibreOffice 原因的清晰错误；
 * 调用方可据此提供明确标注“不保留原版式”的 mammoth 简化文本预览。
 */
export async function convertWordToPdf(path: string): Promise<string> {
  if (!isWordPreviewPath(path)) throw new Error('只能预览 .doc、.docx 或 .docm 文件');
  const pdfPath = await invoke<string>('word_to_pdf', { path });
  if (!pdfPath.trim()) throw new Error('Word 转换没有返回 PDF 路径');
  return pdfPath;
}

/**
 * 应用真正退出时清理本次运行的 Office 预览缓存，返回删除的 session 数量。
 * 切换/关闭文档时**不要**调用本函数。
 */
export async function cleanupOfficePreviews(): Promise<number> {
  return invoke<number>('office_cleanup_session');
}

/** `openPptPreview` 返回的会话：关闭时只释放查看器，不删除磁盘缓存。 */
export type PptPreviewSession = {
  readonly pdfPath: string;
  readonly viewer: PdfViewer;
  /** 幂等：销毁查看器（释放 pdf.js 文档与画布）；磁盘缓存保留到应用退出。 */
  close(): Promise<void>;
};

export type OpenPptPreviewOptions = {
  callbacks?: PdfViewerCallbacks;
  /** 初始页码（1 起）；默认第一页。 */
  page?: number;
  /** 初始缩放；默认沿用查看器上次的缩放。 */
  zoom?: number;
};

async function readPdfRange(path: string, start: number, end: number): Promise<Uint8Array> {
  const length = Math.max(0, Math.min(MAX_RANGE_BYTES, Math.floor(end - start)));
  if (!length) return new Uint8Array();
  const buffer = await invoke<ArrayBuffer>('read_file_range', { path, start: Math.floor(start), length });
  return new Uint8Array(buffer);
}

/**
 * 用现有 PDF 查看器打开已经转换好的 PDF，返回可关闭的会话。
 *
 * 宿主需要提供 PDF 资源地址（worker/cMap/standardFonts）并自行引入 `../pdf/viewer.css`。
 * 打开失败时只销毁查看器并抛出错误；PDF 缓存仍由后端保留，重试可直接复用。
 */
export async function openConvertedPreview(
  host: HTMLElement,
  pdfPath: string,
  assets: PdfAssetUrls,
  options: OpenPptPreviewOptions = {},
): Promise<PptPreviewSession> {
  const viewer = new PdfViewer(host, assets, options.callbacks);
  try {
    const length = await invoke<number>('pdf_file_length', { path: pdfPath });
    const openOptions: PdfOpenOptions = {};
    if (options.page !== undefined) openOptions.page = options.page;
    if (options.zoom !== undefined) openOptions.zoom = options.zoom;
    await viewer.open({ length, readRange: (start, end) => readPdfRange(pdfPath, start, end) }, openOptions);
  } catch (error) {
    viewer.destroy();
    throw error;
  }
  let closed = false;
  return {
    pdfPath,
    viewer,
    async close() {
      if (closed) return;
      closed = true;
      viewer.destroy();
    },
  };
}

/**
 * 转换 + 用现有 PDF 查看器显示，返回可关闭的会话。
 * 关闭会话只销毁查看器，不删除后端会话缓存；重新打开同一文件时立即命中缓存。
 */
export async function openPptPreview(
  host: HTMLElement,
  path: string,
  assets: PdfAssetUrls,
  options: OpenPptPreviewOptions = {},
): Promise<PptPreviewSession> {
  const pdfPath = await convertPptToPdf(path);
  return openConvertedPreview(host, pdfPath, assets, options);
}
