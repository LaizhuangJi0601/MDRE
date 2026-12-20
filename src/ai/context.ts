// v0.3.2：任务上下文包。大段内容写入工作区 .markflow/context/<taskId>.md，
// 任务消息只引用该文件路径，避免把整篇文档塞进 ACP 提示词。
import { invoke } from '@tauri-apps/api/core';

export type AiDocumentInfo = { title: string; path: string | null; kind: string; source: string; dirty: boolean };
export type TexProblem = { severity?: string; line?: number; column?: number; message: string; file?: string };
export type TexTaskContext = { path: string; problems: TexProblem[]; logTail: string; around: string; engine?: string };
export type TemplateContext = { name: string; dir: string; entry: string; scope: string };

export type ContextInput = {
  taskKind: string;
  taskTitle: string;
  workspace: string;
  instruction: string;
  document?: AiDocumentInfo | null;
  selection?: string | null;
  tex?: TexTaskContext | null;
  template?: TemplateContext | null;
  outputDir?: string | null;
  allowFiles?: string[];
  extra?: string | null;
  language?: string;
};

// 单次上下文文件上限 8 MB；正文超过 400k 字符时截断并在文件里注明。
const MAX_DOCUMENT_CHARS = 400_000;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.2);
}

function sanitizeMarkdownText(text: string): string {
  // 上下文文件用围栏包住正文，避免正文里的 ``` 提前结束代码块。
  return text.replace(/```/g, '``\u200b`');
}

export function buildContextMarkdown(input: ContextInput): string {
  const lines: string[] = [];
  lines.push(`# MarkFlow AW 任务上下文`, '');
  lines.push(`- 任务类型：${input.taskKind}`, `- 任务名称：${input.taskTitle}`, `- 工作区：${input.workspace}`);
  if (input.document?.path) lines.push(`- 当前文档：${input.document.path}`);
  else lines.push(`- 当前文档：${input.document?.title ?? '（无）'}`);
  if (input.outputDir) lines.push(`- 输出目录：${input.outputDir}`);
  if (input.template) lines.push(`- 期刊模板：${input.template.name}（${input.template.scope}）`, `- 模板目录：${input.template.dir}`, `- 模板入口：${input.template.entry}`);
  if (input.allowFiles?.length) lines.push(`- 允许修改的文件：`, ...input.allowFiles.map(file => `  - ${file}`));
  if (input.language) lines.push(`- 输出语言：${input.language}`);
  lines.push('', '## 任务要求', '', input.instruction.trim() || '（无额外说明）', '');
  if (input.selection) {
    lines.push('## 当前选区', '', '```text', sanitizeMarkdownText(input.selection), '```', '');
  }
  if (input.tex) {
    lines.push('## TeX 编译问题', '');
    if (input.tex.problems.length) {
      for (const problem of input.tex.problems.slice(0, 60)) {
        lines.push(`- ${problem.file ? `${problem.file}:` : ''}${problem.line ?? '?'}${problem.severity ? ` [${problem.severity}]` : ''} ${problem.message}`);
      }
    } else lines.push('（问题列表为空）');
    if (input.tex.logTail) { lines.push('', '## 编译日志尾部', '', '```text', sanitizeMarkdownText(input.tex.logTail), '```'); }
    if (input.tex.around) { lines.push('', '## 出错行附近源码', '', '```tex', sanitizeMarkdownText(input.tex.around), '```'); }
    lines.push('');
  }
  if (input.extra) { lines.push('## 附加材料', '', input.extra, ''); }
  if (input.document?.source) {
    const source = input.document.source;
    const truncated = source.length > MAX_DOCUMENT_CHARS;
    lines.push('## 当前文档全文', '', truncated ? `（正文 ${source.length} 字符，已截断到前 ${MAX_DOCUMENT_CHARS} 字符；需要更多内容请直接用文件工具读取 ${input.document.path ?? '工作区文件'}）` : '', '');
    lines.push('```markdown', sanitizeMarkdownText(truncated ? source.slice(0, MAX_DOCUMENT_CHARS) : source), '```', '');
  }
  return lines.join('\n');
}

// 由 Rust 写入工作区 .markflow/context/<taskId>.md；Rust 侧校验工作区绝对路径与大小。
export async function prepareContextFile(workspace: string, taskId: string, markdown: string): Promise<string> {
  return invoke<string>('ai_context_prepare', { workspace, taskId, content: markdown });
}

export async function cleanupContextFiles(workspace: string): Promise<void> {
  await invoke('ai_context_cleanup', { workspace }).catch(() => {});
}

// 任务消息只包含规则与上下文文件引用，正文在上下文文件里。
export function buildTaskMessage(input: { contextPath: string; workspace: string; instruction: string; allowFiles?: string[]; limits?: string[] }): string {
  const allowed = (input.allowFiles ?? []).filter(Boolean);
  const fileRule = allowed.length
    ? `只修改上下文列出的允许文件：${allowed.join('、')}；需要新增文件时只能写入上下文指定的输出目录。`
    : '没有预先限定的文件白名单：可在工作区内创建或修改任务所需的文件，但不要改动与任务无关的文件。';
  const lines = [
    '你是 MarkFlow AW 的 AI 助手。请先读取任务上下文文件：',
    input.contextPath,
    '',
    `工作区：${input.workspace}`,
    '',
    '执行规则：',
    '1. 先完整读取上下文文件，再按其中“任务要求”执行。',
    `2. ${fileRule}`,
    '3. 不要修改期刊模板目录中的原始模板文件，需要时复制到输出目录再改。',
    '4. 不要运行会弹出交互窗口或需要人工审批的命令；不要访问网络上传任何内容。',
    '5. 不要询问确认，直接执行；确实无法继续时停止并说明原因。',
    '6. 完成后用中文简要说明：做了什么、修改/新增了哪些文件（完整路径）。',
    '',
    input.instruction,
  ];
  if (input.limits?.length) lines.push('', ...input.limits);
  return lines.join('\n');
}
