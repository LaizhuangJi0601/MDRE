// v0.3.4：AI 运行态的结构化投影。
// 主窗口把真实文档/面板/编译/AI 状态交给 RuntimeStateProjector，这里生成 MCP 发布的唯一事实源：
// schemaVersion / revision / updatedAt / workspace / documents / active / ui / jobs / ai / lastAction 等。
// 只投影明确字段：不把文档全文、设置缓存或任意扩展字段带出去；preview 有固定上限。
export const RUNTIME_STATE_SCHEMA_VERSION = 1;
export const RUNTIME_PREVIEW_LIMIT = 200;

export type RuntimeOutlineEntry = { level: number; text: string; line: number };

export type RuntimeTexProblem = { severity?: string; file?: string; line?: number; message: string };

// 与 auxview.aiTexDiagnostics() 的形状一致；log/problems 保留在内存状态里供旧编译工具读取。
export type RuntimeTexFile = {
  path: string;
  engine: string;
  success: boolean | null;
  problems: RuntimeTexProblem[];
  log: string;
  lastCompiledAt: number;
  outputDir: string;
  running: boolean;
};

export type RuntimeSelection = { from: number; to: number; active?: string };

export type RuntimeDocumentInput = {
  id: string;
  title: string;
  path: string | null;
  kind: string;
  dirty: boolean;
  active: boolean;
  readOnly: boolean;
  readOnlyReason?: string | null;
  mode?: string;
  saveState?: string;
  encoding?: string;
  // 以下只在本进程内用于计算 cursor/selection/preview，不会被原样发布。
  source?: string;
  selection?: RuntimeSelection;
  extraState?: Record<string, unknown>;
};

export type RuntimeUiInput = {
  sidebarVisible?: boolean;
  sidebarTab?: string | null;
  viewMode?: string;
  sourceVisible?: boolean;
  activeKind?: string | null;
  aiPanelOpen?: boolean;
  theme?: string;
  dialogs?: string[];
  toolbarVisible?: boolean;
};

export type RuntimeAiInput = {
  enabled?: boolean;
  open?: boolean;
  state?: string;
  stateLabel?: string;
  model?: string | null;
  permission?: string;
};

export type RuntimeStateInput = {
  permissionMode: string;
  dangerConfirm: string;
  workspaceRoot: string | null;
  documents: RuntimeDocumentInput[];
  outline: { activePath: string | null; byPath: Record<string, RuntimeOutlineEntry[]> };
  images: unknown[];
  panels: Record<string, boolean>;
  ui: RuntimeUiInput & Record<string, unknown>;
  settings: Record<string, unknown>;
  capabilities: unknown;
  tex: { files: RuntimeTexFile[] };
  ai?: RuntimeAiInput;
  runtime?: { sheet?: { name: string; index: number } | null };
};

export type RuntimeDocumentDetail = {
  id: string;
  title: string;
  path: string | null;
  kind: string;
  active: boolean;
  dirty: boolean;
  saveState: string;
  readOnly: boolean;
  readOnlyReason: string | null;
  mode: string;
  encoding: string;
  cursor: { line: number; column: number; offset: number };
  selection: {
    from: number;
    to: number;
    length: number;
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
    active: string;
  };
  preview: { text: string; truncated: boolean; totalChars: number };
  state: Record<string, unknown>;
};

export type RuntimeActionReceipt = {
  ok: boolean;
  action: string;
  target: string | null;
  beforeRevision: number;
  afterRevision: number | null;
  effect: string;
  result?: unknown;
  error?: string;
  jobId?: string;
  running?: boolean;
  at: number;
};

export type RuntimePendingJob = { jobId: string; action: string; path: string | null; engine?: string | null };

function sameRuntimePath(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const normalize = (value: string) => value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
}

function safeNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampOffset(value: unknown, length: number): number {
  return Math.max(0, Math.min(length, Math.floor(safeNumber(value, 0))));
}

function positionAt(source: string, offset: number): { line: number; column: number; offset: number } {
  let line = 1;
  let lineStart = 0;
  const end = Math.min(offset, source.length);
  for (let index = 0; index < end; index++) {
    if (source.charCodeAt(index) === 10) { line++; lineStart = index + 1; }
  }
  return { line, column: offset - lineStart + 1, offset };
}

function previewOf(source: string): { text: string; truncated: boolean; totalChars: number } {
  let text = source.slice(0, RUNTIME_PREVIEW_LIMIT);
  // 不在代理对中间截断，避免产生无法编码的孤立代理项。
  if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return { text, truncated: source.length > RUNTIME_PREVIEW_LIMIT, totalChars: source.length };
}

function texProblemCounts(problems: RuntimeTexProblem[] | undefined): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const problem of problems ?? []) {
    if (problem?.severity === 'error') errors++;
    else if (problem?.severity === 'warning') warnings++;
  }
  return { errors, warnings };
}

