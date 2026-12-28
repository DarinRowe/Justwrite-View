const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load, loadEntryStoreModules, loadStreamStateModules, loadEditingModules, loadEntryCoordinator } = require('./helpers/loadEntryStore.cjs');

class TFile {
  constructor(path, mtime = 1000, size = 100) {
    this.path = path;
    const slash = path.lastIndexOf('/');
    const fileName = slash >= 0 ? path.slice(slash + 1) : path;
    this.basename = fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName;
    this.extension = fileName.includes('.') ? fileName.slice(fileName.lastIndexOf('.') + 1) : '';
    this.stat = { mtime, size };
  }
}
class TFolder {
  constructor(path, children = []) {
    this.path = path;
    this.children = children;
  }
}
const Vault = {
  recurseChildren(folder, visit) {
    for (const child of folder.children) {
      visit(child);
      if (child.children) this.recurseChildren(child, visit);
    }
  },
};

const baseObsidian = { TFile, TFolder, Vault, normalizePath: (p) => p };
const { journalParser, entryStore } = loadEntryStoreModules(baseObsidian);
const { viewModel, streamState } = loadStreamStateModules();

test('journal path matching accepts valid date formats and rejects configs, yearly notes, and invalid dates', () => {
  const { extractJournalDayKeyFromPath, isJournalStorePath } = journalParser;
  assert.equal(extractJournalDayKeyFromPath('Journal/2026-12-07.md', 'Journal'), '2026-12-07');
  assert.equal(extractJournalDayKeyFromPath('Journal/_justwrite_config.md', 'Journal'), null);
  assert.equal(extractJournalDayKeyFromPath('Journal/2026.md', 'Journal'), null);
  assert.equal(extractJournalDayKeyFromPath('Journal/2026-02-30.md', 'Journal'), null);
  assert.equal(extractJournalDayKeyFromPath('Journal/2026-13-01.md', 'Journal'), null);
  assert.equal(extractJournalDayKeyFromPath('Journal-other/2026-12-07.md', 'Journal'), null);
  assert.equal(extractJournalDayKeyFromPath('Journal/2026-12-07.png', 'Journal'), null);

  assert.equal(extractJournalDayKeyFromPath('Journal/20261207.md', 'Journal', 'YYYYMMDD'), '2026-12-07');
  assert.equal(extractJournalDayKeyFromPath('Journal/2026/12/2026-12-07.md', 'Journal', 'YYYY/MM/YYYY-MM-DD'), '2026-12-07');
  assert.equal(extractJournalDayKeyFromPath('Journal/07-12-2026.md', 'Journal', 'DD-MM-YYYY'), '2026-12-07');
  assert.equal(extractJournalDayKeyFromPath('Journal/Daily 2026-12-07.md', 'Journal', '[Daily ]YYYY-MM-DD'), '2026-12-07');
  assert.equal(isJournalStorePath('2026-12-07.md', '', 'YYYY-MM-DD'), true);
});

test('parseDailyNoteToJournal preserves justwrite headings, extracts tags, and strips shared-folder memo section safely', () => {
  const file = new TFile('Journal/2026-12-07.md', 5000, 300);
  const raw = [
    '---',
    'mood: good',
    '---',
    '',
    '## 📝 What happened today?',
    '**18:08**',
    'Reviewing architecture #AI #project/view',
    '',
    '```md',
    '## Memos',
    '- 10:00',
    '  literal example inside fence',
    '```',
    '',
    '## Memos',
    '- 19:00',
    '  Separate memo entry #memoOnly',
    '',
    '## ✅ What did you accomplish?',
    '- [x] Shipped feature #dev',
  ].join('\n');

  const full = journalParser.parseDailyNoteToJournal(file, raw, '2026-12-07');
  assert.equal(full.kind, 'journal');
  assert.equal(full.dayKey, '2026-12-07');
  assert.equal(full.sourceLine, 4);
  assert.ok(full.content.includes('Separate memo entry'));
  assert.deepEqual([...full.tags], ['#AI', '#project/view', '#memoOnly', '#dev']);

  const stripped = journalParser.parseDailyNoteToJournal(file, raw, '2026-12-07', 'Memos');
  assert.ok(stripped.content.includes('literal example inside fence'));
  assert.ok(stripped.content.includes('Shipped feature'));
  assert.equal(stripped.content.includes('Separate memo entry'), false);
  assert.deepEqual([...stripped.tags], ['#AI', '#project/view', '#dev']);

  const memoOnly = journalParser.parseDailyNoteToJournal(
    file,
    '## Memos\n- 10:00\n  only memos here\n',
    '2026-12-07',
    'Memos',
  );
  assert.equal(memoOnly, null);
});

