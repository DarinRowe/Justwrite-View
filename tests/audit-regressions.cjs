const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadTs, loadEntryStoreModules, loadStreamStateModules } = require('./helpers/loadEntryStore.cjs');

// ---- 1. Core & Storage regressions ----

test('formatDateByPattern supports Moment tokens and passes basename as template title', async () => {
  class TFile {
    constructor(path) {
      this.path = path;
      this.basename = path.split('/').at(-1).slice(0, -3);
      this.stat = { mtime: 1, size: 10 };
    }
  }
  class TFolder {}
  const titles = [];
  const created = new Map();
  const obsidian = {
    TFile,
    TFolder,
    Vault: { recurseChildren() {} },
    normalizePath: (p) => p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\//, ''),
  };
  const { entryStore, journalParser } = loadEntryStoreModules(obsidian, {
    captureClock: { captureDate: (d) => d },
    template: {
      readDailyNoteTemplate: async () => '{{title}}',
      renderDailyNoteTemplate: (tpl, _d, title) => {
        titles.push(title);
        return tpl.replace('{{title}}', title);
      },
    },
  });
  const app = {
    vault: {
      getAbstractFileByPath: (p) => created.get(p)?.file ?? null,
      createFolder: async () => {},
      create: async (p, content) => {
        const file = new TFile(p);
        created.set(p, { file, content });
        return file;
      },
      process: async (file, fn) => {
        const rec = created.get(file.path);
        rec.content = fn(rec.content);
        return rec.content;
      },
      adapter: { exists: async () => false },
    },
  };
  const store = new entryStore.EntryStore(app, () => ({ memoFolder: '', timestampFormat: 'HH:mm', memoStoreMode: 'daily' }));
  store.dailyNotesConfig = { folder: 'Journal', format: 'YYYY/M/[Daily ]YYYY-MM-DD ddd', template: 'tpl.md' };

  const notePath = await store.captureJournal('Summary', 'Hello world', new Date('2026-01-05T10:00:00Z'));
  assert.equal(notePath, 'Journal/2026/1/Daily 2026-01-05 Mon.md');
  assert.equal(titles[0], 'Daily 2026-01-05 Mon');
  assert.equal(
    journalParser.extractJournalDayKeyFromPath(notePath, 'Journal', 'YYYY/M/[Daily ]YYYY-MM-DD ddd'),
    '2026-01-05',
  );
  // YY before YYYY does not throw SyntaxError
  assert.equal(
    journalParser.extractJournalDayKeyFromPath('Journal/26/2026-03-09.md', 'Journal', 'YY/YYYY-MM-DD'),
    '2026-03-09',
  );
});

test('parseDailyNoteToMemos respects non-ISO folder dayKey and ignores invalid calendar dates', () => {
  class TFile {
    constructor(path, mtime) {
      this.path = path;
      this.basename = path.split('/').at(-1).slice(0, -3);
      this.stat = { mtime, size: 10 };
    }
  }
  const { parser } = loadEntryStoreModules({ TFile, TFolder: class {}, normalizePath: (p) => p });
  const folderDaily = new TFile('Daily/2026/05/09.md', new Date('2026-12-23T00:00:00').getTime());
  const memos = parser.parseDailyNoteToMemos(folderDaily, '- 08:30 morning', 'HH:mm', '', '2026-05-09');
  assert.equal(memos.length, 1);
  assert.equal(memos[0].dayKey, '2026-05-09');

  const bogusDate = new TFile('Daily/2026-99-99.md', new Date('2026-12-23T00:00:00').getTime());
  const fallback = parser.parseDailyNoteToMemos(bogusDate, '- 08:30 fallback', 'HH:mm');
  assert.equal(fallback[0].dayKey, '2026-12-23');
});

test('invalid timezone in _justwrite_config.md or captureDate falls back safely without throwing', () => {
  const { journalCapture, captureClock } = loadEntryStoreModules({ TFile: class {}, TFolder: class {}, normalizePath: (p) => p });
  const cfg = journalCapture.parseJustwriteConfig('---\ntimezone: UTC+8\n---\n');
  assert.equal(cfg.timezone, '');
  const wall = captureClock.captureDate(new Date('2026-12-23T12:00:00Z'), 'Asia/Shanhai');
  assert.ok(!Number.isNaN(wall.getTime()));
});

