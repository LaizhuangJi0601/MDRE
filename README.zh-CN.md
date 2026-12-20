<p align="center"><img src="src-tauri/icons/icon.png" alt="MarkFlow AW" width="104"></p>

<h1 align="center">MarkFlow AW</h1>

<p align="center"><strong>同一份 Markdown，两种编辑方式。</strong><br>面向 Windows 的 Markdown 编辑、排版与阅读工作区。<br><sub>Windows 10 / 11 · x64 · English / 简体中文</sub></p>

<p align="center">
  <a href="https://github.com/LaizhuangJi0601/MDRE/blob/main/CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.3.4-2878d5" alt="Version 0.3.4"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5b8c70" alt="MIT license"></a>
  <a href="https://developer.microsoft.com/microsoft-edge/webview2/"><img src="https://img.shields.io/badge/platform-Windows_x64-667085" alt="Windows 10 / 11 · x64"></a>
</p>

<p align="center"><a href="#功能">功能</a> · <a href="#下载安装">下载安装</a> · <a href="#开发">开发</a> · <a href="#参与贡献">参与贡献</a> · <a href="#许可">许可</a></p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

**MDRE 已在 0.3.4 版本中正式升级为 MarkFlow AW（Academic Writing，学术写作）。** 从专注 Markdown 双栏编辑的 MDRE，发展为面向以 Markdown 文件为基础的论文写作场景的桌面写作与排版工具。在保留源码与富文本同步编辑、公式、Mermaid 图表、代码高亮和导出等能力的基础上，新增了可选的 AI 助手，用于辅助对话、处理工作区资料、修改文档和完成写作相关任务；同时增加了 PDF、Word、PowerPoint、图片、表格、HTML、Notebook 和音视频等多种文档的查看能力。

其中，TeX 写作能力可结合本机 TeX Live 编译器编译 `.tex` 文件，在应用内查看编译结果、日志与问题，并管理预览和导出产物，方便在论文写作过程中反复修改、编译和检查排版效果。

## 界面预览

![MarkFlow AW 的 Markdown 源码与富文本编辑界面](docs/assets/editor.png)

## 功能

- **源码与富文本同步编辑。** 两栏保持同步，也可仅显示富文本；标题、列表、链接与文字格式可通过工具栏或右键菜单编辑。
- **公式、图表与代码。** KaTeX 呈现数学公式，MathLive 提供可视化公式编辑；支持常见类型的 Mermaid 图表，以及代码高亮与代码块主题。
- **按阅读方式排版。** 支持 A4 连续或分页视图与缩放；非 A4 模式下可调整页宽并选择四种正文对齐方式。
- **处理表格与图片。** 调整列宽、对齐、合并与拆分单元格；按引用顺序浏览图片资源。
- **导出与互通。** 导出 HTML、PDF 或可分享 ZIP；支持复制为富文本与 HTML 转 Markdown 粘贴。
- **Word 转换。** 通过另行安装的 Pandoc 导入、导出 `.docx`。
- **不止 Markdown。** 查看 PDF（缩放与页面缩略图）、阅读保留原版式的 Word 文档与 PowerPoint 演示文稿，并打开带语法高亮的纯文本与代码文件。
- **查看表格与图片。** 只读查看 XLSX／XLSM 工作簿，在表格网格中编辑 CSV／TSV，并以 10%–400% 缩放、适应窗口、旋转与拖动平移查看图片。
- **本地编译 TeX。** 编辑 `.tex` 源码，用本机完整 TeX Live 工具链预览 PDF；latexmk 负责引擎选择、多遍编译、参考文献与索引，可选择输出目录、清理中间产物并直接编辑 `.log`。
- **打开更多常见文件。** 用沙箱预览 HTML、只读查看 Notebook，并在应用内播放音频与视频。
- **浏览文件夹。** 从欢迎页打开文件夹，在文件树中导航，并通过右键菜单重命名、复制路径、在资源管理器中显示或新建文件与文件夹。
- **界面缩放。** 将菜单、侧栏、对话框与状态栏在 80%–200% 之间缩放，正文不受影响。
- **在编辑区上方查找。** 查找与替换显示在文档上方，不再占用侧栏；上一个／下一个匹配使用一致的箭头。
- **检查版本更新。** 从顶部版本按钮或设置页检查最新版本，在应用内下载，完成后重启生效。
- **AI 助手。** 在设置中启用后，调用本机已安装的 DeepSeek Harness，在右栏进行连续对话，使用 @ 引用工作区文件、/ 技能插入提示词；AI 可读写文件，修改 TeX 后自动编译，变更以 dsh 风格统计卡片自动接受；支持独立的会话历史与内置帮助知识；AI 通过本机 MCP 按需读取应用面板/编译日志并执行应用动作，AI 数据、WebView2 缓存与临时文件都在 EXE 同级的 MarkFlowAI 目录。
- **期刊模板。** 导入期刊模板 ZIP，按模板把 Markdown 转换为 TeX 工程并编译；模板不随包内置。
- **按偏好组织工作区。** 提供浅色／深色主题、简体中文／English、视图预设、即时生效的分类设置、本机字体选择，以及可搜索的离线帮助与章节导航。

