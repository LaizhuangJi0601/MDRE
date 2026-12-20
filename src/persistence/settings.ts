import { invoke, isTauri } from '@tauri-apps/api/core';
export const RECENT_LIMIT = 5;
export type LastSession = { folder: string | null; files: string[]; active_file: string | null; sidebar_visible: boolean; sidebar_tab: 'files' | 'outline' };

// S-34/S-42/S-43/S-45/S-47：配置扩展为「主题 + 启动模式 + 分栏比例 + 字体 + 最近打开 + 备份份数 + 快捷键」。
// 键名与 Rust `Settings` 的 serde 字段保持一致（蛇形），避免跨端读写错位。
export type ViewState = { name: string; paper: boolean; source: boolean; sidebar: boolean; toolbar: boolean };
export type Settings = {
  language: 'zh-CN' | 'en';
  reading_align: 'left' | 'center' | 'right' | 'justify';
  motion: 'system' | 'on' | 'off';
  pandoc_path: string;
  word_reference: string;
  render_width: number;
  reading_positions: Record<string, { source: number; offset: number; sourceTop: number; sourceLeft: number }>;
  font_unit: 'px' | 'em';
  sidebar_visible: boolean;
  toolbar_visible: boolean;
  last_view: ViewState | null;
  theme: 'system' | 'light' | 'dark';
  code_theme: 'light' | 'dark';
  default_mode: 'edit' | 'read';
  show_source: boolean;
  split: number;
  split_tex: number;
  split_html: number;
  paper_enabled: boolean;
  paper_zoom: number;
  paper_layout: 'continuous' | 'paged';
  paper_align: 'left' | 'center' | 'right' | 'justify';
  image_layout: 'fit' | 'natural';
  sidebar_width: number;
  file_list_ratio: number;
  outline_collapsed: boolean;
  font_body: string;
  font_mono: string;
  font_size: number;
  line_height: number;
  // v0.3.0：界面（除正文外）缩放 80–200，步进 10；检查更新的时间戳（毫秒）。
  ui_scale: number;
  last_update_check: number;
  // v0.3.1：TeX 编译输出目录、引擎与 shell-escape 开关。
  tex_output_dir: string;
  tex_engine: 'auto' | 'xelatex' | 'lualatex' | 'pdflatex';
  tex_shell_escape: boolean;
  // v0.3.1：按文件路径记忆辅助查看器的位置/缩放。
  aux_views: Record<string, { kind?: string; scroll?: number; page?: number; zoom?: number; rotation?: number; fit?: string; sheet?: number; split?: number; time?: number }>;
  recent: string[];
  recent_folders: string[];
  last_session: LastSession | null;
  backup_count: number;
  shortcuts: Record<string, string>;
  // v0.3.2：AI 助手。dsh 由本机安装提供，应用只负责入口、面板、上下文与快照回滚。
  ai_enabled: boolean;
  ai_dsh_path: string;
  ai_dsh_home: string;
  ai_permission_mode: 'read-only' | 'workspace-write' | 'danger-full-access';
  ai_approval: 'ask' | 'auto';
  ai_model: string;
  ai_reasoning: string;
  ai_panel_visible: boolean;
  ai_panel_width: number;
  ai_auto_compile: boolean;
  ai_keep_tex_panels: boolean;
  ai_mcp_enabled: boolean;
  ai_confirm_danger: 'workspace' | 'always' | 'never';
  ai_template_dir: string;
  ai_last_template: string;
};
export const defaults: Settings = {
  language: 'zh-CN', reading_align: 'justify', motion: 'system', pandoc_path: '', word_reference: '', render_width: 80, reading_positions: {},
  font_unit: 'px', sidebar_visible: true, toolbar_visible: true, last_view: null,
  theme: 'system', code_theme: 'light', default_mode: 'edit', show_source: true, split: 50, split_tex: 50, split_html: 50,
  paper_enabled: false, paper_zoom: 1, paper_layout: 'continuous', paper_align: 'justify', image_layout: 'fit', sidebar_width: 216, file_list_ratio: 60, outline_collapsed: false,
  font_body: '', font_mono: '', font_size: 15, line_height: 1.85,
  ui_scale: 100, last_update_check: 0,
  tex_output_dir: '', tex_engine: 'auto', tex_shell_escape: false, aux_views: {},
  recent: [], recent_folders: [], last_session: null, backup_count: 0, shortcuts: {},
  ai_enabled: false, ai_dsh_path: '', ai_dsh_home: '', ai_permission_mode: 'workspace-write', ai_approval: 'ask',
  ai_model: '', ai_reasoning: '', ai_panel_visible: false, ai_panel_width: 480, ai_auto_compile: true, ai_keep_tex_panels: true, ai_mcp_enabled: true, ai_confirm_danger: 'workspace',
  ai_template_dir: '', ai_last_template: '',
};
// S-47：可自定义的命令与默认组合键；配置文件里只覆盖需要改的项。
export const shortcutCommands: { id: string; label: string; fallback: string }[] = [
  { id: 'save', label: '保存', fallback: 'Ctrl+S' },
  { id: 'save-as', label: '另存为', fallback: 'Ctrl+Shift+S' },
  { id: 'open', label: '打开文件', fallback: 'Ctrl+O' },
  { id: 'new', label: '新建文档', fallback: 'Ctrl+N' },
  { id: 'close-tab', label: '关闭当前标签', fallback: 'Ctrl+W' },
  { id: 'find-open', label: '查找', fallback: 'Ctrl+F' },
  { id: 'replace-open', label: '替换', fallback: 'Ctrl+H' },
  { id: 'mode-toggle', label: '切换编辑 / 阅读模式', fallback: 'Ctrl+Shift+V' },
  { id: 'outline-toggle', label: '侧栏', fallback: 'Ctrl+Shift+O' },
  { id: 'goto-line', label: '跳转到行', fallback: 'Ctrl+G' },
  { id: 'refresh', label: '刷新渲染', fallback: 'Ctrl+Shift+R' },
  { id: 'focus-mode', label: '专注', fallback: 'F11' },
  { id: 'underline', label: '下划线', fallback: 'Ctrl+U' },
  { id: 'paper-toggle', label: 'A4 纸张', fallback: '' },
  { id: 'export-html', label: '导出 HTML', fallback: '' },
  { id: 'tex-compile', label: 'TeX 开始编译', fallback: 'Ctrl+Enter' },
  { id: 'tex-find', label: 'TeX 源码查找', fallback: 'Ctrl+Alt+F' },
  { id: 'tex-symbols', label: 'TeX 符号面板', fallback: 'Ctrl+Alt+S' },
  { id: 'tex-word-count', label: 'TeX 字数统计', fallback: 'Ctrl+Alt+W' },
  { id: 'html-refresh', label: 'HTML 刷新预览', fallback: 'Ctrl+Alt+R' },
  { id: 'ai-toggle', label: 'AI 助手', fallback: 'Ctrl+Shift+A' },
];
const validators: Record<keyof Settings, (value: unknown) => boolean> = {
  language: value => ['zh-CN','en'].includes(value as string),
  reading_align: value => ['left','center','right','justify'].includes(value as string),
  motion: value => ['system','on','off'].includes(value as string),
  pandoc_path: value => typeof value === 'string' && value.length < 4096,
  word_reference: value => typeof value === 'string' && value.length < 4096,
  render_width: value => Number.isInteger(value) && Number(value) >= 60 && Number(value) <= 100,
  reading_positions: value => !!value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => { const p = item as Record<string, number>; return !!p && ['source', 'offset', 'sourceTop', 'sourceLeft'].every(key => Number.isFinite(p[key])) && p.source >= 0; }),
  font_unit: value => value === 'px' || value === 'em',
  sidebar_visible: value => typeof value === 'boolean',
  toolbar_visible: value => typeof value === 'boolean',
  last_view: value => value === null || !!value && typeof value === 'object' && typeof (value as ViewState).name === 'string' && ['paper','source','sidebar','toolbar'].every(key => typeof (value as Record<string, unknown>)[key] === 'boolean'),
  theme: value => ['system', 'light', 'dark'].includes(value as string),
  code_theme: value => ['light', 'dark'].includes(value as string),
  default_mode: value => ['edit', 'read'].includes(value as string),
  show_source: value => typeof value === 'boolean',
  paper_enabled: value => typeof value === 'boolean',
  paper_zoom: value => typeof value === 'number' && Number.isFinite(value) && Number(value) >= 0.25 && Number(value) <= 2.5,
  paper_layout: value => ['continuous', 'paged'].includes(value as string),
  paper_align: value => ['left', 'center', 'right', 'justify'].includes(value as string),
  image_layout: value => ['fit', 'natural'].includes(value as string),
  sidebar_width: value => typeof value === 'number' && value >= 180 && value <= 420,
  file_list_ratio: value => typeof value === 'number' && value >= 20 && value <= 80,
  outline_collapsed: value => typeof value === 'boolean',
  split: value => typeof value === 'number' && value >= 20 && value <= 80,
  split_tex: value => typeof value === 'number' && value >= 20 && value <= 80,
  split_html: value => typeof value === 'number' && value >= 20 && value <= 80,
  font_body: value => typeof value === 'string' && value.length <= 200,
  font_mono: value => typeof value === 'string' && value.length <= 200,
  font_size: value => typeof value === 'number' && Number.isFinite(value) && value >= 0.5 && value <= 32,
  line_height: value => typeof value === 'number' && value >= 1 && value <= 3,
  ui_scale: value => Number.isInteger(value) && Number(value) >= 80 && Number(value) <= 200 && Number(value) % 10 === 0,
  last_update_check: value => typeof value === 'number' && Number.isFinite(value) && Number(value) >= 0,
  tex_output_dir: value => typeof value === 'string' && value.length < 4096,
  tex_engine: value => ['auto', 'xelatex', 'lualatex', 'pdflatex'].includes(value as string),
  tex_shell_escape: value => typeof value === 'boolean',
  aux_views: value => !!value && typeof value === 'object' && !Array.isArray(value),
  recent: value => Array.isArray(value) && value.every(item => typeof item === 'string'),
  recent_folders: value => Array.isArray(value) && value.every(item => typeof item === 'string'),
  last_session: value => {
    if (value === null) return true;
    if (!value || typeof value !== 'object') return false;
    const state = value as LastSession;
    return (state.folder === null || typeof state.folder === 'string') && Array.isArray(state.files) && state.files.every(path => typeof path === 'string')
      && (state.active_file === null || typeof state.active_file === 'string') && typeof state.sidebar_visible === 'boolean' && ['files', 'outline'].includes(state.sidebar_tab);
  },
  backup_count: value => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 20,
  ai_enabled: value => typeof value === 'boolean',
  ai_dsh_path: value => typeof value === 'string' && value.length < 4096,
  ai_dsh_home: value => typeof value === 'string' && value.length < 4096,
  ai_permission_mode: value => ['read-only', 'workspace-write', 'danger-full-access'].includes(value as string),
  ai_approval: value => ['ask', 'auto'].includes(value as string),
  ai_model: value => typeof value === 'string' && value.length <= 512,
  ai_reasoning: value => typeof value === 'string' && value.length <= 64,
  ai_panel_visible: value => typeof value === 'boolean',
  ai_panel_width: value => typeof value === 'number' && Number.isFinite(value) && value >= 360 && value <= 640,
  ai_auto_compile: value => typeof value === 'boolean',
  ai_keep_tex_panels: value => typeof value === 'boolean',
  ai_mcp_enabled: value => typeof value === 'boolean',
  ai_confirm_danger: value => ['workspace', 'always', 'never'].includes(value as string),
  ai_template_dir: value => typeof value === 'string' && value.length < 4096,
  ai_last_template: value => typeof value === 'string' && value.length <= 256,
  shortcuts: value => !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value as Record<string, unknown>).every(([id, key]) => { const base = id.includes(':') ? id.slice(id.indexOf(':') + 1) : id; return /^(markdown|tex|html|code):[A-Za-z0-9-]+$/.test(id) || !id.includes(':') ? shortcutCommands.some(command => command.id === base) && typeof key === 'string' && key.length <= 40 : false; }),
};
// 只接受已知字段与合法取值；其余一律回落默认值，避免坏配置把界面卡死。
export function sanitize(raw: Partial<Record<keyof Settings, unknown>>): Settings {
  const next: Settings = { ...defaults, recent: [...defaults.recent], recent_folders: [], shortcuts: { ...defaults.shortcuts } };
  for (const key of Object.keys(defaults) as (keyof Settings)[]) {
    const value = raw?.[key];
    if (value === undefined || !validators[key](value)) continue;
    if (key === 'recent' || key === 'recent_folders') next[key] = (value as string[]).slice(0, RECENT_LIMIT);
    else if (key === 'last_session') next.last_session = value === null ? null : { ...(value as LastSession), files: [...(value as LastSession).files] };
    else if (key === 'shortcuts') next.shortcuts = { ...(value as Record<string, string>) };
    else Object.assign(next, { [key]: value });
  }
  const min = next.font_unit === 'px' ? 8 : 0.5, max = next.font_unit === 'px' ? 32 : 2;
  if (next.font_size < min || next.font_size > max) next.font_size = next.font_unit === 'px' ? 15 : 15 / 16;
  return next;
}
let current: Settings = { ...defaults, recent: [], shortcuts: {} };