test('insertCapturedMemo appends new heading section after headingless prose instead of swallowing it', () => {
  const { memoCapture } = loadEntryStoreModules({ TFile: class {}, TFolder: class {}, normalizePath: (p) => p });
  const raw = 'Existing journal note without heading.\nSecond line.\n';
  const updated = memoCapture.insertCapturedMemo(raw, '- 10:00 quick thought', { mode: 'daily', heading: '## Memos' });
  assert.ok(updated.startsWith('Existing journal note without heading.\nSecond line.\n'));
  assert.ok(updated.includes('\n\n## Memos\n\n- 10:00 quick thought'));
});

test('duplicate timestamp tokens and horizontal-rule notes do not crash or swallow content', () => {
  class TFile {
    constructor(path) {
      this.path = path;
      this.basename = '2026-12-23';
      this.stat = { mtime: 1, size: 10 };
    }
  }
  const { parser } = loadEntryStoreModules({ TFile, TFolder: class {}, normalizePath: (p) => p });
  const settingsStore = loadTs('src/settings/settingsStore.ts', {
    '../utils/path': { normalizeBoundPath: (s) => s, normalizeFolderPath: (s) => s },
    '../wechat/types': { DEFAULT_WECHAT_SETTINGS: {} },
    './legacyMigration': { loadCompatibleSettings: async () => ({}) },
  });

  assert.equal(settingsStore.normalizeTimestampFormat('HH:mmHH:mm:ss'), 'HH:mm');
  assert.equal(settingsStore.normalizeTimestampFormat('HH:mm:ss'), 'HH:mm:ss');

  // Even if duplicate format reaches parser directly, it does not throw SyntaxError.
  const hrNote = '\uFEFF----\n- 09:00 survived\n---\n- 10:00 also survived';
  const memos = parser.parseDailyNoteToMemos(new TFile('2026-12-23.md'), hrNote, 'HH:mmHH:mm');
  assert.equal(memos.length, 0);
  const validMemos = parser.parseDailyNoteToMemos(new TFile('2026-12-23.md'), hrNote, 'HH:mm');
  assert.deepEqual(Array.from(validMemos, (m) => m.content), ['survived', 'also survived']);
  assert.equal(parser.splitFrontmatter(hrNote).frontmatter, '');
});

test('StreamState detects sourceSection changes and refreshes date-keyed caches across midnight', () => {
  const { streamState: { StreamState } } = loadStreamStateModules();
  const base = {
    id: 'a.md::0',
    sourcePath: 'a.md',
    sourceSection: '## Memos',
    sourceBasename: 'a',
    sourceIndex: 0,
    sourceLine: 1,
    content: 'hello',
    tags: [],
    createdAt: 1000,
    createdLabel: '10:00',
    updatedAt: 1000,
    dayKey: '2026-12-22',
    deletedAt: null,
    archivedAt: null,
    pinnedAt: null,
  };
  const state = new StreamState(50);
  state.setEntries([base]);
  const changedSection = { ...base, sourceSection: '## Notes' };
  assert.equal(state.matchesSnapshot([changedSection]), false);
  state.setEntries([changedSection]);
  assert.equal(state.entries[0].sourceSection, '## Notes');

  const day1 = state.getViewFilterCounts(new Date(2026, 11, 22, 23, 59));
  const day2 = state.getViewFilterCounts(new Date(2026, 11, 23, 0, 1));
  assert.equal(day1.today, 1);
  assert.equal(day2.today, 0);
});

