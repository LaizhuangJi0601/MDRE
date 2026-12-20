import {t} from '../i18n/ui';
import { convertFontSize } from './font-size';
import { setupHelp } from './help';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { settings, saveSettings, shortcutCommands, defaults, type Settings } from '../persistence/settings';
import { normalizeUiScale, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_STEP, toStylePixels, uiScale } from './ui-scale';
import { migrateSavedAiModel, modelChoicesFromDiagnostics } from '../ai/models';
import { appLog } from '../ai/log';

// 帮助资源由构建工具从此目录导入，随程序离线打包。
const documents = import.meta.glob('../../docs/help/**/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const references = import.meta.glob('../../docs/licenses/*.{md,txt}', { query: '?url', import: 'default', eager: true }) as Record<string, string>;
export type PreferencesDraft = { patch: Partial<Settings>; values: Record<string,string>; valid: boolean };
// S-45 / v0.2.7 需求 5.3：字体候选来自本机已安装字体，失败或非 Windows 时回落到内置列表。
const FALLBACK_FONTS = {
  body: ['Microsoft YaHei', 'Segoe UI', 'SimSun', 'KaiTi', 'Noto Sans SC', 'sans-serif'],
  mono: ['Consolas', 'Cascadia Mono', 'JetBrains Mono', 'Fira Code', 'Courier New', 'monospace'],
};
let systemFontsPromise: Promise<string[]> | undefined;
let systemFonts: string[] = [];
// 枚举结果由宿主缓存；这里再做一层进程内缓存，多个设置弹窗共用一次请求。
const loadSystemFonts = () => systemFontsPromise ??= (async () => {
  try {
    const value = await invoke<string[]>('list_system_fonts');
    systemFonts = Array.isArray(value) ? value.filter(font => typeof font === 'string' && font.trim()).map(font => font.trim()) : [];
  } catch { systemFonts = []; }
  return systemFonts;
})();
void loadSystemFonts();
// v0.2.7 需求 5.2：记住设置弹窗上次显示的位置与尺寸，关闭后再次打开回到原处。
// v0.3.0：界面缩放后弹窗的视觉尺寸是内联样式 × --ui-scale，记录和恢复都以视觉像素换算。
type DialogBounds = { left: number; top: number; width: number; height: number };
const BOUNDS_STORAGE_KEY = 'mdre.settings.dialog.bounds';
const desktopApp = (() => { try { return isTauri(); } catch { return false; } })();
let rememberedBounds: DialogBounds | null = null;
let boundsRequested = false;
const sanitizeBounds = (value: unknown): DialogBounds | null => {
  if (!value || typeof value !== 'object') return null;
  const source = value as Record<string, unknown>;
  const bounds = {} as DialogBounds;
  for (const key of ['left', 'top', 'width', 'height'] as const) {
    const number = Number(source[key]);
    if (!Number.isFinite(number)) return null;
    bounds[key] = number;
  }
  if (bounds.width < 200 || bounds.height < 160 || bounds.width > 8000 || bounds.height > 8000) return null;
  return bounds;
};
// 插件端把位置存进扩展 globalState，跨编辑器标签仍保持一致；桌面端用 localStorage。
const updateRememberedBounds = async () => {
  if (boundsRequested) return;
  boundsRequested = true;
  if (!desktopApp) {
    try {
      const value = await invoke<unknown>('read_ui_state', { key: BOUNDS_STORAGE_KEY });
      rememberedBounds = sanitizeBounds(value);
      if (rememberedBounds) return;
    } catch { /* 宿主没有该接口时继续使用 localStorage */ }
  }
  try { rememberedBounds = sanitizeBounds(JSON.parse(localStorage.getItem(BOUNDS_STORAGE_KEY) || 'null')); } catch { rememberedBounds = null; }
};
void updateRememberedBounds();
const rememberDialogBounds = (dialog: HTMLDialogElement) => {
  if (!dialog.open || dialog.dataset.maximized === 'true' || document.body.dataset.settingsWindow) return;
  const rect = dialog.getBoundingClientRect();
  const bounds = sanitizeBounds({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
  if (!bounds) return;
  rememberedBounds = bounds;
  try { localStorage.setItem(BOUNDS_STORAGE_KEY, JSON.stringify(bounds)); } catch { /* 存储不可用时只保留在内存 */ }
  if (!desktopApp) void invoke('write_ui_state', { key: BOUNDS_STORAGE_KEY, value: bounds }).catch(() => {});
};
const applyDialogBounds = (dialog: HTMLDialogElement) => {
  if (document.body.dataset.settingsWindow) return;
  const saved = rememberedBounds;
  if (!saved) return;
  const width = Math.max(320, Math.min(saved.width, innerWidth - 24));
  const height = Math.max(240, Math.min(saved.height, innerHeight - 24));
  dialog.dataset.moved = 'true';
  dialog.style.width = `${toStylePixels(width)}px`;
  dialog.style.height = `${toStylePixels(height)}px`;
  const rect = dialog.getBoundingClientRect();
  dialog.style.left = `${toStylePixels(Math.max(12, Math.min(saved.left, innerWidth - rect.width - 12)))}px`;
  dialog.style.top = `${toStylePixels(Math.max(12, Math.min(saved.top, innerHeight - rect.height - 12)))}px`;
};
type Options = { open: (dialog: HTMLDialogElement) => void; close: (dialog: HTMLDialogElement) => void; applied: () => void; fonts: (mono: boolean) => string[]; draftChanged?: (draft: PreferencesDraft) => Promise<void>; draftCleared?: () => void; openSettings?: () => void; checkUpdates?: () => void };
const UI_SCALE_OPTIONS = Array.from({ length: (UI_SCALE_MAX - UI_SCALE_MIN) / UI_SCALE_STEP + 1 }, (_, index) => UI_SCALE_MIN + index * UI_SCALE_STEP);
export function setupPreferences(options: Options) {
  const dialog = document.createElement('dialog'); dialog.id = 'settings-dialog'; dialog.dataset.cancel = 'settings-close';
  dialog.setAttribute('aria-label', '设置');
  dialog.innerHTML = `${document.body.dataset.settingsWindow ? '' : '<h3>设置</h3>'}<form id="settings-form">
    <fieldset><legend>外观与阅读</legend><div class="settings-grid">
      <label>语言<select name="language"><option value="zh-CN">简体中文</option><option value="en">English</option></select></label>
      <label>颜色主题<select name="theme"><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></label>
      <label>界面动画<select name="motion"><option value="system">跟随系统</option><option value="on">开启</option><option value="off">关闭</option></select></label>
      <label>默认启动模式<select name="default_mode"><option value="edit">编辑模式</option><option value="read">阅读模式</option></select></label>
      <label>代码块主题<select name="code_theme"><option value="light">浅色</option><option value="dark">深色</option></select></label>
      <label>界面缩放<div class="ui-scale-control"><button type="button" id="ui-scale-minus" aria-label="减小界面缩放">−</button><select name="ui_scale" aria-label="界面缩放">${UI_SCALE_OPTIONS.map(value => `<option value="${value}">${value}%</option>`).join('')}</select><button type="button" id="ui-scale-plus" aria-label="增大界面缩放">+</button></div></label>
      <label>正文字体<select name="font_body"></select></label><label>等宽字体<select name="font_mono"></select></label>
      <label>字号单位<select name="font_unit"><option value="px">px</option><option value="em">em</option></select></label>
      <label>正文字号<input name="font_size" type="number" min="8" max="32" step="any" required></label>
      <label>编辑功能区显示状态<select name="toolbar_visible"><option value="true">显示</option><option value="false">隐藏</option></select></label>
      <label>行距<input name="line_height" type="number" min="1" max="3" step="0.05" required></label>
    </div><p class="dialog-hint">界面缩放只改变菜单、侧栏、状态栏与对话框等界面元素，不影响正文与源码字号。</p><div class="settings-preview"><strong>阅读效果预览</strong><p>在这里查看字体、字号与行距。Markdown 让写作更专注。</p></div></fieldset>
    <fieldset><legend>纸张与图片</legend><div class="settings-grid">
      <label>默认 A4 纸张<select name="paper_enabled"><option value="false">关闭（随窗口排版）</option><option value="true">开启</option></select></label>
      <label>A4 排版方式<select name="paper_layout"><option value="continuous">连续排版</option><option value="paged">分页排版</option></select></label>
      <label>A4 正文对齐<select name="paper_align"><option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option><option value="justify">两端对齐</option></select></label>
      <label>非 A4 正文对齐<select name="reading_align"><option value="justify">两端对齐</option><option value="left">左对齐</option><option value="center">居中对齐</option><option value="right">右对齐</option></select></label>
      <label>默认图片显示<select name="image_layout"><option value="fit">适应正文宽度</option><option value="natural">原始尺寸（超宽缩小）</option></select></label>
    </div></fieldset>
    <fieldset><legend>侧栏导航</legend><div class="settings-grid">
      <label>默认侧栏状态<select name="sidebar_visible"><option value="true">显示</option><option value="false">收起</option></select></label>
      <label>侧栏宽度（px）<input name="sidebar_width" type="number" min="180" max="420" step="1" required></label>
      <label>默认大纲状态<select name="outline_collapsed"><option value="false">展开</option><option value="true">折叠</option></select></label>
      <label data-desktop-setting>文件列表区域（%）<input name="file_list_ratio" type="number" min="20" max="80" step="1" required></label>
    </div><p class="dialog-hint">拖动侧栏右边缘可调整宽度；大纲标题旁的箭头用于折叠和展开。</p></fieldset>
    <fieldset><legend>编辑与文件</legend><div class="settings-grid">
      <label>默认显示源码栏<select name="show_source"><option value="false">关闭（仅显示富文本）</option><option value="true">开启（源码与富文本分栏）</option></select></label>
      <label>Markdown 源码栏宽度（%）<input name="split" type="number" min="20" max="80" step="1" required></label><label>TeX 源码栏宽度（%）<input name="split_tex" type="number" min="20" max="80" step="1" required></label><label>HTML 源码栏宽度（%）<input name="split_html" type="number" min="20" max="80" step="1" required></label>
      <label>保存前备份份数<input name="backup_count" type="number" min="0" max="20" step="1" required></label>
    </div>
    <div class="settings-tools"><button type="button" id="settings-directory">打开配置目录</button><button type="button" id="settings-association">注册 .md 文件关联</button></div><p id="settings-tool-status" role="status"></p></fieldset>
    <fieldset><legend>Word 转换</legend><div class="settings-grid">
      <label class="settings-wide settings-path-field"><strong>Pandoc 程序路径</strong><span class="settings-path-control"><input name="pandoc_path" type="text" placeholder="未检测到 Pandoc，请选择 pandoc.exe"><button type="button" id="pandoc-browse">选择</button></span></label>
      <label class="settings-wide settings-path-field"><strong>Word 参考样式（可选）</strong><span class="settings-path-control"><input name="word_reference" type="text" placeholder="完整的 .docx 文件路径"><button type="button" id="reference-browse">选择</button></span></label>
    </div><div class="settings-tools"><button type="button" id="pandoc-detect">检测 Pandoc</button></div><p id="pandoc-status" role="status"></p></fieldset>
    <fieldset><legend>TeX 编译</legend><div class="settings-grid">
      <label>编译引擎<select name="tex_engine"><option value="auto">自动（优先 xelatex）</option><option value="xelatex">XeLaTeX</option><option value="lualatex">LuaLaTeX</option><option value="pdflatex">pdfLaTeX</option></select></label>
      <label>TeX 问题/日志面板常驻<select name="ai_keep_tex_panels"><option value="true">开启</option><option value="false">关闭</option></select></label>
      <label class="settings-wide settings-path-field"><strong>编译产物输出目录</strong><span class="settings-path-control"><input name="tex_output_dir" type="text" placeholder="留空使用自动选择的目录"><button type="button" id="tex-output-browse">选择</button><button type="button" id="tex-output-clear">恢复默认</button></span></label>
      <label>允许 shell-escape<select name="tex_shell_escape"><option value="false">关闭</option><option value="true">开启</option></select></label>
    </div><div class="settings-tools"><button type="button" id="tex-detect">检查本机 TeX</button></div>
    <p class="dialog-hint" id="tex-output-effective"></p>
    <div id="tex-toolchain" class="tex-toolchain" role="status"></div>
    <div class="settings-tools" id="tex-download-links"><button type="button" data-tex-url="https://tug.org/texlive/">下载 TeX Live</button><button type="button" data-tex-url="https://miktex.org/download">下载 MiKTeX</button><button type="button" data-tex-url="https://yihui.org/tinytex/">下载 TinyTeX</button><button type="button" data-tex-url="https://tug.org/texlive/acquire-netinstall.html">网络安装说明</button></div>
    </fieldset>
    <fieldset><legend>期刊模板</legend>
    <div class="settings-tools"><button type="button" id="ai-template-import">导入模板 ZIP…</button><button type="button" id="ai-template-folder">打开模板文件夹</button><button type="button" id="ai-template-get">获取模板…</button></div>
    <p class="dialog-hint" id="ai-template-status"></p>
    <div id="ai-template-list" class="ai-template-list" role="list"></div>
    </fieldset>
    <fieldset><legend>AI 助手</legend><div class="settings-grid">
      <label>启用 AI<select name="ai_enabled"><option value="false">关闭</option><option value="true">开启</option></select></label>
      <label>默认权限<select name="ai_permission_mode"><option value="read-only">仅可查看</option><option value="workspace-write">工作区内修改（推荐）</option><option value="danger-full-access">完全权限</option></select></label>
      <label>审批策略<select name="ai_approval"><option value="ask">每次确认</option><option value="auto">自动允许（仅完全访问模式）</option></select></label>
      <label>默认模型<select name="ai_model"><option value="">跟随 dsh 默认</option></select></label>
      <label>默认推理等级<select name="ai_reasoning"><option value="">跟随 dsh 默认</option><option value="off">Off</option><option value="low">Low</option><option value="high">High</option><option value="max">Max</option></select></label>

      <label>默认显示 AI 面板<select name="ai_panel_visible"><option value="true">开启</option><option value="false">关闭</option></select></label>

      <label>AI 面板宽度（px）<input name="ai_panel_width" type="number" min="360" max="640" step="1"></label>
      <label>危险动作确认策略<select name="ai_confirm_danger"><option value="workspace">仅工作区修改时确认</option><option value="always">总是确认</option><option value="never">从不确认</option></select></label>
      <label class="settings-wide settings-path-field"><strong>dsh 程序路径</strong><span class="settings-path-control"><input name="ai_dsh_path" type="text" placeholder="留空自动检测 DSH Desktop；也可选择其 dsh.cmd"><button type="button" id="ai-dsh-browse">选择 dsh.cmd</button></span></label>
      <label class="settings-wide settings-path-field"><strong>DSH_HOME（配置、凭据和会话目录）</strong><span class="settings-path-control"><input name="ai_dsh_home" type="text" placeholder="留空使用环境变量或 ~/.dsh；也可以手动选择目录"><button type="button" id="ai-dsh-home-browse">选择文件夹</button><button type="button" id="ai-dsh-home-clear">清除</button></span></label>
    </div>
    <div class="settings-tools"><button type="button" id="ai-dsh-detect">重新检测</button><button type="button" id="ai-open-config">打开配置目录</button><button type="button" id="ai-copy-diagnostics">复制诊断信息</button><button type="button" id="ai-env-open">MarkFlow 环境检测</button></div>
    <div id="ai-diagnostics" class="ai-diagnostics" role="status">尚未检测。</div>
    <p class="dialog-hint">AI 助手调用本机已安装的 dsh CLI（不随包分发）。ACP 是 MarkFlow 与 dsh 之间的协议，不是单独安装的包；AI 需要 DSH Desktop 自带的 dsh，并使用桌面版而非 web 端。Agent 循环、工具与权限由 dsh 执行；MarkFlow AW 负责入口、上下文、快照与回滚。ACP 面板使用 MarkFlow 自己的 dsh 工作目录（首次自动复制本机凭据），只显示 MarkFlow 建立的会话；API Key 留在 dsh 配置中，本页只显示是否存在。AI 通过本机 MCP 按需查询应用面板、编译问题与日志并执行应用动作；查询在仅可查看下可用，修改动作受三档权限约束。dsh 路径留空时优先检测 DSH Desktop；也可以手动选择桌面版 dsh.cmd，或手动指定 DSH_HOME 目录。</p>
    </fieldset>
    <fieldset><legend>快捷键</legend><p class="dialog-hint">点入后按组合键；Esc 恢复该项默认值。不同文件类型可分别配置。</p><label class="shortcut-profile">快捷键方案<select id="settings-shortcut-profile"><option value="markdown">Markdown</option><option value="tex">TeX</option><option value="html">HTML</option><option value="code">代码</option></select></label><div id="settings-shortcuts" class="shortcut-list"></div></fieldset>
  </form><div id="settings-error" role="alert"></div><div class="dialog-actions"><button id="settings-help" type="button">帮助</button><button id="settings-update" type="button">检查版本更新</button><button id="settings-defaults" type="button">恢复本页默认</button><button id="settings-close" class="primary-button">关闭</button></div>`;
  document.body.append(dialog);
  if (!document.getElementById('sidebar-files')) { dialog.querySelectorAll<HTMLElement>('[data-desktop-setting], #settings-directory, #settings-association, #settings-tool-status').forEach(element => element.hidden = true); }
  const updateButton = dialog.querySelector<HTMLButtonElement>('#settings-update')!;
  if (!desktopApp || !options.checkUpdates) updateButton.hidden = true;
  const form = dialog.querySelector<HTMLFormElement>('form')!;
  const search = document.createElement('label'); search.className='settings-search'; search.innerHTML='搜索设置 <input type="search" placeholder="输入设置名称或说明" aria-label="搜索设置">';
  const layout=document.createElement('div'); layout.className='settings-layout'; const navigation=document.createElement('nav'); navigation.className='settings-navigation'; navigation.setAttribute('aria-label','设置分类');
  // 设置分类：个性化把外观/纸张/侧栏/编辑合并为一个分类，内部用小标题分组。
  const originalSections = [...form.querySelectorAll<HTMLElement>(':scope > fieldset')];
  if (originalSections.length >= 4) {
    const merged = document.createElement('fieldset');
    const legend = document.createElement('legend'); legend.textContent = '个性化'; merged.append(legend);
    for (const section of originalSections.slice(0, 4)) {
      const group = document.createElement('div'); group.className = 'settings-subsection';
      const heading = document.createElement('h4'); heading.className = 'settings-subheading';
      heading.textContent = section.querySelector('legend')?.textContent ?? '';
      group.append(heading);
      for (const child of [...section.children]) { if (child.tagName === 'LEGEND') continue; group.append(child); }
      merged.append(group);
    }
    originalSections[0].before(merged);
    originalSections.slice(0, 4).forEach(section => section.remove());
  }
  const sections=[...form.querySelectorAll<HTMLElement>(':scope > fieldset')]; let active=0;
  const filterSettings=()=>{const query=search.querySelector('input')!.value.trim().toLowerCase(); sections.forEach((section,index)=>{section.hidden=query ? !t(section.textContent!).toLowerCase().includes(query) : index!==active;}); navigation.querySelectorAll('button').forEach((b,i)=>b.setAttribute('aria-current',String(i===active))); const wordSection = sections.find(section => (section.querySelector('legend')?.textContent ?? '').includes('Word')); if(wordSection && !wordSection.hidden) void detectPandoc(); form.scrollTop=0;};
  sections.forEach((section,index)=>{const b=document.createElement('button'); b.type='button'; b.textContent=section.querySelector('legend')!.textContent; b.onclick=()=>{active=index;search.querySelector('input')!.value='';filterSettings();};navigation.append(b);});
  sections.forEach(section=>{const legend=section.querySelector('legend')!; section.setAttribute('aria-label',legend.textContent!);});
  for(const label of form.querySelectorAll('.settings-grid label')) { const text=label.firstChild!; const strong=document.createElement('strong'); strong.textContent=text.textContent; text.replaceWith(strong); }
  form.before(search,layout); layout.append(navigation,form); search.querySelector('input')!.oninput=filterSettings;
  const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement | HTMLSelectElement;
  // v0.2.7：字体下拉先放已知候选，本机字体读取完成后再补齐，保证弹窗立即打开。
  const fillFontSelect = (select: HTMLSelectElement, mono: boolean, value: string) => {
    const current = value || select.value || '';
    const families = [...new Set([...systemFonts, ...FALLBACK_FONTS[mono ? 'mono' : 'body'], ...options.fonts(mono)])];
    const choices = ['', ...(current ? [current] : []), ...families.filter(family => family !== current)];
    select.replaceChildren(...choices.map(family => new Option(family || '默认', family)));
    select.value = current;
  };
  const refreshFontSelects = () => {
    for (const [name, mono] of [['font_body', false], ['font_mono', true]] as const) {
      const select = field(name) as HTMLSelectElement;
      if (select) fillFontSelect(select, mono, select.value);
    }
  };
  const loadFontsIntoDialog = () => {
    void loadSystemFonts().then(() => { if (dialog.open) refreshFontSelects(); });
  };
  // 自动检测结果仅用于显示，保持自动模式；只有用户编辑或浏览才固定路径。
  let manualPandoc='', pandocGeneration=0, detected=false;
  const pandocInput=field('pandoc_path') as HTMLInputElement;
  pandocInput.addEventListener('input',()=>{manualPandoc=pandocInput.value.trim(); detected=false; pandocGeneration++; dialog.querySelector('#pandoc-status')!.textContent=manualPandoc?'手动指定路径':'清空后将自动检测';});
  async function detectPandoc(force=false) {
    if(detected && !force)return;
    detected=true; const generation=++pandocGeneration, status=dialog.querySelector('#pandoc-status')!;
    status.textContent='正在检测…';
    try {const tool=await invoke<{path:string;version:string}>('detect_pandoc',{tool:manualPandoc}); if(generation!==pandocGeneration)return; pandocInput.value=tool.path; status.textContent=`${manualPandoc?'手动指定':'自动检测'} · ${tool.version}`;}
    catch(reason){if(generation!==pandocGeneration)return; pandocInput.value=manualPandoc; status.textContent=manualPandoc?String(reason):'未检测到 Pandoc，请选择 pandoc.exe';}
  }
  let fontUnit: 'px' | 'em' = 'px';
  const sizeBounds = () => { const size = field('font_size') as HTMLInputElement; size.min = fontUnit === 'px' ? '8' : '0.5'; size.max = fontUnit === 'px' ? '32' : '2'; };
  field('font_unit').onchange = () => { const next = field('font_unit').value as 'px'|'em'; field('font_size').value = String(convertFontSize(Number(field('font_size').value), fontUnit, next)); fontUnit = next; sizeBounds(); };
  const preview = dialog.querySelector<HTMLElement>('.settings-preview')!;
  function paintPreview() {
    const sample = preview.querySelector('p')!;
    sample.style.fontFamily = field('font_body').value || 'inherit';
    sample.style.fontSize = `${field('font_size').value}${field('font_unit').value}`;
    sample.style.lineHeight = field('line_height').value;
    preview.dataset.previewTheme = field('theme').value;
  }
  const error = dialog.querySelector<HTMLElement>('#settings-error')!;
  // v0.3.0：设置使用独立窗口时，按窗口可视区域与当前界面缩放摆放弹窗，200% 时也不会超出窗口。
  const fitSettingsWindow = () => {
    if (!document.body.dataset.settingsWindow || !dialog.open) return;
    const scale = uiScale();
    // 独立设置窗口：铺满窗口可用区域，避免放大后内容固定在 960×720 留下大片空白。
    const width = (innerWidth - 24) / scale;
    const height = (innerHeight - 24) / scale;
    dialog.style.width = `${width}px`;
    dialog.style.height = `${height}px`;
    const rect = dialog.getBoundingClientRect();
    dialog.style.left = `${Math.max(12, (innerWidth - rect.width) / 2) / scale}px`;
    dialog.style.top = `${Math.max(12, (innerHeight - rect.height) / 2) / scale}px`;
  };
  window.addEventListener('mdre:settings-applied', fitSettingsWindow);
  window.addEventListener('resize', fitSettingsWindow);
  let pendingDraft: PreferencesDraft | null = null;
  let shortcutProfile: 'markdown' | 'tex' | 'html' | 'code' = 'markdown';
  let shortcutDraft: Record<string, string> = {};
  const openDialog = async () => {
    if (options.openSettings && !document.body.dataset.settingsWindow) { options.openSettings(); return; }
    if (isTauri() && !document.body.dataset.settingsWindow) { void invoke('open_settings_window').catch(reason => { error.textContent = String(reason); options.open(dialog); }); return; }
    await updateRememberedBounds();
    const saved = settings(), view = saved.last_view;
    const current = view ? { ...saved, paper_enabled: view.paper, show_source: view.source, sidebar_visible: view.sidebar, toolbar_visible: view.toolbar } : saved;
    for (const [name, mono] of [['font_body', false], ['font_mono', true]] as const) {
      fillFontSelect(field(name) as HTMLSelectElement, mono, String(current[name]));
    }
    for (const name of ['language', 'reading_align', 'pandoc_path', 'word_reference', 'font_unit', 'sidebar_visible', 'toolbar_visible', 'theme', 'motion', 'code_theme', 'default_mode', 'show_source', 'font_body', 'font_mono', 'font_size', 'line_height', 'split', 'split_tex', 'split_html', 'backup_count', 'paper_enabled', 'paper_layout', 'paper_align', 'image_layout', 'sidebar_width', 'file_list_ratio', 'outline_collapsed', 'ui_scale', 'tex_output_dir', 'tex_engine', 'tex_shell_escape', 'ai_enabled', 'ai_permission_mode', 'ai_approval', 'ai_dsh_path', 'ai_dsh_home', 'ai_model', 'ai_reasoning', 'ai_keep_tex_panels', 'ai_panel_visible', 'ai_panel_width', 'ai_confirm_danger'] as const) field(name).value = String(current[name]);
  const initialModel = field('ai_model') as HTMLSelectElement;
  const initialSavedModel = migrateSavedAiModel(current.ai_model).value;
  if (initialSavedModel !== initialModel.value) initialModel.value = initialSavedModel;
  if (initialModel && initialModel.value && ![...initialModel.options].some(option => option.value === initialModel.value)) initialModel.append(new Option(initialModel.value, initialModel.value));
    const aiEnabledField = field('ai_enabled') as HTMLSelectElement;
    const aiPanelVisibleField = field('ai_panel_visible') as HTMLSelectElement;
    const syncAiDependency = () => { aiPanelVisibleField.disabled = aiEnabledField.value !== 'true'; };
    if (!aiEnabledField.dataset.dependencyBound) {
      aiEnabledField.dataset.dependencyBound = '1';
      aiEnabledField.addEventListener('change', syncAiDependency);
    }
    syncAiDependency();
    const savedModelForSelect = initialSavedModel;
    const modelSelectField = field('ai_model') as HTMLSelectElement;
    if (savedModelForSelect && !Array.from(modelSelectField.options).some(option => option.value === savedModelForSelect)) modelSelectField.add(new Option(savedModelForSelect, savedModelForSelect));
    modelSelectField.value = savedModelForSelect || '';
    manualPandoc = current.pandoc_path; detected = false; pandocGeneration++;
    filterSettings();
    fontUnit = current.font_unit; sizeBounds(); paintPreview();
    if (pendingDraft) { const draft = pendingDraft; pendingDraft = null; applyDraftValues(draft); }
    error.textContent = '';
    dialog.querySelector('#settings-tool-status')!.textContent = '';
    shortcutDraft = { ...current.shortcuts };
    const profileSelect = dialog.querySelector<HTMLSelectElement>('#settings-shortcut-profile')!;
    profileSelect.value = shortcutProfile;
    const renderShortcutRows = () => {
      const keyOf = (id: string) => shortcutProfile === 'markdown' ? id : `${shortcutProfile}:${id}`;
      dialog.querySelector('#settings-shortcuts')!.replaceChildren(...shortcutCommands.map(command => {
        const key = keyOf(command.id);
        const row = document.createElement('label'); row.className = 'shortcut-row'; row.append(`${command.label}${shortcutProfile === 'markdown' ? '' : ` · ${shortcutProfile}`}`);
        const input = document.createElement('input'); input.dataset.shortcut = command.id; input.dataset.profile = shortcutProfile; input.value = shortcutDraft[key] ?? command.fallback;
        input.setAttribute('aria-label', `${command.label} 快捷键`); input.maxLength = 40;
        input.onkeydown = event => {
          if (event.isComposing || event.key === 'Tab') return;
          event.preventDefault(); event.stopPropagation();
          if (event.key === 'Escape') { input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); return; }
          if (['Control', 'Shift', 'Alt', 'Meta'].includes(event.key)) return;
          input.value = [...(event.ctrlKey ? ['Ctrl'] : []), ...(event.shiftKey ? ['Shift'] : []), ...(event.altKey ? ['Alt'] : []), ...(event.metaKey ? ['Meta'] : []), event.key.length === 1 ? event.key.toUpperCase() : event.key].join('+');
          input.dispatchEvent(new Event('input', { bubbles: true }));
        };
        input.oninput = () => { if (!input.value || input.value === command.fallback) delete shortcutDraft[key]; else shortcutDraft[key] = input.value; };
        row.append(input); return row;
      }));
    };
    profileSelect.onchange = () => { shortcutProfile = profileSelect.value as typeof shortcutProfile; renderShortcutRows(); };
    renderShortcutRows();
    options.open(dialog); applyDialogBounds(dialog); fitSettingsWindow();
    void updateRememberedBounds().then(() => { if (dialog.open) applyDialogBounds(dialog); });
    loadFontsIntoDialog();
    search.querySelector('input')!.focus({ preventScroll: true }); form.scrollTop = 0;
    dialog.querySelector<HTMLElement>('.dialog-content')?.scrollTo(0, 0);
  };
  document.getElementById('settings-open')!.onclick = openDialog;
  // v0.3.0 需求 4：设置即时生效并保存，不再有“应用/取消/确定”，关闭设置页前不会退出。
  const closeDialog = () => { rememberDialogBounds(dialog); options.close(dialog); };
  const closeButton = dialog.querySelector<HTMLButtonElement>('#settings-close')!;
  closeButton.onclick = () => closeDialog();
  dialog.oncancel = event => { event.preventDefault(); closeDialog(); };
  form.onsubmit = event => { event.preventDefault(); void applyNow(); };
  const collect = (): Partial<Settings> => {
    const patch: Partial<Settings> = {
      language: field('language').value as Settings['language'], reading_align: field('reading_align').value as Settings['reading_align'],
      pandoc_path: manualPandoc.trim().replace(/^"|"$/g,''), word_reference: field('word_reference').value.trim().replace(/^"|"$/g,''),
      font_unit: field('font_unit').value as Settings['font_unit'], sidebar_visible: field('sidebar_visible').value === 'true', toolbar_visible: field('toolbar_visible').value === 'true',
      theme: field('theme').value as Settings['theme'], motion: field('motion').value as Settings['motion'], code_theme: field('code_theme').value as Settings['code_theme'], default_mode: field('default_mode').value as Settings['default_mode'], font_body: field('font_body').value, font_mono: field('font_mono').value,
      ui_scale: normalizeUiScale(Number(field('ui_scale').value)),
      paper_enabled: field('paper_enabled').value === 'true', paper_layout: field('paper_layout').value as Settings['paper_layout'], paper_align: field('paper_align').value as Settings['paper_align'], image_layout: field('image_layout').value as Settings['image_layout'], sidebar_width: Number(field('sidebar_width').value), file_list_ratio: Number(field('file_list_ratio').value), outline_collapsed: field('outline_collapsed').value === 'true',
      show_source: field('show_source').value === 'true', font_size: Number(field('font_size').value), line_height: Number(field('line_height').value), split: Number(field('split').value), split_tex: Number(field('split_tex').value), split_html: Number(field('split_html').value), backup_count: Number(field('backup_count').value), shortcuts: { ...shortcutDraft },
      tex_output_dir: field('tex_output_dir').value.trim(), tex_engine: field('tex_engine').value as Settings['tex_engine'], tex_shell_escape: field('tex_shell_escape').value === 'true',
      ai_enabled: field('ai_enabled').value === 'true',
      ai_permission_mode: field('ai_permission_mode').value as Settings['ai_permission_mode'],
      ai_approval: field('ai_approval').value as Settings['ai_approval'],
      ai_dsh_path: field('ai_dsh_path').value.trim().replace(/^"|"$/g, ''),
      ai_dsh_home: field('ai_dsh_home').value.trim().replace(/^"|"$/g, ''),
      ai_model: field('ai_model').value.trim(),
      ai_reasoning: field('ai_reasoning').value,
      ai_keep_tex_panels: field('ai_keep_tex_panels').value === 'true',
      ai_panel_visible: field('ai_panel_visible').value === 'true',
      ai_panel_width: Math.max(360, Math.min(640, Number(field('ai_panel_width').value) || 480)),
      ai_confirm_danger: field('ai_confirm_danger').value as Settings['ai_confirm_danger'],
    };
    const last = settings().last_view;
    if (last) patch.last_view = { ...last,
      paper: patch.paper_enabled!,
      source: patch.show_source!,
      sidebar: patch.sidebar_visible!,
      toolbar: patch.toolbar_visible!,
    };
    return patch;
  };
  let saving = false, applyTimer: ReturnType<typeof setTimeout> | undefined;
  const applyNow = async (): Promise<boolean> => {
    if (saving) { clearTimeout(applyTimer); applyTimer = setTimeout(() => void applyNow(), 180); return false; }
    // fieldset 会因后代无效而匹配 :invalid，只检查真正可编辑的控件；面板拖动宽度等保存值为整数而非步进10的倍数。
    let invalid = dialog.querySelector<HTMLInputElement>('input:invalid, select:invalid, textarea:invalid');
    // v0.3.3：AI 面板可能切换到设置页尚未渲染的模型值；为 select 补当前值，避免误报无效设置。
    if (invalid instanceof HTMLSelectElement && invalid.value) invalid.append(new Option(invalid.value, invalid.value));
    invalid = dialog.querySelector<HTMLInputElement>('input:invalid, select:invalid, textarea:invalid');
    if (invalid) {
      error.textContent = '有无效设置未保存，请修正后继续。';
      appLog('warn', 'settings validation failed', JSON.stringify({ name: invalid.name, tag: invalid.tagName, type: invalid.type, value: invalid.value, min: invalid.min, max: invalid.max, step: invalid.step, message: invalid.validationMessage }));
      return false;
    }
    error.textContent = '';
    saving = true;
    try {
      await saveSettings(collect());
      options.draftCleared?.();
      options.applied();
      window.dispatchEvent(new Event('mdre:settings-applied'));
      return true;
    } catch (reason) {
      error.textContent = reason instanceof Error ? reason.message : String(reason);
      appLog('error', 'settings save failed', error.textContent);
      return false;
    } finally { saving = false; }
  };
  // 连续输入（路径、字号）合并为一次保存；下拉、勾选与按钮立即保存。
  const scheduleApply = (immediate = false) => {
    clearTimeout(applyTimer);
    if (immediate) void applyNow();
    else applyTimer = setTimeout(() => { applyTimer = undefined; void applyNow(); }, 200);
  };
  const scaleSelect = field('ui_scale') as HTMLSelectElement;
  const stepScale = (delta: number) => {
    const next = normalizeUiScale(Number(scaleSelect.value) + delta);
    scaleSelect.value = String(next);
    scheduleApply(true);
  };
  dialog.querySelector<HTMLButtonElement>('#ui-scale-minus')!.onclick = () => stepScale(-UI_SCALE_STEP);
  dialog.querySelector<HTMLButtonElement>('#ui-scale-plus')!.onclick = () => stepScale(UI_SCALE_STEP);
  form.addEventListener('input', () => { paintPreview(); scheduleApply(); });
  form.addEventListener('change', () => { paintPreview(); scheduleApply(true); });
  dialog.querySelector<HTMLButtonElement>('#settings-update')!.onclick = () => options.checkUpdates?.();
  dialog.querySelector<HTMLButtonElement>('#settings-defaults')!.onclick = () => {
    const section = sections[active];
    for (const control of section.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[name]')) { const key = control.name as keyof Settings; if (key in defaults) control.value = String(defaults[key]); }
    section.querySelectorAll<HTMLInputElement>('[data-shortcut]').forEach(input => input.value = '');
    fontUnit = field('font_unit').value as 'px'|'em'; sizeBounds(); paintPreview();
    if (active === 4) { manualPandoc = ''; detected = false; void detectPandoc(); }
    scheduleApply(true);
  };
  for (const [id, kind, name] of [['pandoc-browse','pandoc','pandoc_path'],['reference-browse','reference','word_reference']]) {
    dialog.querySelector<HTMLButtonElement>('#'+id)!.onclick = async () => { try { const picked = await invoke<string|null>('pick_word',{kind}); if (picked) { field(name).value = picked; if (name === 'pandoc_path') { manualPandoc = picked; void detectPandoc(true); } scheduleApply(true); } } catch (reason) { dialog.querySelector('#pandoc-status')!.textContent = String(reason); } };
  }
  dialog.querySelector<HTMLButtonElement>('#pandoc-detect')!.onclick = () => { void detectPandoc(true); };
  dialog.querySelector<HTMLButtonElement>('#tex-output-browse')!.onclick = async () => {
    try {
      const picked = await invoke<string | null>('pick_tex_output_directory');
      if (picked) { field('tex_output_dir').value = picked; scheduleApply(true); }
    } catch (reason) { error.textContent = reason instanceof Error ? reason.message : String(reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#tex-output-clear')!.onclick = () => { field('tex_output_dir').value = ''; scheduleApply(true); void refreshTexEffective(); };
  const texEffective = dialog.querySelector<HTMLElement>('#tex-output-effective')!;
  const texChain = dialog.querySelector<HTMLElement>('#tex-toolchain')!;
  const refreshTexEffective = async () => {
    if (!isTauri()) return;
    try {
      const resolved = await invoke<string>('tex_export_dir', { requested: field('tex_output_dir').value.trim() || null });
      texEffective.textContent = `当前实际输出目录：${resolved}`;
      texEffective.title = resolved;
      (field('tex_output_dir') as HTMLInputElement).placeholder = resolved;
    } catch (reason) { texEffective.textContent = String(reason); }
  };
  const detectTexchain = async (announce = false) => {
    if (!isTauri()) return;
    texChain.textContent = '正在检查本机 TeX 编译器…';
    try {
      const info = await invoke<{ engine: string; path: string; version: string; latexmk?: string | null; texlive_root?: string | null; tools?: string[] }>('detect_tex');
      const table = document.createElement('table'); table.className = 'settings-info-table';
      const body = document.createElement('tbody');
      for (const [label, value] of [
        ['引擎', info.engine], ['路径', info.path], ['版本', (info.version || '').split('\n')[0]],
        ['latexmk 路径', info.latexmk || '未找到'], ['TeX Live 根目录', info.texlive_root || '未找到'],
        ['工具', (info.tools || []).join('、') || '未找到'],
      ]) {
        const row = document.createElement('tr'); const head = document.createElement('th'); head.scope = 'row'; head.textContent = label;
        const cell = document.createElement('td'); cell.textContent = value; row.append(head, cell); body.append(row);
      }
      table.append(body); texChain.replaceChildren(table);
      texChain.dataset.state = 'ok';
      if (announce) texChain.title = '本机 TeX 编译器可用。';
    } catch (reason) {
      texChain.dataset.state = 'error';
      texChain.textContent = `未检测到本机 TeX。请安装 TeX Live、MiKTeX 或 TinyTeX 后再试。\n${String(reason)}`;
    }
  };
  dialog.querySelector<HTMLButtonElement>('#tex-detect')!.onclick = () => { void detectTexchain(true); };
  for (const button of Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-tex-url]'))) {
    button.onclick = () => { const url = button.dataset.texUrl!; if (isTauri()) void invoke('open_external', { url }).catch(reason => { error.textContent = String(reason); }); else window.open(url, '_blank', 'noopener'); };
  }
  field('tex_output_dir').addEventListener('change', () => { void refreshTexEffective(); });
  void refreshTexEffective(); void detectTexchain();
  for (const [id, command] of [['settings-directory', 'open_settings_directory'], ['settings-association', 'register_file_association']]) {
    const button = dialog.querySelector<HTMLButtonElement>(`#${id}`)!;
    button.onclick = async () => {
      const status = dialog.querySelector<HTMLElement>('#settings-tool-status')!;
      button.disabled = true;
      try {
        if (!isTauri()) throw new Error('此功能需要桌面应用。');
        const result = await invoke<string>(command);
        status.textContent = command === 'open_settings_directory' ? '已打开配置目录' : result;
        status.dataset.state = 'normal';
      } catch (reason) { status.textContent = String(reason); status.dataset.state = 'error'; }
      finally { button.disabled = false; }
    };
  }
  // ---------- v0.3.2：AI 诊断与期刊模板 ----------
  type AiDiagnosticsResult = {
    dsh_path: string | null; dsh_version: string | null; dsh_home: string | null; dsh_home_source: string;
    desktop_install: string | null; acp_available: boolean; acp_detail: string; protocol_version: number | null;
    path_env: string | null; sessions: number | null;
    credentials: { env_key: boolean; stored_key: boolean; base_url: string | null; source: string };
    model_options: Array<{ label?: string; model?: string; provider?: string; value?: string; name?: string; group?: string; group_name?: string }>;
    reasoning_options?: Array<{ value?: string; name?: string }>;
    error: string | null; checked_at: string;
  };
  type AiTemplateRow = { name: string; entry: string; scope: string; files: number; bytes: number; manifest: boolean; publisher?: string; version?: string };
  const aiStatus = dialog.querySelector<HTMLElement>('#ai-diagnostics')!;
  const aiTemplateList = dialog.querySelector<HTMLElement>('#ai-template-list')!;
  const aiTemplateStatus = dialog.querySelector<HTMLElement>('#ai-template-status')!;
  let lastAiDiagnostics: AiDiagnosticsResult | null = null;
  let aiTemplates: AiTemplateRow[] = [];
  let templateDetailOpen = '';
  const aiRow = (label: string, value: string, state: 'ok' | 'error' | 'muted' = 'muted') => {
    const row = document.createElement('tr');
    const name = document.createElement('th'); name.scope = 'row'; name.textContent = label;
    const cell = document.createElement('td'); const text = document.createElement('span'); text.textContent = value; text.dataset.state = state; text.title = value; cell.append(text);
    row.append(name, cell); return row;
  };
  const renderAiDiagnostics = (diag: AiDiagnosticsResult) => {
    const modelSelect = field('ai_model') as HTMLSelectElement;
    const migrated = migrateSavedAiModel(settings().ai_model);
    const savedModel = migrated.value;
    const seen = new Set<string>();
    const choices = modelChoicesFromDiagnostics(diag.model_options);
    const modelOptions: Array<[string, string]> = [['', 'DeepSeek-V4.1-Flash（默认）']];
    for (const choice of choices) {
      if (seen.has(choice.value)) continue;
      seen.add(choice.value);
      modelOptions.push([choice.value, choice.label]);
    }
    if (savedModel && !seen.has(savedModel)) modelOptions.push([savedModel, savedModel + '（当前保存值）']);
    modelSelect.replaceChildren(...modelOptions.map(([value, label]) => new Option(label, value)));
    modelSelect.value = savedModel || '';
    aiStatus.replaceChildren();
    aiStatus.dataset.state = diag.error ? 'error' : 'ok';
    const table = document.createElement('table'); table.className = 'ai-diag-table';
    const head = document.createElement('thead'); const headRow = document.createElement('tr');
    for (const text of ['项目', '状态']) { const th = document.createElement('th'); th.textContent = text; headRow.append(th); }
    head.append(headRow);
    const body = document.createElement('tbody');
    body.append(
      aiRow('dsh 路径', diag.dsh_path ?? '未检测到', diag.dsh_path ? 'ok' : 'error'),
      aiRow('版本', diag.dsh_version ?? '未知', diag.dsh_version ? 'ok' : 'error'),
      aiRow('DSH_HOME', (diag.dsh_home ?? '未找到') + '（' + (diag.dsh_home_source === 'env' ? '环境变量' : diag.dsh_home_source === 'manual' ? '手动' : diag.dsh_home_source === 'default' ? '默认 ~/.dsh' : '缺失') + '）', diag.dsh_home ? 'ok' : 'error'),
      aiRow('ACP', diag.acp_available ? '可用（protocolVersion ' + (diag.protocol_version ?? 1) + '）' : (diag.acp_detail || '不可用'), diag.acp_available ? 'ok' : 'error'),
      aiRow('API Key', diag.credentials?.stored_key || diag.credentials?.env_key ? (diag.credentials.stored_key ? '已在 dsh 配置中保存' : '来自环境变量') : '未发现（请在 dsh 中配置）', diag.credentials?.stored_key || diag.credentials?.env_key ? 'ok' : 'error'),
      aiRow('BASE_URL', diag.credentials?.base_url ?? '默认', 'muted'),
      aiRow('模型', choices.length ? choices.map(choice => choice.label).join('、') : '未能读取（可先在 dsh 中登录）', choices.length ? 'ok' : 'muted'),
      aiRow('DSH Desktop', diag.desktop_install ?? '未发现', 'muted'),
    );
    if (diag.error) body.append(aiRow('最近错误', diag.error, 'error'));
    table.append(head, body);
    const help = document.createElement('p'); help.className = 'dialog-hint';
    help.textContent = 'ACP 面板需要 DSH Desktop 自带的 dsh 可执行文件、DSH_HOME（配置/凭据/会话）、ACP 可用、API Key 与模型路由。PATH 只用于查找，不是必需项；web 端 dsh 不会被自动采用。';
    aiStatus.append(table, help);
  };
  let detectingAi = false;
  const detectAi = async () => {
    if (detectingAi || !isTauri()) return;
    detectingAi = true; aiStatus.textContent = '正在检测 dsh…';
    try {
      const diag = await invoke<AiDiagnosticsResult>('ai_detect', { dshPath: field('ai_dsh_path').value.trim() || null });
      lastAiDiagnostics = diag;
      renderAiDiagnostics(diag);
      if (!field('ai_dsh_path').value.trim() && diag.dsh_path) (field('ai_dsh_path') as HTMLInputElement).placeholder = diag.dsh_path;
      // 面板与工作台共用的独立工作目录：只显示 MarkFlow 建立的会话。
      try {
        const aiHome = await invoke<string>('ai_markflow_home', { dshHome: diag.dsh_home });
        aiStatus.querySelector('tbody')?.append(aiRow('AI 工作区', aiHome, 'ok'));
      } catch { /* 无法创建时由 dsh 检测错误提示 */ }
    } catch (reason) {
      aiStatus.textContent = reason instanceof Error ? reason.message : String(reason);
      aiStatus.dataset.state = 'error';
    } finally { detectingAi = false; }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-dsh-browse')!.onclick = async () => {
    try {
      const picked = await invoke<string | null>('ai_pick_dsh');
      if (!picked) return;
      field('ai_dsh_path').value = picked;
      scheduleApply(true);
      await detectAi();
    } catch (reason) { aiStatus.textContent = String(reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-dsh-home-browse')!.onclick = async () => {
    try {
      const picked = await invoke<string | null>('pick_folder');
      if (!picked) return;
      field('ai_dsh_home').value = picked;
      scheduleApply(true);
      await detectAi();
    } catch (reason) { aiStatus.textContent = String(reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-dsh-home-clear')!.onclick = () => { field('ai_dsh_home').value = ''; scheduleApply(true); void detectAi(); };
  dialog.querySelector<HTMLButtonElement>('#ai-dsh-detect')!.onclick = () => { void detectAi(); };
  dialog.querySelector<HTMLButtonElement>('#ai-open-config')!.onclick = async () => {
    const path = lastAiDiagnostics?.dsh_home || field('ai_dsh_home').value.trim();
    if (!path) { aiStatus.textContent = '未找到 DSH_HOME，请先检测或手动填写。'; return; }
    try { await invoke('ai_open_config_dir', { path }); } catch (reason) { aiStatus.textContent = String(reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-env-open')!.onclick = () => { void invoke('open_aux_window', { kind: 'environment' }).catch(error => { error.textContent = String(error); }); };
  dialog.querySelector<HTMLButtonElement>('#ai-copy-diagnostics')!.onclick = async () => {
    if (!lastAiDiagnostics) { await detectAi(); }
    if (!lastAiDiagnostics) return;
    const text = JSON.stringify({ diagnostics: lastAiDiagnostics, env: { DSH_HOME: field('ai_dsh_home').value.trim(), dsh_path: field('ai_dsh_path').value.trim() } }, null, 2);
    try { await navigator.clipboard.writeText(text); aiStatus.dataset.state = 'ok'; aiTemplateStatus.textContent = '诊断信息已复制。'; } catch { aiTemplateStatus.textContent = '复制失败，请重试。'; }
  };
  const renderTemplateRows = () => {
    aiTemplateList.replaceChildren();
    if (!aiTemplates.length) {
      const empty = document.createElement('p'); empty.className = 'dialog-hint'; empty.textContent = '尚未导入期刊模板。可导入 ZIP，或点击“获取模板…”打开模板仓库。';
      aiTemplateList.append(empty); return;
    }
    const heading = document.createElement('div'); heading.className = 'ai-template-head';
    for (const text of ['模板', '类型', '入口', '文件', '操作']) { const cell = document.createElement('span'); cell.textContent = text; heading.append(cell); }
    aiTemplateList.append(heading);
    for (const template of aiTemplates) {
      const row = document.createElement('div'); row.className = 'ai-template-row'; row.setAttribute('role', 'listitem');
      const main = document.createElement('button'); main.type = 'button'; main.className = 'ai-template-main';
      const name = document.createElement('strong'); name.textContent = template.name;
      const scope = document.createElement('span'); scope.textContent = template.scope === 'journal-specific' ? '期刊专用' : '通用';
      const entry = document.createElement('span'); entry.textContent = template.entry;
      const files = document.createElement('span'); files.textContent = `${template.files} 个`;
      main.append(name, scope, entry, files);
      main.onclick = () => { templateDetailOpen = templateDetailOpen === template.name ? '' : template.name; renderTemplateRows(); };
      const open = document.createElement('button'); open.type = 'button'; open.textContent = '打开文件夹';
      open.onclick = () => { void invoke('ai_template_open_folder', { name: template.name }).catch(reason => { aiTemplateStatus.textContent = String(reason); }); };
      const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = '删除';
      remove.onclick = async () => {
        if (!window.confirm(`删除模板“${template.name}”？这会删除模板目录下的全部文件。`)) return;
        try { await invoke('ai_template_delete', { name: template.name }); await loadTemplateRows(); aiTemplateStatus.textContent = `已删除模板：${template.name}`; }
        catch (reason) { aiTemplateStatus.textContent = String(reason); }
      };
      const actions = document.createElement('div'); actions.className = 'ai-template-actions'; actions.append(open, remove);
      row.append(main, actions);
      aiTemplateList.append(row);
      if (templateDetailOpen === template.name) {
        const detail = document.createElement('div'); detail.className = 'ai-template-files'; detail.textContent = '正在读取文件…';
        aiTemplateList.append(detail);
        void invoke<Array<{ name: string; relativePath: string; size: number; kind: string }>>('ai_template_files', { name: template.name }).then(files => {
          detail.replaceChildren(...files.map(file => {
            const item = document.createElement('button'); item.type = 'button'; item.className = 'ai-template-file';
            item.textContent = `${file.relativePath}（${Math.max(1, Math.round(file.size / 1024))} KB）`;
            item.title = `双击用现有查看器打开：${file.relativePath}`;
            // 双击由主窗口打开完整路径；路径在设置页按模板根目录拼接。
            item.ondblclick = async () => {
              try {
                const root = await invoke<{ root: string }>('ai_template_root');
                await invoke('ai_open_in_main', { path: `${root.root}\\${template.name}\\${file.relativePath}` });
              } catch (reason) { aiTemplateStatus.textContent = String(reason); }
            };
            return item;
          }));
        }).catch(reason => { detail.textContent = String(reason); });
      }
    }
  };
  const loadTemplateRows = async () => {
    try {
      aiTemplates = await invoke<AiTemplateRow[]>('ai_template_list');
      renderTemplateRows();
    } catch (reason) { aiTemplateStatus.textContent = reason instanceof Error ? reason.message : String(reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-template-import')!.onclick = async () => {
    try {
      const picked = await invoke<string | null>('ai_pick_zip');
      if (!picked) return;
      aiTemplateStatus.textContent = '正在校验并导入模板…';
      try {
        const template = await invoke<AiTemplateRow>('ai_template_import', { zipPath: picked, overwrite: false });
        aiTemplateStatus.textContent = `已导入模板：${template.name}`;
      } catch (reason) {
        const message = reason instanceof Error ? reason.message : String(reason);
        if (!message.startsWith('EXISTS:')) throw new Error(message);
        const name = message.slice('EXISTS:'.length).trim();
        if (!window.confirm(`模板“${name}”已存在，是否覆盖？`)) { aiTemplateStatus.textContent = '已取消导入。'; return; }
        const template = await invoke<AiTemplateRow>('ai_template_import', { zipPath: picked, overwrite: true });
        aiTemplateStatus.textContent = `已覆盖模板：${template.name}`;
      }
      await loadTemplateRows();
    } catch (reason) { aiTemplateStatus.textContent = String(reason instanceof Error ? reason.message : reason); }
  };
  dialog.querySelector<HTMLButtonElement>('#ai-template-folder')!.onclick = () => {
    void invoke('ai_template_open_folder', { name: null }).catch(reason => { aiTemplateStatus.textContent = String(reason); });
  };
  dialog.querySelector<HTMLButtonElement>('#ai-template-get')!.onclick = () => {
    const url = 'https://github.com/LaizhuangJi0601/Journal-LaTeX-Template';
    if (isTauri()) void invoke('open_external', { url }).catch(reason => { aiTemplateStatus.textContent = String(reason); });
    else window.open(url, '_blank', 'noopener');
  };
  if (isTauri()) { void detectAi(); void loadTemplateRows(); }
  setupHelp({documents,references,open:options.open,close:options.close,external:async url=>{
    if(!isTauri())throw new Error('请在桌面应用中打开外部链接。');
    await invoke('open_external',{url});
  }});
  // 弹窗位置由拖动 / 缩放时的内联样式变化驱动，合并为 250ms 一次记录。
  let boundsTimer:ReturnType<typeof setTimeout>|undefined;
  new MutationObserver(()=>{
    clearTimeout(boundsTimer);
    boundsTimer=setTimeout(()=>{boundsTimer=undefined;rememberDialogBounds(dialog);},250);
  }).observe(dialog,{attributes:true,attributeFilter:['style']});
  filterSettings();
  const applyDraftValues = (draft: PreferencesDraft) => {
    for(const [key,value] of Object.entries(draft.values)){
      const input=key.startsWith('shortcut:') ? form.querySelector<HTMLInputElement>(`[data-shortcut="${CSS.escape(key.slice(9))}"]`) : form.elements.namedItem(key) as HTMLInputElement|null;
      if(input)input.value=value;
    }
    manualPandoc=field('pandoc_path').value; detected=false; pandocGeneration++;fontUnit=field('font_unit').value as 'px'|'em';sizeBounds();paintPreview();
  };
  // 旧版本草稿只在无效时用于恢复供修正；新版设置默认即时保存，不再产生草稿。
  return { saveDraft: async () => true, restoreDraft: (draft: PreferencesDraft) => {
    if(!dialog.open){pendingDraft=draft;return;}
    applyDraftValues(draft);
  } };
}
