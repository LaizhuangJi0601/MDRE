// v0.3.2：MCP 应用状态发布与动作执行。
// Rust 侧运行本机 MCP 服务；前端在状态变化时发布快照，并执行 AI 通过 MCP 发起的应用动作。
// v0.3.4：状态改为 runtime-state.ts 投影出的结构化运行态 JSON；动作返回带 revision 的接收回执。
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { CAPABILITIES } from './capabilities';
import {
  RuntimeStateProjector,
  type RuntimeActionReceipt,
  type RuntimeDocumentInput,
  type RuntimeStateInput,
  type RuntimeTexFile,
} from './runtime-state';

export type { RuntimeStateInput } from './runtime-state';
export type McpDocument = RuntimeDocumentInput;
export type McpTexState = RuntimeTexFile;
export type McpOutlineEntry = { level: number; text: string; line: number };
export type McpImage = { document: string; index: number; name: string; command: string; path: string; exists: boolean };
export type McpProblem = { severity?: string; file?: string; line?: number; message: string };
export type McpStateSnapshot = RuntimeStateInput;

export type McpActions = {
  openDocument(path: string): Promise<unknown>;
  activateDocument(path: string): Promise<unknown>;
  saveDocument(path?: string): Promise<unknown>;
  closeDocument(path?: string): Promise<unknown>;
  setPanel(panel: string, visible: boolean): Promise<unknown>;
  setViewMode(mode: string): Promise<unknown>;
  revealEditor(path: string, line: number, column?: number): Promise<unknown>;
  compileTex(path: string, engine?: string, shellEscape?: boolean): Promise<unknown>;
  cleanArtifacts(path: string): Promise<unknown>;
  exportArtifacts(path: string, outputDir?: string): Promise<unknown>;
  setTexEngine(engine: string): Promise<unknown>;
  syncTex(path: string, line: number, column?: number): Promise<unknown>;
  createFile(path: string): Promise<unknown>;
  createFolder(path: string): Promise<unknown>;
  renameFile(from: string, to: string): Promise<unknown>;
  revealFile(path: string): Promise<unknown>;
  deleteFile(path: string): Promise<unknown>;
};

export type McpDeps = {
  snapshot: () => RuntimeStateInput;
  actions: McpActions;
  confirm: (tool: string, args: Record<string, unknown>) => Promise<boolean>;
  status: (text: string) => void;
  fail: (reason: unknown) => void;
};

let deps: McpDeps | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

// 串行发布：上一次发布未结束时不能直接丢弃新的发布请求（否则 MCP 会一直读到旧状态）。
// 每次执行到队列头部时才取快照，因此连续调用最终发布的一定是最新状态；await 返回时该次快照已写入 Rust。
export function createMcpStatePublisher(publish: (state: Record<string, unknown>) => Promise<void>, state: () => Record<string, unknown>) {
  let chain: Promise<void> = Promise.resolve();
  return (): Promise<void> => {
    chain = chain.then(async () => {
      try { await publish(state()); }
      catch (reason) { console.error('MCP 状态发布失败', reason); }
    });
    return chain;
  };
}

const projector = new RuntimeStateProjector();

// 动作回执与编译任务都依赖“本次发布是否成功”，所以记录最后一次发布的错误供动作流程核对。
let lastPublishError: unknown = null;

function fullState(): Record<string, unknown> {
  if (!deps) return {};
  try {
    lastPublishError = null;
    return projector.next(deps.snapshot());
  } catch (reason) {
    lastPublishError = reason;
    throw reason;
  }
}

const enqueuePublish = createMcpStatePublisher(
  async state => {
    try {
      await invoke('ai_mcp_publish_state', { value: state });
      lastPublishError = null;
    } catch (reason) {
      lastPublishError = reason;
      throw reason;
    }
  },
  fullState,
);

export function publishMcpState(): Promise<void> {
  if (!deps) return Promise.resolve();
  // 权限模式由主窗口设置提供，避免状态发布与设置读取不同步。
  return enqueuePublish();
}

export function scheduleMcpState(): void {
  clearTimeout(timer);
  timer = setTimeout(() => { void publishMcpState(); }, 250);
}

export function refreshMcpStatePermission(mode: string): void {
  if (!deps) return;
  scheduleMcpState();
  void mode;
}

