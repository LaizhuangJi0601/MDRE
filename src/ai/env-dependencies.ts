import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { settings } from '../persistence/settings';
import { appLog } from './log';

const tr = (zh: string, en: string) => settings().language === 'en' ? en : zh;
type Progress = { kind: string; line: string; phase?: string; done?: boolean; success?: boolean };

function moduleCard(title: string, hint: string) {
  const card = document.createElement('section'); card.className = 'ai-env-card ai-env-dep-module';
  const head = document.createElement('div'); head.className = 'ai-env-deps-head';
  const heading = document.createElement('h3'); heading.textContent = title;
  const state = document.createElement('span'); state.className = 'ai-env-muted';
  head.append(heading, state);
  const hintElement = document.createElement('p'); hintElement.className = 'ai-env-muted'; hintElement.textContent = hint;
  const body = document.createElement('div'); body.className = 'ai-env-dep-rows';
  card.append(head, hintElement, body);
  return { card, state, body };
}

export async function setupDependencyPanel(container: HTMLElement) {
  const pandoc = moduleCard('Pandoc', tr('检测设置中的 Pandoc 路径；不可用时自动搜索 PATH/常见安装目录。安装包下载到 MarkFlowAW.exe 同级目录。', 'Uses the configured Pandoc path, then falls back to PATH/common install dirs. The installer downloads beside MarkFlowAW.exe.'));
  const tex = moduleCard('TeX Live', tr('检测 latexmk/xelatex 等工具；安装会打开官方 TeX Live 安装器，下载包放在 MarkFlowAW.exe 同级目录。', 'Detects latexmk/xelatex. Installing opens the official TeX Live installer and downloads beside MarkFlowAW.exe.'));
  const progress = document.createElement('section'); progress.className = 'ai-env-card ai-env-progress-card'; progress.hidden = true;
  const progressHead = document.createElement('div'); progressHead.className = 'ai-env-deps-head';
  const progressTitle = document.createElement('h3'); progressTitle.textContent = tr('安装进度', 'Install progress');
  const progressStage = document.createElement('span'); progressStage.className = 'ai-env-muted';
  progressHead.append(progressTitle, progressStage);
  const bar = document.createElement('div'); bar.className = 'ai-env-progress-bar'; bar.append(document.createElement('i'));
  const log = document.createElement('pre'); log.className = 'ai-env-install-log';
  progress.append(progressHead, bar, log);
  container.append(pandoc.card, tex.card, progress);
  let installing = false;

  const renderPandoc = async () => {
    pandoc.body.textContent = tr('正在检查…', 'Checking…');
    pandoc.state.textContent = tr('检测中…', 'Checking…');
    const configured = settings().pandoc_path.trim();
    let found = await invoke<{ path: string; version: string }>('detect_pandoc', { tool: configured }).catch(() => null);
    let fallback = false;
    if (!found && configured) {
      found = await invoke<{ path: string; version: string }>('detect_pandoc', { tool: '' }).catch(() => null);
      fallback = !!found;
    }
    if (!found && !configured) found = await invoke<{ path: string; version: string }>('detect_pandoc', { tool: '' }).catch(() => null);
    pandoc.body.replaceChildren();
    const row = document.createElement('div'); row.className = 'ai-env-dep-row';
    const info = document.createElement('div');
    const label = document.createElement('strong'); label.textContent = 'Pandoc';
    const detail = document.createElement('span'); detail.className = found ? 'ok' : 'warn';
    detail.textContent = found ? `${found.version} · ${found.path}${fallback ? tr('（配置路径不可用，已自动检测）', ' (configured path unavailable; auto-detected)') : ''}` : tr('未检测到 Pandoc', 'Pandoc not found');
    info.append(label, detail);
    const actions = document.createElement('div');
    const button = document.createElement('button'); button.type = 'button'; button.textContent = found ? tr('重新下载安装器', 'Download installer again') : tr('安装 Pandoc', 'Install Pandoc');
    button.addEventListener('click', () => void install('pandoc', 'Pandoc')); actions.append(button);
    row.append(info, actions); pandoc.body.append(row);
    pandoc.state.textContent = found ? tr('可用', 'Ready') : tr('缺少依赖', 'Missing');
    return !!found;
  };

  const renderTex = async () => {
    tex.body.textContent = tr('正在检查…', 'Checking…');
    tex.state.textContent = tr('检测中…', 'Checking…');
    const found = await invoke<{ engine: string; path: string; version: string }>('detect_tex').catch(() => null);
    tex.body.replaceChildren();
    const row = document.createElement('div'); row.className = 'ai-env-dep-row';
    const info = document.createElement('div');
    const label = document.createElement('strong'); label.textContent = 'TeX Live';
    const detail = document.createElement('span'); detail.className = found ? 'ok' : 'warn';
    detail.textContent = found ? `${found.engine || 'TeX'} · ${found.version}` : tr('未检测到 TeX Live', 'TeX Live not found');
    info.append(label, detail);
    const actions = document.createElement('div');
    for (const [kind, text] of (found ? [['texlive', tr('重新下载 TeX Live 安装器', 'Download TeX Live installer again')]] : [['texlive', tr('安装 TeX Live', 'Install TeX Live')], ['miktex', tr('安装 MiKTeX', 'Install MiKTeX')]]) as Array<[string, string]>) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
      button.addEventListener('click', () => void install(kind, kind === 'texlive' ? 'TeX Live' : 'MiKTeX')); actions.append(button);
    }
    row.append(info, actions); tex.body.append(row);
    tex.state.textContent = found ? tr('可用', 'Ready') : tr('缺少依赖', 'Missing');
    return !!found;
  };

  const render = async () => { await Promise.all([renderPandoc(), renderTex()]); };

  const install = async (kind: string, label: string) => {
    if (installing) return;
    installing = true; progress.hidden = false; log.textContent = '';
    progressStage.textContent = tr('准备下载…', 'Preparing download…');
    appLog('info', 'dependency install start', kind);
    try {
      await invoke('ai_install_dependency', { kind });
      progressStage.textContent = tr('安装器结束，重新检测…', 'Installer finished; rechecking…');
      await render();
    } catch (reason) {
      progressStage.textContent = `${tr('安装未完成：', 'Install failed: ')}${String(reason instanceof Error ? reason.message : reason)}`;
      appLog('error', 'dependency install failed', `${kind}: ${String(reason)}`);
    } finally { installing = false; }
  };

  await listen<Progress>('ai://dependency-progress', event => {
    const value = event.payload;
    progress.hidden = false;
    progressStage.textContent = value.done
      ? (value.success ? tr('安装完成', 'Install finished') : tr('安装失败', 'Install failed'))
      : value.phase === 'download' ? tr('正在下载…', 'Downloading…') : tr('安装器运行中…', 'Installer running…');
    log.textContent += value.line + '\n';
    log.scrollTop = log.scrollHeight;
  });
  await render();
}