test('EntryStore journal cache skips non-date files before I/O, bounds concurrency, and shares warm entries', async () => {
  const { EntryStore } = entryStore;
  const dateFiles = Array.from({ length: 12 }, (_, i) =>
    new TFile(`Journal/2026-11-${String(i + 1).padStart(2, '0')}.md`, 100, 60));
  const configFile = new TFile('Journal/_justwrite_config.md', 100, 500);
  const yearlyFile = new TFile('Journal/2026.md', 100, 500);
  const allChildren = [configFile, yearlyFile, ...dateFiles];
  const content = new Map(dateFiles.map((f) => [f.path, `## 📝 What happened today?\nEntry for ${f.basename} #daily`]));
  let reads = 0;
  let active = 0;
  let peak = 0;
  const app = {
    vault: {
      getFolderByPath: (name) => (name === 'Journal' ? new TFolder('Journal', allChildren) : null),
      getMarkdownFiles: () => assert.fail('must not enumerate whole vault for dedicated Journal folder'),
      cachedRead: async (file) => {
        assert.notEqual(file.path, configFile.path, '_justwrite_config.md must never be read');
        assert.notEqual(file.path, yearlyFile.path, 'yearly file must never be read');
        reads++;
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        return content.get(file.path);
      },
    },
  };

  const makeStore = (opts = {}) => {
    const s = new EntryStore(app, () => ({ memoFolder: 'Memos', memoReadHeading: 'Memos', boundFilePath: '' }), opts);
    s.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD' };
    return s;
  };
  const store = makeStore();
  const [first, concurrent] = await Promise.all([
    store.readJournalEntries(),
    store.readJournalEntries(),
  ]);
  assert.equal(first.length, 12);
  assert.equal(concurrent.length, 12);
  assert.equal(reads, 12);
  assert.ok(peak <= 4);

  const warm = await store.readJournalEntries();
  assert.equal(reads, 12);
  assert.equal(warm[0], first[0]);

  content.set(dateFiles[0].path, '## 📝 What happened today?\nUpdated entry #updated');
  store.invalidateFile(dateFiles[0].path);
  const refreshed = await store.readJournalEntries();
  assert.equal(reads, 13);
  assert.ok(refreshed[0].content.includes('Updated entry'));

  // Memory-bounded cache evicts without dropping displayed entries
  const tinyStore = makeStore({ journalCacheBytes: 1 });
  const uncached = await tinyStore.readJournalEntries();
  assert.equal(uncached.length, 12);
});

