import { invoke } from '@tauri-apps/api/core';
import { settings, saveSettings } from '../persistence/settings';
import { appLog } from './log';
import './environment.css';
import { setupDependencyPanel } from './env-dependencies';

type Credentials = { env_key: boolean; stored_key: boolean; base_url: string | null; source: string };
type ModelOption = { group: string; group_name: string; value: string; name: string; description?: string | null };
type Diagnostics = {
  dsh_path: string | null; dsh_version: string | null; detected_by: string;
  dsh_home: string | null; dsh_home_source: string; desktop_install: string | null;
  acp_available: boolean; acp_detail: string; protocol_version: number | null;
  credentials: Credentials; models: string[]; model_options: ModelOption[];
  current_model: string | null; path_env: string | null; error: string | null;
};
type Probe = { env_key: boolean; stored_key: boolean; base_url: string | null; models: string[]; sessions: number | null; error: string | null };

const tr = (zh: string, en: string) => settings().language === 'en' ? en : zh;
const withTimeout = <T,>(promise: Promise<T>, ms: number, label: string): Promise<T> => new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(label)), ms); promise.then(value => { clearTimeout(timer); resolve(value); }, reason => { clearTimeout(timer); reject(reason); }); });

export async function setupAiEnvironmentWindow(options: { close: () => void }) {
  document.body.dataset.auxWindow = 'environment';
  const root = document.createElement('main');
  root.className = 'ai-env-window';
  document.body.append(root);
  root.innerHTML = `
    <header class="ai-env-head">
      <div><h2>${tr('MarkFlow 环境检测', 'MarkFlow environment check')}</h2><p>${tr('统一管理 Pandoc、TeX Live 与 AI 环境；检查依赖、凭据、模型路由并给出修复方式。', 'Manage Pandoc, TeX Live and the AI environment; check dependencies, credentials and model routes with repair guidance.')}</p></div>
      <span class="ai-env-state" data-state="checking">${tr('检测中…', 'Checking…')}</span>
    </header>
    <section class="ai-env-actions">
      <button type="button" data-action="refresh">${tr('重新检测', 'Check again')}</button>
      <button type="button" data-action="pick">${tr('选择 dsh.cmd', 'Choose dsh.cmd')}</button>
      <button type="button" data-action="host-config">${tr('打开主机 dsh 配置', 'Open host dsh config')}</button>
      <button type="button" data-action="mf-config">${tr('打开 MarkFlow 配置', 'Open MarkFlow config')}</button>
      <button type="button" data-action="settings">${tr('打开设置', 'Open settings')}</button>
      <span class="ai-env-grow"></span>
      <button type="button" data-action="copy">${tr('复制诊断信息', 'Copy diagnostics')}</button>
      <button type="button" class="primary-button" data-action="close">${tr('关闭', 'Close')}</button>
    </section>
    <div class="ai-env-scroll" data-role="scroll">
      <div data-role="deps"></div>
      <section class="ai-env-body" data-role="body"></section>
    </div>`;
  const body = root.querySelector<HTMLElement>('[data-role="body"]')!;
  void setupDependencyPanel(root.querySelector<HTMLElement>('[data-role="deps"]')!);
  const state = root.querySelector<HTMLElement>('.ai-env-state')!;
  let lastText = '', hostHome = settings().ai_dsh_home || '', markflowHome = '';

  const row = (label: string, value: string, level: 'ok' | 'warn' | 'error' | 'muted' = 'muted') =>
    `<div class="ai-env-row"><span>${escapeHtml(label)}</span><strong data-level="${level}">${escapeHtml(value)}</strong></div>`;
  const card = (title: string, content: string) => `<section class="ai-env-card"><h3>${escapeHtml(title)}</h3>${content}</section>`;

  const load = async () => {
    state.dataset.state = 'checking'; state.textContent = tr('检测中…', 'Checking…');
    body.innerHTML = `<p class="ai-env-loading">${tr('正在读取本机 dsh 与凭据状态…', 'Reading local dsh and credentials…')}</p>`;
    try {
      const markflowPromise = invoke<string>('ai_markflow_home', { dshHome: settings().ai_dsh_home || null }).catch(() => '');
      const slow = setTimeout(() => { if (!root.isConnected) return; state.textContent = tr('dsh 启动较慢，仍在检测…', 'dsh is slow; still checking…'); }, 8000);
      let diag: Diagnostics;
      try { diag = await withTimeout(invoke<Diagnostics>('ai_detect', { dshPath: settings().ai_dsh_path || null }), 45000, tr('dsh 检测超过 45 秒，请检查 dsh 路径或安装状态。', 'dsh check exceeded 45 seconds; verify the dsh path or installation.')); }
      finally { clearTimeout(slow); }
      // 凭据探测只读文件/环境，不再次启动 ACP；与 MarkFlow home 解析并行。
      const [resolvedHome, hostProbe, markflowProbe] = await Promise.all([
        markflowPromise,
        invoke<Probe>('ai_probe_credentials', { dshHome: diag.dsh_home, dshPath: null }).catch(() => null),
        markflowPromise.then(home => home ? invoke<Probe>('ai_probe_credentials', { dshHome: home, dshPath: null }).catch(() => null) : null),
      ]);
      markflowHome = resolvedHome;
      const issues: Array<{ level: 'warn' | 'error'; title: string; detail: string }> = [];
      if (!diag.dsh_path) issues.push({ level: 'error', title: tr('未检测到桌面版 dsh', 'desktop dsh not found'), detail: tr('ACP 是 MarkFlow 与 dsh 之间的协议，不是可单独安装的包；AI 需要 DSH Desktop 自带的 dsh CLI。本版本不会使用 web 端 dsh。请安装 DSH Desktop，或点击“选择 dsh.cmd”手动指定桌面版 CLI。', 'ACP is a protocol between MarkFlow and dsh, not a standalone package; AI needs the dsh CLI from DSH Desktop. This version never uses a web dsh. Install DSH Desktop or choose its dsh.cmd manually.') });
      else if (!diag.acp_available) issues.push({ level: 'error', title: tr('ACP 不可用', 'ACP unavailable'), detail: diag.acp_detail || tr('当前 dsh 无法启动 ACP，请升级或重新安装 dsh。', 'The current dsh cannot start ACP; upgrade or reinstall it.') });
      else if (!diag.protocol_version) issues.push({ level: 'warn', title: tr('协议版本未知', 'Unknown protocol version'), detail: tr('dsh 能启动，但没有返回 ACP 协议版本；建议升级到 MarkFlow 验证过的版本。', 'dsh starts but did not report an ACP protocol version; upgrade to a tested version.') });
      const hostHasKey = !!(hostProbe?.env_key || hostProbe?.stored_key || diag.credentials.env_key || diag.credentials.stored_key);
      const mfHasKey = !!(markflowProbe?.env_key || markflowProbe?.stored_key);
      if (!hostHasKey && !mfHasKey) {
        issues.push({ level: 'error', title: tr('没有可用的 DeepSeek 凭据', 'No DeepSeek credentials'), detail: tr('请在主机 dsh 中配置 DEEPSEEK_API_KEY（凭据服务或 .credentials.yaml），或使用 DeepSeek 账号登录；如果 key 只在终端环境变量中，请设置用户级环境变量并重启 MarkFlow。', 'Configure DEEPSEEK_API_KEY in the host dsh (credentials service or .credentials.yaml), or sign in with a DeepSeek account. If the key exists only in a terminal, set a user environment variable and restart MarkFlow.') });
      } else if (hostHasKey && !mfHasKey) {
        issues.push({ level: 'warn', title: tr('MarkFlow 的 DSH_HOME 没有凭据', 'MarkFlow DSH_HOME has no credentials'), detail: tr(`AI 面板使用独立目录 ${markflowHome || 'MarkFlowAI\\dsh-home'}，但本机凭据在 ${diag.dsh_home || '主机 dsh 目录'}。请把 .credentials.yaml/settings.yaml 同步到 MarkFlow 目录，或改用账号登录路由。`, `The AI panel uses ${markflowHome || 'MarkFlowAI\\dsh-home'}, while credentials are in ${diag.dsh_home || 'the host dsh home'}. Copy .credentials.yaml/settings.yaml into the MarkFlow home, or use an account-based route.`) });
      }
      if (!diag.model_options.length) issues.push({ level: 'warn', title: tr('没有读取到模型', 'No models found'), detail: tr('dsh 已启动但模型列表为空；请在 dsh 中登录或配置 provider 后重新检测。', 'dsh started but the model list is empty; sign in or configure a provider in dsh, then check again.') });
      const credText = (probe: Probe | null, fallback: Credentials | null, label: string) => {
        const has = !!(probe?.env_key || probe?.stored_key || fallback?.env_key || fallback?.stored_key);
        const source = probe ? (probe.env_key && probe.stored_key ? 'env + credentials.yaml' : probe.env_key ? 'env' : probe.stored_key ? 'credentials.yaml' : 'none') : fallback?.source ?? 'none';
        return row(label, has ? `${tr('已配置', 'configured')} · ${source}` : tr('未发现', 'none'), has ? 'ok' : 'warn');
      };
      const groups = new Map<string, ModelOption[]>();
      for (const model of diag.model_options) { const key = model.group_name || model.group || 'models'; if (!groups.has(key)) groups.set(key, []); groups.get(key)!.push(model); }
      const modelsHtml = diag.model_options.length
        ? [...groups.entries()].map(([group, models]) => `<div class="ai-env-model-group"><span>${escapeHtml(group)}</span><div>${models.map(model => `<em>${escapeHtml(model.name || model.value)}</em>`).join('')}</div></div>`).join('')
        : `<p class="ai-env-muted">${tr('暂无模型', 'No models')}</p>`;
      const issuesHtml = issues.length ? issues.map(issue => `<div class="ai-env-issue" data-level="${issue.level}"><strong>${escapeHtml(issue.title)}</strong><p>${escapeHtml(issue.detail)}</p></div>`).join('') : `<div class="ai-env-ok">${tr('环境检查通过，可以启动 AI 助手。', 'Environment looks good; the AI assistant can start.')}</div>`;
      body.innerHTML = [
        `<section class="ai-env-module"><div class="ai-env-module-head"><h2>${tr('AI 环境', 'AI environment')}</h2><span>${tr('dsh / ACP / 凭据 / 模型', 'dsh / ACP / credentials / models')}</span></div>`,
        `<div class="ai-env-grid">`,
        card(tr('dsh 与 ACP', 'dsh and ACP'), row(tr('dsh 路径', 'dsh path'), diag.dsh_path ?? tr('未检测到', 'not found'), diag.dsh_path ? 'ok' : 'error') + row(tr('版本', 'version'), diag.dsh_version ?? tr('未知', 'unknown'), 'muted') + row(tr('检测来源', 'detected by'), diag.detected_by || '-', 'muted') + row(tr('DSH Desktop', 'DSH Desktop'), diag.desktop_install ?? tr('未发现桌面版安装目录', 'desktop install not found'), diag.desktop_install ? 'ok' : 'warn') + row('ACP', diag.acp_available ? tr('可用', 'available') : tr('不可用', 'unavailable'), diag.acp_available ? 'ok' : 'error') + row(tr('协议版本', 'protocol'), String(diag.protocol_version ?? '-'), diag.protocol_version ? 'muted' : 'warn')),
        card(tr('DSH_HOME 与凭据', 'DSH_HOME and credentials'), row(tr('主机 DSH_HOME', 'host DSH_HOME'), diag.dsh_home ?? '-', 'muted') + row(tr('来源', 'source'), diag.dsh_home_source || '-', 'muted') + row('MarkFlow DSH_HOME', markflowHome || tr('不可用', 'unavailable'), markflowHome ? 'muted' : 'warn') + credText(hostProbe, diag.credentials, tr('主机凭据', 'host credentials')) + credText(markflowProbe, null, tr('MarkFlow 凭据', 'MarkFlow credentials'))),
        card(tr('模型与路由', 'Models and routes'), row(tr('当前模型', 'current model'), diag.current_model ?? tr('未选择', 'not selected'), diag.current_model ? 'muted' : 'warn') + modelsHtml),
        `</div>`,
        `<section class="ai-env-card ai-env-issues"><h3>${tr('问题与解决方式', 'Issues and solutions')}</h3>${issuesHtml}</section>`,
        `</section>`,
      ].join('');
      hostHome = diag.dsh_home || hostHome;
      lastText = JSON.stringify({ ...diag, markflowHome, hostProbe, markflowProbe }, null, 2);
      state.dataset.state = issues.some(issue => issue.level === 'error') ? 'error' : issues.length ? 'warn' : 'ok';
      state.textContent = issues.some(issue => issue.level === 'error') ? tr('需要处理', 'Needs attention') : issues.length ? tr('有问题', 'Warnings') : tr('可用', 'Ready');
      appLog('info', 'ai environment checked', `dsh=${diag.dsh_path ?? ''} acp=${diag.acp_available} hostKey=${hostHasKey} mfKey=${mfHasKey}`);
    } catch (reason) {
      body.innerHTML = `<div class="ai-env-issue" data-level="error"><strong>${tr('检测失败', 'Check failed')}</strong><p>${escapeHtml(String(reason instanceof Error ? reason.message : reason))}</p></div>`;
      state.dataset.state = 'error'; state.textContent = tr('检测失败', 'Failed');
      appLog('error', 'ai environment check failed', String(reason));
    }
  };

  root.querySelector('[data-action="refresh"]')!.addEventListener('click', () => void load());
  root.querySelector('[data-action="close"]')!.addEventListener('click', () => options.close());
  root.querySelector('[data-action="settings"]')!.addEventListener('click', () => { void invoke('open_settings_window').catch(() => {}); });
  root.querySelector('[data-action="pick"]')!.addEventListener('click', async () => {
    try { const path = await invoke<string | null>('ai_pick_dsh'); if (path) { await saveSettings({ ai_dsh_path: path }); appLog('info', 'ai dsh selected', path); await load(); } } catch (reason) { appLog('error', 'ai dsh pick failed', String(reason)); }
  });
  root.querySelector('[data-action="copy"]')!.addEventListener('click', () => { void navigator.clipboard.writeText(lastText).catch(() => {}); });
  root.querySelector('[data-action="host-config"]')!.addEventListener('click', () => { if (hostHome) void invoke('ai_open_config_dir', { path: hostHome }).catch(() => {}); });
  root.querySelector('[data-action="mf-config"]')!.addEventListener('click', () => { if (markflowHome) void invoke('ai_open_config_dir', { path: markflowHome }).catch(() => {}); });
  await load();
}

function escapeHtml(text: string): string { return text.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!)); }
