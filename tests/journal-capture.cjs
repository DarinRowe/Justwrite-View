const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadTs: load, loadEntryStoreModules, loadStreamStateModules, loadEditingModules, loadEntryCoordinator } = require('./helpers/loadEntryStore.cjs');

class TFile {
  constructor(path, mtime = 1000, size = 100) {
    this.path = path;
    const slash = path.lastIndexOf('/');
    const fileName = slash >= 0 ? path.slice(slash + 1) : path;
    this.basename = fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName;
    this.stat = { mtime, size };
  }
}
class TFolder {
  constructor(path) { this.path = path; }
}
const Vault = { recurseChildren() {} };
const baseObsidian = { TFile, TFolder, Vault, normalizePath: (p) => p };
const { journalCapture, entryStore } = loadEntryStoreModules(baseObsidian);
const { streamState } = loadStreamStateModules();

test('parseJustwriteConfig parses Heading Map, timezone, preserves order, and excludes Memo', () => {
  const raw = [
    '---',
    'language: zh',
    'timezone: Asia/Singapore',
    '---',
    '',
    '## Heading Map',
    'Done: "## ✅ 今日完成"',
    'Summary: "## 📝 今日记录"',
    'Memo: "## Memos"',
    'Invalid: "not-a-heading"',
    '',
    '## Tag Vocabulary',
    'AI, dev',
  ].join('\n');

  const cfg = journalCapture.parseJustwriteConfig(raw);
  assert.equal(cfg.timezone, 'Asia/Singapore');
  assert.equal(cfg.sections[0].concept, 'Done');
  assert.equal(cfg.sections[0].heading, '## ✅ 今日完成');
  assert.equal(cfg.sections[1].concept, 'Summary');
  assert.equal(cfg.sections[1].heading, '## 📝 今日记录');
  assert.equal(cfg.sections.some((s) => s.concept === 'Memo'), false);
  // Missing concepts fall back to defaults
  assert.equal(journalCapture.resolveJournalHeading('Todo', cfg), '## 🎯 What would make today great?');

  const fallback = journalCapture.parseJustwriteConfig('');
  assert.equal(fallback.timezone, '');
  assert.equal(fallback.sections[0].concept, 'Summary');
});

test('formatJournalEntryLines matches justwrite formatting across prose, list, and verbatim concepts', () => {
  const prose = journalCapture.formatJournalEntryLines('Summary', 'First para\n\nSecond para #AI', '18:08');
  assert.equal(prose.separator, true);
  assert.deepEqual([...prose.items], ['**18:08**', 'First para', '', 'Second para #AI']);

  const done = journalCapture.formatJournalEntryLines(
    'Done',
    '- [x] Shipped Phase 2\n- Built tests\n  - nested detail',
    '18:08',
  );
  assert.equal(done.separator, false);
  assert.deepEqual([...done.items], [
    '- [x] Shipped Phase 2',
    '- [x] Built tests',
    '  - nested detail',
  ]);

  const todo = journalCapture.formatJournalEntryLines('Todo', '- [ ] Follow up\nCheck metrics', '18:08');
  assert.equal(todo.separator, false);
  assert.deepEqual([...todo.items], ['- [ ] Follow up', '- [ ] Check metrics']);

  const highlights = journalCapture.formatJournalEntryLines('Highlights', 'Great sunset', '18:08');
  assert.equal(highlights.separator, false);
  assert.deepEqual([...highlights.items], ['- Great sunset']);

  const weather = journalCapture.formatJournalEntryLines('Weather', 'Sunny 26°C', '18:08');
  assert.equal(weather.separator, false);
  assert.deepEqual([...weather.items], ['Sunny 26°C']);
});

test('insertJournalEntry appends accurately, ignores fenced H2 examples, and preserves CRLF', () => {
  const { insertJournalEntry } = journalCapture;

  // Empty note -> creates heading directly
  assert.equal(
    insertJournalEntry('', '## 📝 What happened today?', ['**14:00**', 'Hello'], true),
    '## 📝 What happened today?\n**14:00**\nHello',
  );

  // Existing section with fenced H2 example inside it -> appends to real section, not fenced line
  const existing = [
    '## 📝 What happened today?',
    '**10:00**',
    'Morning note',
    '',
    '```md',
    '## ✅ What did you accomplish?',
    '- [x] fake inside code fence',
    '```',
    '',
    '## ✅ What did you accomplish?',
    '- [x] Task one',
  ].join('\n');

  const withSecondProse = insertJournalEntry(
    existing,
    '## 📝 What happened today?',
    ['**15:30**', 'Afternoon note'],
    true,
  );
  assert.ok(withSecondProse.includes('```\n\n\n**15:30**\nAfternoon note\n\n## ✅ What did you accomplish?'));

  const withSecondDone = insertJournalEntry(
    withSecondProse,
    '## ✅ What did you accomplish?',
    ['- [x] Task two'],
    false,
  );
  assert.ok(withSecondDone.endsWith('- [x] Task one\n- [x] Task two'));
  assert.ok(withSecondDone.includes('- [x] fake inside code fence'));

  // Preserves CRLF
  const crlf = '## ✅ What did you accomplish?\r\n- [x] First';
  const nextCrlf = insertJournalEntry(crlf, '## ✅ What did you accomplish?', ['- [x] Second'], false);
  assert.equal(nextCrlf, '## ✅ What did you accomplish?\r\n- [x] First\r\n- [x] Second');
});

