// v0.3.4：AI 面板体验层的纯函数（状态文案、权限说明、空状态入口、文件引用解析）。
// 与 DOM/ACP 解耦，便于单元测试；不会改变权限自动审批策略。

export type RunPhase = 'thinking' | 'answering' | 'tool' | 'permission' | 'stopping';
export type PanelState = 'off' | 'starting' | 'ready' | 'running' | 'error';

// 统一状态词：运行开始是“回答中”，不再使用“生成中”。
export const RUN_PHASE_TEXT: Record<RunPhase, string> = {
  thinking: '思考中',
  answering: '回答中',
  tool: '工具处理中',
  permission: '等待确认',
  stopping: '正在停止',
};

export const PANEL_STATE_TEXT = {
  off: '未启用',
  starting: '启动中',
  ready: '就绪',
  completed: '已完成',
  stopped: '已停止',
  failed: '回答失败',
  error: '错误',
} as const;

export function runPhaseText(phase: RunPhase): string { return RUN_PHASE_TEXT[phase]; }

export type PermissionChoice = { label: string; value: string | null; primary?: boolean };
export type PermissionOptionLike = { optionId: string; name: string; kind: string };

// 用用户能理解的动作替代原始工具名/kind；拒绝必须是明确的“拒绝”。
export function permissionActionLabel(kind: string, title = ''): string {
  const key = `${kind} ${title}`.toLowerCase();
  if (/delete|remove|删除/.test(key)) return '删除文件';
  if (/rename|move|移动|重命名/.test(key)) return '移动或重命名文件';
  if (/edit|write|create|patch|修改|写入|创建/.test(key)) return '修改文件';
  if (/execute|command|shell|terminal|bash|pwsh|运行/.test(key)) return '运行命令';
  if (/fetch|http|network|web|下载|联网/.test(key)) return '访问网络资源';
  if (/read|open|读取|打开/.test(key)) return '读取文件';
  if (/search|list|glob|grep|find|搜索|浏览/.test(key)) return '搜索或查看工作区';
  if (/think|思考/.test(key)) return '整理信息';
  return '执行操作';
}

const rawTargetKeys = ['path', 'file_path', 'filePath', 'file', 'target', 'directory', 'dir'];

function cleanTarget(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length > 180 ? `${cleaned.slice(0, 177)}…` : cleaned;
}

export type PermissionCopy = { title: string; detail: string; why: string };

// 确认卡只说明：做什么、影响哪里、为什么需要确认。不输出原始工具名、kind 或 JSON。
export function describePermission(toolCall: Record<string, unknown> | undefined, mode: string): PermissionCopy {
  const kind = String(toolCall?.kind ?? '');
  const title = typeof toolCall?.title === 'string' ? toolCall.title : '';
  const action = permissionActionLabel(kind, title);
  const raw = (toolCall?.rawInput ?? toolCall?.raw_input ?? toolCall?.input) as unknown;
  let target = '';
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const key of rawTargetKeys) {
      const found = cleanTarget((raw as Record<string, unknown>)[key]);
      if (found) { target = found; break; }
    }
  } else if (typeof raw === 'string' && /[\\/]|\.\w{1,8}$/.test(raw.trim()) && !/\s/.test(raw.trim())) {
    target = cleanTarget(raw);
  }
  let detail: string;
  if (action === '运行命令') {
    detail = '影响：将在当前工作区内运行一条命令，可能修改文件或启动本机程序；不会自动获得超出当前权限模式的权限。';
  } else if (action === '访问网络资源') {
    detail = '影响：将从网络读取内容；不会上传工作区文件。';
  } else if (target) {
    detail = `影响：${action} · ${target}`;
  } else if (action === '读取文件' || action === '搜索或查看工作区') {
    detail = '影响：只读取工作区内容，不修改文件。';
  } else {
    detail = `影响：${action}，范围可能涉及当前工作区中的文件。`;
  }
  const modeText: Record<string, string> = { 'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限' };
  const modeName = modeText[mode] ?? mode;
  const why = mode === 'danger-full-access'
    ? `原因：当前为「${modeName}」模式；这一步仍需要你确认后才会执行。`
    : `原因：该操作超出「${modeName}」模式的自动放行范围，需要你确认后才会越过当前限制继续。`;
  return { title: `请求确认 · ${action}`, detail, why };
}