export function settings(): Settings { return current; }
export function shortcutOf(id: string): string {
  const command = shortcutCommands.find(item => item.id === id);
  return current.shortcuts[id] ?? command?.fallback ?? '';
}
// S-47：把 `Ctrl+Shift+S` 一类写法解析为匹配函数；空串表示未绑定。
export function matchShortcut(binding: string, event: KeyboardEvent): boolean {
  if (!binding) return false;
  const parts = binding.split('+').map(part => part.trim().toLowerCase()).filter(Boolean);
  const key = parts.find(part => !['ctrl', 'control', 'shift', 'alt', 'meta', 'cmd'].includes(part));
  if (!key) return false;
  const wants = { ctrl: parts.includes('ctrl') || parts.includes('control'), shift: parts.includes('shift'), alt: parts.includes('alt'), meta: parts.includes('meta') || parts.includes('cmd') };
  if (event.ctrlKey !== wants.ctrl || event.shiftKey !== wants.shift || event.altKey !== wants.alt || event.metaKey !== wants.meta) return false;
  const name = event.key.length === 1 ? event.key.toLowerCase() : event.key.toLowerCase();
  const code = event.code.toLowerCase();
  if (key === 'f11') return event.key === 'F11';
  return name === key || code === `key${key}` || code === `digit${key}`;
}
// I-7：配置存 Tauri 应用数据目录；读取失败保留默认值并向上报告。
export async function loadSettings(): Promise<Settings> {
  if (!isTauri()) return current;
  const loaded = await invoke<Partial<Settings>>('read_settings');
  current = sanitize(loaded ?? {});
  return current;
}
// 立即反映当前选择，磁盘/宿主写入串行执行，避免相邻设置操作互相覆盖。
let settingsWrites: Promise<void> = Promise.resolve();
export function saveSettings(patch: Partial<Settings>): Promise<void> {
  const previous = current, next = sanitize({ ...current, ...patch });
  current = next;
  const operation = settingsWrites.then(async () => {
    if (isTauri()) await invoke('write_settings', { settings: next, patch });
  }).catch(reason => { if (current === next) current = previous; throw reason; });
  settingsWrites = operation.catch(() => {});
  return operation;
}