test('EntryStore.captureJournal serializes concurrent first-creation and existing-file writes cleanly', async () => {
  const { EntryStore } = entryStore;
  const files = new Map();
  let createdCount = 0;
  let foldersCreated = 0;
  let queue = Promise.resolve();
  const vault = {
    getAbstractFileByPath: (p) => files.get(p) ?? null,
    createFolder: async (p) => { foldersCreated++; files.set(p, new TFolder(p)); },
    create: async (p, content) => {
      createdCount++;
      await Promise.resolve();
      const f = new TFile(p);
      f.body = content;
      files.set(p, f);
      return f;
    },
    process: async (file, fn) => {
      const run = queue.then(() => { file.body = fn(file.body); });
      queue = run;
      await run;
    },
  };
  const store = new EntryStore(
    { vault },
    () => ({ captureTimezone: 'UTC', memoFolder: 'Memos', boundFilePath: '' }),
  );
  store.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD', template: '' };
  const ts = new Date('2026-12-09T10:00:00Z');

  await Promise.all([
    store.captureJournal('Summary', 'Entry A', ts),
    store.captureJournal('Done', 'Entry B', ts),
  ]);

  assert.equal(createdCount, 1);
  assert.equal(foldersCreated, 1);
  const body = files.get('Journal/2026-12-09.md').body;
  assert.ok(body.includes('Entry A'));
  assert.ok(body.includes('- [x] Entry B'));
});

test('plugin caches _justwrite_config.md by mtime and MemosView routes composer writes by mode', async () => {
  const notices = [];
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const obsidian = {
    TFile,
    TFolder,
    Plugin: class {},
    ItemView: Component,
    Component,
    Platform: { isPhone: false },
    Notice: class { constructor(m) { notices.push(m); } },
    normalizePath: (p) => p,
  };
  const i18n = { t: (k) => k };
  const entryCoordinator = loadEntryCoordinator({ obsidian, i18n });
  const Plugin = load('src/main.ts', {
    obsidian,
    './i18n': i18n,
    './settings': { DEFAULT_SETTINGS: { defaultSourceMode: 'memos' } },
    './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
    './memos/core/entryStore': entryStore,
    './memos/entryCoordinator': entryCoordinator,
    './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
  }).default;

  const cfgFile = new TFile('Journal/_justwrite_config.md', 100, 80);
  let cfgText = '---\ntimezone: Asia/Singapore\n---\n\n## Heading Map\nDone: "## ✅ 完成"\n';
  let cfgReads = 0;
  let todayFile = null;
  const plugin = new Plugin();
  plugin.settings = { captureTimezone: '', memoFolder: 'Memos', boundFilePath: '' };
  plugin.app = {
    vault: {
      getAbstractFileByPath: (p) => {
        if (p === cfgFile.path) return cfgFile;
        if (todayFile && p === todayFile.path) return todayFile;
        return null;
      },
      cachedRead: async (f) => {
        if (f === cfgFile) { cfgReads++; return cfgText; }
        return '';
      },
      createFolder: async () => {},
      create: async (p, content) => {
        todayFile = new TFile(p);
        todayFile.body = content;
        return todayFile;
      },
      process: async (f, fn) => { f.body = fn(f.body); },
    },
    workspace: { getLeavesOfType: () => [] },
  };
  plugin.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD', template: '' };

  // Warm cache hits on _justwrite_config.md
  const cfg1 = await plugin.entryStore.loadJustwriteConfig();
  const cfg2 = await plugin.entryStore.loadJustwriteConfig();
  assert.equal(cfgReads, 1);
  assert.equal(cfg1, cfg2);
  assert.equal(cfg1.sections[0].heading, '## ✅ 完成');

  // captureJournal writes using cached config heading + timezone
  const writtenPath = await plugin.coordinator.captureJournal('Done', 'Shipped Phase 2', {
    refresh: false,
    timestamp: new Date('2026-12-09T12:00:00Z'),
  });
  assert.equal(writtenPath, 'Journal/2026-12-09.md');
  assert.equal(todayFile.body, '## ✅ 完成\n- [x] Shipped Phase 2');

  // Singapore has crossed midnight. An explicit calendar date must not shift again.
  plugin.app.vault.adapter = { read: async () => JSON.stringify(plugin.dailyNotesConfig) };
  const timestamp = new Date('2026-12-09T17:35:00Z');
  const day = '2026-11-30';
  const backfill = await plugin.coordinator.captureJournal('Summary', 'Late entry', { refresh: false, timestamp, day });
  assert.equal(backfill, 'Journal/2026-11-30.md');
  assert.match(todayFile.body, /\*\*01:35\*\*\nLate entry/);
  assert.equal((await plugin.entryStore.ensureJournalNote(day, timestamp)).path, backfill);
  assert.equal((await plugin.entryStore.ensureJournalNote(undefined, timestamp)).path, 'Journal/2026-12-10.md');

  // Modifying config invalidates cache cleanly
  cfgFile.stat.mtime = 200;
  cfgText = '---\ntimezone: UTC\n---\n\n## Heading Map\nDone: "## ✅ Done New"\n';
  const cfg3 = await plugin.entryStore.loadJustwriteConfig();
  assert.equal(cfgReads, 2);
  assert.equal(cfg3.sections[0].heading, '## ✅ Done New');

  // MemosView composer routes journal vs memo writes strictly by active mode
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() { if (this.containerEl) this.containerEl.scrollTop = 0; }
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => m.id,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian,
    i18n,
    journalCapture,
    memoStream: stubMemoStream,
  }, { HTMLTextAreaElement: class {} });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': i18n,
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  }, { HTMLTextAreaElement: class {} });

  const calls = [];
  const mockPlugin = {
    settings: { defaultSourceMode: 'memos' },
    coordinator: {
      async captureMemo(text) { calls.push(['memo', text]); return { filePath: 'Memos/today.md' }; },
      async captureJournal(concept, text) { calls.push(['journal', concept, text]); return 'Journal/today.md'; },
      scheduleUnusedCacheRelease() {},
      async refreshAfterMutation() {},
    },
  };
  const view = new MemosView(null, mockPlugin);
  view.app = { workspace: { requestSaveLayout() {} } };
  view.contentEl = {
    querySelectorAll: () => [],
    querySelector: () => null,
    find: () => null,
  };
  view.refreshMemoStream = async () => {};
  view.render = async () => {};

  // In journal mode -> writes to journal with chosen concept
  view.setSourceMode('journal');
  view.setJournalConcept('Todo');
  view.composer.value = 'Check release notes';
  await view.composer.save();
  assert.deepEqual(calls[0], ['journal', 'Todo', 'Check release notes']);
  assert.equal(notices[notices.length - 1], 'notices.journalSaved');

  // In all mode -> writes to Memos (never Journal)
  view.setSourceMode('all');
  view.composer.value = 'Quick thought';
  await view.composer.save();
  assert.deepEqual(calls[1], ['memo', 'Quick thought']);
  assert.equal(notices[notices.length - 1], 'notices.savedToToday');
});

