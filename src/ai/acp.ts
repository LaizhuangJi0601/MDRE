// v0.3.2：ACP v1 客户端。Rust 侧只负责进程与行级转发，JSON-RPC 语义、会话、
// 权限审批与配置项切换全部在前端完成，便于面板直接复用同一份状态。
import { invoke } from '@tauri-apps/api/core';
import { settings } from '../persistence/settings';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';

export type AcpStatus = { state: 'stopped' | 'starting' | 'running' | 'error'; pid: number | null; detail: string | null };
export type AcpConfigOptionValue = { value: string; name: string; description?: string | null };
export type AcpConfigOption = {
  id: string; name: string; description?: string | null; category?: string | null;
  type?: 'select' | 'boolean';
  currentValue?: string | boolean;
  // select 选项既可能平铺，也可能按 provider 分组。
  options?: Array<AcpConfigOptionValue & { group?: string; options?: AcpConfigOptionValue[] }>;
};
export type AcpSession = { sessionId: string; configOptions: AcpConfigOption[] };
export type AcpContentChunk = { content?: { type?: string; text?: string; mimeType?: string }; messageId?: string | null };
export type PermissionOption = { optionId: string; name: string; kind: string };
export type PermissionRequest = { sessionId: string; toolCall: Record<string, unknown>; options: PermissionOption[] };

export type AcpHandlers = {
  update?: (sessionId: string, update: Record<string, unknown>) => void;
  permission?: (request: PermissionRequest) => Promise<string | null>;
  status?: (status: AcpStatus) => void;
  stderr?: (line: string) => void;
  // 连接意外断开（进程退出）时通知面板，避免一直显示“运行中”。
  disconnected?: (detail: string) => void;
};

type Pending = { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout> };

export class AcpClient {
  private sequence = 0;
  private pending = new Map<number, Pending>();
  private unlisteners: UnlistenFn[] = [];
  private started = false;
  private disposed = false;
  private diagnostics: string[] = [];
  handlers: AcpHandlers = {};

  async install() {
    if (this.unlisteners.length) return;
    this.unlisteners.push(await listen<{ json: string }>('ai://acp-message', event => this.receive(event.payload.json)));
    this.unlisteners.push(await listen<{ line: string }>('ai://acp-stderr', event => {
      this.diagnostics.push(event.payload.line);
      if (this.diagnostics.length > 300) this.diagnostics.shift();
      this.handlers.stderr?.(event.payload.line);
    }));
    this.unlisteners.push(await listen<AcpStatus>('ai://acp-state', event => {
      this.started = event.payload.state === 'running' || event.payload.state === 'starting';
      this.handlers.status?.(event.payload);
      if (event.payload.state === 'error' || event.payload.state === 'stopped') this.rejectAll(event.payload.detail || 'dsh ACP 进程已结束');
    }));
  }

  get lastDiagnostics() { return this.diagnostics.slice(-40); }