test('mixed viewModel places same-day journal first, keeps pinned memos on top, and filters cleanly', () => {
  const { filterMemos, buildMemoHeatmap } = viewModel;
  const makeDate = (dayKey, hour = 0) => {
    const d = new Date(`${dayKey}T00:00:00`);
    d.setHours(hour, 0, 0, 0);
    return d.getTime();
  };
  const journalDec7 = {
    kind: 'journal',
    id: 'journal::Journal/2026-12-07.md',
    content: '## 📝 What happened today?\n- [ ] Follow up OpenBot #AI',
    sourcePath: 'Journal/2026-12-07.md',
    sourceBasename: '2026-12-07',
    sourceIndex: 0,
    sourceLine: 0,
    tags: ['#AI'],
    createdAt: makeDate('2026-12-07', 0),
    createdLabel: '',
    updatedAt: 2000,
    dayKey: '2026-12-07',
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
  };
  const memoDec7Early = {
    id: 'Memos/2026-12-07.md::0',
    content: 'Morning memo about OpenBot #dev',
    sourcePath: 'Memos/2026-12-07.md',
    sourceBasename: '2026-12-07',
    sourceIndex: 0,
    sourceLine: 2,
    tags: ['#dev'],
    createdAt: makeDate('2026-12-07', 9),
    createdLabel: '09:00',
    updatedAt: 1000,
    dayKey: '2026-12-07',
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
  };
  const memoDec7Late = {
    ...memoDec7Early,
    id: 'Memos/2026-12-07.md::1',
    content: 'Evening memo #AI',
    tags: ['#AI'],
    createdAt: makeDate('2026-12-07', 21),
    createdLabel: '21:00',
  };
  const pinnedMemoDec6 = {
    ...memoDec7Early,
    id: 'Memos/2026-12-06.md::0',
    content: 'Pinned note',
    dayKey: '2026-12-06',
    createdAt: makeDate('2026-12-06', 12),
    createdLabel: '12:00',
    pinnedAt: '20261206120000',
  };
  const archivedMemo = {
    ...memoDec7Early,
    id: 'Memos/2026-12-05.md::0',
    content: 'Archived memo',
    dayKey: '2026-12-05',
    createdAt: makeDate('2026-12-05', 10),
    archivedAt: '20261205100000',
  };

  const entries = [memoDec7Early, journalDec7, memoDec7Late, pinnedMemoDec6, archivedMemo];

  const desc = filterMemos(entries, '', null, null, 'created-desc', 'all', 'none');
  assert.deepEqual(desc.map((e) => e.id), [
    pinnedMemoDec6.id,
    journalDec7.id,
    memoDec7Late.id,
    memoDec7Early.id,
  ]);

  const asc = filterMemos(entries, '', null, null, 'created-asc', 'all', 'none');
  assert.deepEqual(asc.map((e) => e.id), [
    pinnedMemoDec6.id,
    journalDec7.id,
    memoDec7Early.id,
    memoDec7Late.id,
  ]);

  // Mixed keyword search hits both journal and memo
  const mixedSearch = filterMemos(entries, 'OpenBot', null, null, 'created-desc', 'all', 'none');
  assert.deepEqual(mixedSearch.map((e) => e.id), [journalDec7.id, memoDec7Early.id]);

  // Mixed tag search hits both journal and memo
  const tagSearch = filterMemos(entries, '', '#AI', null, 'created-desc', 'all', 'none');
  assert.deepEqual(tagSearch.map((e) => e.id), [journalDec7.id, memoDec7Late.id]);

  // Todo filter matches journal task items
  const todoHits = filterMemos(entries, '', null, null, 'created-desc', 'all', 'todo');
  assert.deepEqual(todoHits.map((e) => e.id), [journalDec7.id]);

  // Archived status excludes journal cards
  const archivedOnly = filterMemos(entries, '', null, null, 'created-desc', 'archived', 'none');
  assert.deepEqual(archivedOnly.map((e) => e.id), [archivedMemo.id]);

  // Heatmap marks journal previews
  const todayKey = new Date().toISOString().slice(0, 10);
  const heatmapResult = buildMemoHeatmap([{ ...journalDec7, dayKey: todayKey }]);
  const todayCell = heatmapResult.heatmap.flatMap((w) => w.cells).find((c) => c.dayKey === todayKey);
  if (todayCell) {
    assert.equal(todayCell.previews[0].isJournal, true);
  }
});

