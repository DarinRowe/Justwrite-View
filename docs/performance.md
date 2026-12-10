# Performance verification — 0.5.3-memo.3

Measured on 2026-12-09 in Obsidian 1.15.1 on macOS. The app benchmark used a trial vault containing 14 migrated memos in 11 Markdown files. No content changes were made to the production notes.

| Scenario | Before | After |
| --- | ---: | ---: |
| Eight unchanged refreshes: memo `cachedRead` calls | 88 | 0 |
| Unchanged refresh: median elapsed time | 194.3 ms | 0.3 ms |
| Live editor controllers across eight refreshes | 3 → 11 | 1 → 1 |
| Heatmap popup elements across eight refreshes | 2 → 10 | 1 → 1 |
| An unrelated Journal change: Memos refreshes | 1 | 0 |
| Loading 150 cards: cumulative Markdown render calls | 300 | 150 |

The first five measurements are from the running trial vault. Pagination is a deterministic VM/DOM harness exercising the actual view class. The timing describes a warm, unchanged refresh; it is not a first-open, write, whole-app CPU, or RAM benchmark. `cachedRead` counts are API calls, not proof of physical disk reads. The baseline already contained retained editor controllers and popups; the after measurement starts after reloading the fixed plugin.

## Changes

- Share parsed memo entries between views. Reuse in-flight reads and read at most four files concurrently per scan. Cache admission is bounded by an estimated 16 MiB entry budget and 2,048 files. Over-budget scans keep resident entries instead of evicting the whole cache in a cycle. This budget does not cap total Obsidian process memory.
- Invalidate on relevant modify/create/delete/rename events, including same-stat writes and parent-folder renames. Invalidate before suppressing the plugin's own write events. Do not refresh for unrelated diary edits; coalesce memo event bursts for 120 ms. Serialize overlapping refreshes with one trailing pass.
- Keep the existing UI when parsed entries and settings are unchanged. Guard asynchronous reads so older snapshots cannot overwrite newer ones.
- Scope Markdown components, suggestion controllers, preview timers and heatmap popups to their view/render lifetime. Dispose listeners and detached editors. Closing the last Memos view releases the shared parse cache.
- Append newly requested pages instead of rendering earlier pages again. Filtering no longer calculates unused sidebar statistics/heatmaps. Coalesce scroll work to animation frames; restore scrolling on layout changes rather than polling for 12/60 frames. User navigation cancels scroll restoration.
- No new runtime dependencies, persistent index, log, or cache files. The three shipped artifacts total approximately 602 KiB. The update targets CPU work and retained resources; it does not claim a smaller bundle. Development `node_modules` is not part of the installed plugin.

## Reproducible regression checks

Run from the plugin repository:

```sh
npm run build
npm test
npx eslint src/main.ts src/memos/core/memoStore.ts src/memos/core/viewModel.ts src/memos/ui/memosView.ts src/memos/ui/memosSidebar.ts src/editor/wikilinkSuggest.ts
```

The 27 tests/checks include a 1,000-file synthetic store, warm-cache reuse, read concurrency, concurrent callers, same-stat invalidation, cache capacity and failed-read recovery, rename/delete/heading changes, root-folder relevance, event bursts, refresh ordering, pagination, retained controller cleanup and heatmap ownership. The fake-DOM harness measures work/retention counts rather than Chromium RAM or frame rate.

The running-app acceptance additionally exercised memo creation, external modification, rename out of/into the memo folder, deletion, 12 open/cancel editor cycles, repeated heatmap previews and complete reading of all 14 historical memos. Temporary test files were removed. Existing memo and Journal file hashes remained unchanged after production installation, and the editor draft was preserved.

Future profiling should use a representative large vault before adding virtualization or persistent indexes. Large uncached files still require parsing, and deliberately expanded/loaded cards still consume DOM and Markdown-rendering memory.

## 0.5.3-memo.6 compared with 0.5.3-memo.5