async function execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
  if (!deps) throw new Error('MCP 前端尚未初始化');
  const actions = deps.actions;
  const path = typeof args.path === 'string' ? args.path : '';
  switch (tool) {
    case 'open_document': return actions.openDocument(path);
    case 'activate_document': return actions.activateDocument(path);
    case 'save_document': return actions.saveDocument(path || undefined);
    case 'close_document': return actions.closeDocument(path || undefined);
    case 'set_panel': return actions.setPanel(String(args.panel ?? ''), Boolean(args.visible));
    case 'set_view_mode': return actions.setViewMode(String(args.mode ?? ''));
    case 'reveal_editor': return actions.revealEditor(path, Number(args.line ?? 1), typeof args.column === 'number' ? args.column : undefined);
    case 'compile_tex': return actions.compileTex(path, typeof args.engine === 'string' ? args.engine : undefined, typeof args.shell_escape === 'boolean' ? args.shell_escape : undefined);
    case 'clean_tex_artifacts': return actions.cleanArtifacts(path);
    case 'export_tex_artifacts': return actions.exportArtifacts(path, typeof args.output_dir === 'string' ? args.output_dir : undefined);
    case 'set_tex_engine': return actions.setTexEngine(String(args.engine ?? ''));
    case 'sync_tex': return actions.syncTex(path, Number(args.line ?? 1), typeof args.column === 'number' ? args.column : undefined);
    case 'create_file': return actions.createFile(path);
    case 'create_folder': return actions.createFolder(path);
    case 'rename_file': return actions.renameFile(String(args.from ?? ''), String(args.to ?? ''));
    case 'reveal_file': return actions.revealFile(path);
    case 'delete_file': return actions.deleteFile(path);
    default: throw new Error(`未知的应用动作：${tool}`);
  }
}

const EFFECTS: Record<string, string> = {
  open_document: '已打开文档',
  activate_document: '已切换激活文档',
  save_document: '已保存文档',
  close_document: '已关闭文档',
  set_panel: '已更新面板可见性',
  set_view_mode: '已切换编辑/阅读模式',
  reveal_editor: '已定位到编辑器位置',
  compile_tex: 'TeX 编译完成',
  clean_tex_artifacts: '已清理 TeX 预览产物',
  export_tex_artifacts: '已导出 TeX 产物',
  set_tex_engine: '已设置 TeX 编译引擎',
  sync_tex: '已执行 SyncTeX 定位',
  create_file: '已创建文件',
  create_folder: '已创建文件夹',
  rename_file: '已重命名/移动文件',
  reveal_file: '已在文件管理器中显示文件',
  delete_file: '已删除文件或文件夹',
};

export function actionTarget(tool: string, args: Record<string, unknown>): string | null {
  if (tool === 'set_panel') return `${String(args.panel ?? '')}=${args.visible ? 'true' : 'false'}`;
  if (tool === 'set_view_mode') return String(args.mode ?? '');
  if (tool === 'set_tex_engine') return String(args.engine ?? '');
  if (tool === 'rename_file') return `${String(args.from ?? '')} -> ${String(args.to ?? '')}`;
  if (typeof args.path === 'string' && args.path) return args.path;
  return null;
}

const COMPILE_ACTION_WAIT_MS = 800;
const PENDING = Symbol('pending');

// 等待到多；超时返回 PENDING，但底层动作继续运行并由回调补发最新状态。
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof PENDING> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(PENDING);
    }, ms);
    promise.then(value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, reason => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(reason);
    });
  });
}

function newJobId(): string {
  try { return `tex-${crypto.randomUUID().slice(0, 8)}`; }
  catch { return `tex-${Date.now().toString(36)}-${Math.floor(Math.random() * 0xffff).toString(16)}`; }
}

type PerformedAction = {
  result: unknown;
  effect?: string;
  jobId?: string;
  running?: boolean;
  ok?: boolean;
  error?: string;
};

async function performAction(tool: string, args: Record<string, unknown>): Promise<PerformedAction> {
  // 编译可能持续数十秒：先只等待一小段时间；仍在运行则返回 jobId/running，稍后由事件驱动刷新状态。
  if (tool !== 'compile_tex') return { result: await execute(tool, args) };
  const target = actionTarget(tool, args);
  const engine = typeof args.engine === 'string' && args.engine ? args.engine : null;
  const operation = Promise.resolve().then(() => execute(tool, args));
  const outcome = await settleWithin(operation, COMPILE_ACTION_WAIT_MS);
  if (outcome !== PENDING) {
    const failed = outcome && typeof outcome === 'object' && (outcome as { success?: unknown }).success === false;
    return failed
      ? { result: outcome, ok: false, effect: 'TeX 编译失败，请查看 jobs、问题与日志', error: String((outcome as { error?: unknown }).error ?? 'TeX 编译未成功。') }
      : { result: outcome, ok: true };
  }
  const jobId = newJobId();
  projector.addJob({ jobId, action: tool, path: target, engine });
  // 后台任务收尾：移除临时任务、把结果写回 lastAction 并发布最新 jobs.tex；失败同样要发布结束状态，避免一直显示 running。
  void operation.then(result => {
    const failed = !!result && typeof result === 'object' && (result as { success?: unknown }).success === false;
    projector.finishJob(jobId, !failed, result, failed ? String((result as { error?: unknown }).error ?? 'TeX 编译未成功。') : undefined);
    void publishMcpState();
  }, reason => {
    const message = String(reason instanceof Error ? reason.message : reason);
    projector.finishJob(jobId, false, undefined, message);
    void publishMcpState();
  });
  return {
    result: { started: true, running: true, jobId, path: target, engine },
    effect: 'TeX 编译已开始，仍在运行；完成后结果会写入 jobs.tex，可用 get_app_state 查询',
    jobId,
    running: true,
  };
}