test('main vault watcher stays silent on Journal edits in Memo-only mode and refreshes only when Journal/All is open', async () => {
  class StubView {
    constructor(mode) { this.mode = mode; }
    includesJournalSource() { return this.mode !== 'memos'; }
    includesMemoSource() { return this.mode !== 'journal'; }
    async refresh() {}
  }
  const obsidian = { Plugin: class {}, TFile, TFolder, Vault, normalizePath: (p) => p };
  const entryCoordinator = loadEntryCoordinator({ obsidian, MemosView: StubView });
  const Plugin = load('src/main.ts', {
    obsidian,
    './settings': { DEFAULT_SETTINGS: { defaultSourceMode: 'memos' } },
    './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
    './memos/core/entryStore': entryStore,
    './memos/entryCoordinator': entryCoordinator,
    './memos/ui/memosView': { MemosView: StubView },
    './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
  }).default;

  const wait = () => new Promise((r) => setTimeout(r, 160));
  const plugin = new Plugin();
  plugin.settings = { memoFolder: 'Memos', memoReadMode: 'daily', memoReadHeading: 'Memos', boundFilePath: '' };
  let activeView = new StubView('memos');
  let refreshes = 0;
  plugin.app = {
    workspace: {
      getLeavesOfType: (type) => (type === 'main' ? [{ view: activeView }] : []),
    },
  };
  plugin.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD' };
  plugin.coordinator.refreshAllViews = async () => { refreshes++; };

  // Separate folders -> no excluded heading stripped from Journal
  assert.equal(plugin.entryStore.getJournalExcludedHeading(), '');

  // Memo-only view open: Journal edit must NOT trigger refresh
  plugin.coordinator.handleVaultChange(new TFile('Journal/2026-12-09.md'));
  await wait();
  assert.equal(refreshes, 0);

  // Switch to Journal view: ignore separate memo edits, but pick up a newly synced config
  activeView = new StubView('journal');
  plugin.coordinator.handleVaultChange(new TFile('Memos/2026-12-09.md'));
  await wait();
  assert.equal(refreshes, 0);
  plugin.coordinator.handleVaultChange(new TFile('Journal/_justwrite_config.md'));
  await wait();
  assert.equal(refreshes, 1);
  refreshes = 0;

  plugin.coordinator.handleVaultChange(new TFile('Journal/2026-12-09.md'));
  await wait();
  assert.equal(refreshes, 1);

  // Switch to All view: both Memo and Journal edits trigger refresh
  activeView = new StubView('all');
  plugin.coordinator.handleVaultChange(new TFile('Journal/2026-12-08.md'));
  await wait();
  assert.equal(refreshes, 2);

  // Shared folder -> memoReadHeading is excluded from Journal cards
  plugin.settings.memoFolder = '';
  assert.equal(plugin.entryStore.getJournalExcludedHeading(), 'Memos');
});

test('MemosView lazy-loads sources by mode, preserves search on switch, and supports inline editing on journal cards', async () => {
  let memoLoads = 0;
  let journalLoads = 0;
  const memoEntry = {
    id: 'Memos/2026-12-09.md::0',
    content: 'Memo body',
    sourcePath: 'Memos/2026-12-09.md',
    sourceBasename: '2026-12-09',
    sourceIndex: 0,
    sourceLine: 1,
    tags: [],
    createdAt: 100,
    createdLabel: '10:00',
    updatedAt: 100,
    dayKey: '2026-12-09',
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
  };
  const journalEntry = {
    kind: 'journal',
    id: 'journal::Journal/2026-12-09.md',
    content: '## 📝 What happened today?\nJournal body',
    sourcePath: 'Journal/2026-12-09.md',
    sourceBasename: '2026-12-09',
    sourceIndex: 0,
    sourceLine: 0,
    tags: [],
    createdAt: 50,
    createdLabel: '',
    updatedAt: 200,
    dayKey: '2026-12-09',
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
  };
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const viewObsidian = { ItemView: Component, Component, TFile, Platform: { isPhone: false } };
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() {}
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => m.id,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian: viewObsidian,
    i18n: { t: (k) => k },
    memoStream: stubMemoStream,
  });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: viewObsidian,
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  });

  const plugin = {
    settings: { defaultSourceMode: 'memos', timestampFormat: 'HH:mm', memoReadMode: 'daily', memoReadHeading: 'Memos', boundFilePath: '' },
    entryStore: {
      readEntries: async (mode) => {
        if (mode === 'memos') { memoLoads++; return [memoEntry]; }
        if (mode === 'journal') { journalLoads++; return [journalEntry]; }
        memoLoads++; journalLoads++; return [memoEntry, journalEntry];
      },
    },
  };

  const view = new MemosView(null, plugin);
  view.app = { workspace: { requestSaveLayout() {} } };
  view.render = async () => {};

  // Default Memos mode: zero Journal reads
  const memosOnly = await view.readSnapshot();
  assert.equal(memosOnly.length, 1);
  assert.equal(memoLoads, 1);
  assert.equal(journalLoads, 0);

  // Switch to Journal mode: preserves searchTerm, resets archived filter, zero Memo reads
  view.streamState.setSearch('OpenBot');
  view.streamState.statusFilter = 'archived';
  view.setSourceMode('journal');
  assert.equal(view.streamState.searchTerm, 'OpenBot');
  assert.equal(view.streamState.statusFilter, 'all');
  const journalOnly = await view.readSnapshot();
  assert.equal(journalOnly.length, 1);
  assert.equal(journalOnly[0].kind, 'journal');
  assert.equal(memoLoads, 1);
  assert.equal(journalLoads, 1);

  // Switch to All mode: merges both
  view.setSourceMode('all');
  const combined = await view.readSnapshot();
  assert.equal(combined.length, 2);
  assert.equal(memoLoads, 2);
  assert.equal(journalLoads, 2);

  // Inline editing works on journal cards, while top composer editing remains memo-only
  view.renderFilteredMemoStream = () => {};
  view.memoStream.replaceVisibleCard = () => true;
  view.inlineEdit.begin(journalEntry);
  assert.equal(view.inlineEditingTarget, journalEntry);
  assert.equal(view.inlineEdit.value, journalEntry.content);

  // Switching from All -> Journal preserves active journal inline edit; switching to Memos clears it
  view.setSourceMode('journal');
  assert.equal(view.inlineEditingTarget, journalEntry);
  view.setSourceMode('memos');
  assert.equal(view.inlineEditingTarget, null);
});