export function buildRuntimeDocument(
  input: RuntimeDocumentInput,
  context: { texFiles: RuntimeTexFile[]; sheet?: { name: string; index: number } | null },
): RuntimeDocumentDetail {
  const source = typeof input.source === 'string' ? input.source : '';
  const length = source.length;
  const rawFrom = clampOffset(input.selection?.from, length);
  const rawTo = clampOffset(input.selection?.to, length);
  const from = Math.min(rawFrom, rawTo);
  const to = Math.max(rawFrom, rawTo);
  const start = positionAt(source, from);
  const end = positionAt(source, to);
  const readOnly = !!input.readOnly;
  const mode = input.mode ?? (readOnly ? 'read' : 'edit');
  const saveState = input.saveState ?? (input.dirty ? 'pending' : input.path ? 'saved' : 'unbound');
  let state: Record<string, unknown> = { kind: input.kind, ...(input.extraState ?? {}) };
  if (input.kind === 'tex') {
    const tex = context.texFiles.find(entry => sameRuntimePath(entry.path, input.path));
    const counts = texProblemCounts(tex?.problems);
    state = {
      kind: 'tex',
      status: tex ? (tex.running ? 'compiling' : tex.success === true ? 'success' : tex.success === false ? 'error' : 'idle') : 'idle',
      running: !!tex?.running,
      success: tex?.success ?? null,
      engine: tex?.engine ?? null,
      errorCount: counts.errors,
      warningCount: counts.warnings,
      problemCount: (tex?.problems ?? []).length,
      lastCompiledAt: tex?.lastCompiledAt ?? 0,
      outputDir: tex?.outputDir ?? null,
    };
  } else if (input.kind === 'sheet' || input.kind === 'csv') {
    state = { ...state, sheet: input.active ? context.sheet ?? null : null };
  }
  return {
    id: String(input.id ?? ''),
    title: String(input.title ?? ''),
    path: input.path ?? null,
    kind: String(input.kind ?? 'markdown'),
    active: !!input.active,
    dirty: !!input.dirty,
    saveState: String(saveState),
    readOnly,
    readOnlyReason: input.readOnlyReason ?? (readOnly ? 'read-only' : null),
    mode: String(mode),
    encoding: String(input.encoding ?? 'utf-8'),
    cursor: end,
    selection: {
      from, to, length: to - from,
      startLine: start.line, startColumn: start.column,
      endLine: end.line, endColumn: end.column,
      active: String(input.selection?.active ?? 'source'),
    },
    preview: previewOf(source),
    state,
  };
}

// 动作回执里保留动作自身的返回值，但限制体积（例如编译日志只保留尾部摘要）。
export function summarizeActionResult(result: unknown): unknown {
  if (result === undefined || result === null) return null;
  let json = '';
  try { json = JSON.stringify(result) ?? ''; } catch { return { summary: String(result), truncated: true }; }
  if (json.length <= 4000) return result;
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    const reduced: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      if (typeof value === 'string' && value.length > 1000) {
        reduced[key] = { truncated: true, length: value.length, tail: value.slice(-600) };
      } else if (Array.isArray(value) && value.length > 50) {
        reduced[key] = { truncated: true, count: value.length, items: value.slice(0, 50) };
      } else {
        reduced[key] = value;
      }
    }
    let reducedJson = '';
    try { reducedJson = JSON.stringify(reduced) ?? ''; } catch { reducedJson = ''; }
    if (reducedJson && reducedJson.length <= 8000) return reduced;
  }
  return { truncated: true, length: json.length, preview: json.slice(0, 2000) };
}

export class RuntimeStateProjector {
  private revision = 0;
  private lastAction: RuntimeActionReceipt | null = null;
  private jobs: RuntimePendingJob[] = [];
  private finishedJobs = new Set<string>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  currentRevision(): number { return this.revision; }

  lastActionReceipt(): RuntimeActionReceipt | null {
    return this.lastAction ? { ...this.lastAction } : null;
  }

  addJob(job: RuntimePendingJob): void {
    this.jobs = this.jobs.filter(entry => entry.jobId !== job.jobId).concat([job]);
  }

  finishJob(jobId: string, ok: boolean, result?: unknown, errorMessage?: string): boolean {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter(entry => entry.jobId !== jobId);
    this.finishedJobs.add(jobId);
    if (this.finishedJobs.size > 64) {
      const oldest = this.finishedJobs.values().next().value;
      if (oldest) this.finishedJobs.delete(oldest);
    }
    if (this.lastAction?.jobId === jobId) {
      this.lastAction = {
        ...this.lastAction,
        running: false,
        effect: ok ? `${this.lastAction.effect}（任务已结束，结果见 jobs.tex）` : `${this.lastAction.effect}（任务结束，详见 jobs.tex）`,
        ...(ok && result !== undefined ? { result: summarizeActionResult(result) } : {}),
        ...(!ok && errorMessage ? { error: errorMessage } : {}),
        afterRevision: null,
      };
    }
    return this.jobs.length !== before;
  }

