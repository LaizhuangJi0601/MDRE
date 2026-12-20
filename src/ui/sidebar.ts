import { settings, saveSettings } from '../persistence/settings';
import { icon } from './icons';

export function setupSidebar(fail: (reason: unknown) => void) {
  const panel = document.getElementById('outline-panel')!, handle = document.getElementById('sidebar-resizer')!;
  const collapseButton = document.getElementById('outline-collapse')!;
  let width = settings().sidebar_width, ratio = settings().file_list_ratio;
  const applyWidth = (value: number) => {
    width = Math.max(180, Math.min(420, value));
    document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
    handle.setAttribute('aria-valuenow', String(Math.round(width)));
  };
  const applyRatio = (value: number) => {
    ratio = Math.max(20, Math.min(80, value));
    // 三个页签共用同一个“已打开文档”高度；切换页签只改变上方内容，不参与下方布局重排。
    panel.style.setProperty('--files-fr', String(ratio)); panel.style.setProperty('--opened-fr', String(100 - ratio));
    panel.style.setProperty('--opened-height', `${100 - ratio}%`);
    document.getElementById('file-list-divider')?.setAttribute('aria-valuenow', String(Math.round(ratio)));
  };
  const collapsed = () => {
    const on = settings().outline_collapsed;
    panel.classList.toggle('outline-collapsed', on);
    collapseButton.innerHTML = icon(on ? 'chevronDown' : 'chevronUp');
    collapseButton.setAttribute('aria-expanded', String(!on));
    collapseButton.setAttribute('aria-label', on ? '展开大纲' : '折叠大纲');
    collapseButton.dataset.tooltip = on ? '展开大纲' : '折叠大纲';
  };
  handle.onpointerdown = event => { event.preventDefault(); handle.setPointerCapture(event.pointerId); };
  handle.onpointermove = event => { if (handle.hasPointerCapture(event.pointerId)) applyWidth(event.clientX - panel.getBoundingClientRect().left); };
  handle.onpointerup = event => { handle.releasePointerCapture(event.pointerId); void saveSettings({ sidebar_width: Math.round(width) }).catch(fail); };
  handle.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
    event.preventDefault(); applyWidth(event.key === 'Home' ? 216 : width + (event.key === 'ArrowRight' ? 10 : -10));
    void saveSettings({ sidebar_width: Math.round(width) }).catch(fail);
  };
  const divider = document.getElementById('file-list-divider');
  if (divider) {
    divider.onpointerdown = event => { event.preventDefault(); divider.setPointerCapture(event.pointerId); };
    divider.onpointermove = event => {
      if (!divider.hasPointerCapture(event.pointerId)) return;
      const opened = document.getElementById('opened-files')!.getBoundingClientRect();
      const height = panel.getBoundingClientRect().height;
      if (height > 0) applyRatio(100 - (opened.bottom - event.clientY) / height * 100);
    };
    divider.onpointerup = event => { divider.releasePointerCapture(event.pointerId); void saveSettings({ file_list_ratio: Math.round(ratio) }).catch(fail); };
    divider.onkeydown = event => {
      if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key)) return;
      event.preventDefault(); applyRatio(event.key === 'Home' ? 60 : ratio + (event.key === 'ArrowDown' ? 5 : -5));
      void saveSettings({ file_list_ratio: Math.round(ratio) }).catch(fail);
    };
  }
  const visibility = () => document.body.classList.toggle('sidebar-hidden', panel.hidden);
  new MutationObserver(visibility).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  visibility(); applyWidth(width); applyRatio(ratio); collapsed();
  return { refresh() { applyWidth(settings().sidebar_width); applyRatio(settings().file_list_ratio); collapsed(); }, collapse() {
    void saveSettings({ outline_collapsed: !settings().outline_collapsed }).then(collapsed).catch(fail);
  } };
}