test('setJournalConcept updates composer placeholder dynamically and clearAllFilters resets every filter', () => {
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const obsidian = {
    TFile,
    TFolder,
    ItemView: Component,
    Component,
    Platform: { isPhone: false },
  };
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() { if (this.containerEl) this.containerEl.scrollTop = 0; }
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => m.id,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian,
    i18n: { t: (k) => k },
    journalCapture,
    memoStream: stubMemoStream,
  });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  });

  const fakeTextarea = { placeholder: '' };
  const fakeCollapsed = { textContent: '' };
  const fakeSearch = { value: 'AI' };
  let streamRenders = 0;
  const view = new MemosView(null, { settings: { defaultSourceMode: 'journal' } });
  view.app = { workspace: { requestSaveLayout() {} } };
  view.contentEl = {
    querySelector: (sel) => {
      if (sel === '.memos-composer-input') return fakeTextarea;
      if (sel === '.memos-composer-collapsed-text') return fakeCollapsed;
      if (sel === '.memos-search') return fakeSearch;
      return null;
    },
    querySelectorAll: () => [],
  };
  view.renderFilteredMemoStream = () => { streamRenders++; };
  view.refreshSidebarTagTree = () => {};

  view.setJournalConcept('Done');
  assert.equal(fakeTextarea.placeholder, 'view.journalPlaceholderDone');
  assert.equal(fakeCollapsed.textContent, '');

  view.setJournalConcept('Todo');
  assert.equal(fakeTextarea.placeholder, 'view.journalPlaceholderTodo');

  view.setJournalConcept('Summary');
  assert.equal(fakeTextarea.placeholder, 'view.journalPlaceholderProse');

  view.streamState.searchTerm = 'AI';
  view.streamState.activeTag = '#AI';
  view.streamState.activeDayKey = '2026-12-07';
  view.streamState.viewFilter = 'todo';
  view.streamState.statusFilter = 'archived';
  view.memoStream.containerEl = { scrollTop: 640 };
  view.clearAllFilters();
  assert.equal(view.streamState.searchTerm, '');
  assert.equal(fakeSearch.value, '');
  assert.equal(view.streamState.activeTag, null);
  assert.equal(view.streamState.activeDayKey, null);
  assert.equal(view.streamState.viewFilter, 'none');
  assert.equal(view.streamState.statusFilter, 'all');
  assert.equal(view.memoStream.containerEl.scrollTop, 0);
  assert.equal(streamRenders, 1);

  view.memoStream.containerEl.scrollTop = 480;
  view.updateSearch('OpenBot');
  assert.equal(view.streamState.searchTerm, 'OpenBot');
  assert.equal(view.memoStream.containerEl.scrollTop, 0);
  assert.equal(streamRenders, 2);
});