| Operation | Before | After |
| --- | ---: | ---: |
| Tag plus keyword search, median process CPU | 43.172 ms | 0.632 ms |
| Body reads during that query | 6,000 | 60 |
| Estimated cumulative heap allocation per query | 57.945 MiB | 0.895 MiB |
| 100,000 Chinese translation lookups, median elapsed time | 607.18 ms | 21.65 ms |
| Three installed release files, logical bytes | 617,628 | 407,452 |

Search used Node 22.22.2 and 6,000 synthetic 9,960-character bodies, with 60 matches after the tag filter. The CPU benchmark alternated implementations for 25 timed comparisons and checked result identity and order. V8 allocation sampling used independent processes, five passes of ten queries, a 4 KiB sampling interval, and included objects collected by minor and major GC. These sampled allocations describe temporary work in the query path. Whole-app RSS and peak heap were not measured.

Dedicated memo folders now enumerate their own subtree. Vault-root mode still searches the entire vault. A dedicated-folder capture skips the daily-note configuration read. The heatmap prepares previews for at most five entries per visible day and counts all active days. Sticky-date scrolling uses binary search over rendered headers. The bundled SILK codec uses build-time Brotli and first-use desktop decompression. The generated WASM bytes and decoded PCM matched the reference codec in a synthetic voice-message round trip.

The build and 38 automated checks passed. In the running trial vault the plugin handled creation, edits, renaming out of and back into the memo folder, deletion, 12 editor cycles and heatmap previews. Production reloaded with 14 identical memo records, identical settings and 177 unchanged Markdown file hashes across Memos and Journal.

## 0.5.3-memo.7 compared with 0.5.3-memo.6

| Workload | Before | After |
| --- | ---: | ---: |
| Six inline edit/cancel cycles in Obsidian, 14 memo cards, card render calls | 168 | 12 |
| One edit/cancel cycle in the 50-card test harness, Markdown render calls | 99 | 1 |
| Cold parse of one file containing 600 long memos, median elapsed | 67.84 ms | 40.20 ms |
| Cold parse, median sampled cumulative allocation | 113.54 MiB | 58.12 MiB |
| Locate one cached entry for editing in that file, median elapsed | 61.21 ms | 42.42 ms |
| Validate and remove 75 pre-marked records from a synthetic file, median elapsed | 4,838 ms | 45 ms |

Inline editing replaces the selected card and disposes its Markdown processors and editor listeners. Filtered-out drafts and changes in source identity use the stream refresh path. The trial retained the neighboring card through all six edit/cancel cycles. All 14 rendered bodies shared one disclosure ResizeObserver. Real-app checks covered expanding and collapsing a long memo and changing a short memo's rendered height after the initial render. Compact views skip unused tag and heatmap aggregates. Random-walk previews now unload their own Markdown components on shuffle and close.

The parser/writer benchmark used a synthetic file of 5,207,639 UTF-16 code units, including code fences, lists and status markers. The bulk operation validated every selection before composing output. Outputs matched byte-for-byte, and 300 differential Markdown fixtures matched the previous version. The allocation measurement used V8 allocation sampling at a 32 KiB interval including minor- and major-GC-collected objects. It describes allocations during the synthetic parse. Process RSS and peak heap were not measured.

All 39 automated checks passed. The running trial also exercised create, modify, rename, delete, 12 editor cycles and heatmap preview cleanup. Production reloaded with all 14 memo records, the same settings, and identical hashes for the 177 Markdown files in Memos and Journal.

## 0.5.3-memo.8 compared with 0.5.3-memo.7

| Scenario | Before | After |
| --- | ---: | ---: |
| Parse 600 long daily-file records, process CPU | 61.58 ms | 45.37 ms |
| Parse the same records in a yearly file, process CPU | 67.28 ms | 45.78 ms |
| Estimated cumulative allocation, daily / yearly parse | 88.22 / 102.29 MiB | 68.53 / 64.98 MiB |
| Warm scan of 1,800 files, instrumented Promise resources | 5,414 | 14 |
| Broad wikilink lookup in 40,002 files, process CPU | 42.33 ms | 19.25 ms |
| Broad wikilink lookup, sampled allocation | 9.02 MiB | 4.53 MiB |
| Paragraph suggestions in a 10,000-paragraph CRLF file, process CPU | 21.56 ms | 1.84 ms |
| Paragraph suggestions, sampled allocation | 43.98 MiB | 9.19 MiB |
| Tag suggestions, 144 synthetic input events across 6,000 memos, process CPU | 1,517 ms | 50 ms |
| View model including 7,000 unique tags across 12,000 records, process CPU | 240.57 ms | 29.87 ms |
| 15 warm attachment queries over 6,000 long records, process CPU | 283.14 ms | 50.14 ms |

