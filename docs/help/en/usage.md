# User guide

MarkFlow AW combines Markdown source editing, rich text and reading in one workspace. See the [syntax reference](syntax.md) for supported markup and [notices and licenses](notices.md) for licensing.

## Getting started

| Action | Method |
| --- | --- |
| Create or open | Welcome page or File menu. Ctrl+N creates a document; Ctrl+O opens a file. |
| Save or save as | File menu, Ctrl+S or Ctrl+Shift+S. |
| Opened documents | This list stays visible below File list, Images, and Outline, so documents can always be switched from the sidebar. Each row has a close button; closing a modified document asks before discarding or saving. Its heading has a New File icon button with a tooltip that creates a blank Markdown document. The sidebar header also keeps its three icon buttons for New File, Open File, and Open Folder. Closing the last file returns to the welcome page. Ctrl+Tab and Ctrl+W remain available on the keyboard. |
| Recent items | The File menu retains five recent files and folders. Opening the same path reuses its tab; identical names in different folders remain separate. |
| File association | Register the .md association in Settings to open Markdown files with a double click. |
| Supported documents | The same workspace opens Markdown, plain text, common code files, PDF, Word and PowerPoint documents. They share the opened-document list, recent items and the file list. |

| Category | Formats and behavior |
| --- | --- |
| Markdown | `.md`, `.markdown`, `.txt`: source/render two-pane editing. |
| TeX | `.tex`: source + compiled PDF preview; adjacent `.bib` files are read. |
| Documents | `.docx` (read-only), `.pdf` (read-only viewer). |
| Spreadsheets | `.xlsx`, `.xlsm` (read-only); `.csv`, `.tsv` (editable). |
| Code | `.py`, `.js`, `.ts`, `.jsx`, `.tsx`, `.json`, `.html`, `.htm`, `.css`, `.scss`, `.xml`, `.yaml`, `.yml`, `.toml`, `.rs`, `.go`, `.java`, `.c`, `.cpp`, `.h`, `.hpp`, `.sql`, `.sh`, `.ps1`: source editing; HTML has source + preview panes. |
| Images | `.png`, `.jpg`, `.jpeg`, `.jpe`, `.webp`, `.gif`, `.bmp`, `.svg`, `.ico`: view, zoom and rotate. |
| Notebooks | `.ipynb`: read-only rendering. |
| Media | common audio and video files: built-in player. |

The sidebar switches between Files, Images and Outline. Expand or refresh folders; the sidebar New button creates a file in the open folder without overwriting another file. Drag the sidebar edge to resize it and the horizontal divider to resize its file lists. Reopening the sidebar restores its selected category.

Startup restores the workspace, open files, active tab and sidebar. Named files load their latest disk contents; recovery snapshots handle unsaved text. Unavailable paths are reported and skipped.

## Editing and formatting

Source and rich text stay synchronized and share undo history. Toolbar groups cover history, fonts, colors, paragraphs, insertion and structure. Scroll the toolbar horizontally in narrow windows. Reading mode supports selection, copying, search and export, while editing commands are disabled.

| Content | Operation |
| --- | --- |
| Text and paragraphs | Select text to apply bold, italic, underline, strikethrough, size, superscript, subscript or color. Heading and paragraph commands can apply to multiple selected lines or paragraphs. |
| Color and highlight | Apply a preset or choose a palette color. Use the context menu to reset text color or clear highlights. |
| Lists and structure | Insert lists, quotes, links and rules. Block actions move, delete, convert or edit source fragments. Enter or Backspace on an empty list item exits the list. |
| Equations | Double-click an equation to edit it visually with a virtual keyboard and display-equation numbering. OK writes source; Cancel or Esc discards changes. |
| Mermaid | Insert a diagram, then double-click it or choose Edit diagram to edit its source. Delete or Backspace removes it. |
| Code blocks | Edit code directly, select a language or collapse the block. Line numbers remain fixed; blocks taller than about 20 lines scroll internally. Light and dark code themes are available. |
| HTML and metadata | Original tags and attributes are retained. Edit simple inline text directly; use source or Block actions → Edit source fragment for complex structures. |

Underline is stored as `<u>text</u>`. Text sizes accept px and em; switching units uses 16px = 1em. Pixel presets range from 8 to 24px in 2px steps.

## Tables and cells