  recordAction(input: {
    ok: boolean;
    action: string;
    target: string | null;
    beforeRevision: number;
    effect: string;
    result?: unknown;
    error?: string;
    jobId?: string;
    running?: boolean;
  }): RuntimeActionReceipt {
    // 短任务可能在 recordAction 之前就已完成（800ms 超时与完成同一轮事件循环的竞态），
    // 此时不能把 running 记成 true。
    const finished = !!input.jobId && this.finishedJobs.has(input.jobId);
    if (input.jobId) this.finishedJobs.delete(input.jobId);
    const running = finished ? false : input.running;
    const effect = finished ? `${input.effect}（任务已结束，结果见 jobs.tex）` : input.effect;
    const receipt: RuntimeActionReceipt = {
      ok: input.ok,
      action: input.action,
      target: input.target,
      beforeRevision: input.beforeRevision,
      afterRevision: null,
      effect,
      ...(input.result !== undefined ? { result: summarizeActionResult(input.result) } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.jobId ? { jobId: input.jobId } : {}),
      ...(running !== undefined ? { running } : {}),
      at: this.now(),
    };
    this.lastAction = receipt;
    return { ...receipt };
  }

  // 每次发布生成新的 revision/updatedAt；连续快照之间 revision 单调递增。
  next(input: RuntimeStateInput): Record<string, unknown> {
    this.revision += 1;
    this.updatedAt = this.now();
    const texFiles = Array.isArray(input.tex?.files) ? input.tex.files : [];
    const nativeRunning = texFiles.some(entry => entry.running);
    const activeJobs = texFiles.filter(entry => entry.running).map(entry => ({ path: entry.path, engine: entry.engine }));
    const pendingActive = this.jobs.map(job => ({ jobId: job.jobId, path: job.path, engine: job.engine ?? null }));
    const running = nativeRunning || pendingActive.length > 0;
    const documents = input.documents.map(doc => buildRuntimeDocument(doc, {
      texFiles,
      sheet: input.runtime?.sheet ?? null,
    }));
    const active = documents.find(doc => doc.active) ?? null;
    const panels = { ...(input.panels ?? {}) };
    const uiInput = input.ui ?? {};
    const aiInput = input.ai ?? {};
    const viewMode = String(uiInput.viewMode ?? active?.mode ?? 'edit');
    const sidebarVisible = typeof uiInput.sidebarVisible === 'boolean'
      ? uiInput.sidebarVisible
      : !!(panels.files || panels.outline || panels.images);
    const sidebarTab = uiInput.sidebarTab ?? (panels.images ? 'images' : panels.outline ? 'outline' : 'files');
    const dialogs = Array.isArray(uiInput.dialogs)
      ? [...new Set(uiInput.dialogs.filter(item => typeof item === 'string' && item.length > 0))].slice(0, 20)
      : [];
    const aiOpen = typeof aiInput.open === 'boolean' ? aiInput.open : !!uiInput.aiPanelOpen;
    const aiEnabled = typeof aiInput.enabled === 'boolean'
      ? aiInput.enabled
      : input.settings?.ai_enabled === true;
    const aiState = String(aiInput.state ?? 'unknown');
    const ui: Record<string, unknown> = {
      sidebarVisible,
      sidebarTab,
      view: viewMode,
      viewMode,
      sourceVisible: uiInput.sourceVisible ?? false,
      activeKind: uiInput.activeKind ?? active?.kind ?? null,
      aiPanelOpen: aiOpen,
      compileRunning: running,
      theme: uiInput.theme ?? 'light',
      dialogs,
    };
    if (typeof uiInput.toolbarVisible === 'boolean') ui.toolbarVisible = uiInput.toolbarVisible;
    if (this.lastAction && this.lastAction.afterRevision === null) {
      this.lastAction = { ...this.lastAction, afterRevision: this.revision };
    }
    return {
      schemaVersion: RUNTIME_STATE_SCHEMA_VERSION,
      revision: this.revision,
      updatedAt: this.updatedAt,
      permissionMode: String(input.permissionMode ?? 'read-only'),
      dangerConfirm: String(input.dangerConfirm ?? 'workspace'),
      workspace: { root: input.workspaceRoot ?? null },
      documents: { count: documents.length, items: documents },
      active,
      activePath: active?.path ?? null,
      ui,
      panels,
      jobs: {
        tex: {
          running,
          count: texFiles.length,
          active: [...activeJobs, ...pendingActive],
          files: texFiles,
        },
      },
      ai: {
        enabled: aiEnabled,
        open: aiOpen,
        state: aiState,
        stateLabel: String(aiInput.stateLabel ?? ''),
        model: aiInput.model ?? null,
        permission: aiInput.permission ?? String(input.permissionMode ?? 'read-only'),
        running: aiState === 'running',
      },
      settings: input.settings ?? {},
      capabilities: input.capabilities ?? {},
      outline: input.outline ?? { activePath: null, byPath: {} },
      images: input.images ?? [],
      lastAction: this.lastAction,
    };
  }

  private updatedAt = 0;
}
