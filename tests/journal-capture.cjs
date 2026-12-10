const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function load(name, imports = {}, extra = {}) {
  const module = { exports: {} };
  const output = ts.transpileModule(fs.readFileSync(name, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(output, {
    module,
    exports: module.exports,
    require: (id) => imports[id] ?? {},
    console,
    Date,
    Set,
    Map,
    WeakMap,
    Promise,
    window: { setTimeout, clearTimeout },
    ...extra,
  }, { filename: name });
  return module.exports;
}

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

const parser = load('src/memos/core/parser.ts', { obsidian: { TFile } });
const journalCapture = load('src/memos/core/journalCapture.ts', {
  obsidian: { TFile },
  './parser': parser,
});
const captureClock = load('src/memos/core/captureClock.ts', {});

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

test('captureJournalEntry serializes concurrent first-creation and existing-file writes cleanly', async () => {
  const { captureJournalEntry } = journalCapture;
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

  await Promise.all([
    captureJournalEntry(vault, 'Journal/2026-12-09.md', '## 📝 What happened today?', ['**10:00**', 'Entry A'], true, async () => ''),
    captureJournalEntry(vault, 'Journal/2026-12-09.md', '## ✅ What did you accomplish?', ['- [x] Entry B'], false, async () => ''),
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
  const Plugin = load('src/main.ts', {
    obsidian,
    './i18n': i18n,
    './settings': { DEFAULT_SETTINGS: { defaultSourceMode: 'memos' } },
    './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
    './memos/core/parser': parser,
    './memos/core/captureClock': captureClock,
    './memos/core/journalCapture': journalCapture,
    './memos/core/memoStore': { MemoStoreCache: class { clear() {} invalidate() {} } },
    './memos/core/journalStore': { JournalStoreCache: class { clear() {} invalidate() {} } },
    './memos/core/journalParser': { isJournalStorePath: () => false },
    './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
  }).default;

  const cfgFile = new TFile('Journal/_justwrite_config.md', 100, 80);
  let cfgText = '---\ntimezone: Asia/Singapore\n---\n\n## Heading Map\nDone: "## ✅ 完成"\n';
  let cfgReads = 0;
  let todayFile = null;
  const plugin = new Plugin();
  plugin.settings = { captureTimezone: '', memoFolder: 'Memos', boundFilePath: '' };
  plugin.dailyNotesConfig = { folder: 'Journal', format: 'YYYY-MM-DD', template: '' };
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

  // Warm cache hits on _justwrite_config.md
  const cfg1 = await plugin.loadJustwriteConfig();
  const cfg2 = await plugin.loadJustwriteConfig();
  assert.equal(cfgReads, 1);
  assert.equal(cfg1, cfg2);
  assert.equal(cfg1.sections[0].heading, '## ✅ 完成');

  // appendJournalEntry writes using cached config heading + timezone
  const writtenPath = await plugin.appendJournalEntry('Done', 'Shipped Phase 2', {
    refresh: false,
    timestamp: new Date('2026-12-09T12:00:00Z'),
  });
  assert.equal(writtenPath, 'Journal/2026-12-09.md');
  assert.equal(todayFile.body, '## ✅ 完成\n- [x] Shipped Phase 2');

  // Modifying config invalidates cache cleanly
  cfgFile.stat.mtime = 200;
  cfgText = '---\ntimezone: UTC\n---\n\n## Heading Map\nDone: "## ✅ Done New"\n';
  const cfg3 = await plugin.loadJustwriteConfig();
  assert.equal(cfgReads, 2);
  assert.equal(cfg3.sections[0].heading, '## ✅ Done New');

  // MemosView composer routes journal vs memo writes strictly by active mode
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': i18n,
    '../core/journalCapture': journalCapture,
    '../core/memoStore': { loadMemosFromDailyNotes: async () => [] },
    '../core/journalStore': { loadJournalEntries: async () => [] },
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoDisclosure': { memoDisclosureKey: (m) => m.id },
  }, { HTMLTextAreaElement: class {} });

  const calls = [];
  const mockPlugin = {
    settings: { defaultSourceMode: 'memos' },
    async appendMemoToToday(text) { calls.push(['memo', text]); return { filePath: 'Memos/today.md' }; },
    async appendJournalEntry(concept, text) { calls.push(['journal', concept, text]); return 'Journal/today.md'; },
    scheduleUnusedCacheRelease() {},
    async refreshOtherMemosViews() {},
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
  view.composerValue = 'Check release notes';
  await view.saveComposerMemo();
  assert.deepEqual(calls[0], ['journal', 'Todo', 'Check release notes']);
  assert.equal(notices[notices.length - 1], 'notices.journalSaved');

  // In all mode -> writes to Memos (never Journal)
  view.setSourceMode('all');
  view.composerValue = 'Quick thought';
  await view.saveComposerMemo();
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
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian,
    '../../i18n': { t: (k) => k },
    '../core/journalCapture': journalCapture,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoDisclosure': { memoDisclosureKey: (m) => m.id },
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
  assert.equal(fakeCollapsed.textContent, 'view.journalPlaceholderDone');

  view.setJournalConcept('Todo');
  assert.equal(fakeTextarea.placeholder, 'view.journalPlaceholderTodo');

  view.setJournalConcept('Summary');
  assert.equal(fakeTextarea.placeholder, 'view.journalPlaceholderProse');

  view.searchTerm = 'AI';
  view.activeTag = '#AI';
  view.activeDayKey = '2026-12-07';
  view.viewFilter = 'todo';
  view.statusFilter = 'archived';
  view.memoStreamContainerEl = { scrollTop: 640 };
  view.clearAllFilters();
  assert.equal(view.searchTerm, '');
  assert.equal(fakeSearch.value, '');
  assert.equal(view.activeTag, null);
  assert.equal(view.activeDayKey, null);
  assert.equal(view.viewFilter, 'none');
  assert.equal(view.statusFilter, 'all');
  assert.equal(view.memoStreamContainerEl.scrollTop, 0);
  assert.equal(streamRenders, 1);

  view.memoStreamContainerEl.scrollTop = 480;
  view.updateSearch('OpenBot');
  assert.equal(view.searchTerm, 'OpenBot');
  assert.equal(view.memoStreamContainerEl.scrollTop, 0);
  assert.equal(streamRenders, 2);
});

test('styles.css keeps mobile stream, back-to-top, and sidebar drawer clear of Obsidian bottom bar', () => {
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.match(css, /body\.is-mobile\s+\.memos-main-body\s*\{[^}]*padding-bottom:\s*calc\(96px\s*\+\s*env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /body\.is-mobile\s+\.memos-back-to-top\s*\{[^}]*bottom:\s*calc\(76px\s*\+\s*env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /body\.is-mobile\s+\.memos-sidebar\s*\{[^}]*padding-bottom:\s*calc\(88px\s*\+\s*env\(safe-area-inset-bottom\)\)/);
  assert.doesNotMatch(css, /\.memos-main-body\s*\{\s*padding-bottom:\s*max\(20px/);
});