test('replaceJournalBody preserves frontmatter, EOL, excluded Memos section, and guards external conflicts', () => {
  const { parseDailyNoteToJournal, replaceJournalBody } = journalParser;
  const file = new TFile('Journal/2026-12-10.md', 5000, 300);

  // 1. Frontmatter + CRLF + trailing newline + excluded ## Memos at bottom + fenced ## Memos
  const rawBottom = [
    '---',
    'mood: calm',
    'tags:',
    '  - daily',
    '---',
    '',
    '## 📝 What happened today?',
    'Original journal line',
    '',
    '```md',
    '## Memos',
    '- 09:00 literal fence example',
    '```',
    '',
    '## Memos',
    '- 10:00 Keep this memo intact',
    '  second line of memo',
    '',
  ].join('\r\n');

  const parsed = parseDailyNoteToJournal(file, rawBottom, '2026-12-10', 'Memos');
  assert.ok(parsed);
  const editedBody = parsed.content.replace('Original journal line', 'Updated journal line #edited');
  const next = replaceJournalBody(rawBottom, parsed.content, editedBody, 'Memos');
  assert.ok(next !== null);
  assert.ok(next.startsWith('---\r\nmood: calm\r\ntags:\r\n  - daily\r\n---\r\n\r\n'));
  assert.ok(next.includes('Updated journal line #edited\r\n'));
  assert.ok(next.includes('- 09:00 literal fence example\r\n'));
  assert.ok(next.includes('## Memos\r\n- 10:00 Keep this memo intact\r\n  second line of memo\r\n'));
  assert.ok(next.endsWith('\r\n'));
  assert.equal(next.replace(/\r\n/g, '').includes('\n'), false);

  // 2. Excluded ## Memos at top stays at top when next starts with H2, or moves below if next has no heading
  const rawTop = '## Memos\n- 08:00 Top memo\n\n## 📝 Today\nBody A';
  const parsedTop = parseDailyNoteToJournal(file, rawTop, '2026-12-10', 'Memos');
  const nextTop = replaceJournalBody(rawTop, parsedTop.content, '## 📝 Today\nBody B', 'Memos');
  assert.equal(nextTop, '## Memos\n- 08:00 Top memo\n\n## 📝 Today\nBody B');

  const nextTopPlain = replaceJournalBody(rawTop, parsedTop.content, 'Plain paragraph without heading', 'Memos');
  assert.equal(nextTopPlain, 'Plain paragraph without heading\n\n## Memos\n- 08:00 Top memo');
  assert.equal(parseDailyNoteToJournal(file, nextTopPlain, '2026-12-10', 'Memos')?.content, 'Plain paragraph without heading');

  // 2b. Unclosed code fence in edited journal cannot swallow trailing ## Memos
  const nextFence = replaceJournalBody(rawBottom, parsed.content, '## 📝 Today\n```js\nconst x = 1;', 'Memos');
  assert.ok(nextFence && nextFence.includes('```\r\n\r\n## Memos\r\n'));

  // 3. No-op edit returns exact original string
  assert.equal(replaceJournalBody(rawBottom, parsed.content, parsed.content, 'Memos'), rawBottom);

  // 4. External edit triggers conflict (returns null) and empty edit returns null
  const externalRaw = rawBottom.replace('Original journal line', 'Edited on another device');
  assert.equal(replaceJournalBody(externalRaw, parsed.content, editedBody, 'Memos'), null);
  assert.equal(replaceJournalBody(rawBottom, parsed.content, '   \n\t  ', 'Memos'), null);
});