Daily parsing now emits entries directly. The block scanner stores text offsets and preserves original line coordinates. Yearly parsing consumes one day at a time. Completed parse-cache entries can be used synchronously, while simultaneous reads still share the pending promise and cold reads stay bounded. Both warm-scan versions performed zero file reads. The warm elapsed-time difference was small.

Wikilink file suggestions retain a bounded shortlist at the default limit. Metadata suggestions stop at the requested count. Paragraph suggestions iterate until enough matches are found, preserving block insertion offsets. Editor input skips duplicate keyup queries and interim IME composition searches. Arrow navigation reuses existing suggestion nodes. The tag vocabulary is lazily rebuilt when the view snapshot changes, tag sorting shares a numeric collator, and expanding a sidebar branch only replaces its descendants. Repeated attachment-type filters reuse a weakly keyed classification for each immutable memo.

Timing figures are medians from Node comparison harnesses. Allocation figures are V8 sampling estimates including objects collected during the operation. Whole-process RSS and peak heap were not measured. Validation included 41 automated checks, 6,000 parser comparisons over 1,200 generated Markdown inputs and 140 wikilink query/limit comparisons. The running Obsidian trial verified branch toggles, keyboard selection retaining candidate nodes, memo creation and editing, rename/delete, disclosure resizing and heatmap cleanup. Production reloaded with identical settings and 14 memo records. SHA-256 hashes for all 177 Memos and Journal Markdown files matched.

## Local comparison: 0.5.3-memo.9 to 0.5.3-memo.10

Measured on the same synthetic inputs with Node. CPU figures are process CPU medians for the specified workload. MiB figures estimate cumulative temporary allocations with V8 sampling. These measurements do not establish an Obsidian-wide RSS or idle CPU change.

| Operation | .9 | .10 |
| --- | ---: | ---: |
| Read a selected section three times with 1,200 unrelated entries following it | 5.88 ms | 0.19 ms |
| Parse 48 long entries with deletion markers | 14.45 ms | 6.41 ms |
| Construct time-format regexes for 12,000 parses after warm-up | 12,000 | 0 |
| Serialize 50 long entries of 180 lines each | 5.35 ms | 2.53 ms |
| Search 6,000 mixed-language long memos with a short ASCII query | 79.97 ms | 29.00 ms |
| Filter those memos for tasks | 35.22 ms | 29.35 ms |
| Filter those memos for links | 32.90 ms | 21.74 ms |
| Candidate rows created for 1,000 input events with the same result | 1,000 | 1 |
| Caret measurement elements created for those inputs | 4,000 | 4 |
| Find initial paragraph suggestions in a 3.70M-character CRLF fixture | 1.79 ms | 0.04 ms |
| Full paragraph search miss, with streaming enabled in both versions to isolate prefiltering | 14.33 ms | 5.39 ms |
| Path property reads when ranking 40,002 shared-prefix file candidates | 80,124 | 40,122 |
| Array entries copied when browsing 150 cards in three pages | 300 | 0 |
| Full-content disclosure hashes for those cards with no expanded card or editor | 150 | 0 |

Parsing a 600-entry yearly file used 46.61 → 26.52 ms of CPU and 68.34 → 27.59 MiB of sampled allocation. ASCII keyword searches used about 95 → below 0.01 MiB per query. Paragraph suggestion reads used 9.20 → 0.06 MiB. Regression coverage includes status markers in code fences, Unicode case folding, literal query punctuation, multi-paragraph serialization, CRLF offsets, current insertion callbacks and stable pagination.
