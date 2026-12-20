<p align="center"><img src="src-tauri/icons/icon.png" alt="MarkFlow AW" width="104"></p>

<h1 align="center">MarkFlow AW</h1>

<p align="center"><strong>One Markdown document. Two ways to edit.</strong><br>A Windows workspace for Markdown editing, layout, and reading.<br><sub>Windows 10 / 11 · x64 · English / 简体中文</sub></p>

<p align="center">
  <a href="https://github.com/LaizhuangJi0601/MDRE/blob/main/CHANGELOG.md"><img src="https://img.shields.io/badge/version-0.3.4-2878d5" alt="Version 0.3.4"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-5b8c70" alt="MIT license"></a>
  <a href="https://developer.microsoft.com/microsoft-edge/webview2/"><img src="https://img.shields.io/badge/platform-Windows_x64-667085" alt="Windows 10 / 11 · x64"></a>
</p>

<p align="center"><a href="#features">Features</a> · <a href="#download-and-installation">Download and installation</a> · <a href="#development">Development</a> · <a href="#contributing">Contributing</a> · <a href="#license">License</a></p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

**MDRE has officially become MarkFlow AW (Academic Writing) in version 0.3.4.** From focused two-pane Markdown editing in MDRE to a desktop writing and typesetting tool for paper writing based on Markdown files, MarkFlow AW retains synchronized source and rich-text editing, math, Mermaid diagrams, code highlighting and export while adding an optional AI assistant for dialogue, workspace materials, document editing and writing-related tasks. PDF, Word, PowerPoint, images, spreadsheets, HTML, notebooks and audio/video can also be viewed in the application.

The TeX workflow can use a local TeX Live compiler to build `.tex` files, inspect compilation results, logs and issues in the application, and manage previews and exported artifacts for repeated editing, compilation and layout checks during paper writing.

## Screenshot

![MarkFlow AW with synchronized Markdown source and rich-text views](docs/assets/editor.png)

## Features

- **Edit source and rich text together.** Keep both panes synchronized, or work in rich text alone, with formatting for headings, lists, links, and text from the toolbar and context menus.
- **Write equations, diagrams, and code.** Render math with KaTeX, edit equations visually with MathLive, use Mermaid diagrams across common diagram types, and highlight code with selectable themes.
- **Choose a reading layout.** Read or edit in continuous or paged A4 layouts with adjustable zoom, or adjust the reading width and choose among four text alignments outside A4.
- **Work with tables and images.** Resize columns, align or merge cells, split merged cells, and browse image references in document order.
- **Export and exchange content.** Export HTML, PDF, or a shareable ZIP, copy rich text, and paste HTML as Markdown.
- **Convert Word documents.** Import and export `.docx` files through a separately installed Pandoc.
- **Open more than Markdown.** View PDFs with zoom and page thumbnails, read Word documents and PowerPoint presentations in their original layout, and open plain text and code files with syntax highlighting.
- **View spreadsheets and images.** Open XLSX/XLSM workbooks read-only, edit CSV/TSV files in a table grid, and view images from 10% to 400% with fit, rotation and drag panning.
- **Compile TeX locally.** Edit `.tex` sources and preview PDFs built by the full local TeX Live toolchain, with latexmk handling engine selection, references, bibliography and indexes; choose the output folder, clean intermediate files and edit `.log` output directly.
- **Open other common files.** Preview HTML with a sandboxed pane, read notebooks, and play audio and video in the app.
- **Browse folders.** Open a folder from the welcome page, navigate its file tree, and rename, copy paths, reveal, or create files and folders from the context menu.
- **Scale the interface.** Resize menus, the sidebar, dialogs and the status bar from 80% to 200% without changing body text.
- **Find above the editor.** Search and replace open above the document instead of using the sidebar, with consistent previous and next arrows.
- **Check for updates.** Check the latest release from the version button or Settings, download it in the app, and restart when ready.
- **Use an AI assistant.** After enabling it in Settings, chat in the right-side panel, use @ to reference workspace files and / skills as prompt tokens, let AI edit files and auto-compile TeX after changes, with dsh-style change summaries accepted automatically, isolated session history and built-in help knowledge; a localhost MCP bridge lets AI query app panels/compile logs and run app actions on demand, with AI data, WebView2 cache and temp files living in the MarkFlowAI folder beside the executable.
- **Work with journal templates.** Import journal template ZIP files and convert Markdown into a template-based TeX project and compile it; templates are not bundled.
- **Set up your workspace.** Choose light or dark themes, English or Simplified Chinese, view presets, categorized settings with immediate apply, system fonts, and searchable offline help with chapter navigation.