// 无法识别的拒绝选项也一律给出明确的“拒绝”。
export function permissionChoices(options: ReadonlyArray<PermissionOptionLike>, includeFallbackReject = true): PermissionChoice[] {
  const choices: PermissionChoice[] = [];
  for (const option of options) {
    const kind = String(option.kind ?? '').toLowerCase();
    const reject = kind.includes('reject') || /拒绝|取消|deny|reject/i.test(String(option.name ?? ''));
    const allowAlways = kind.includes('always') && !reject;
    let label: string;
    if (reject) label = /always/.test(kind) ? '始终拒绝' : '拒绝';
    else if (allowAlways) label = '始终允许';
    else if (kind.includes('allow') || kind.includes('approve')) label = '允许一次';
    else label = String(option.name ?? '允许');
    if (choices.some(choice => choice.label === label)) continue;
    choices.push({ label, value: reject && !kind ? null : option.optionId, primary: !reject });
  }
  if (includeFallbackReject && !choices.some(choice => /拒绝/.test(choice.label))) {
    choices.push({ label: '拒绝', value: null });
  }
  return choices;
}

export function describeDangerConfirm(): PermissionCopy {
  return {
    title: '请求确认 · 执行应用操作',
    detail: '影响：该操作可能修改当前文档、工作区文件或应用状态。',
    why: '原因：这是由扩展发起的操作，不会静默执行；确认后才会继续。',
  };
}

export type EmptySuggestion = {
  id: string;
  label: string;
  hint: string;
  instruction: string;
  usesFixRef?: boolean;
  usesSelection?: boolean;
  usesDocument?: boolean;
};

export type EmptyContext = {
  texProblemCount: number;
  documentKind: string | null;
  hasDocument: boolean;
  selection: string;
};

// 仅当新会话无消息且存在真实上下文时给出 2-3 个可执行入口。
export function emptySuggestions(input: EmptyContext): EmptySuggestion[] {
  if (input.texProblemCount > 0) {
    return [
      { id: 'tex-analyze', label: '分析编译错误', hint: '解释出错位置与原因，先不改文件', usesFixRef: true, instruction: '请分析当前 TeX 文档的编译问题，说明出错位置、原因和建议的修复方向；先不要修改文件。' },
      { id: 'tex-fix', label: '修复编译错误', hint: '只改必要内容，改后由你手动编译', usesFixRef: true, instruction: '/fix 修复当前 TeX 文档的编译错误，只修改必要的内容。' },
    ];
  }
  const selection = input.selection.trim();
  if (input.documentKind === 'markdown' && input.hasDocument && selection) {
    return [
      { id: 'explain-selection', label: '解释选区', hint: '说明选中文字的含义与疑点', usesSelection: true, usesDocument: true, instruction: '请解释当前文档中选中的文字，说明含义与可能的疑点，简洁清晰；不要修改文件。' },
      { id: 'polish-selection', label: '润色选区', hint: '保持原意、公式与引用，直接改写文件', usesSelection: true, usesDocument: true, instruction: '请润色当前文档中选中的文字，保持原意、术语、公式、引用与 Markdown 结构，直接修改文件。' },
    ];
  }
  if (input.documentKind === 'markdown' && input.hasDocument) {
    return [
      { id: 'summarize', label: '总结当前文档', hint: '概括核心内容与要点', usesDocument: true, instruction: '请总结当前文档的核心内容，简洁清晰。' },
      { id: 'check-structure', label: '检查文档结构', hint: '检查标题层级与组织，先不改文件', usesDocument: true, instruction: '请检查当前文档的结构与组织，指出可改进之处；先不要修改文件。' },
    ];
  }
  return [];
}

