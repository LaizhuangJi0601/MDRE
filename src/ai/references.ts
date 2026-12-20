// v0.3.4：@ 文件/文件夹引用的纯路径辅助（面板与单元测试共用）。
export type AiFileReference = { type: 'file'; relative: string; path: string; directory: boolean };

// 工作区根 + 相对路径，统一反斜杠；相对路径里的 `..` 由 Rust 搜索端保证不会出现。
export function workspaceFilePath(workspace: string, relative: string): string {
  const root = workspace.replace(/\//g, '\\').replace(/\\+$/, '');
  const suffix = relative.replace(/\//g, '\\').replace(/^\\+/, '');
  return suffix ? `${root}\\${suffix}` : root;
}

export function fileReference(workspace: string, relative: string, directory: boolean): AiFileReference {
  return { type: 'file', relative, path: workspaceFilePath(workspace, relative), directory };
}

// 比较工作区/历史会话路径时忽略大小写、斜杠方向和末尾分隔符（Windows 语义）。
export function sameWorkspacePath(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  const normalize = (value: string) => value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  return normalize(left) === normalize(right);
}
