// v0.3.2：把随包帮助文档写入 AI 数据目录，供 AI 回答 MarkFlow 用法/语法问题时读取。
import { invoke } from '@tauri-apps/api/core';

const documents = import.meta.glob('../../docs/help/**/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

let prepared: Promise<string | null> | null = null;
let directory: string | null = null;

export function prepareKnowledge(): Promise<string | null> {
  prepared ??= (async () => {
    try {
      const files = Object.entries(documents).map(([key, content]) => {
        const english = key.includes('/en/');
        const base = key.split('/').pop() ?? 'doc.md';
        const name = `${base.replace(/\.md$/i, '')}${english ? '-en' : '-zh'}.md`;
        return { name, content };
      });
      directory = await invoke<string>('ai_prepare_knowledge', { files });
      return directory;
    } catch { return null; }
  })();
  return prepared;
}

export function knowledgeDirectory(): string | null { return directory; }

// 知识文档用于系统提示：告诉 AI 工具路径与文件名映射。
export function knowledgeRule(): string {
  if (!directory) return '';
  return `关于 MarkFlow AW 的用法与语法问题，先读取帮助文档目录：${directory}（usage-zh.md / syntax-zh.md / usage-en.md / syntax-en.md）；回答时依据这些文档，不要编造不存在的功能。`;
}