test('styles.css keeps mobile stream, back-to-top, and sidebar drawer clear of Obsidian bottom bar', () => {
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.match(css, /body\.is-mobile\s+\.memos-stream\s*\{[^}]*padding-bottom:\s*calc\(96px\s*\+\s*var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)\)/);
  assert.match(css, /body\.is-mobile\s+\.memos-main\s*>\s*\.memos-back-to-top\s*\{[^}]*bottom:\s*calc\(76px\s*\+\s*var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)\)/);
  assert.match(css, /body\.is-mobile\s+\.memos-sidebar\s*\{[^}]*padding-bottom:\s*calc\(88px\s*\+\s*var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)\)/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+\.memos-stream\s*\{[^}]*--navbar-bottom-offset[^}]*--navbar-height/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+\.memos-main\s*>\s*\.memos-back-to-top\s*\{[^}]*--navbar-bottom-offset[^}]*--navbar-height/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+\.memos-sidebar\s*\{[^}]*--navbar-bottom-offset[^}]*--navbar-height/);
  assert.doesNotMatch(css, /\.memos-main-body\s*\{\s*padding-bottom:\s*max\(20px/);
  // Mobile inline edit fills visible viewport with single-row non-wrapping save bar and hides obstructing overlays
  assert.match(css, /body\.is-mobile\s+\.memos-inline-editor-footer\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.match(css, /body\.is-mobile\s+\.memos-shell\.is-inline-editing\s+\.memos-card\.is-editing\s*\{[^}]*position:\s*absolute[^}]*inset:\s*0/);
  assert.match(css, /body\.is-mobile\s+\.memos-shell\.is-inline-editing\s+\.memos-main-header/);
  assert.match(css, /body\.is-mobile\s+\.memos-shell\.is-inline-editing\s+\.memos-back-to-top/);
  assert.match(css, /\.memos-main-header\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*flex:\s*0\s+1\s+auto[^}]*min-height:\s*0[^}]*max-height:\s*calc\(100%\s*-\s*var\(--memos-keyboard-inset,\s*0px\)\)/);
  assert.match(css, /\.memos-composer\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*flex:\s*0\s+1\s+auto[^}]*min-height:\s*0/);
  assert.match(css, /\.memos-composer-editor\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*flex:\s*0\s+1\s+auto[^}]*min-height:\s*0/);
  assert.match(css, /\.memos-composer-footer\s*\{[^}]*flex:\s*0\s+0\s+auto/);
  assert.match(css, /\.memos-composer-input\s*\{[^}]*flex:\s*0\s+1\s+auto[^}]*max-height:\s*min\(48vh,\s*420px\)[^}]*overflow-y:\s*auto/);
  assert.match(css, /body\.is-mobile\s+\.memos-composer\s+textarea\.memos-composer-input\s*\{[^}]*min-height:\s*84px[^}]*max-height:\s*min\(46dvh,\s*340px\)[^}]*resize:\s*none/);
  assert.match(css, /body\.is-mobile\s+\.memos-shell:not\(\.is-compact\)\s+\.memos-main-header:has\(\.memos-composer\.is-collapsed\)\s*\{[^}]*flex-direction:\s*row[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /body\.is-mobile\s+\.memos-shell:not\(\.is-compact\)\s+\.memos-composer:not\(\.is-collapsed\)\s*\{[^}]*flex:\s*0\s+1\s+auto[^}]*min-height:\s*0/);
});

test('computeViewFilterCounts tallies active entries in one pass and skips archived/deleted', () => {
  const { viewModel: { computeViewFilterCounts } } = loadStreamStateModules();
  const now = new Date(2026, 11, 10, 12, 0, 0); // Thursday 2026-12-10
  const memos = [
    { id: '1', dayKey: '2026-12-10', content: '- [ ] Finish [[Spec]] ![[photo.png]]', tags: ['#work'], archivedAt: '', deletedAt: '' },
    { id: '2', dayKey: '2026-12-08', content: 'Audio note ![[clip.m4a]] https://example.com', tags: [], archivedAt: '', deletedAt: '' },
    { id: '3', dayKey: '2026-11-01', content: 'Old video ![[demo.mp4]] and ![[doc.pdf]]', tags: ['#media'], archivedAt: '', deletedAt: '' },
    { id: '3b', dayKey: '2026-10-01', content: 'Plain note without links or embeds', tags: [], archivedAt: '', deletedAt: '' },
    { id: '4', dayKey: '2026-12-10', content: '- [x] Archived ![[skip.png]] https://skip.test', tags: ['#skip'], archivedAt: '2026-12-10', deletedAt: '' },
    { id: '5', dayKey: '2026-12-10', content: '- [ ] Deleted', tags: ['#del'], archivedAt: '', deletedAt: '2026-12-10' },
  ];
  const counts = computeViewFilterCounts(memos, now);
  assert.deepEqual({ ...counts }, {
    today: 1,
    week: 2,
    todo: 1,
    tagged: 2,
    'has-link': 3,
    'has-attachment': 3,
    'has-image': 1,
    'has-audio': 1,
    'has-video': 1,
    'has-file': 1,
  });
});