Edit cells directly; Enter inserts a line break. The Table context menu groups structural actions, alignment and widths. Each operation is one undo step.

| Action | Method |
| --- | --- |
| Selection | Drag across cells; Ctrl/Cmd+click toggles selection and Shift+click selects a rectangle. Select entire table selects all cells. |
| Insert and delete | Manage rows and columns through the context menu. Widths and merged spans adjust together; unsafe operations leave the original intact and report the problem. |
| Column widths | Drag a border to preview and release to commit; double-click to fit contents. Commands distribute columns, fit contents or restore automatic widths. Minimum width is 4% per column; total width stays within 100%. |
| Horizontal alignment | Left, center and right are exclusive. Markdown tables apply alignment by selected columns; HTML tables apply it by cell. |
| Vertical centering | Independent of horizontal alignment. First use converts the table to HTML. |
| Merge and split | Merge rectangular selections only. Contents join in reading order with line breaks; splitting retains the contents in the top-left cell. |
| Convert to Markdown | Available for HTML tables without merged or vertically centered cells. A warning describes information loss. Widths remain; column alignment follows the first row, with mixed alignment becoming left alignment. |

Manual widths are HTML comments after the table. Merging or vertical centering converts the whole table to HTML; other readers may show source or ignore styling. HTML/PDF export retains widths, merges and alignment. Merged cells are not split across pages.

## Images and resources

Inserting, dropping or pasting an original image file references its absolute path when available. Screenshots and images without an original file are stored in the persistent image library, with an `assets` fallback. Relative paths resolve from the Markdown directory. Unsaved documents also support images.

Default image display applies to **both A4 and non-A4 views**. Fit body width fills the content width proportionally. Natural size respects the source width and shrinks oversized images. Hover for a preview, open the viewer to rotate, or resize to update source.

Images lists names and paths in reference order. Click to locate a reference; double-click its name to open the local directory. Remote URLs and data URIs have no local folder. Moving original images can break absolute references; use a shareable copy when moving or sharing a document.

## PDF, Word and code files

The desktop edition lists these documents under Opened documents in the sidebar. The VS Code extension uses the MarkFlow AW viewer for PDF and Word and the editor's own text editor for plain text and code. File lists and the Open dialog both accept them.

- **PDF:** read-only. The page indicator and zoom value sit at the bottom-right; the − and + buttons step by 5%, Ctrl+wheel steps by 0.5%, and the range is 10%–400%. The Outline sidebar shows page thumbnails with page numbers; click one to jump. Large files are read on demand rather than loaded whole, and editing controls plus character and cursor statistics are hidden while viewing. Word and spreadsheet documents also zoom as a whole with Ctrl+wheel between 50% and 200%.
- **Word:** read-only preview in the original layout. The desktop edition exports a preview PDF with an installed Microsoft Word, WPS, or LibreOffice engine and shows it in the PDF viewer with the available zoom, fit, page, and copy tools. It does not edit Word documents.
- **PowerPoint:** read-only PDF preview through installed Microsoft PowerPoint or LibreOffice. Rendered presentations stay cached across switching and closing until the app exits; an external source change invalidates only that presentation and rerenders it when needed.
- **Compact auxiliary layout:** code, plain text, CSV/TSV, XLSX/XLSM, images, PDF, Word, PowerPoint, HTML, Notebook, audio, video and TeX no longer reserve a separate full-width toolbar row. Existing actions sit on the right of the page title row together with the AI assistant and sidebar icons; the left side keeps the filename, language, or page state. In TeX, source-editing tools and the PDF viewer controls (page, zoom, presets, text/hand tools) share one row, separated by a clear vertical divider; the Problems and Log panel keeps its original design. The Focus icon is omitted on these pages to save space, while F11 and the View menu still toggle Focus mode.
- The three file-action icons on the left fit centred inside the 38px row. Sidebar tab switches fade only the upper view in place while the opened-documents pane keeps a fixed height and is never cloned; document/mode switches transition only the content panes and toolbar so the title bar, sidebar, AI panel and status bar remain still. Expanding or collapsing a folder in the file tree shows or hides its children immediately with no opacity replay, so it no longer flashes like a full refresh.
- **Plain text and code:** editable, saveable and undoable, with language detection, syntax highlighting, line numbers and indentation. `.log` files open, edit and save like `.txt` files. Fonts, size and line height follow the body and monospace font settings. The Save icon and page controls share the compact title row.