  // 进程退出时所有未决请求都不能悬挂，否则面板会卡在“等待响应”。
  private rejectAll(detail: string) {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(detail));
      this.pending.delete(id);
    }
  }

  private receive(raw: string) {
    let message: Record<string, unknown>;
    try { message = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    const id = typeof message.id === 'number' ? message.id : null;
    const method = typeof message.method === 'string' ? message.method : null;
    if (method && id !== null) { void this.serverRequest(id, method, message.params); return; }
    if (id !== null) {
      const pending = this.pending.get(id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(id);
      if (message.error) pending.reject(new Error(readError(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (method === 'session/update') {
      const params = message.params as { sessionId?: string; update?: Record<string, unknown> } | undefined;
      if (params?.sessionId && params.update) this.handlers.update?.(params.sessionId, params.update);
      return;
    }
    // 其余适配器通知（如 config_option_update 可能以通知形式发送）交给 update 通道。
    if (method) {
      const params = message.params as { sessionId?: string } | undefined;
      if (params?.sessionId) this.handlers.update?.(params.sessionId, { sessionUpdate: method, ...(message.params as Record<string, unknown>) });
    }
  }

  // ACP 允许 agent 反向请求客户端；本项目只处理权限审批，其余明确报错而不静默忽略。
  private async serverRequest(id: number, method: string, params: unknown) {
    try {
      if (method === 'session/request_permission') {
        const request = params as PermissionRequest;
        const optionId = this.handlers.permission ? await this.handlers.permission(request) : null;
        await this.sendRaw({ jsonrpc: '2.0', id, result: optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } } });
        return;
      }
      await this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } });
    } catch (reason) {
      await this.sendRaw({ jsonrpc: '2.0', id, error: { code: -32603, message: String(reason) } }).catch(() => {});
    }
  }

  private async sendRaw(payload: unknown) {
    const line = JSON.stringify(payload);
    if (!this.started) throw new Error('dsh ACP 进程尚未启动');
    await invoke('ai_acp_send', { line });
  }

  private request<T>(method: string, params: unknown, timeoutMs = 30000): Promise<T> {
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 响应超时`)); }, timeoutMs);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
      this.sendRaw({ jsonrpc: '2.0', id, method, params }).catch(reason => {
        clearTimeout(timer); this.pending.delete(id); reject(reason instanceof Error ? reason : new Error(String(reason)));
      });
    });
  }

  // 只发送通知（无 id），用于 session/cancel。
  async notify(method: string, params: unknown) { await this.sendRaw({ jsonrpc: '2.0', method, params }); }

  // DSH_HOME / DSH_AGENTS_HOME 由 Rust 侧强制指向 MarkFlow 自己的隔离目录，前端不再传 home。
  async start(options: { dshPath: string; workspace: string; permissionMode?: string }): Promise<AcpStatus> {
    await this.install();
    const status = await invoke<AcpStatus>('ai_acp_start', {
      dshPath: options.dshPath,
      workspace: options.workspace,
      permissionMode: options.permissionMode ?? null,
    });
    this.started = status.state === 'running' || status.state === 'starting';
    return status;
  }

  async initialize(): Promise<{ protocolVersion: number; agentCapabilities: Record<string, unknown> }> {
    const result = await this.request<{ protocolVersion: number; agentCapabilities?: Record<string, unknown> }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, 40000);
    if (result?.protocolVersion !== 1) throw new Error(`dsh 返回的 ACP 协议版本 ${String(result?.protocolVersion)} 不受支持，仅接受 ACP v1`);
    return { protocolVersion: 1, agentCapabilities: result.agentCapabilities ?? {} };
  }

  // MarkFlow 本机 MCP 服务：让 dsh 能查询应用面板、执行应用动作。
  private async mcpServers(): Promise<unknown[]> {
    if (!settings().ai_mcp_enabled) return [];
    try {
      const info = await invoke<{ url: string; token: string; name: string }>('ai_mcp_info');
      if (!info?.url || !info?.token) return [];
      return [{ type: 'http', name: info.name || 'markflow', url: info.url, headers: [{ name: 'Authorization', value: `Bearer ${info.token}` }] }];
    } catch { return []; }
  }

  async newSession(cwd: string): Promise<AcpSession> {
    const result = await this.request<AcpSession>('session/new', { cwd, mcpServers: await this.mcpServers() }, 60000);
    if (!result?.sessionId) throw new Error('dsh 未返回 sessionId');
    return { sessionId: result.sessionId, configOptions: result.configOptions ?? [] };
  }

  async resumeSession(sessionId: string, cwd: string): Promise<AcpSession> {
    const result = await this.request<AcpSession>('session/resume', { sessionId, cwd, mcpServers: await this.mcpServers() }, 60000);
    return { sessionId: result?.sessionId ?? sessionId, configOptions: result?.configOptions ?? [] };
  }

  // ACP 的标准会话列表（标准 v1 能力；面板历史目前只读 MarkFlow 自己的 session_store）。
  async listSessions(cwd?: string): Promise<Array<{ sessionId: string; cwd?: string }>> {
    const result = await this.request<{ sessions?: Array<{ sessionId: string; cwd?: string }> }>('session/list', cwd ? { cwd } : {}, 20000);
    return result?.sessions ?? [];
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<AcpConfigOption[]> {
    const result = await this.request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId, configId, value }, 30000);
    return result?.configOptions ?? [];
  }

  async prompt(sessionId: string, text: string): Promise<{ stopReason: string }> {
    // 提示词可能运行很久；不设整体超时，由用户停止或进程退出结束。
    const result = await this.request<{ stopReason?: string }>('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, 24 * 60 * 60 * 1000);
    return { stopReason: result?.stopReason ?? 'end_turn' };
  }

  async cancel(sessionId: string) { await this.notify('session/cancel', { sessionId }); }
  async closeSession(sessionId: string) { await this.request('session/close', { sessionId }, 15000).catch(() => {}); }
  async stop() {
    this.started = false;
    this.rejectAll('已停止 dsh ACP');
    await invoke('ai_acp_stop').catch(() => {});
  }

  dispose() {
    this.disposed = true;
    void this.stop();
    for (const unlisten of this.unlisteners) unlisten();
    this.unlisteners = [];
  }
  get isDisposed() { return this.disposed; }
}

function readError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; data?: unknown; code?: unknown };
    if (typeof record.message === 'string' && record.message) return record.message;
    if (record.data !== undefined) return typeof record.data === 'string' ? record.data : JSON.stringify(record.data);
    if (record.code !== undefined) return `ACP 错误 ${String(record.code)}`;
  }
  return typeof error === 'string' ? error : 'ACP 请求失败';
}