test('plugin.updateJournalEntry updates atomically, invalidates only the edited file, and MemosView routes journal inline save safely', async () => {
  const notices = [];
  class Notice {
    constructor(msg) { notices.push(msg); }
  }
  const obsidian = { Plugin: class {}, Notice, TFile, TFolder, Vault, normalizePath: (p) => p };
  const entryCoordinator = loadEntryCoordinator({ obsidian, i18n: { t: (k) => k } });
  const Plugin = load('src/main.ts', {
    obsidian,
    './settings': { DEFAULT_SETTINGS: { defaultSourceMode: 'journal', memoFolder: 'Memos', memoReadHeading: 'Memos' } },
    './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
    './memos/core/entryStore': entryStore,
    './memos/entryCoordinator': entryCoordinator,
    './memos/ui/memosView': { MemosView: class {} },
    './i18n': { t: (k) => k },
    './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
  }).default;

  const fileA = new TFile('Journal/2026-12-09.md', 1000, 80);
  const fileB = new TFile('Journal/2026-12-10.md', 1000, 80);
  const files = new Map([
    [fileA.path, { file: fileA, text: '---\ndate: 2026-12-09\n---\n\n## 📝 Today\nDay 9\n' }],
    [fileB.path, { file: fileB, text: '---\ndate: 2026-12-10\n---\n\n## 📝 Today\nDay 10\n' }],
  ]);
  const reads = new Map();
  const plugin = new Plugin();
  plugin.settings = { memoFolder: 'Memos', memoReadHeading: 'Memos', boundFilePath: '' };
  plugin.app = {
    vault: {
      getFolderByPath: (name) => (name === 'Journal' ? new TFolder('Journal', [fileA, fileB]) : null),
      getAbstractFileByPath: (p) => files.get(p)?.file ?? null,
      cachedRead: async (file) => {
        reads.set(file.path, (reads.get(file.path) ?? 0) + 1);
        return files.get(file.path).text;
      },
      process: async (file, fn) => {
        const entry = files.get(file.path);
        entry.text = fn(entry.text);
        entry.file.stat.mtime += 10;
        entry.file.stat.size = entry.text.length;
        return entry.text;
      },
    },
  };
  plugin.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD' };

  // Warm cache for both files
  const initial = await plugin.entryStore.readEntries('journal');
  assert.equal(initial.length, 2);
  assert.equal(reads.get(fileA.path), 1);
  assert.equal(reads.get(fileB.path), 1);

  const day10 = initial.find((e) => e.sourcePath === fileB.path);
  const ok = await plugin.coordinator.updateJournal(day10, '## 📝 Today\nDay 10 updated #focus', { refresh: false });
  assert.equal(ok, true);
  assert.equal(files.get(fileB.path).text, '---\ndate: 2026-12-10\n---\n\n## 📝 Today\nDay 10 updated #focus\n');

  // Re-loading hits cache for fileA (0 extra reads) and re-reads ONLY fileB
  const after = await plugin.entryStore.readEntries('journal');
  assert.equal(reads.get(fileA.path), 1);
  assert.equal(reads.get(fileB.path), 2);
  const day10After = after.find((e) => e.sourcePath === fileB.path);
  assert.equal(day10After.content, '## 📝 Today\nDay 10 updated #focus');
  assert.deepEqual([...day10After.tags], ['#focus']);

  // Stale entry fails with conflict notice and preserves newer file content
  const staleOk = await plugin.coordinator.updateJournal(day10, '## 📝 Today\nStale overwrite', { refresh: false });
  assert.equal(staleOk, false);
  assert.equal(notices.at(-1), 'notices.journalChangedExternally');
  assert.equal(files.get(fileB.path).text, '---\ndate: 2026-12-10\n---\n\n## 📝 Today\nDay 10 updated #focus\n');

  // MemosView.saveInlineEditedMemo routes journal to updateJournalEntry and preserves draft on conflict
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const viewNotices = [];
  const viewObsidian = { ItemView: Component, Component, Notice: class { constructor(m) { viewNotices.push(m); } }, TFile, Platform: { isPhone: false } };
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() {}
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => `${m.sourcePath}:${m.content}`,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian: viewObsidian,
    i18n: { t: (k) => k },
    memoStream: stubMemoStream,
  });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: viewObsidian,
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  });

  let journalCalls = 0;
  let memoCalls = 0;
  let refreshed = 0;
  let nextResult = false;
  const view = new MemosView(null, {
    settings: { defaultSourceMode: 'journal' },
    coordinator: {
      updateJournal: async () => { journalCalls++; return nextResult; },
      updateMemo: async () => { memoCalls++; return true; },
      refreshAfterMutation: async () => { refreshed++; },
    },
  });
  view.contentEl = { querySelectorAll: () => [] };
  view.memoStream.replaceVisibleCard = () => true;

  // Conflict preserves draft
  view.inlineEdit.begin(day10After);
  view.memoStream.expandedIds.add(`${day10After.sourcePath}:${day10After.content}`);
  view.inlineEdit.value = '## 📝 Today\nMy unsaved draft';
  await view.inlineEdit.save(day10After);
  assert.equal(journalCalls, 1);
  assert.equal(memoCalls, 0);
  assert.equal(refreshed, 0);
  assert.equal(view.inlineEditingTarget, day10After);
  assert.equal(view.inlineEdit.value, '## 📝 Today\nMy unsaved draft');

  // Success clears editor, transfers expanded state, notifies journalUpdated, refreshes once
  nextResult = true;
  await view.inlineEdit.save(day10After);
  assert.equal(journalCalls, 2);
  assert.equal(memoCalls, 0);
  assert.equal(refreshed, 1);
  assert.equal(view.inlineEditingTarget, null);
  assert.equal(view.inlineEdit.value, '');
  assert.equal(viewNotices.at(-1), 'notices.journalUpdated');
  assert.equal(view.memoStream.expandedIds.has(`${day10After.sourcePath}:## 📝 Today\nMy unsaved draft`), true);
});