The desktop workspace includes files, opened documents, and recent items, with autosave, recovery snapshots, external file change detection, and remembered reading positions.

Editing and preview run locally. Editor resources, equation fonts, and help are bundled; remote images and external links depend on network access. See the [user guide](docs/help/en/usage.md) and [syntax reference](docs/help/en/syntax.md) for supported behavior.

## Download and installation

Current build: **0.3.4**. See the [changelog](CHANGELOG.md) for version notes.

| Edition | Download | Requirements |
| --- | --- | --- |
| Windows desktop | [Download MarkFlowAW.exe](https://github.com/LaizhuangJi0601/MDRE/raw/refs/heads/main/MarkFlowAW.exe) · [SHA-256](SHA256SUMS.txt) | Windows 10 / 11 · x64 |

Download and run `MarkFlowAW.exe`. Windows requires the [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). Use the welcome page to create a document, open a file, or open a folder; Markdown, text, code, PDF, Word, spreadsheet, CSV, image, HTML, notebook, TeX, audio and video files can be opened from the file tree or the Open dialog. Local TeX compilation requires a TeX Live installation.

Preferences, stored images, and recovery data are kept in your user application-data directory. Open Settings to choose a language, theme, default view, and keyboard shortcuts.

Markdown-to-Word conversion is optional. Install [Pandoc](https://pandoc.org/installing.html), then use Settings → Word conversion to detect it or select its executable. On Windows, specify the full path to **`pandoc.exe`**, not its folder. Reading Word documents in their original layout uses a locally installed Microsoft Word, WPS, or LibreOffice to export a preview PDF; PowerPoint previews use Microsoft PowerPoint with a LibreOffice fallback.

Looking for the other edition? See the [VS Code extension](https://github.com/LaizhuangJi0601/MDRE-for-VS-Code).

## Development

Build on Windows 10/11 x64 with Node.js 24 LTS, pnpm 12.x, Rust stable for MSVC, and Visual Studio Build Tools with Desktop development with C++ and the Windows SDK. See the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/#windows).

```powershell
git clone https://github.com/LaizhuangJi0601/MDRE.git
cd MarkFlow AW
pnpm install --frozen-lockfile
pnpm app:build
```

Run `src-tauri/target/release/MarkFlowAW.exe` after the build. Use `pnpm dev` for the frontend development server and `pnpm app` for the desktop development instance.

## Contributing

Bug reports, suggestions, and pull requests are welcome. Use [Issues](https://github.com/LaizhuangJi0601/MDRE/issues) with the app version, reproduction steps, and a small Markdown example; include a screenshot for visual issues. Keep the English and Chinese documentation aligned when changing user-facing behavior.

## License

MarkFlow AW is released under the [MIT License](LICENSE). It builds on projects including [Tauri](https://tauri.app/), [CodeMirror](https://codemirror.net/), [ProseMirror](https://prosemirror.net/), [markdown-it](https://github.com/markdown-it/markdown-it), [KaTeX](https://katex.org/), [MathLive](https://mathlive.io/), [Mermaid](https://mermaid.js.org/), [pdf.js](https://mozilla.github.io/pdf.js/), [Mammoth](https://github.com/mwilliamson/mammoth.js), and [highlight.js](https://highlightjs.org/).

Third-party copyright and usage terms remain governed by their original licenses. See [notices and licenses](docs/help/en/notices.md).