test('collapsible All sub-filters stay lazy until expanded and share structure in Journal mode', () => {
  const { viewModel } = loadStreamStateModules();
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      cls: opts.cls ?? '',
      textContent: opts.text ?? '',
      attrs: { ...(opts.attr ?? {}) },
      dataset: {},
      children: [],
      hidden: false,
      listeners: {},
      createDiv(o) { const c = makeEl('div', o); this.children.push(c); return c; },
      createEl(t, o) { const c = makeEl(t, o); this.children.push(c); return c; },
      createSpan(o) { const c = makeEl('span', o); this.children.push(c); return c; },
      empty() { this.children = []; },
      addEventListener(ev, fn) { (this.listeners[ev] ??= []).push(fn); },
      setAttribute(k, v) { this.attrs[k] = v; },
      toggleClass(name, on) {
        const set = new Set(this.cls.split(/\s+/).filter(Boolean));
        if (on) set.add(name); else set.delete(name);
        this.cls = [...set].join(' ');
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const clsName = sel.startsWith('.') ? sel.slice(1) : '';
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (clsName && child.cls.split(/\s+/).includes(clsName)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
    };
    for (const [k, v] of Object.entries(el.attrs)) {
      if (k.startsWith('data-')) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[key] = v;
      }
    }
    return el;
  };
  const obsidian = {
    TFile,
    TFolder,
    ItemView: Component,
    Component,
    Platform: { isPhone: false },
    setIcon() {},
  };
  const { memosSidebarPanel } = loadEditingModules({ obsidian, i18n: { t: (k) => k }, journalCapture });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': { t: (k) => k },
    '../core/viewModel': viewModel,
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    './memosSidebarPanel': memosSidebarPanel,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': {
      MemoStream: class {
        constructor() { this.expandedIds = new Set(); this.containerEl = null; }
        resetOwner() {}
        dispose() {}
        resetScrollTop() { if (this.containerEl) this.containerEl.scrollTop = 0; }
        replaceVisibleCard() { return false; }
      },
      highlightSearchMatches() {},
      memoDisclosureKey: (m) => m.id,
    },
  });

  const view = new MemosView(null, { settings: { defaultSourceMode: 'journal' } });
  view.streamState.setEntries([
    { id: 'j1', kind: 'journal', dayKey: '2026-12-10', content: '- [ ] Task [[Note]]', tags: ['#ai'], archivedAt: '', deletedAt: '' },
  ]);
  const sidebar = makeEl('div');
  view.sidebarPanel.sidebarEl = sidebar;
  view.contentEl = sidebar;
  view.sidebarPanel.renderStatusFilters(sidebar, { all: 1, active: 1, archived: 0, deleted: 0 });

  // Journal mode shows collapsible All, omits Archived & Deleted
  const statusBtns = sidebar.querySelectorAll('.memos-status-filter-button');
  assert.equal(statusBtns.length, 1);
  assert.equal(statusBtns[0].dataset.statusFilter, 'all');

  // Collapsed by default -> zero sub-filter DOM nodes
  const tree = sidebar.querySelector('.memos-view-filters');
  assert.equal(tree.hidden, true);
  assert.equal(tree.children.length, 0);

  // Expanding lazily populates all 6 sub-filters with counts
  view.sidebarPanel.toggleAllViewsExpanded(true);
  assert.equal(tree.hidden, false);
  assert.equal(tree.children.length, 6);
  const countMap = Object.fromEntries(tree.children.map((btn) => [
    btn.dataset.viewFilter,
    btn.querySelector('.memos-view-filter-count').textContent,
  ]));
  assert.equal(countMap.todo, '1');
  assert.equal(countMap.tagged, '1');
  assert.equal(countMap['has-link'], '1');
  assert.equal(countMap['has-attachment'], '0');

  // Collapsing clears DOM nodes cleanly
  view.sidebarPanel.toggleAllViewsExpanded(false);
  assert.equal(tree.hidden, true);
  assert.equal(tree.children.length, 0);
});