## Tables, images and other files

The desktop edition opens these documents in tabs. The VS Code extension uses the MarkFlow AW viewer or VS Code's own editor.

- **XLSX / XLSM:** **read-only rich display**, not editable and never written back. Selecting a cell shows its A1 reference, formula source and cached value from the file; formulas are not recalculated and an uncached formula shows its source. Fonts/fills/alignment, wrapping, rich text, safe hyperlinks and anchored embedded images are displayed. Normal row/column scrolling, sheet switching and Show more remain available. There are no cell editing, undo, dirty state, Save or Save-copy controls. Charts/shapes, conditional formatting and true virtual scrolling are not supported.
- **CSV / TSV:** lightweight editable grid with drag/Shift multi-cell selection, row/column/all selection, Excel-compatible TSV copy/cut/paste, insert near the active cell, Ctrl+F find, and original trailing add/delete row/column controls. Saving writes the text back with original delimiter/line endings. Sorting, filtering, cleaning and full virtualization are not included yet.
- **Images:** PNG, JPEG (.jpg/.jpeg/.jpe), WebP, GIF, BMP, SVG and ICO. Ctrl+wheel in 30 percentage-point steps or the complete title-row controls zoom from 10% to 800%, with fit, 1:1, drag panning, rotate left/right by 90°, and reset. GIF keeps animating and SVG renders as a read-only image.
- **HTML / HTM:** source editing on the left and a sandboxed preview on the right. The preview does not execute page scripts and refreshes as you edit. A single set of refresh, save, AI assistant, and sidebar icons sits in the page title row; the former text Refresh Preview row is removed.
- **Tables:** CSV/TSV add/delete row and column text buttons and the XLSX controls share the compact title row instead of a separate toolbar row.
- **Errors:** notices appear inside the persistent bottom status bar between the save state and page-width controls, ellipsized to one line with the full message on hover, and cleared by the next action. Built-in viewer lifecycle messages are localized in Chinese or English. The window title is centered in the full window, and the top left, middle and right header strips share the same height.
- **View preset menu:** the bottom-right page-state menu opens upward and right-aligned to its trigger, sized to its content so narrow windows or enlarged UI do not clip it.
- **Session restore:** a normal exit restores exactly the documents open at that moment and the last active document; obsolete per-folder memory no longer overrides the last session. A file whose changes were explicitly discarded reopens from its saved disk version, a discarded untitled draft is not restored, and unsaved drafts from an abnormal exit are still recovered from snapshots with priority given to the last active document.
- **Audio / video:** MP3, WAV, M4A, AAC, OGG, FLAC, MP4, WebM, M4V and MOV play in the system media controls.
- **Notebook (.ipynb):** read-only display of Markdown, code and outputs (text, images and errors) without executing code; long outputs can be expanded.
- **TeX (.tex):** edit the source on the left and preview the compiled PDF on the right. The app drives the full local TeX Live toolchain: latexmk runs xelatex, lualatex or pdflatex and automatically invokes bibtex, biber and makeindex as needed for multiple passes. It honors `% !TEX program` and `% !TEX root`, and switches to the correct working directory when templates or figures live above the source file. Compilation is manual-first: opening a document without a cached preview compiles once; editing or saving then marks the title button “Pending compile” and never starts TeX automatically. Clicking Start compile saves the current source and compiles incrementally; the pending state clears when the attempt finishes. All preview artifacts, including aux/bbl/blg/fls/log/xdv/pdf/synctex, are written only to the app-data `tex-preview/<hash>` directory and never beside the source. Switching or closing a tab keeps the preview; normal app exit deletes this session's previews and startup removes leftovers from abnormal exits. Export artifacts copies selected PDF/log/aux/bbl/toc/synctex files with an “Export all” option; the default destination is the current TeX source directory unless an export folder is explicitly configured in Settings, and the status-bar export field opens a folder picker when clicked. Clean artifacts removes intermediate files only from the app preview directory while keeping PDF/log. The toolbar also provides a Problems/Log panel with click-to-source errors and warnings, bidirectional SyncTeX, a full structure tree (sections, labels, references, citations, figures, tables, equations, TODOs and bookmarks), command/environment/citation completion, a symbol palette and TeXcount word count. Settings → TeX compilation stores the default engine, export folder and shell-escape preference. The Outline and Images sidebar tabs parse TeX sections and `\includegraphics` references; click to jump to the source line.

