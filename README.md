# Justwrite-View

A [flomo](https://flomoapp.com/)-inspired memos stream plugin for [Obsidian](https://obsidian.md). It turns your daily notes (or yearly files) into a beautiful, searchable, and filterable memo timeline — all stored locally in your vault as plain Markdown.


Based on [Memos View](https://github.com/likemuuxi/obsidian-memos-view), with upstream attribution and license retained.

## Long-memo build

This fork adds 320px memo previews with in-place expansion, a collapsible composer,
and an optional capture time zone. Markdown storage remains compatible with upstream.
For diary isolation, set the independent memo folder to `Memos`, daily storage,
read heading `Memos`, store heading `Memos`, and timestamp format `HH:mm`. The companion JustWrite Memo route uses the same contract. Historical date-only records
use the explicit `--:--` timestamp and display “Time not recorded”; they never acquire a fabricated time.

Build with `npm ci && npm run build`; run regression tests with `npm test`. Install only
`main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/justwrite-view/`, then reload
the plugin. Keep local `data.json` when updating this build. The plugin ID is
`justwrite-view`; see the migration instructions below before replacing an older build.

Includes fixes for heading-filtered edit targets, exact heading matching, bulk deletion
offsets and draft retention after failed saves. UI-only disclosure does not modify memo files.

Unsaved text is stored locally on this device so you can resume writing after switching apps.
The main view and sidebar keep separate drafts. Inline edits also store the original text
and source path to match the correct entry. Drafts older than seven days are discarded
when the plugin next tries to restore them.

## Opening Justwrite on mobile

On iOS and Android, tap the lightbulb near the lower-right corner. It hides while
typing and when Justwrite is already visible. The button returns to an existing
Justwrite tab or opens a new one, leaving your note open.

Under **Settings → Justwrite-View**, select **Open now** to open the view even if
**Show floating button** is off. Enable **Open on mobile startup** to open the
view after Obsidian restores your workspace. This option is off by default and
does not trigger when you switch back from another app.

When you scroll down in the main view, select the up arrow beside **Random walk**
in the toolbar to return to the top. Long entries expand in place, with the collapse
button on the right.

## Features

- **Memo stream view** — A dedicated view that displays all your memos in a chronological stream, grouped by day.
- **Quick capture** — On phones, select the collapsed composer to start writing. Use the collapse button to make more room for reading, then select the collapsed bar to write again. New memos are appended to today's daily note (or yearly file) as timestamped list items.
- **Daily notes & yearly files** — Choose between storing memos in daily note files (`YYYY-MM-DD.md`) or yearly files (`YYYY.md`) organized by date headings.
- **Heatmap calendar** — A GitHub-style contribution heatmap in the sidebar shows your memo activity over the past 12 weeks. Hover to preview, click to filter.
- **Tag tree** — A collapsible nested tag tree in the sidebar for quick tag-based filtering.
- **Search** — Full-text search across memo content, source file names, and tags with highlighted matches.
- **Sort & filter** — Sort by created or edited time. Filter by status (active, archived, deleted) or by view (today, this week, to-do, has tags, has image, has link).
- **Pin, archive, delete** — Pin important memos to the top, archive completed ones, or soft-delete memos. Permanently purge deleted memos when ready.
- **Inline editing** — Double-click any memo card to edit it inline, or use the "Edit" action from the context menu.
- **Random walk** — Discover forgotten memos with a random walk modal that surfaces a random memo from your collection.
- **Quote** — Quote any memo into the composer as a callout block.
- **Rich composer** — Formatting toolbar with bold, italic, strikethrough, task lists, bullet lists, numbered lists, and image insertion. Selection toolbar appears when text is selected.
- **Wikilink autocomplete** — Type `[[` to search and insert wikilinks to files, headings, paragraphs, and blocks. Supports `#` anchor navigation.
- **Tag autocomplete** — Type `#` to get tag suggestions from your existing memos.
- **Image paste** — Paste images from clipboard directly into memos. They are saved as attachments and embedded automatically.
- **Share as image** — Generate beautiful shareable images from any memo with 6 built-in card styles (Daily, Ticket, Phone, Memo, Clean, Plain). Copy to clipboard or save as PNG.
- **Bound file** — Bind a specific file so that opening it automatically switches to the Memos view.
- **i18n** — English and Simplified Chinese UI translations.

## Commands

| Command | Description |
|---|---|
| **Open memos view** | Opens the Memos view in the active leaf |
| **Refresh memos view** | Reloads all memos from daily notes |
| **Random walk memo** | Opens a random memo in a modal |

## Settings

| Setting | Description |
|---|---|
| **Display name** | Shown in the sidebar header of the Memos view |
| **Timestamp format** | Pattern for memo timestamps (e.g. `HH:mm`, `HH:mm:ss`) |
| **Bound file** | When this file is opened, the editor leaf switches to the Memos view |
| **Memo storage mode** | Store memos in daily notes (`YYYY-MM-DD.md`) or yearly files (`YYYY.md`) |

## How memos are stored

Memos are stored as timestamped list items in your Markdown files, so they remain fully compatible with Obsidian's native editing and search.

**Daily note example** (`2025-05-27.md`):

```markdown
- 09:15 Had an idea for the new feature #project/idea
  Some additional thoughts here.
- 14:30 Meeting notes with the team
  - Discussed roadmap
  - Agreed on timeline
```

**Yearly file example** (`2025.md`):

```markdown
# 2025

## 2025-05-27 周二

- 09:15 Had an idea for the new feature #project/idea
- 14:30 Meeting notes with the team
```

Status markers (archived, deleted, pinned) are stored inline using Obsidian's property syntax:

```markdown
- 09:15 Some memo content [pinned::20250527101500]
```

## Installation

### From GitHub Releases (recommended)

1. Download `main.js`, `manifest.json`, and `styles.css` (or `justwrite-view.zip`) from the [latest release](https://github.com/DarinRowe/Justwrite-View/releases/latest).
2. Place `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/justwrite-view/`.
3. Reload Obsidian and enable **Justwrite-View** in Community plugins.
   You can also install and update automatically via [BRAT](https://github.com/TfTHacker/obsidian42-brat) using `DarinRowe/Justwrite-View`.

### Build from source

Build with `npm ci && npm run build`, then copy `main.js`, `styles.css`, and `manifest.json` to
`<vault>/.obsidian/plugins/justwrite-view/`. Enable **Justwrite-View** in Community plugins.
Keep an existing `data.json` when updating. The internal plugin ID is `justwrite-view`.

### Updating with Fast Note Sync

If configuration sync includes the plugin folder, update the three files on one device.
After sync finishes, reload Justwrite-View on the other devices. If you exclude
`.obsidian/community-plugins.json`, enable the plugin on each device once.

### Upgrade from the old `memos-view` ID

1. Back up `.obsidian/plugins/memos-view/` and your Obsidian configuration.
2. Disable the old plugin, leaving its `data.json` in place for the first new-plugin load.
3. Install this build into `.obsidian/plugins/justwrite-view/` and enable **Justwrite-View**.
4. If the new plugin has no `data.json`, it copies the complete old settings and any WeChat receive state once. Existing new settings always take priority; invalid settings are preserved and reported instead of overwritten.
5. Check the memo folder and existing entries, then archive the disabled old plugin folder outside `.obsidian/plugins/`.

No Markdown or attachments are moved or rewritten. View-type identifiers remain stable so saved workspace tabs/sidebar layouts continue to open. Plugin command IDs now start with `justwrite-view:`; custom shortcuts or command links that use `memos-view:` must be migrated to the corresponding new prefix. Never enable the old and new plugin simultaneously.

## Development

```bash
npm install
npm run dev
```

- `npm run dev` — Start esbuild in watch mode
- `npm run build` — Production build

## Acknowledgements

Justwrite-View is forked from [Memos View](https://github.com/likemuuxi/obsidian-memos-view) by [Muuxi](https://github.com/likemuuxi).

## License

[MIT](LICENSE)
