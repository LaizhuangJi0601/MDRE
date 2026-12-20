// v0.3.4 第二轮反馈：底部状态栏使用的精简提示。内置的查看器生命周期错误提供中英双语，其余错误保留原文。
export type Notice = { text: string; full: string };
const KNOWN: Array<{ match: RegExp; zh: string; en: string }> = [
  { match: /^ImageViewer has been destroyed\.?$/i, zh: '图片查看器已关闭', en: 'Image viewer closed' },
  { match: /^Image open was cancelled\.?$/i, zh: '图片打开已取消', en: 'Image open cancelled' },
  { match: /^The image has no valid dimensions\.?$/i, zh: '图片尺寸无效', en: 'Image has no valid dimensions' },
  { match: /^The image could not be decoded\.?$/i, zh: '无法解码图片', en: 'Unable to decode image' },
];
export function conciseNotice(reason: unknown, language: string): Notice {
  const full = (reason instanceof Error ? reason.message : String(reason ?? '')).replace(/\s+/g, ' ').trim();
  if (!full) return { text: '', full: '' };
  const known = KNOWN.find(item => item.match.test(full));
  if (known) return { text: language === 'en' ? known.en : known.zh, full };
  const chars = [...full];
  return { text: chars.length > 100 ? `${chars.slice(0, 100).join('')}…` : full, full };
}
export function isImageViewerCancellation(reason: unknown): boolean {
  const full = (reason instanceof Error ? reason.message : String(reason ?? '')).trim();
  return /^ImageViewer has been destroyed\.?$/i.test(full) || /^Image open was cancelled\.?$/i.test(full);
}