test('buildAttachmentEmbedLink encodes spaces/parens and collectDeletableAttachments resolves percent-encoded embeds', () => {
  class TFile {
    constructor(path) {
      this.path = path;
      this.name = path.split('/').at(-1);
      this.basename = this.name.replace(/\.[^.]+$/, '');
      this.extension = this.name.split('.').at(-1);
      this.stat = { mtime: 1, size: 10 };
    }
  }
  const embed = loadTs('src/utils/embed.ts', {});
  const img = new TFile('Assets/Pasted image (1).png');
  const mdLink = embed.buildAttachmentEmbedLink(img, 'Memos/2026-12-23.md', 'markdown');
  assert.equal(mdLink, '\n![Pasted image (1)](Assets/Pasted%20image%20%281%29.png)\n');

  let metadataLookups = 0;
  const { entryStore } = loadEntryStoreModules({
    TFile,
    TFolder: class {},
    Vault: { recurseChildren() {} },
    normalizePath: (p) => p,
  });
  const app = {
    vault: {
      getAbstractFileByPath: (p) => (p === img.path ? img : null),
    },
    metadataCache: {
      getFirstLinkpathDest: () => {
        metadataLookups++;
        return null;
      },
    },
  };
  const store = new entryStore.EntryStore(app, () => ({}));
  // Short-circuit when deleted memos have zero attachments
  const none = store.collectDeletableAttachments(
    [{ content: 'plain text', sourcePath: 'a.md' }],
    [{ content: '![[other.png]]', sourcePath: 'b.md' }],
  );
  assert.equal(none.length, 0);
  assert.equal(metadataLookups, 0);

  // Resolves percent-encoded Markdown attachment path
  const found = store.collectDeletableAttachments(
    [{ content: mdLink, sourcePath: 'Memos/2026-12-23.md' }],
    [],
  );
  assert.equal(found.length, 1);
  assert.equal(found[0].file, img);
  assert.equal(found[0].referencedElsewhere, false);
});

test('permanentlyDeleteMemos pre-validates multi-file batch before modifying any file', async () => {
  class TFile {
    constructor(path) {
      this.path = path;
      this.basename = path.replace(/\.md$/, '');
      this.stat = { mtime: 1, size: 10 };
    }
  }
  const files = new Map([
    ['a.md', { file: new TFile('a.md'), raw: '- 10:00 one [deleted::20261223100000]\n' }],
    ['b.md', { file: new TFile('b.md'), raw: '- 10:00 modified externally\n' }],
  ]);
  let processCalls = 0;
  const { entryStore, parser } = loadEntryStoreModules({
    TFile,
    TFolder: class {},
    Vault: { recurseChildren() {} },
    normalizePath: (p) => p,
  });
  const app = {
    vault: {
      getAbstractFileByPath: (p) => files.get(p)?.file ?? null,
      cachedRead: async (f) => files.get(f.path).raw,
      process: async (f, fn) => {
        processCalls++;
        files.get(f.path).raw = fn(files.get(f.path).raw);
      },
    },
  };
  const store = new entryStore.EntryStore(app, () => ({ timestampFormat: 'HH:mm' }));
  const m1 = parser.parseDailyNoteToMemos(files.get('a.md').file, files.get('a.md').raw, 'HH:mm')[0];
  const m2 = { ...m1, sourcePath: 'b.md', content: 'stale deleted', deletedAt: '20261223100000' };
  const status = await store.permanentlyDeleteMemos([m1, m2]);
  assert.equal(status, 'conflict');
  assert.equal(processCalls, 0);
  assert.equal(files.get('a.md').raw, '- 10:00 one [deleted::20261223100000]\n');
});

// ---- 2. Editor, Share & i18n regressions ----