test('composer collapsed bar surfaces unsent quote/draft and supports one-tap clear', () => {
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const phoneObsidian = { ItemView: Component, Component, TFile, Platform: { isPhone: true }, setIcon() {} };
  const phoneI18n = { t: (k, arg) => (arg !== undefined ? `${k}:${arg}` : k) };
  const stubMemoStream = {
    MemoStream: class {
      constructor() { this.expandedIds = new Set(); this.containerEl = null; }
      resetOwner() {}
      dispose() {}
      resetScrollTop() { if (this.containerEl) this.containerEl.scrollTop = 0; }
      replaceVisibleCard() { return false; }
      migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
      renderStream() {}
    },
    highlightSearchMatches() {},
    memoDisclosureKey: (m) => m.id,
  };
  const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
    obsidian: phoneObsidian,
    i18n: phoneI18n,
    journalCapture,
    memoStream: stubMemoStream,
  });
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: phoneObsidian,
    '../../i18n': phoneI18n,
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    '../core/viewModel': {},
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': stubMemoStream,
  });

  const makeEl = (tag, cls = '') => {
    const el = {
      tag,
      classes: new Set(cls ? cls.split(' ') : []),
      dataset: {},
      hidden: false,
      textContent: '',
      value: '',
      scrollHeight: 60,
      scrollTop: 0,
      children: [],
      setCssStyles() {},
      focus() {},
      toggleClass(name, force) {
        if (force) this.classes.add(name);
        else this.classes.delete(name);
      },
      setAttribute() {},
      querySelector(sel) {
        if (sel.startsWith('.')) {
          const name = sel.slice(1);
          for (const child of this.children) {
            if (child.classes.has(name)) return child;
            const nested = child.querySelector(sel);
            if (nested) return nested;
          }
        }
        return null;
      },
    };
    return el;
  };

  const composer = makeEl('div', 'memos-composer is-collapsed');
  const collapsedBar = makeEl('button', 'memos-composer-collapsed-bar');
  collapsedBar.dataset.placeholder = 'Type your thoughts here...';
  const collapsedIcon = makeEl('span', 'memos-composer-collapsed-icon');
  const collapsedText = makeEl('span', 'memos-composer-collapsed-text');
  const collapsedClear = makeEl('button', 'memos-composer-collapsed-clear');
  const footerClear = makeEl('button', 'memos-composer-clear');
  const textarea = makeEl('textarea', 'memos-composer-input');
  composer.children.push(collapsedBar, collapsedIcon, collapsedText, collapsedClear, footerClear, textarea);

  const view = new MemosView(null, { settings: { defaultSourceMode: 'memos' } });
  assert.equal(view.composer.isExpanded, false, 'composer starts collapsed on phone');
  view.contentEl = { querySelector: (sel) => (sel === '.memos-composer' ? composer : composer.querySelector(sel)) };

  // Quoted draft populates collapsed preview & reveals clear buttons
  view.composer.value = '> [!quote] 2026-08-12 16:32\n> \n> Ray Dalio interview\n';
  view.composer.syncDraftUI(composer);
  assert.equal(composer.classes.has('has-draft'), true);
  assert.equal(collapsedText.textContent, 'view.draftPrefix:2026-08-12 16:32');
  assert.equal(collapsedClear.hidden, false);
  assert.equal(footerClear.hidden, false);

  // Clearing draft resets text, hides clear buttons, and restores placeholder
  view.composer.clearDraft(false);
  assert.equal(view.composer.value, '');
  assert.equal(composer.classes.has('has-draft'), false);
  assert.equal(collapsedText.textContent, 'Type your thoughts here...');
  assert.equal(collapsedClear.hidden, true);
  assert.equal(footerClear.hidden, true);
});

test('renderTopbar places random walk button beside sort before source switcher', () => {
  class Component {
    addChild(c) { return c; }
    removeChild(c) { return c; }
    unload() {}
  }
  const obsidian = {
    TFile,
    TFolder,
    ItemView: Component,
    Component,
    Platform: { isPhone: false },
    setIcon() {},
  };
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    '../core/viewModel': {},
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': {
      MemoStream: class {
        constructor() { this.expandedIds = new Set(); this.containerEl = null; }
        resetOwner() {}
        dispose() {}
        resetScrollTop() {}
        replaceVisibleCard() { return false; }
      },
      highlightSearchMatches() {},
      memoDisclosureKey: (m) => m.id,
    },
  });

  const makeEl = (tag, opts = {}) => {
    const el = {
      tag,
      cls: opts.cls || '',
      children: [],
      hidden: false,
      value: '',
      empty() { this.children = []; },
      addEventListener() {},
      createDiv(o) { const c = makeEl('div', o); this.children.push(c); return c; },
      createSpan(o) { const c = makeEl('span', o); this.children.push(c); return c; },
      createEl(t, o) { const c = makeEl(t, o); this.children.push(c); return c; },
    };
    return el;
  };

  const view = new MemosView(null, { settings: { defaultSourceMode: 'memos' } });
  view.shellRenderOwner = { register() {} };
  const parent = makeEl('div');
  view.renderTopbar(parent);

  const topbar = parent.children[0];
  assert.equal(topbar.cls, 'memos-topbar');
  assert.deepEqual(
    topbar.children.map((c) => c.cls),
    [
      'memos-sidebar-toggle',
      'memos-title',
      'memos-topbar-icon-button',
      'memos-source-switcher is-mobile',
      'memos-topbar-actions',
    ],
  );
  const actions = topbar.children[4];
  assert.deepEqual(actions.children.map((c) => c.cls), ['memos-search-wrap']);
});