文件侧栏、已打开文档列表和最近项目集中在工作区内；支持自动保存、恢复快照、外部文件变更检测及阅读位置恢复。

编辑与预览在本机运行；编辑器资源、公式字体与帮助文档随程序提供。网络图片与外部链接的可用性取决于网络。支持范围见[使用指南](docs/help/MarkFlow AW使用.md)与[语法参考](docs/help/MarkFlow AW语法.md)。

## 下载安装

当前构建为 **0.3.4**。[更新记录](CHANGELOG.md)汇总版本变化。

| 版本 | 下载 | 运行要求 |
| --- | --- | --- |
| Windows 桌面版 | [下载 MarkFlowAW.exe](https://github.com/LaizhuangJi0601/MDRE/raw/refs/heads/main/MarkFlowAW.exe) · [SHA-256](SHA256SUMS.txt) | Windows 10 / 11 · x64 |

下载后运行 `MarkFlowAW.exe`。Windows 需要安装 [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。欢迎页可以新建文档、打开文件或打开文件夹；文件树与打开对话框支持 Markdown、文本、代码、PDF、Word、表格、CSV、图片、HTML、Notebook、TeX、音频与视频。本地编译 TeX 需要安装 TeX Live。

偏好设置、图片资源与恢复数据保存在用户的应用数据目录中。支持在设置中选择语言、主题、默认视图和快捷键。

Markdown 转 Word 为可选功能。先安装 [Pandoc](https://pandoc.org/installing.html)，再在“设置 → Word 转换”中自动检测，或指定可执行文件的完整路径。Windows 必须具体到 `pandoc.exe`，不能只填目录。以原版式阅读 Word 文档需要本机安装 Microsoft Word、WPS 或 LibreOffice，用于导出预览 PDF；PowerPoint 预览使用 Microsoft PowerPoint 并以 LibreOffice 回退。

另一种使用方式：[VS Code 插件](https://github.com/LaizhuangJi0601/MDRE-for-VS-Code)。

## 开发

在 Windows 10／11 x64 上构建。需要 Node.js 24 LTS、pnpm 12.x、Rust stable 的 MSVC 工具链，以及包含 C++ 桌面开发与 Windows SDK 的 Visual Studio Build Tools；详见 [Tauri 编译前提](https://v2.tauri.app/start/prerequisites/#windows)。

```powershell
git clone https://github.com/LaizhuangJi0601/MDRE.git
cd MarkFlow AW
pnpm install --frozen-lockfile
pnpm app:build
```

构建完成后运行 `src-tauri/target/release/MarkFlowAW.exe`。`pnpm dev` 启动前端开发服务，`pnpm app` 启动桌面开发实例。

## 参与贡献

欢迎通过 [Issues](https://github.com/LaizhuangJi0601/MDRE/issues) 报告问题或提出建议，也可提交 Pull Request。报告问题时，请附上版本、操作步骤和最小 Markdown 示例；界面问题可附截图。涉及文档的改动，请同步维护中英文说明。

## 许可

MarkFlow AW 采用 [MIT 许可证](LICENSE)。感谢 [Tauri](https://tauri.app/)、[CodeMirror](https://codemirror.net/)、[ProseMirror](https://prosemirror.net/)、[markdown-it](https://github.com/markdown-it/markdown-it)、[KaTeX](https://katex.org/)、[MathLive](https://mathlive.io/)、[Mermaid](https://mermaid.js.org/)、[pdf.js](https://mozilla.github.io/pdf.js/)、[Mammoth](https://github.com/mwilliamson/mammoth.js) 与 [highlight.js](https://highlightjs.org/) 等开源项目。

第三方组件的版权与使用条件以原始许可证为准，见[声明与许可](docs/help/MarkFlow AW声明.md)。