test('tagSource matches uppercase queries and wikilink handles [[Note#^, newlines, C#, ]], and fences', async () => {
  const { tagSource } = loadTs('src/editor/tagSuggest.ts', {
    '../i18n': { t: (k) => k },
    '../utils/text': { insertTextAtCaret() {} },
  });
  const tags = tagSource({ value: '', focus() {}, setSelectionRange() {} }, {}, () => ['#ai', '#todo', '#work'], () => {});
  const upperMatches = tags.query('check #AI', 9);
  assert.equal(upperMatches.length, 1);
  assert.equal(upperMatches[0].rowKey, '#ai');

  class TFile {
    constructor(path) {
      this.path = path;
      this.basename = path.split('/').at(-1).slice(0, -3);
      this.parent = { path: '' };
    }
  }
  const parser = loadTs('src/memos/core/parser.ts', { obsidian: { TFile } });
  const wiki = loadTs('src/editor/wikilink.ts', {
    obsidian: { TFile },
    '../memos/core/parser': parser,
  });

  // Unclosed [[ on line 1 does not hijack line 2
  assert.equal(wiki.parseWikilinkContext('[[unclosed\nhello #tag', 21), null);
  // First # splits heading containing #
  const csharp = wiki.parseWikilinkContext('[[Note#C# Guide', 15);
  assert.equal(csharp.filePart, 'Note');
  assert.equal(csharp.filterPart, 'C# Guide');

  // applyWikilinkSuggestion does not duplicate trailing ]]
  const noteFile = new TFile('Note.md');
  const ctx = wiki.parseWikilinkContext('[[No]]', 4);
  const applied = wiki.applyWikilinkSuggestion('[[No]]', 4, ctx, {
    type: 'file', file: noteFile, displayText: 'Note', path: 'Note.md',
  });
  assert.equal(applied.newText, '[[Note|Note]]');

  // [[Note#^ includes existing cache.blocks and skips fenced code blocks
  const app = {
    vault: {
      getAbstractFileByPath: (p) => (p === 'Note.md' ? noteFile : null),
      getMarkdownFiles: () => [noteFile],
      cachedRead: async () => '```js\nconst fenced = 1;\n```\n\nReal paragraph\n\nTagged ^blk1\n',
    },
    metadataCache: {
      getFirstLinkpathDest: () => noteFile,
      getFileCache: () => ({ blocks: { blk1: {} }, headings: [] }),
    },
  };
  const caretCtx = wiki.parseWikilinkContext('[[Note#^', 8);
  const suggestions = await wiki.getWikilinkSuggestions(app, caretCtx, 'Memos/a.md', null, 10);
  assert.equal(suggestions[0].type, 'block');
  assert.equal(suggestions[0].blockId, 'blk1');
  assert.equal(suggestions.some((s) => s.displayText.includes('fenced')), false);
  assert.equal(suggestions.some((s) => s.type === 'paragraph' && s.displayText === 'Real paragraph'), true);
});

test('markdownFormat fixes empty first line, */** wrapping, flanking clear, and task toggling', () => {
  const fmt = loadTs('src/editor/markdownFormat.ts', {});
  // Empty first line with cursor at 0
  const taskLine = fmt.applyTextEdit('\nsecond', fmt.toggleLinePrefixText('\nsecond', 0, 0, '- [ ] '));
  assert.equal(taskLine.value, '- [ ] \nsecond');
  const ordLine = fmt.applyTextEdit('\nsecond', fmt.toggleOrderedListText('\nsecond', 0, 0));
  assert.equal(ordLine.value, '1. \nsecond');

  // Italic inside **hello** wraps to ***hello*** instead of unwrapping bold
  const italicInsideBold = fmt.applyTextEdit('**hello**', fmt.toggleWrapText('**hello**', 2, 7, '*', '*'));
  assert.equal(italicInsideBold.value, '***hello***');

  // Clear formatting strips flanking ** around selected inner word
  const cleared = fmt.clearWrapFormatting('**hello**', 2, 7);
  assert.ok(cleared);
  assert.equal(fmt.applyTextEdit('**hello**', cleared).value, 'hello');

  // toggleTaskCheckboxAtIndex skips fenced code blocks and toggles exact task
  const md = '```md\n- [ ] fenced\n```\n- [ ] first\n- [x] second';
  assert.equal(fmt.toggleTaskCheckboxAtIndex(md, 0, true), '```md\n- [ ] fenced\n```\n- [x] first\n- [x] second');
  assert.equal(fmt.toggleTaskCheckboxAtIndex(md, 1, false), '```md\n- [ ] fenced\n```\n- [ ] first\n- [ ] second');
});

test('i18n preserves $$ and $& in arguments without regex replacement corruption', () => {
  const i18n = loadTs('src/i18n/index.ts', {}, { navigator: { language: 'en' } });
  const out = i18n.t('view.draftPrefix', '$$x^2$$ and $&');
  assert.equal(out, 'Draft: $$x^2$$ and $&');
});

// ---- 3. UI & Lifecycle regressions ----