## Folders and file tree

Click **Open folder…** on the welcome page, or use a recent folder from the File menu, to load a directory. The left file list shows a tree; double-click opens a file and recent folders are remembered.

Right-click a file or folder to rename in place, copy its path, copy its name, or reveal it in Explorer. Folders and empty space also offer new file, new folder, expand all and collapse all. The app does not delete files.

## Views and reading

The view menu provides four presets; manual changes display Custom view. The last combination is restored on reopening.

| View | A4 | Source | Sidebar | Toolbar |
| --- | --- | --- | --- | --- |
| Full editing | Off | Shown | Shown | Shown |
| Focus mode | On | Hidden | Shown | Hidden |
| Immersive focus | On | Hidden | Hidden | Hidden |
| A4 view | On | Hidden | Shown | Shown |

F11 switches between Focus mode and Full editing. Sidebar and toolbar visibility are independent. Reading mode temporarily hides source and disables editing; returning to editing restores the previous source preference.

- **Non-A4 width:** the status slider ranges from 60% to 100%, initially 80% for new configurations. It remembers changes and affects screen reading only. Text defaults to justified alignment; choose justified, left, center or right under Settings → Paper & images.
- **Interface scale:** Settings → Appearance & reading offers an 80%–200% scale in 10% steps with a dropdown and −/+ buttons, or Ctrl+Shift+wheel for quick changes. It enlarges the title bar, menus, toolbar, sidebar (including the file list), status bar, Find bar and dialogs; body text, source text and PDF pages are unaffected. Changes apply immediately and are remembered.
- **A4 layout:** 210 × 297mm paper, continuous or paged, with independent left, center, right or justified body alignment.
- **Zoom and pages:** Ctrl+wheel in the preview zooms from 25% to 250%. The zoom level is saved: reopening keeps the last ratio, and every document you open afterwards uses it. Paged layout calculates paper first, then scales it. One to three pages fit per row; page numbers follow reading order.
- **Reading position:** reopening restores the reading anchor and source scroll. Visible text coordinates scrolling across continuous, paged and zoomed layouts.

Page numbers, gaps and paper decorations do not change Markdown or create undo steps. Oversized indivisible blocks and cells scroll internally.

## Saving and recovery

- **Autosave:** modified documents with a file path save every 60 seconds. Composition, recovery copies, conflicts and file operations defer saving. Save unnamed documents manually first.
- **Snapshots:** independent recovery copies protect edits after an unexpected exit and do not replace saving. Configure pre-save backups; zero disables them.
- **External changes:** clean documents reload automatically. With local edits, both versions remain available for comparison, saving a local copy or loading the external version. File lists refresh while retaining expansion state.
- **Encoding:** UTF-8, UTF-16LE/BE and GBK are supported; encoding, BOM and line endings are preserved. If text cannot be saved in the original encoding, use UTF-8.
- **Closing:** unsaved changes offer Save, Discard or Cancel. Cancel retains the workspace.

At 1MiB of UTF-8 source, preview updates become manual to keep typing responsive. Refresh or Ctrl+Shift+R updates rendering.

Parsing and rendering of long documents have been optimized: large text-heavy files (roughly 130 KB and above) parse faster and accept input more smoothly. While typing continuously, the character and word counts in the status bar may lag up to about 0.2 seconds; the final values are unchanged.

## Search and navigation

Ctrl+F opens Find; Ctrl+H opens Replace. Case matching, whole words and regular expressions are supported. Enter selects the next result and Shift+Enter the previous result. Replacement can be undone. The Find bar opens above the document instead of using the sidebar, spans source and preview when source is shown, and uses matching up and down arrow icons.

The outline follows heading hierarchy and reading position. Clicking a heading positions it near the top. Document TOCs and internal links use heading anchors; an internal link may use `#heading-text`, `#sec-…` or an explicit ID, case and URL-encoding differences are ignored, and duplicate headings resolve to the first one. Explicit IDs provide stable addresses. A relative `.md` link such as `[other](other.md)`, optionally with a `#section` anchor, opens the target document in a new tab when clicked in editing or reading mode; an unsaved document asks you to save it first. Go to line is available through the menu and shortcut.

