// v0.3.4：DSH 0.3.0-rc.3 模型目录 / 配置值的共享纯函数（设置页、聊天栏、单元测试共用）。
//
// rc.3 的 dsh-acp 用不透明值 JSON.stringify([provider, model]) 表示 model 配置项
// （见 @deepseek-ai/dsh-acp/src/model-control.ts 的 modelValue）。已在本机 rc.3 实测：
// - deepseek-official：deepseek-flash（DeepSeek-V4.1-Flash）、deepseek-v4-pro（DeepSeek-V4-Pro）；
// - deepseek-account：同样提供 deepseek-flash、deepseek-v4-pro；
// - 随附 acp-app 的默认 currentValue 仍是旧的 deepseek-v4-flash，dsh-acp 还会把它注入目录。
// 按用户要求只使用 DeepSeek Account 账号来源，不复用 DeepSeek API Key 来源；界面只显示简洁的模型显示名。

export const LEGACY_FLASH_MODEL_ID = 'deepseek-v4-flash';
export const PROMOTED_FLASH_MODEL_ID = 'deepseek-flash';
export const PROMOTED_PRO_MODEL_ID = 'deepseek-v4-pro';
export const PROMOTED_MODEL_IDS: readonly string[] = [PROMOTED_FLASH_MODEL_ID, PROMOTED_PRO_MODEL_ID];
export const PROMOTED_PROVIDER = 'deepseek-account';
/** 只允许迁移自 DSH 旧默认的 official 值；其他 API/代理来源一律不采用。 */
const MIGRATABLE_PROVIDERS: readonly string[] = ['deepseek-official', PROMOTED_PROVIDER];
export const PROMOTED_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  [PROMOTED_FLASH_MODEL_ID]: 'DeepSeek-V4.1-Flash',
  [PROMOTED_PRO_MODEL_ID]: 'DeepSeek-V4-Pro',
};

export type AiModelChoice = {
  /** 实际传给 DSH session/set_config_option 的不透明值（已归一）。 */
  value: string;
  provider: string;
  /** 实际传给 DSH 的 model id（如 deepseek-flash / deepseek-v4-pro）。 */
  id: string;
  /** DSH 目录返回的显示名（如 DeepSeek-V4.1-Flash）。 */
  name: string;
  group: string;
  groupName: string;
  /** 聊天栏/胶囊显示文本：简洁的模型显示名（如 DeepSeek-V4.1-Flash）。 */
  text: string;
  /** 设置页/模型选择子菜单文本：与 text 相同的简洁显示名。 */
  label: string;
  description?: string | null;
};

export type AiModelOptionLike = {
  value?: string; name?: string; group?: string; group_name?: string; groupName?: string; description?: string | null;
};

export type AiConfigOptionLike = {
  id?: string;
  currentValue?: string | boolean;
  options?: Array<{ value?: string; name?: string; description?: string | null; group?: string; group_name?: string; groupName?: string; options?: Array<{ value?: string; name?: string; description?: string | null }>; id?: string }>;
};