export type FileCitation = { relative: string; line?: number; column?: number };

// 把工作区相对文件引用解析为安全可点击对象：支持中文/空格，拒绝绝对路径、目录穿越、协议与未知格式。
export function parseFileCitation(raw: string): FileCitation | null {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (text.length < 3 || text.length > 512) return null;
  if (/[\u0000-\u001f\u007f<>"|?*]/.test(text)) return null;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/|\\)/i.test(text)) return null;
  if (/^[A-Za-z]:[\\/]/.test(text)) return null;
  text = text.replace(/\\/g, '/');
  if (text.endsWith('/') || text.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(text) || /(^|\/)\.(\/|$)/.test(text)) return null;
  let line: number | undefined, column: number | undefined;
  const suffix = /^(.*?)(?::(\d{1,7}))(?::(\d{1,5}))?$/.exec(text);
  let path = text;
  if (suffix && suffix[1] && !/^[A-Za-z]$/.test(suffix[1])) {
    path = suffix[1];
    line = Number(suffix[2]);
    column = suffix[3] ? Number(suffix[3]) : undefined;
    if (!Number.isInteger(line) || line < 1 || (column !== undefined && (!Number.isInteger(column) || column < 1))) return null;
  }
  if (!path || path.length > 480 || path.includes('://')) return null;
  const segments = path.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..' || segment.length > 160)) return null;
  const base = segments[segments.length - 1];
  // 必须有文件扩展名，或至少是明确的多级相对路径。
  if (!/\.[A-Za-z][A-Za-z0-9]{0,11}$/.test(base) && segments.length < 2) return null;
  if (/^\./.test(base) && !base.includes('.', 1)) return null;
  if (column !== undefined) return { relative: path, line, column };
  if (line !== undefined) return { relative: path, line };
  return { relative: path };
}

// 从工作区根解析相对引用；仅用于展示建议/点击确认，不信任任意输入。
export function workspaceRelativePath(workspace: string, target: string): string | null {
  if (!workspace || !target) return null;
  const root = workspace.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const full = target.replace(/\//g, '\\');
  if (!full.toLowerCase().startsWith(root + '\\')) return null;
  const relative = full.slice(root.length + 1).replace(/\\/g, '/');
  return parseFileCitation(relative) ? relative : null;
}

export type TexDiagnosticLike = {
  path: string;
  problems: Array<{ severity?: string; message: string; file?: string; line?: number }>;
  logTail: string;
};

// TeX 修复提示只预置摘要（少量首条问题 + 少量日志尾部），完整内容由 AI 按需用 MCP 分页读取。
export function summarizeTexDiagnostics(tex: TexDiagnosticLike): string {
  const problems = tex.problems ?? [];
  const shown = problems.slice(0, 3).map(problem => `${problem.file ?? ''}${problem.line ? `:${problem.line}` : ''} ${problem.message}`.trim());
  const problemPart = shown.length
    ? `共 ${problems.length} 条问题，首 ${shown.length} 条：${shown.join('；')}${problems.length > shown.length ? `；其余 ${problems.length - shown.length} 条` : ''}`
    : '问题列表为空';
  const logLines = (tex.logTail ?? '').split(/\r?\n/).filter(line => line.trim()).slice(-12);
  let log = logLines.join('\n');
  if (log.length > 1600) log = `${log.slice(0, 1597)}…`;
  return [
    `TeX 编译诊断（${tex.path}）：${problemPart}。`,
    log ? `日志摘要（尾 ${logLines.length} 行）：\n${log}` : '日志摘要：空。',
    '完整问题与日志请在需要时用 MCP 工具按页读取，不要猜测。',
  ].join('\n');
}