## Copying and pasting

Copy as rich text (Ctrl+Shift+C) copies the selection, or the whole rendered document when nothing is selected, as both HTML and plain text. Common text formatting, lists, tables, links and images remain; page numbers and line numbers are excluded. Source-pane copying always produces Markdown.

MarkFlow AW text colors fall back to underline; highlights and sizes fall back to bold. Unsupported mappings are reported. Ctrl+V converts clipboard HTML to Markdown, falling back to plain text if conversion fails.

| Clipboard content | Handling |
| --- | --- |
| Headings, paragraphs, lists, quotes, code, links and plain tables | Convert to Markdown, including common Word headings/lists and Excel or web tables. |
| Colors, fonts, sizes, spacing and alignment | Ignore formatting Markdown cannot express and report its count. |
| Merged tables or complex cell contents | Simplify to paragraphs or text and report the change. |
| Embedded data URI images | Store in the persistent library with content-based deduplication. |
| HTTPS images | Retain URLs; offline availability depends on the source. |
| Unreadable temporary images | Skip and report the count. |

Scripts, iframes and event attributes are removed. HTML above 5MB or more than 20 images falls back to plain text. Code always pastes as plain text. Finish IME composition before pasting. One paste creates one undo step.

## Export and sharing

Export uses a content snapshot without changing source Markdown or images. It does not mark unsaved edits as saved. Word and shareable-copy actions are disabled when no document is open.

| Format | Purpose and scope |
| --- | --- |
| HTML | Embeds local images and retains equations, diagrams and common formatting for offline reading. |
| PDF | A4 pages or a vertical long page. Exceeding the print engine limit requires paged export. Desktop printing uses system WebView2. |
| Shareable copy | ZIP containing Markdown and readable local images with relative references. Remote images and data URIs are not collected; missing files are skipped and reported. |
| Word (.docx) | Local Pandoc conversion; see Word conversion below. |

Shareable copies retain existing relative paths within the document directory. Absolute image references are collected under `images/` using content hashes. The status bar reports the output path, size and warnings.

## Word conversion

Convert between `.docx` and Markdown using an external Pandoc installation. MarkFlow AW does not bundle, download or upgrade Pandoc. Word and TeX installations are unnecessary. Legacy `.doc` and TeX conversion are outside the supported scope.

### Configure Pandoc

Settings → Word conversion displays the current executable. Automatic detection checks PATH and common installation folders; showing a result does not pin the path. Selecting or entering a path overrides detection; clearing it restores automatic detection.