/** 拆分 ACP model 值（长度为 2 的 JSON 字符串数组）；形状不符返回 null，不猜测。 */
export function parseAiModelValue(value: unknown): { provider: string; model: string } | null {
  if (typeof value !== 'string') return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  if (typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return null;
  const provider = parsed[0].trim();
  const model = parsed[1].trim();
  if (!provider || !model) return null;
  return { provider, model };
}

/** 旧 v4-flash 自动映射到 v4.1-flash（deepseek-flash）；其他 id 原样保留。 */
export function normalizeAiModelId(id: string): string {
  return id === LEGACY_FLASH_MODEL_ID ? PROMOTED_FLASH_MODEL_ID : id;
}

/** 可请求的规范值：只映射到 DeepSeek Account 的两个新版模型；解析失败或其他来源返回 null。 */
export function canonicalAiModelValue(value: unknown): string | null {
  const parsed = parseAiModelValue(value);
  if (!parsed) return null;
  if (!MIGRATABLE_PROVIDERS.includes(parsed.provider)) return null;
  const id = normalizeAiModelId(parsed.model);
  if (!PROMOTED_MODEL_IDS.includes(id)) return null;
  return JSON.stringify([PROMOTED_PROVIDER, id]);
}

export function isLegacyAiModelValue(value: unknown): boolean {
  const parsed = parseAiModelValue(value);
  return !!parsed && (parsed.provider !== PROMOTED_PROVIDER || parsed.model === LEGACY_FLASH_MODEL_ID);
}

export function aiModelIdFromValue(value: unknown): string | null {
  const parsed = parseAiModelValue(value);
  return parsed ? normalizeAiModelId(parsed.model) : null;
}

/** 简洁显示名；不再拼接括号、内部 ID 或来源前缀。未知 id 才回退到原始名称。 */
export function aiModelLabel(name: string | null | undefined, id: string | null | undefined): string {
  const cleanId = (id ?? '').trim();
  if (cleanId && PROMOTED_DISPLAY_NAMES[cleanId]) return PROMOTED_DISPLAY_NAMES[cleanId];
  const cleanName = (name ?? '').trim();
  if (!cleanName) return cleanId;
  return cleanName;
}

type RawOption = { value?: string; name?: string; description?: string | null };

function isPromotedRoute(provider: string, model: string): boolean {
  // 只使用 DeepSeek Account；API、代理等其他来源以及旧 v4-flash 均不进入选择列表。
  if (model === LEGACY_FLASH_MODEL_ID) return false;
  return provider === PROMOTED_PROVIDER && PROMOTED_MODEL_IDS.includes(model);
}

function choiceFromOption(raw: RawOption, group: string, groupName: string): AiModelChoice | null {
  const parsed = parseAiModelValue(raw.value);
  if (!parsed) return null;
  if (!isPromotedRoute(parsed.provider, parsed.model)) return null;
  const value = canonicalAiModelValue(raw.value);
  if (!value) return null;
  const id = parsed.model;
  const name = (raw.name ?? '').trim() || id;
  const text = aiModelLabel(name, id);
  const cleanGroup = (groupName || group || '').trim();
  const label = text;
  return { value, provider: parsed.provider, id, name, group, groupName: cleanGroup, text, label, description: raw.description ?? null };
}

function pushChoice(choices: AiModelChoice[], choice: AiModelChoice | null): void {
  if (!choice) return;
  if (choices.some(existing => existing.value === choice.value)) return;
  choices.push(choice);
}

/**
 * 从 ACP configOptions（session/new、session/set_config_option、config_option_update 的结果）
 * 生成聊天栏可选模型。只保留 DeepSeek Account 的两个新版模型，隐藏旧 v4-flash、API 与其他 provider。
 */
export function modelChoicesFromConfig(configOptions: AiConfigOptionLike[]): AiModelChoice[] {
  const option = configOptions.find(item => item.id === 'model');
  const choices: AiModelChoice[] = [];
  for (const entry of option?.options ?? []) {
    const record = entry as RawOption & { group?: string; name?: string; group_name?: string; groupName?: string; options?: RawOption[]; id?: string };
    if (Array.isArray(record.options)) {
      const group = record.group ?? record.id ?? '';
      const groupName = record.groupName ?? record.group_name ?? record.name ?? group;
      for (const nested of record.options) pushChoice(choices, choiceFromOption(nested, group, groupName));
    } else {
      pushChoice(choices, choiceFromOption(record, '', ''));
    }
  }
  return choices;
}

/**
 * 从 Rust ai_detect 返回的 model_options 生成与聊天栏完全一致的选择列表。
 * Rust 已过滤/归一；这里再过滤一次，防止旧后端或手工传入的旧值混入界面。
 */
export function modelChoicesFromDiagnostics(options: AiModelOptionLike[] | null | undefined): AiModelChoice[] {
  const choices: AiModelChoice[] = [];
  for (const item of options ?? []) {
    pushChoice(choices, choiceFromOption(
      { value: item.value, name: item.name, description: item.description },
      item.group ?? '',
      item.group_name ?? item.groupName ?? item.group ?? '',
    ));
  }
  return choices;
}

export type CurrentAiModel = {
  /** 规范化后实际应传给 DSH 的值。 */
  value: string;
  id: string;
  name: string;
  provider: string;
  /** 聊天栏标题/胶囊文本（显示名 + 实际 model id）。 */
  text: string;
  /** 与设置页一致的选项文本。 */
  label: string;
  legacy: boolean;
  /** 当前值是否在可选列表中（可安全 set_config_option）。 */
  selectable: boolean;
};

/** 旧默认无法原地迁移时优先账号的 V4.1 Flash，其次 V4 Pro。 */
export function preferredAiModelChoice(choices: AiModelChoice[]): AiModelChoice | null {
  return choices.find(item => item.provider === PROMOTED_PROVIDER && item.id === PROMOTED_FLASH_MODEL_ID)
    ?? choices.find(item => item.provider === PROMOTED_PROVIDER && item.id === PROMOTED_PRO_MODEL_ID)
    ?? null;
}

/** 从当前 configOptions 解析“实际生效”的模型；不读取任何已保存的默认值。 */
export function currentAiModel(configOptions: AiConfigOptionLike[], choices: AiModelChoice[]): CurrentAiModel | null {
  const option = configOptions.find(item => item.id === 'model');
  const raw = option?.currentValue;
  const parsed = parseAiModelValue(raw);
  if (!parsed) return null;
  const value = canonicalAiModelValue(raw);
  const id = normalizeAiModelId(parsed.model);
  if (!value) return null;
  const choice = choices.find(item => item.value === value);
  const name = PROMOTED_DISPLAY_NAMES[id] ?? choice?.name ?? id;
  const text = aiModelLabel(name, id);
  const label = choice?.label ?? text;
  return {
    value, id, name, provider: PROMOTED_PROVIDER, text, label,
    // 来源不是 Account（例如 rc.3 随附的 official 旧默认）或模型仍是旧 v4-flash，都必须先切到 Account。
    legacy: parsed.provider !== PROMOTED_PROVIDER || parsed.model === LEGACY_FLASH_MODEL_ID,
    selectable: choices.some(item => item.value === value),
  };
}

/** 把旧的已保存默认模型归一为新值；无效值原样保留并标记 invalid，由调用方决定如何提示。 */
export function migrateSavedAiModel(saved: string | null | undefined): { value: string; migrated: boolean; valid: boolean } {
  const text = (saved ?? '').trim();
  if (!text) return { value: '', migrated: false, valid: true };
  const canonical = canonicalAiModelValue(text);
  if (canonical === null) return { value: text, migrated: false, valid: false };
  return { value: canonical, migrated: canonical !== text, valid: true };
}