test('VoiceRecorder cleans up busy state when stop() sees an unexpectedly inactive recorder', async () => {
  let trackStopped = false;
  let fakeRecorder;
  class FakeMediaRecorder {
    constructor() {
      this.state = 'inactive';
      this.mimeType = 'audio/webm';
      fakeRecorder = this;
    }
    static isTypeSupported(t) { return t === 'audio/webm'; }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.onstop?.(); }
  }
  const { VoiceRecorder } = loadTs('src/memos/ui/voiceRecorder.ts', {}, {
    MediaRecorder: FakeMediaRecorder,
    Blob: class { constructor() { this.size = 0; } },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ stop() { trackStopped = true; } }],
        }),
      },
    },
  });
  const vr = new VoiceRecorder();
  assert.equal(await vr.start(), true);
  assert.equal(vr.busy, true);
  // Simulate OS backgrounding making recorder inactive unexpectedly
  fakeRecorder.state = 'inactive';
  assert.equal(await vr.stop(), null);
  assert.equal(vr.busy, false);
  assert.equal(trackStopped, true);
  // Subsequent start succeeds
  assert.equal(await vr.start(), true);
  vr.cancel();
});

test('MobileEntry hides floating button when sidebar view or mobile split drawer is open', () => {
  const { MobileEntry } = loadTs('src/ui/mobileEntry.ts', {
    obsidian: { Notice: class {}, setIcon() {} },
    '../i18n': { t: (k) => k },
    '../types': { VIEW_TYPE_MEMOS: 'memos-view', VIEW_TYPE_MEMOS_SIDEBAR: 'memos-sidebar-view' },
  });
  let button = null;
  let activeType = 'markdown';
  const leftSplit = { collapsed: true };
  const rightSplit = { collapsed: true };
  const plugin = {
    settings: { mobileShowButton: true, mobileOpenOnStartup: false },
    register() {},
    registerDomEvent() {},
    registerEvent() {},
    app: {
      workspace: {
        leftSplit,
        rightSplit,
        containerEl: {
          createEl: () => {
            button = { hidden: false };
            return button;
          },
        },
        onLayoutReady: (cb) => cb(),
        on: () => ({}),
        getMostRecentLeaf: () => ({ view: { getViewType: () => activeType } }),
      },
    },
  };
  const entry = new MobileEntry(plugin, false);
  assert.equal(button.hidden, false);

  activeType = 'memos-sidebar-view';
  entry.refresh();
  assert.equal(button.hidden, true);

  activeType = 'markdown';
  leftSplit.collapsed = false;
  entry.refresh();
  assert.equal(button.hidden, true);

  leftSplit.collapsed = true;
  entry.refresh();
  assert.equal(button.hidden, false);
});

// ---- 4. WeChat HTTP, Integration & Extractor regressions ----