test('explicit checkbox states survive journal section defaults', () => {
  for (const section of ['Todo', 'Done', 'Highlights', 'Grateful']) {
    const tasks = ['- [x] finished', '- [ ] pending'];
    assert.deepEqual([...journalCapture.formatJournalEntryLines(section, tasks.join('\n'), '12:00').items], tasks);
  }
});

test('MemosView.bindMobileKeyboardInset syncs --memos-keyboard-inset for overlay keyboards and cleans up', () => {
  class Component {
    constructor() { this.cleanups = []; }
    addChild(child) { return child; }
    removeChild() {}
    register(fn) { this.cleanups.push(fn); }
    unload() { while (this.cleanups.length) this.cleanups.pop()(); }
  }
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: {
      Component,
      ItemView: class { constructor(leaf) { this.leaf = leaf; } addChild(c) { return c; } },
      Menu: class {},
      Notice: class {},
      Scope: class {},
      TFile: class {},
      Platform: { isMobile: true, isPhone: true },
      setIcon() {},
    },
    '../../i18n': { t: (k) => k },
    '../core/streamState': streamState,
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': journalCapture,
    '../core/viewModel': {},
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': {
      MemoStream: class {
        constructor() { this.expandedIds = new Set(); this.containerEl = null; }
        dispose() {}
      },
      highlightSearchMatches() {},
      memoDisclosureKey: (m) => m.id,
    },
  });

  const vvListeners = new Map();
  const mainListeners = new Map();
  const vv = {
    height: 790,
    offsetTop: 0,
    scale: 1,
    addEventListener(name, fn) { vvListeners.set(name, fn); },
    removeEventListener(name) { vvListeners.delete(name); },
  };
  const props = new Map();
  const mainEl = {
    isConnected: true,
    ownerDocument: { defaultView: { visualViewport: vv } },
    style: {
      setProperty(k, v) { props.set(k, v); },
      removeProperty(k) { props.delete(k); },
    },
    getBoundingClientRect: () => ({ top: 100, bottom: 790, height: 690 }),
    addEventListener(name, fn) { mainListeners.set(name, fn); },
    removeEventListener(name) { mainListeners.delete(name); },
  };

  const view = new MemosView(null, { settings: { defaultSourceMode: 'memos' } });
  const owner = new Component();
  view.bindMobileKeyboardInset(mainEl, owner);

  // Full viewport: no keyboard inset applied
  assert.equal(props.has('--memos-keyboard-inset'), false);

  // Small subpixel jitter <= 20px is ignored
  vv.height = 776;
  vvListeners.get('resize')();
  assert.equal(props.has('--memos-keyboard-inset'), false);

  // Soft keyboard overlays bottom 300px -> sets exact inset
  vv.height = 490;
  vvListeners.get('resize')();
  assert.equal(props.get('--memos-keyboard-inset'), '300px');

  // Extreme overlay still reserves at least 140px usable height
  vv.height = 120;
  vvListeners.get('resize')();
  assert.equal(props.get('--memos-keyboard-inset'), '550px');

  // Pinch-zoom clears inset instead of miscomputing
  vv.scale = 1.5;
  vvListeners.get('resize')();
  assert.equal(props.has('--memos-keyboard-inset'), false);

  // Restore scale and verify unload removes listeners and clears inset
  vv.scale = 1;
  vv.height = 490;
  vvListeners.get('resize')();
  assert.equal(props.get('--memos-keyboard-inset'), '300px');

  // Idle visualViewport scroll with no inset and no focus skips getBoundingClientRect()
  vv.height = 790;
  vvListeners.get('resize')();
  assert.equal(props.has('--memos-keyboard-inset'), false);
  let rectReads = 0;
  mainEl.getBoundingClientRect = () => { rectReads++; return { top: 100, bottom: 790, height: 690 }; };
  mainEl.contains = () => true;
  // Focusing a non-editable button inside mainEl must still skip scroll geometry reads
  mainEl.ownerDocument.activeElement = { tagName: 'BUTTON', isContentEditable: false };
  vvListeners.get('scroll')();
  assert.equal(rectReads, 0, 'idle visualViewport scroll must not force synchronous layout reads');

  // Targeting mainHeaderEl isolates --memos-keyboard-inset from .memos-main / .memos-main-body
  const headerProps = new Map();
  const headerEl = {
    style: {
      setProperty(k, v) { headerProps.set(k, v); },
      removeProperty(k) { headerProps.delete(k); },
    },
  };
  const scopedOwner = new Component();
  props.clear();
  vv.height = 490;
  view.bindMobileKeyboardInset(mainEl, scopedOwner, headerEl);
  assert.equal(headerProps.get('--memos-keyboard-inset'), '300px');
  assert.equal(props.has('--memos-keyboard-inset'), false);
  scopedOwner.unload();
  assert.equal(headerProps.has('--memos-keyboard-inset'), false);

  owner.unload();
  assert.equal(props.has('--memos-keyboard-inset'), false);
  assert.equal(vvListeners.size, 0);
  assert.equal(mainListeners.size, 0);
});