async function settleActionFailure(tool: string, args: Record<string, unknown>, beforeRevision: number, message: string): Promise<void> {
  try {
    projector.recordAction({ ok: false, action: tool, target: actionTarget(tool, args), beforeRevision, effect: '动作失败', error: message, running: false });
    await publishMcpState();
  } catch { /* 失败回执发布失败不覆盖原始错误 */ }
}

async function handleAction(requestId: string, tool: string, args: Record<string, unknown>, requireConfirm: boolean): Promise<void> {
  if (!deps) return;
  if (requireConfirm) {
    const accepted = await deps.confirm(tool, args);
    if (!accepted) {
      const message = '用户取消了该危险动作';
      await settleActionFailure(tool, args, projector.currentRevision(), message);
      await invoke('ai_mcp_action_result', { requestId, ok: false, error: message });
      return;
    }
  }
  // 先冲掉排队中的旧发布，再记录动作前 revision，保证回执中的 beforeRevision 与 AI 看到的状态一致。
  await publishMcpState();
  if (lastPublishError) throw new Error(`动作前的应用状态发布失败：${String(lastPublishError instanceof Error ? lastPublishError.message : lastPublishError)}`);
  const beforeRevision = projector.currentRevision();
  try {
    const outcome = await performAction(tool, args);
    projector.recordAction({
      ok: outcome.ok !== false,
      action: tool,
      target: actionTarget(tool, args),
      beforeRevision,
      effect: outcome.effect ?? EFFECTS[tool] ?? '动作已完成',
      result: outcome.result,
      jobId: outcome.jobId,
      running: outcome.running,
      error: outcome.ok === false ? (outcome.error ?? '动作失败') : undefined,
    });
    // 动作可能改变文档/面板/编译状态：先把最新快照发布到 Rust，再返回回执，保证 AI 紧接着的读取能看到新状态。
    await publishMcpState();
    if (lastPublishError) throw new Error(`动作已执行，但最新应用状态发布失败：${String(lastPublishError instanceof Error ? lastPublishError.message : lastPublishError)}`);
    const stored = projector.lastActionReceipt();
    const afterRevision = stored?.afterRevision ?? projector.currentRevision();
    const receipt: RuntimeActionReceipt = stored
      ? { ...stored, afterRevision }
      : { ok: true, action: tool, target: actionTarget(tool, args), beforeRevision, afterRevision, effect: EFFECTS[tool] ?? '动作已完成', at: Date.now() };
    await invoke('ai_mcp_action_result', { requestId, ok: true, result: receipt });
  } catch (reason) {
    const message = String(reason instanceof Error ? reason.message : reason);
    // execute 本身失败时才写失败回执；若动作已执行但发布失败，不谎报失败回执覆盖 lastAction。
    if (!message.startsWith('动作已执行，但最新应用状态发布失败')) await settleActionFailure(tool, args, beforeRevision, message);
    await invoke('ai_mcp_action_result', { requestId, ok: false, error: message });
  }
}

export type McpActionRequest = { requestId: string; tool: string; arguments: Record<string, unknown>; requireConfirm: boolean };

// 供单元测试直接驱动动作流程；生产环境由 Tauri 事件触发。
export async function handleMcpActionEvent(payload: McpActionRequest): Promise<void> {
  const { requestId, tool, arguments: args, requireConfirm } = payload;
  try {
    await handleAction(requestId, tool, args ?? {}, !!requireConfirm);
  } catch (reason) {
    await invoke('ai_mcp_action_result', { requestId, ok: false, error: String(reason instanceof Error ? reason.message : reason) }).catch(() => {});
  }
}

let installed = false;
export function setupMcp(next: McpDeps): void {
  deps = next;
  if (!installed) {
    installed = true;
    void listen<McpActionRequest>('ai://mcp-action', event => { void handleMcpActionEvent(event.payload); });
  }
  scheduleMcpState();
}
