// v0.3.2：按文件类型整理的静态能力表，供 AI 介绍应用功能与语法使用。
export type Capability = {
  kind: string;
  label: string;
  openable: boolean;
  editable: boolean;
  features: string[];
  panels: string[];
  syntax?: string[];
};

export const CAPABILITIES: Record<string, Capability> = {
  markdown: {
    kind: 'markdown', label: 'Markdown 文档', openable: true, editable: true,
    features: ['源码 / 渲染双栏', 'CommonMark + GFM 表格、任务列表、脚注', '行内公式 $...$ 与独立公式 $$...$$', '图片粘贴与资源复制', '导出 Word / PDF / HTML', '大纲导航与搜索替换'],
    panels: ['文件列表', '大纲', '渲染页', 'AI 助手'],
    syntax: ['标题 #', '强调 **粗体** / *斜体*', '列表 - / 1.', '表格 | a | b |', '数学 $x^2$ / $$...$$', '代码围栏 ```'],
  },
  tex: {
    kind: 'tex', label: 'TeX 工程', openable: true, editable: true,
    features: ['latexmk 多遍编译与 PDF 预览', '问题面板与日志面板', 'SyncTeX 正反向定位', '结构与符号面板', '图片管理', '编译产物导出/清理'],
    panels: ['TeX 源码', 'PDF 预览', '大纲/结构', '图片管理', '问题', '日志'],
    syntax: ['\\documentclass', '\\begin{document} ... \\end{document}', '行内公式 $...$ 成对出现', '独立公式 \\begin{equation}...\\end{equation}', '\\includegraphics{...}'],
  },
  html: { kind: 'html', label: 'HTML', openable: true, editable: true, features: ['源码编辑', '沙箱预览', '刷新预览'], panels: ['源码', '预览'] },
  pdf: { kind: 'pdf', label: 'PDF', openable: true, editable: false, features: ['只读预览', '翻页', '目录/缩略图'], panels: ['PDF 预览'] },
  image: { kind: 'image', label: '图片', openable: true, editable: false, features: ['缩放', '旋转', '适应窗口'], panels: ['图片预览'] },
  table: { kind: 'table', label: 'CSV / 表格', openable: true, editable: true, features: ['表格查看', 'CSV 编辑', 'XLSX 只读'], panels: ['表格'] },
  notebook: { kind: 'notebook', label: 'Notebook', openable: true, editable: false, features: ['只读单元格渲染'], panels: ['Notebook'] },
  audio: { kind: 'audio', label: '音频', openable: true, editable: false, features: ['播放'], panels: ['媒体'] },
  video: { kind: 'video', label: '视频', openable: true, editable: false, features: ['播放'], panels: ['媒体'] },
  code: { kind: 'code', label: '代码文件', openable: true, editable: true, features: ['代码高亮', '只读/编辑'], panels: ['代码'] },
};

export function capabilitiesFor(kind: string): Capability | null { return CAPABILITIES[kind] ?? CAPABILITIES.code ?? null; }