test('autosizeTextarea skips height=auto reflow thrash when capped or typing same line, and shrinks on delete', () => {
  const { autosizeTextarea } = load('src/editor/memoEditor.ts', {
    obsidian: { App: class {}, Component: class {}, MarkdownRenderer: {}, Notice: class {}, Platform: {}, TFile: class {}, setIcon() {} },
    '../i18n': { t: (k) => k },
    '../utils/embed': { buildAttachmentEmbedLink: () => '' },
    '../utils/text': { insertTextAtCaret() {} },
    '../memos/ui/voiceRecorder': { VoiceRecorder: class {} },
    '../memos/ui/modals/attachmentPickerModal': { AttachmentPickerModal: class {} },
    '../memos/ui/modals/fullscreenEditorModal': { MemosFullscreenEditorModal: class {} },
    './completionPanel': { CompletionPanel: class {}, measureTextareaCaretOffset: () => ({ left: 0, top: 0, lineHeight: 20 }) },
    './wikilinkSuggest': { wikilinkSource: () => ({}) },
    './tagSuggest': { tagSource: () => ({}) },
    './markdownFormat': {},
  });

  const writes = [];
  const ta = {
    isConnected: true,
    value: 'hello',
    clientWidth: 320,
    clientHeight: 100,
    scrollHeight: 100,
    scrollTop: 0,
    style: { height: '' },
    setCssStyles(styles) {
      if (styles.height !== undefined) {
        writes.push(styles.height);
        this.style.height = styles.height;
      }
    },
  };

  // First autosize measures and sets explicit height
  autosizeTextarea(ta);
  assert.deepEqual(writes, ['auto', '100px']);
  writes.length = 0;

  // Typing on the same line does 0 DOM writes
  ta.value = 'hello world';
  autosizeTextarea(ta);
  assert.deepEqual(writes, []);

  // Wrapping to a new line grows directly without collapsing to height="auto"
  ta.value = 'hello world\nsecond line';
  ta.scrollHeight = 140;
  autosizeTextarea(ta);
  assert.deepEqual(writes, ['140px']);
  ta.clientHeight = 140;
  writes.length = 0;

  // Overflowing a max-height/flex cap (clientHeight=280, scrollHeight=700) does 0 DOM writes on further typing
  ta.style.height = '700px';
  ta.clientHeight = 280;
  ta.scrollHeight = 700;
  ta.value = 'x'.repeat(2000);
  autosizeTextarea(ta);
  assert.deepEqual(writes, []);
  ta.value += 'a';
  ta.scrollHeight = 720;
  autosizeTextarea(ta);
  assert.deepEqual(writes, []);

  // Deleting text so content fits below cap triggers shrink via height="auto"
  ta.value = 'short';
  ta.scrollHeight = 280;
  let autoCount = 0;
  ta.setCssStyles = (styles) => {
    if (styles.height !== undefined) {
      writes.push(styles.height);
      ta.style.height = styles.height;
      if (styles.height === 'auto') {
        autoCount++;
        ta.scrollHeight = 100;
      }
    }
  };
  autosizeTextarea(ta);
  assert.equal(autoCount, 1);
  assert.deepEqual(writes, ['auto', '100px']);

  // Deleting 1 char inside a short unwrapped line skips height="auto" reflow
  writes.length = 0;
  autoCount = 0;
  ta.clientHeight = 100;
  ta.scrollHeight = 100;
  ta.value = 'line1\nshort';
  ta.selectionStart = ta.value.length;
  autosizeTextarea(ta);
  writes.length = 0;
  autoCount = 0;
  ta.value = 'line1\nshor';
  ta.selectionStart = ta.value.length;
  autosizeTextarea(ta);
  assert.equal(autoCount, 0);
  assert.deepEqual(writes, []);

  // Mobile inline editor (CSS height: 100% !important) skips autosize entirely
  const mobileInlineWrites = [];
  const mobileInlineTa = {
    isConnected: true,
    value: 'hello',
    clientWidth: 320,
    clientHeight: 400,
    scrollHeight: 400,
    scrollTop: 0,
    style: { height: '' },
    classList: { contains: (cls) => cls === 'memos-inline-editor-input' },
    ownerDocument: { body: { classList: { contains: (cls) => cls === 'is-mobile' } } },
    setCssStyles(styles) { mobileInlineWrites.push(styles); },
  };
  autosizeTextarea(mobileInlineTa);
  assert.deepEqual(mobileInlineWrites, []);
});
