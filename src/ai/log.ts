import { invoke, isTauri } from '@tauri-apps/api/core';
// 应用内使用日志：写入 MarkFlowAI/logs/app.log；只记录操作和错误，不记录凭据或完整回答。
export function appLog(level: 'info' | 'warn' | 'error', event: string, detail?: string) {
  if (!isTauri()) return;
  const message = detail ? `${event} | ${detail}` : event;
  void invoke('write_app_log', { level, message }).catch(() => {});
}