test('extractTags ignores pure-numeric PR numbers and fenced code tags', () => {
  const file = new TFile('Journal/2026-12-08.md', 6000, 200);
  const raw = [
    '## ✅ What did you accomplish?',
    '- [x] Merged [PR #49](https://example.com/49) and ranked #1 #2 #project/view #AI',
    '',
    '```bash',
    '#notATagInsideCode #dev',
    '```',
    '',
    'After code #realTag',
  ].join('\n');
  const parsed = journalParser.parseDailyNoteToJournal(file, raw, '2026-12-08');
  assert.deepEqual([...parsed.tags], ['#project/view', '#AI', '#realTag']);
});

test('journal heatmap previews cap long bodies without extra property reads', () => {
  const { buildMemoHeatmap } = viewModel;
  const date = new Date();
  const today = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
  let reads = 0;
  const longText = 'A'.repeat(2000);
  const entry = {
    kind: 'journal',
    dayKey: today,
    createdLabel: '',
    tags: [],
    get content() {
      reads++;
      return longText;
    },
  };
  const { heatmap } = buildMemoHeatmap([entry]);
  const cell = heatmap.flatMap((w) => w.cells).find((c) => c.isToday);
  assert.equal(reads, 1);
  assert.equal(cell.previews.length, 1);
  assert.equal(cell.previews[0].isJournal, true);
  assert.ok(cell.previews[0].content.length <= 281);
  assert.ok(cell.previews[0].content.endsWith('…'));
});

