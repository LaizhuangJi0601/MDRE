// v0.3.4 审计：审批策略与 DSH ACP 权限请求的保守映射。
// DSH 会按启动时的 DSH_PERMISSION_MODE 自动处理沙箱内普通操作；通过 ACP 发出的 request_permission 是需要用户放行的请求。
// 因此“自动允许”只能在 danger-full-access 下自动选择 allow_once，受限模式下必须保留人工确认。
export function automaticApprovalOption(
  mode: string,
  approval: string,
  options: ReadonlyArray<{ optionId: string; kind: string }>,
): string | null {
  if (approval !== 'auto' || mode !== 'danger-full-access') return null;
  return options.find(option => String(option.kind) === 'allow_once')?.optionId ?? null;
}
