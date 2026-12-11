const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load, loadEntryStoreModules, loadStreamStateModules, loadEditingModules } = require('./helpers/loadEntryStore.cjs');

const notices = [];
class TFile {}
class TFolder {}
const obsidian = {
  TFile,
  TFolder,
  Vault: { recurseChildren() {} },
  Plugin: class {},
  ItemView: class {},
  Notice: class { constructor(key) { notices.push(key); } },
  normalizePath: (s) => s,
};
const i18n = { t: key => key };
const viewTypes = { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'sidebar' };
const { parser, entryStore } = loadEntryStoreModules(obsidian);
const { streamState } = loadStreamStateModules();
const stubMemoStream = {
  MemoStream: class {
    constructor() { this.expandedIds = new Set(); this.containerEl = null; }
    resetOwner() {}
    dispose() {}
    resetScrollTop() {}
    replaceVisibleCard() { return false; }
  },
  highlightSearchMatches() {},
  memoDisclosureKey: memo => memo.id,
};
const { memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel } = loadEditingModules({
  obsidian,
  i18n,
  parser,
  memoStream: stubMemoStream,
  types: viewTypes,
});
const { MemosView } = load('src/memos/ui/memosView.ts', {
  obsidian, '../../i18n': i18n, '../../types': viewTypes,
  '../core/streamState': streamState,
  './memoComposer': memoComposer,
  './inlineEditSession': inlineEditSession,
  './memosSidebarPanel': memosSidebarPanel,
  './renderedLinks': renderedLinks,
  './memoStream': stubMemoStream,
});
const { default: Plugin } = load('src/main.ts', {
  obsidian, './i18n': i18n, './types': viewTypes,
  './memos/core/entryStore': entryStore,
  './memos/ui/memosView': { MemosView },
});

function setup() {
  notices.length = 0;
  const file = Object.assign(new TFile(), {
    path: 'Memos/2026-12-09.md',
    basename: '2026-12-09',
    stat: { mtime: 0 },
  });
  let raw = '## Memos\n- 13:30\n  Original record\n';
  const entries = () => parser.parseDailyNoteToMemos(file, raw, 'HH:mm', 'Memos');
  const memo = entries()[0];
  const app = {
    vault: {
      getAbstractFileByPath: path => path === file.path ? file : null,
      process: async (_, transform) => { raw = transform(raw); },
    },
  };
  const plugin = Object.assign(Object.create(Plugin.prototype), {
    app,
    settings: { timestampFormat: 'HH:mm' },
    invalidateMemoFile() {},
    async appendMemoToToday(content) {
      const payload = parser.serializeMemoBlock(content, '14:00');
      raw = raw + '\n' + payload;
      return { filePath: file.path, payload };
    },
  });
  const makeView = () => {
    const view = Object.assign(Object.create(MemosView.prototype), {
      app, plugin, memos: entries(), refreshes: 0,
    });
    view.refreshMemoStream = async () => {
      view.refreshes++;
      view.memos = entries();
    };
    view.refresh = view.refreshMemoStream;
    return view;
  };
  const origin = makeView(), peer = makeView();
  app.workspace = {
    getLeavesOfType: type => [{ view: type === 'main' ? origin : peer }],
  };
  return {
    origin, peer, plugin, memo, entries,
    invalidateMemo: () => { raw = raw.replace('Original record', 'External edit'); },
    replaceStatus: status => { raw = '## Memos\n' + parser.serializeMemoBlock(memo.content, memo.createdLabel, status); },
  };
}

const statuses = [
  { name: 'archive', operation: 'archiveMemoEntry', action: 'toggleArchiveMemo', field: 'archivedAt', notice: 'notices.memoArchived' },
  { name: 'pin', operation: 'pinMemoEntry', action: 'togglePinMemo', field: 'pinnedAt', notice: 'notices.memoPinned' },
  { name: 'delete', operation: 'deleteMemoEntry', action: 'deleteMemo', field: 'deletedAt', notice: 'notices.memoDeleted' },
];

for (const { name, operation, action, field, notice } of statuses) {
  test(`stale ${name} result preserves the draft and skips the success feedback`, async () => {
    const { origin, peer, plugin, memo, entries, invalidateMemo } = setup();
    invalidateMemo();
    origin.inlineEditingMemoId = memo.id;
    origin.inlineEditingTarget = memo;
    origin.inlineEditorValue = 'Uncommitted draft';

    await origin[action](memo);
    assert.equal(origin.inlineEditorValue, 'Uncommitted draft');
    assert.equal(origin.inlineEditingTarget, memo);
    assert.equal(origin.inlineEditingMemoId, memo.id);
    assert.equal(notices.includes(notice), false);
    assert.equal(origin.refreshes, 0);
    assert.equal(peer.refreshes, 0);
    assert.equal(await plugin[operation](memo, { refresh: false }), false);
    assert.equal(entries()[0].content, 'External edit');
    assert.equal(entries()[0][field], null);
  });

  test(`successful ${name} is visible in the originating and peer windows`, async () => {
    const { origin, peer, memo } = setup();

    await origin[action](memo);
    assert.ok(origin.memos[0][field]);
    assert.equal(peer.memos[0][field], origin.memos[0][field]);
    assert.equal(origin.refreshes, 1);
    assert.equal(peer.refreshes, 1);
    assert.equal(notices.filter(key => key === notice).length, 1);
  });
}

test('inline save updates the peer window when its own vault event is suppressed', async () => {
  const { origin, peer, memo } = setup();
  origin.inlineEditingMemoId = memo.id;
  origin.inlineEditingTarget = memo;
  origin.inlineEditorValue = 'Saved draft';
  origin.lockEditor = () => () => {};

  await origin.saveInlineEditedMemo(memo);
  assert.equal(origin.memos[0].content, 'Saved draft');
  assert.equal(peer.memos[0].content, 'Saved draft');
  assert.equal(origin.refreshes, 1);
  assert.equal(peer.refreshes, 1);
  assert.equal(origin.inlineEditorValue, '');
});

test('capture from the composer also updates the peer window', async () => {
  const { origin, peer } = setup();
  origin.composerValue = 'New memo from the composer';
  origin.lockEditor = () => () => {};
  origin.clearComposerInput = () => {};
  origin.setComposerCollapsed = () => {};

  await origin.saveComposerMemo();

  assert.ok(origin.memos.some(memo => memo.content === 'New memo from the composer'));
  assert.deepEqual(peer.memos, origin.memos);
  assert.equal(origin.refreshes, 1);
  assert.equal(peer.refreshes, 1);
  assert.equal(origin.composerValue, '');
});

test('a competing archive of the same record preserves its marker and the stale editor draft', async () => {
  const { origin, peer, memo, entries, replaceStatus } = setup();
  const externalTimestamp = '20261209131500';
  replaceStatus({ archivedAt: externalTimestamp });
  origin.inlineEditingMemoId = memo.id;
  origin.inlineEditingTarget = memo;
  origin.inlineEditorValue = 'Uncommitted draft';

  await origin.toggleArchiveMemo(memo);

  assert.equal(entries()[0].archivedAt, externalTimestamp);
  assert.equal(origin.inlineEditingTarget, memo);
  assert.equal(origin.inlineEditorValue, 'Uncommitted draft');
  assert.equal(notices.includes('notices.memoArchived'), false);
  assert.equal(peer.refreshes, 0);
});