test('activateMemosView preserves existing sourceMode and idle release frees unused source caches', async () => {
  class StubView {
    constructor(mode) { this.state = { sourceMode: mode }; }
    getState() { return this.state; }
    setSourceMode(mode) { this.state.sourceMode = mode; }
    includesJournalSource() { return this.state.sourceMode !== 'memos'; }
    includesMemoSource() { return this.state.sourceMode !== 'journal'; }
  }
  const obsidian = { Plugin: class {}, TFile, TFolder, Vault, normalizePath: (p) => p };
  const entryCoordinator = loadEntryCoordinator({ obsidian, MemosView: StubView });
  const Plugin = load('src/main.ts', {
    obsidian,
    './settings': { DEFAULT_SETTINGS: { defaultSourceMode: 'memos' } },
    './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
    './memos/core/entryStore': entryStore,
    './memos/entryCoordinator': entryCoordinator,
    './memos/ui/memosView': { MemosView: StubView },
    './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
  }).default;

  const plugin = new Plugin();
  const view = new StubView('journal');
  let lastViewState = null;
  const leaf = {
    view,
    async setViewState(next) {
      lastViewState = next;
      if (next.state) view.state = { ...next.state };
    },
  };
  plugin.app = {
    workspace: {
      getLeavesOfType: (type) => (type === 'main' ? [leaf] : []),
      revealLeaf() {},
    },
  };

  // Re-activating without explicit sourceMode preserves "journal"
  await plugin.activateMemosView();
  assert.equal(lastViewState, null);
  assert.equal(view.state.sourceMode, 'journal');

  // Explicit sourceMode overrides cleanly
  await plugin.activateMemosView(undefined, undefined, 'all');
  assert.equal(view.state.sourceMode, 'all');

  // Idle release clears only caches whose source is no longer open
  let memoClears = 0;
  let journalClears = 0;
  plugin.entryStore.clearMemoCache = () => { memoClears++; };
  plugin.entryStore.clearJournalCache = () => { journalClears++; };

  // In "all" mode -> neither cache should be cleared
  plugin.coordinator.scheduleUnusedCacheRelease(20);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(memoClears, 0);
  assert.equal(journalClears, 0);

  // Switch back to "memos" -> only journal cache should be released
  view.state = { sourceMode: 'memos' };
  plugin.coordinator.scheduleUnusedCacheRelease(20);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(memoClears, 0);
  assert.equal(journalClears, 1);

  // Switch to "journal" -> only memo cache should be cleared
  view.state = { sourceMode: 'journal' };
  plugin.coordinator.scheduleUnusedCacheRelease(20);
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(memoClears, 1);
});

test('setSourceMode flushes un-debounced search box input before re-rendering', () => {
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const viewObsidian = { ItemView: Component, Component, TFile, Platform: { isPhone: false } };
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() {}
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => m.id,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian: viewObsidian,
    i18n: { t: (k) => k },
    memoStream: stubMemoStream,
  });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: viewObsidian,
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  });

  let releaseScheduled = 0;
  const view = new MemosView(null, {
    settings: { defaultSourceMode: 'memos' },
    coordinator: {
      scheduleUnusedCacheRelease() { releaseScheduled++; },
    },
  });
  view.app = { workspace: { requestSaveLayout() {} } };
  view.contentEl = {
    querySelector: (sel) => (sel === '.memos-search' ? { value: 'typed-before-debounce' } : null),
  };
  view.render = async () => {};

  view.setSourceMode('all');
  assert.equal(view.streamState.searchTerm, 'typed-before-debounce');
  assert.equal(releaseScheduled, 1);
});

test('late config reads cannot replace a newer synced heading, even with identical file stats', async () => {
  const file = new TFile('Journal/_justwrite_config.md');
  let finish, reads = 0;
  const store = new entryStore.EntryStore({ vault: {
    getAbstractFileByPath: () => file,
    cachedRead: () => ++reads === 1 ? new Promise(resolve => { finish = resolve; }) : Promise.resolve('## Heading Map\nDone: "## New"\n'),
  } }, () => ({ memoFolder: 'Memos', memoReadMode: 'daily' }));
  const pending = store.loadJustwriteConfig();
  assert.equal(store.handleVaultChange(file, undefined, { hasOpenJournalView: true }), true);
  await store.loadJustwriteConfig();
  finish('## Heading Map\nDone: "## Old"\n');
  await pending;
  assert.equal((await store.loadJustwriteConfig()).sections[0].heading, '## New');
  assert.equal(reads, 2);
});