On Windows, specify the **full path to `pandoc.exe`**, such as `D:\Tools\Pandoc\pandoc.exe`, not its folder or extra command arguments. On macOS/Linux, specify the `pandoc` executable. Install it from the [Pandoc website](https://pandoc.org/installing.html), then use Detect Pandoc to check its path and version.

### Import and export

| Action | Method |
| --- | --- |
| Import Word | File → Import Word (.docx), then choose a new `.md` path. Existing Markdown files are never overwritten. The new document opens after conversion; the Word original stays intact. |
| Export Word | Export → Export Word (.docx). An optional reference `.docx` controls styles; leaving it empty uses Pandoc defaults. The exported document follows the Markdown body and adds no extra title such as "MarkFlow AW document snapshot". |
| Images | Import extracts embedded images to a sibling `name.assets-unique-id` folder with relative references. Keep the folder when moving or sharing. Missing images stop Word export and are reported. |
| Equations and structure | Common text, lists, code, links, plain tables and equations are supported. Equations become native Word equations and can return to Markdown. |

Complex headers/footers, sections, revisions, comments, floating objects, fields and page layouts may simplify. Colors, sizes and complex tables are not guaranteed to round-trip exactly. Review important equations, references and tables. Canceling, failure or timeout preserves the original.

## AI assistant

MarkFlow AW drives the locally installed DeepSeek Harness (dsh) for writing, file and TeX tasks. The app does not bundle dsh and does not modify the local dsh configuration.

### Enable and data folder

Turn the master switch on under Settings → AI. This is the AI master switch: when off, the AI panel and header stay hidden, every AI entry asks you to enable AI in Settings, and “default show AI panel” is disabled. Turning it on opens an environment check (dsh path, version, ACP, credentials, models) with failure guidance. Leave the dsh path empty to detect PATH and the DSH Desktop install folder automatically, or choose `dsh.cmd` manually. The app uses the local dsh credentials and only the DeepSeek Account model source; DeepSeek API and other provider routes are not used. AI data lives in a `MarkFlowAI` folder beside `MarkFlowAW.exe`, split into `dsh-home` (AI-only sessions, memory and credentials), `sessions` (MarkFlow session records), `snapshots` (change snapshots), `docs` (help knowledge), `images` (image copies), `recovery` (unsaved-document recovery snapshots), `webview2` (WebView2 user data) and `temp` (temporary previews and logs, cleaned on exit); if the EXE folder is not writable it falls back to the app data folder. AI sessions, transcripts and memory are isolated from DSH Desktop. The C: app data folder keeps only `settings.json`, the two window-state files and icons. Detection reports the dsh path, version, DSH_HOME, AI workspace, models, credentials, session count and latest error.

### Conversation panel

Open the right-side panel with the AI button in the toolbar, View → AI assistant or `Ctrl+Shift+A`. The status bar inside the panel header shows the run state, actual current model ID, new session, history, call log and close controls; its left divider aligns with the panel divider below. The panel width is draggable (360–640 px) and remembered.

The middle is one continuous conversation: user messages on the right and assistant answers on the left. Answers render as Markdown with throttled, requestAnimationFrame-batched partial updates and follow scrolling only when the reader is already near the bottom; the thinking block auto-collapses when the answer starts. Run wording is unified as Thinking, Answering, Processing tools, Waiting for confirmation, Stopping, Stopped, Completed or Failed — “generating” is not used for chat replies. Tool calls are grouped into one expandable process block instead of filling the transcript with large cards. Actions needing approval show plain-language cards describing what will happen, the affected target and why permission is needed. The input supports `@` references and `/` commands/skills, Enter sends, Shift+Enter inserts a newline. A context ring shows real used/size numbers and an estimated per-turn token count. In a new conversation only a fixed concise welcome hint is shown; no file-dependent or compile-dependent suggestion buttons are rendered.

### Model, reasoning and permission

The `/` list filters as you type (for example `/h` shows commands starting with h), and `/help` opens the help page.

If the model does not respond: after 45 seconds with no output, 90 seconds without new content, or 20 minutes per turn, the panel reports the timeout and ends the turn. Stop first requests cancellation and force-stops the ACP process after 4 seconds. Partial content is kept and the next message can be sent immediately.

Click the model in the header or the pill under the input to open a floating menu anchored next to it with three rows: Model, Reasoning effort and Permission. The header, pill, and menu show the concise model names `DeepSeek-V4.1-Flash` and `DeepSeek-V4-Pro`, without parentheses, IDs, or provider prefixes. Only DSH's DeepSeek Account source is offered. The default model in Settings applies only to newly created sessions; existing sessions keep their model. Switching a model inside a session affects only that session. Legacy `deepseek-v4-flash` or old DeepSeek API defaults are switched to the matching DeepSeek Account model before a request is sent. Reasoning offers only the dsh-supported Off, Low, High and Max (no “default”).

Permissions expose only the three modes supported by dsh ACP: read-only, workspace-write (default) and danger-full-access. dsh's “auto review EXP” exists only in the desktop/web UI permission presets; ACP has no matching protocol or rules, so it is not offered here to avoid a setting that cannot take effect. Switching permission restarts the dsh ACP process (the environment variable is read at startup) and resumes the current session, taking effect on the next message; Settings → AI → Default permission sets the default for new sessions.

MarkFlow app tools (TeX compile, open file, template import, etc.) are gated by the permission level: read-only can only read/open; workspace-write allows operations that write inside the workspace such as TeX compilation; danger-full-access allows all app tools.

### @ file references

Type `@` anywhere in the input and then one or more characters to search the workspace for files and folders (dependency and cache folders excluded). The popup lists matches; choosing one inserts a blue token. Multiple references and references in the middle of a sentence are supported. Choosing an entry replaces the typed `@...` query with the token (no leftover `@`). Clicking outside the popup closes it and leaves `@` as plain text. Deleting a token removes it whole; when sending, MarkFlow adds the referenced absolute paths to the prompt so the AI reads them first.

### / commands and skills

Type `/` to open a list split into immediate local commands and prompt skills:

| Command | Behaviour |
| --- | --- |
| /new | Start a new session immediately |
| /history | Open the session history overlay |
| /settings | Open the settings window |
| /compile | Compile the current TeX file now; logs go to the log panel |
| /diagnose | Let AI query the current TeX problems and log through MCP and summarise |
| /help | Show the command reference |
| /tex | Skill: choose a journal template, insert a template token; on send convert the referenced Markdown to TeX |
| /fix | Skill: insert a fix prompt; sending attaches current TeX problems and log |

After choosing a template the input replaces the typed `/...` with a token such as `/template-name`, combined with `@file` references in one message. Clicking outside the popup treats `/` as plain text. dsh native `/` commands (such as the web UI session commands) are implemented client-side; ACP does not expose a command list and cannot run them, so the panel's `/` entries are MarkFlow prompt skills rather than dsh native commands. After AI changes a TeX file, the app refreshes the view and marks it Pending compile; it never auto-compiles or writes build artifacts beside the source. `/compile` uses the same TeX view compile path into the app preview directory. A successful snapshot-backed change card shows whether files are actually written to disk and offers one inline-confirmed Undo this turn for the latest turn only; fallback/history cards never claim disk persistence.

### App state and MCP tools

MarkFlow starts a local MCP server bound to `127.0.0.1` with a CSPRNG 64-hex Bearer token and injects it through ACP. The application maintains one structured runtime JSON with schemaVersion, monotonic revision, workspace, open-document summaries, detailed active context (cursor, bounded selection preview, save/read-only reasons, encoding, real per-kind state), real UI/dialogs, real jobs, AI run state and last Action receipt. The sanitized original is atomically written to `MarkFlowAI\temp\runtime-state.json` on demand (no workspace pollution, no secrets). It is not injected wholesale into every prompt: `get_app_state` returns a compact summary by default and accepts `sections` (`workspace/documents/active/ui/panels/jobs/ai/lastAction/settings/capabilities/outline/images/permissions/all`) plus `detail: "summary"|"full"`; detailed outlines, logs and problems stay paginated. Legacy `list_documents/get_ui_state/get_panels/get_compile_state` tools remain compatible and share the same real source. App actions return structured receipts with before/after revision and actual saved/applied effect; long TeX compilation returns a job id/running state that is then updated on completion. Build/dependency folders are never exposed.

TeX compile logs stream line by line into the TeX view's log panel. The problems and log panels are shown persistently by default; the problems panel reflects the current TeX file's latest compile. AI-triggered automatic compilation is disabled: AI edits alone mark the preview Pending compile, while explicit /compile or the manual Start compile button uses the app preview directory. When the user explicitly asks the AI to edit and then compile/recompile, the AI saves the edit and calls the MCP compile_tex action; receipts carry the real compile success/error result instead of a fixed “compiled”, long compiles return a job id and later write success or failure truthfully. The fix prompt sends at most the first three problems and a bounded tail summary and asks the AI to page further logs through MCP instead of preloading all logs. Every user-visible UI error and settings validation/save failure is written to MarkFlowAI\logs\app.log. AI answer file:line citations are checked against a real existing workspace file before opening; a missing explanatory path only shows a note in the conversation, never a raw OS error in the global bar.

Permissions follow the three modes: queries work in read-only; normal actions require workspace-write; destructive actions ask for one inline confirmation in workspace-write and run directly in danger-full-access.

### Changes

Each answer automatically accepts the AI changes and refreshes modified files. The conversation shows a compact change card with files edited, added/deleted lines and **actual save status**: only snapshot-confirmed disk writes say “written to disk / opened documents refreshed”; fallback editor-only changes and historical cards do not claim disk persistence. Clicking a file row opens it. The latest snapshot-backed turn offers an inline second-confirmed Undo this turn that restores files, refreshes views, re-marks TeX Pending compile, and reports partial failures honestly. No files changed means no card. In answers, workspace file references are safe clickable file:line links that open and reveal Markdown/code/TeX/HTML source positions; absolute paths, drive letters, traversal and unsafe protocols are rejected. Replies stay natural, concise and clear without a forced conclusion-first template or mandatory follow-up suggestions.

### Sessions

Sessions are stored per workspace and can be viewed, resumed or deleted. Deleting the currently open session clears the conversation and immediately starts a new session. The new-session button lives in the panel header.

### Sessions and isolation

AI assistant sessions, chat transcripts, and memory live in its own MarkFlow data store and are isolated from the standalone DSH Desktop app in both directions. DSH Desktop sessions are never deleted or changed by MarkFlow. Session cleanup in MarkFlow applies only to MarkFlow's own history. The former standalone workbench entry and the AI render-pane visibility switch are not part of this version.

### Journal templates and help knowledge

Import template ZIP files under Settings → TeX compilation → Journal templates. The name comes from `manifest.json` `name`, otherwise from the ZIP file name; the entry prefers `manifest.entry`, then `main.tex`. Templates live in the `LaTeXTemplate` folder beside `MarkFlowAW.exe` (falling back to the app data folder), where you can inspect files, open the template folder, delete or re-import; importing an existing name asks before overwriting. No templates are bundled; Get templates opens the template repository.

The app writes the bundled usage and syntax docs into `MarkFlowAI/docs`; when asked about MarkFlow usage, syntax, export or settings, the AI reads these documents before answering instead of inventing features.

### File safety

The current document is saved and the workspace snapshotted before a turn; AI changes are accepted and refreshed automatically and the change statistics remain in the conversation. Commands run through dsh tools and appear in the conversation; the app adds no separate interactive terminal.

## Settings and shortcuts

Settings opens a separate desktop window with remembered geometry and support for moving between displays. Categories cover Appearance & reading, Paper & images, Sidebar navigation, Editing & files, Word conversion, TeX compilation, AI assistant and Keyboard shortcuts. Search finds options; the reading preview appears only in Appearance. Changes take effect and save immediately; there is no Apply or Cancel button, and the page stays open.

| Action | Effect |
| --- | --- |
| Close | Close Settings; changes are already saved. |
| Reset this category | Reset only the current category and apply it immediately. |
| Check for updates | Open the update checker (desktop edition). |
| Help | Open offline help. |

Language offers Simplified Chinese and English and applies to menus, tooltips, welcome, settings and offline help. Documents, file paths and original license texts are preserved. Startup mode applies at the next launch. Body and monospace font choices list fonts installed on the system. Animations offer System, On and Off; System follows reduced-motion preferences. Transitions cross-fade in place for about 0.4 seconds: outgoing content fades out where it is, incoming content fades in at its final position, and nothing slides. The text input surface stays steady during composition input. Settings, help and shortcut windows remember their last position, reopen there, and are kept inside the visible screen.

The desktop edition can check for updates from the version button next to Help in the title bar or from Settings → Check for updates; both open a dedicated update window. It also checks automatically at 12:00 each day and catches up on the next launch if a check was missed. A new release shows a blue dot on the version button. The update window remembers its position and size like the settings and help windows, can be moved by its title bar and resized from its edges, and follows the interface language. It shows the current and latest versions, publication date, download size and release notes. You can open the download page or download `MarkFlowAW.exe` in the app, verify its SHA-256, replace the current program, then choose Restart now or Restart later. Network failures or a read-only program folder show a message and fall back to the download page.

Help and Keyboard shortcuts use title-bar controls. Desktop auxiliary windows use native minimize, maximize, close and edge resizing. Embedded windows provide equivalent controls and resizing at all edges; minimize collapses the content, and maximize toggles the available viewport. Help has no bottom Close button. Esc closes help.

| Default shortcut | Action |
| --- | --- |
| Ctrl+S / Ctrl+Shift+S | Save / Save as |
| Ctrl+Z / Ctrl+Y or Ctrl+Shift+Z | Undo / Redo |
| Ctrl+F / Ctrl+H | Find / Replace |
| Ctrl+Shift+V | Editing / reading mode |
| Ctrl+Shift+O | Toggle sidebar |
| Ctrl+Shift+A | AI assistant |
| Ctrl+G | Go to line |
| Ctrl+Shift+R | Refresh preview |
| Ctrl+U / Ctrl+Shift+C | Underline / Copy as rich text |
| F11 | Focus mode / Full editing |

Focus a shortcut field and press a combination; Esc restores its default. Help and equation resources work offline. External links open through the host only when clicked. Help search filters the current document; chapter navigation jumps within it.