test('httpRequest supports http://, enforces maxBytes, cleans up AbortSignal listeners, and converts 302 POST->GET', async () => {
  const httpMod = loadTs('src/wechat/http.ts', {
    http,
    https: require('node:https'),
  }, { Buffer, URL, DOMException, TextDecoder, setTimeout, clearTimeout, process });

  let lastAuthHeader = 'unset';
  let lastMethod = '';
  const server = http.createServer((req, res) => {
    lastAuthHeader = req.headers.authorization;
    lastMethod = req.method;
    if (req.url === '/ok') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hello http');
    } else if (req.url === '/big') {
      res.writeHead(200, { 'Content-Length': '10000' });
      res.end('x'.repeat(10000));
    } else if (req.url === '/redirect-302') {
      res.writeHead(302, { Location: '/target' });
      res.end();
    } else if (req.url === '/target') {
      res.writeHead(200);
      res.end('landed');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Plain http:// succeeds and removes AbortSignal listener every time
    let activeListeners = 0;
    const mockSignal = {
      aborted: false,
      addEventListener() { activeListeners++; },
      removeEventListener() { activeListeners--; },
    };
    for (let i = 0; i < 10; i++) {
      const res = await httpMod.httpRequest({ url: `${base}/ok`, signal: mockSignal });
      assert.equal(res.status, 200);
      assert.equal(res.body.toString('utf8'), 'hello http');
    }
    assert.equal(activeListeners, 0, 'AbortSignal listener must be removed after request completion');

    // 2. maxBytes rejects oversized response
    await assert.rejects(
      () => httpMod.httpRequest({ url: `${base}/big`, maxBytes: 128 }),
      /maxBytes/,
    );

    // 3. 302 redirect converts POST to GET
    const redir = await httpMod.httpRequest({
      url: `${base}/redirect-302`,
      method: 'POST',
      body: '{"a":1}',
      headers: { Authorization: 'Bearer secret' },
    });
    assert.equal(redir.status, 200);
    assert.equal(lastMethod, 'GET');
    assert.equal(lastAuthHeader, 'Bearer secret');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('WechatIntegration skips idle disk writes, resumes immediately on re-login after -14, and deduplicates messages', async () => {
  const { WechatIntegration } = loadTs('src/wechat/wechatPlugin.ts', {
    obsidian: { Notice: class {} },
    '../i18n': { t: (k) => k },
    './agent': { WechatAgent: class { async handle(msg) { return `echo:${msg.message_id}`; } } },
    './ilink': { DEFAULT_API_BASE_URL: 'https://ilink.test', SESSION_PAUSE_MS: 3600_000, STALE_TOKEN_ERRCODE: -14 },
    './qrLoginModal': {
      WechatQrLoginModal: class {
        constructor(_a, _v, _t, onSuccess) { this.onSuccess = onSuccess; }
        open() { this.opened = true; }
        close() { this.closed = true; }
      },
    },
    './silk': { disposeSilkWasm() {} },
    './transport': { abortableSleep: async () => {}, createNodeWechatTransport: () => ({}) },
  }, { AbortController, AbortSignal, Promise, Set, Date });

  let stateWrites = 0;
  const replies = [];
  let pollIndex = 0;
  let integration;
  const responses = [
    { ret: 0, get_updates_buf: 'buf-1', msgs: [{ message_id: 1, from_user_id: 'u1' }] },
    // Idle timeout returning identical cursor must NOT write wechat-state.json
    { ret: 0, get_updates_buf: 'buf-1', msgs: [{ message_id: 1, from_user_id: 'u1' }] },
    // Stale token triggers 1h pause
    { errcode: -14 },
  ];
  const plugin = {
    manifest: { version: '1.1.2', dir: '.obsidian/plugins/justwrite-view' },
    settings: { imageEmbedStyle: 'wikilink', wechat: { botToken: 'tok1', baseUrl: '' } },
    app: {
      vault: {
        adapter: {
          exists: async () => false,
          read: async () => '{}',
          write: async () => { stateWrites++; },
          remove: async () => {},
        },
      },
    },
    saveSettings: async () => {},
    refreshSettingTab() {},
    appendMemoToToday: async () => null,
    undoCapturedMemo: async () => 'ok',
  };
  const sleepCalls = [];
  integration = new WechatIntegration(plugin, {
    transport: {
      isAvailable: () => true,
      getUpdates: async () => {
        const resp = responses[pollIndex++];
        if (!resp) {
          await integration.stop();
          return { ret: 0, msgs: [] };
        }
        return resp;
      },
      sendTextMessage: async ({ text }) => { replies.push(text); },
      notifyStop: async () => {},
      getText: async () => ({ status: 200, text: '' }),
      getBuffer: async () => Buffer.alloc(0),
    },
    sleep: async (ms) => {
      sleepCalls.push(ms);
      await integration.stop();
    },
    now: () => 1_000_000,
  });

  await integration.start();
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  assert.equal(stateWrites, 1, 'identical idle cursor must not trigger extra disk writes');
  assert.deepEqual(replies, ['echo:1'], 'duplicate message_id must be skipped');
  assert.equal(sleepCalls.length, 1, 'stale token pauses loop');

  // Re-login after -14 resets pause and resumes immediately
  integration.openLogin();
  await integration.activeLoginModal.onSuccess({ botToken: 'tok2', baseUrl: 'https://new.ilink' });
  await new Promise((r) => setImmediate(r));
  assert.equal(plugin.settings.wechat.botToken, 'tok2');
  assert.equal(integration.pausedUntil, 0);
  await integration.stop();
});

test('media deduplication preserves dotted folder names and articleExtractor handles YAML special scalars', async () => {
  class TFile {
    constructor(path) { this.path = path; this.basename = path.split('/').at(-1); this.name = this.basename; }
  }
  const existing = new Set(['Attachments/v1.0/WeChat-file']);
  let createdPath = '';
  const media = loadTs('src/wechat/media.ts', {
    obsidian: { normalizePath: (p) => p, TFile },
    './crypto': {},
    './ilink': { CDN_BASE_URL: '' },
    './silk': { silkToWav: async () => null },
    './transport': { createNodeWechatTransport: () => ({}), detectImageFormat: () => 'png' },
    './types': { MessageItemType: {} },
    '../utils/embed': { buildAttachmentEmbedLink: () => '' },
  }, { Buffer, Uint8Array, ArrayBuffer });

  await media.saveBinaryAttachment(
    {
      vault: {
        createFolder: async () => {},
        getAbstractFileByPath: (p) => (existing.has(p) ? new TFile(p) : null),
        createBinary: async (p) => { createdPath = p; return new TFile(p); },
      },
    },
    'WeChat-file',
    Buffer.from([1, 2, 3]),
    'Attachments/v1.0',
  );
  assert.equal(createdPath, 'Attachments/v1.0/WeChat-file-1');

  const extractor = loadTs('src/wechat/articleExtractor.ts', {}, {});
  const note = extractor.buildArticleNoteMarkdown(
    { title: '[Guide]\nLine2', author: 'true', publishTime: null, markdown: 'body', wordCount: 4 },
    'https://example.com',
    'body',
    new Date('2026-12-23T08:00:00Z'),
  );
  assert.match(note, /^---\ntitle: "\[Guide\] Line2"\nauthor: "true"\n/);
});

test('MemoStream scroll batches reads before writes and skips redundant DOM mutations', () => {
  const ops = [];
  class Component {
    addChild(child) { return child; }
    removeChild() {}
    register() {}
    unload() {}
  }
  class El {
    constructor(cls = '', parent = null) {
      this.cls = cls;
      this.parentElement = parent;
      this.children = [];
      this.listeners = new Map();
      this.classes = new Set(cls.split(' ').filter(Boolean));
      this.isConnected = true;
      this.scrollTop = 0;
      this.textContent = '';
      this._top = 0;
    }
    createDiv({ cls = '' } = {}) { const c = new El(cls, this); this.children.push(c); return c; }
    createSpan({ cls = '', text = '' } = {}) { const c = new El(cls, this); c.textContent = text; this.children.push(c); return c; }
    createEl(_tag, { cls = '' } = {}) { const c = new El(cls, this); this.children.push(c); return c; }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    hasClass(name) { return this.classes.has(name); }
    toggleClass(name, force) {
      ops.push(`write:${this.cls}:${name}:${force}`);
      if (force) this.classes.add(name);
      else this.classes.delete(name);
    }
    getBoundingClientRect() {
      ops.push(`read:${this.cls}`);
      return { top: this._top };
    }
    querySelector() {
      ops.push(`query:${this.cls}`);
      return null;
    }
  }
  const { MemoStream } = loadTs('src/memos/ui/memoStream.ts', {
    obsidian: { Component, setIcon() {} },
    '../../i18n': { t: (k) => k, isZhLocale: () => false },
  }, {});
  const stream = new MemoStream({ compact: false, parentComponent: new Component() });
  const mainEl = new El('memos-main');
  const frames = [];
  const { bodyEl } = stream.mount(mainEl, (cb) => frames.push(cb));
  const head = new El('memos-day-head');
  head.textContent = 'Today';
  head._top = -20;
  stream.dayHeads = [head];
  ops.length = 0;

  bodyEl.scrollTop = 300;
  bodyEl.listeners.get('scroll')();
  frames.shift()();
  const firstWrite = ops.findIndex((o) => o.startsWith('write:'));
  const lastRead = ops.map((o, i) => (o.startsWith('read:') ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  assert.ok(firstWrite > lastRead, `expected all reads before writes, got ${JSON.stringify(ops)}`);
  assert.equal(ops.some((o) => o.startsWith('query:')), false, 'should not querySelector on scroll');

  ops.length = 0;
  bodyEl.scrollTop = 340;
  bodyEl.listeners.get('scroll')();
  frames.shift()();
  assert.equal(ops.some((o) => o.startsWith('write:')), false, `steady scroll should skip redundant class writes: ${JSON.stringify(ops)}`);
});

test('MemosSidebarPanel delegates heatmap events and skips touch pointerover previews', async () => {
  class Component {
    constructor() { this.cleanups = []; }
    addChild(child) { return child; }
    removeChild(child) { child?.unload?.(); }
    register(fn) { this.cleanups.push(fn); }
    unload() { while (this.cleanups.length) this.cleanups.pop()(); }
  }
  class El {
    constructor(cls = '', parent = null) {
      this.cls = cls;
      this.parentElement = parent;
      this.children = [];
      this.listeners = new Map();
      this.classes = new Set(cls.split(' ').filter(Boolean));
      this.attrs = new Map();
      this.style = { setProperty() {} };
      this.isConnected = true;
    }
    createDiv({ cls = '', text = '' } = {}) { const c = new El(cls, this); c.textContent = text; this.children.push(c); return c; }
    createEl(_tag, { cls = '', attr = {} } = {}) {
      const c = new El(cls, this);
      for (const [k, v] of Object.entries(attr)) c.attrs.set(k, String(v));
      this.children.push(c);
      return c;
    }
    getAttribute(k) { return this.attrs.get(k) ?? null; }
    setText(t) { this.textContent = t; }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    removeEventListener(name) { this.listeners.delete(name); }
    addClass(c) { this.classes.add(c); }
    removeClass(c) { this.classes.delete(c); }
    hasClass(c) { return this.classes.has(c); }
    empty() { this.children = []; }
    remove() {}
    getBoundingClientRect() { return { left: 10, right: 22, top: 20 }; }
  }
  let markdownRenders = 0;
  let toggledDay = '';
  const body = new El('body');
  const { MemosSidebarPanel } = loadTs('src/memos/ui/memosSidebarPanel.ts', {
    obsidian: {
      Component,
      MarkdownRenderer: { async render() { markdownRenders++; } },
      Menu: class {},
      setIcon() {},
    },
    '../../i18n': { t: (k) => k },
  }, { document: { body }, window: { innerWidth: 1024, innerHeight: 768 }, setTimeout, clearTimeout });

  const shellOwner = new Component();
  const panel = new MemosSidebarPanel({
    getApp: () => ({}),
    getStreamState: () => ({ activeDayKey: null, toggleDay: (day) => { toggledDay = day; return {}; } }),
    getSourceMode: () => 'memos',
    getShellOwner: () => shellOwner,
    renderSourceModeSwitcher() {},
    onTransition() {},
    onOpenDeletedMenu() {},
  });
  panel.sidebarEl = new El('memos-sidebar');
  const sectionEl = new El('memos-heatmap-section');
  const cells = Array.from({ length: 7 }, (_, i) => ({
    dayKey: `2026-12-1${i}`,
    count: 2,
    level: 2,
    isToday: i === 6,
    previews: [{ isJournal: false, time: '10:00', content: 'note' }],
  }));
  panel.populateHeatmapSection(sectionEl, [{ cells }], [{ label: 'Dec', column: 1 }]);

  const gridEl = sectionEl.children[0];
  const firstCell = gridEl.children[0].children[0];
  assert.equal(firstCell.listeners.size, 0, 'heatmap cells should not bind per-cell listeners');

  // Touch hover must not trigger MarkdownRenderer preview work
  gridEl.listeners.get('pointerover')({ pointerType: 'touch', target: firstCell });
  await new Promise((r) => setImmediate(r));
  assert.equal(markdownRenders, 0);

  // Mouse hover renders preview
  gridEl.listeners.get('pointerover')({ pointerType: 'mouse', target: firstCell });
  await new Promise((r) => setImmediate(r));
  assert.equal(markdownRenders, 1);

  // Delegated click toggles day
  gridEl.listeners.get('click')({ target: firstCell });
  assert.equal(toggledDay, '2026-12-10');
  shellOwner.unload();
});
