const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load, loadEntryStoreModules, loadStreamStateModules, loadEditingModules, loadEntryCoordinator } = require('./helpers/loadEntryStore.cjs');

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
    migrateDisclosureKey(oldKey, nextKey) { if (!this.expandedIds.delete(oldKey)) return false; this.expandedIds.add(nextKey); return true; }
    renderStream() {}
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
const entryCoordinator = loadEntryCoordinator({ obsidian, i18n, types: viewTypes, MemosView });
const { default: Plugin } = load('src/main.ts', {
  obsidian, './i18n': i18n, './types': viewTypes,
  './memos/core/entryStore': entryStore,
  './memos/entryCoordinator': entryCoordinator,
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
  });
  plugin.coordinator.captureMemo = async (content, options = {}) => {
    const payload = parser.serializeMemoBlock(content, '14:00');
    raw = raw + '\n' + payload;
    const captured = { filePath: file.path, payload };
    if (options.refresh !== false) await plugin.coordinator.refreshAfterMutation(options.origin);
    return captured;
  };
  const makeView = () => {
    const view = Object.assign(Object.create(MemosView.prototype), {
      app, plugin, refreshes: 0,
    });
    view.streamState.setEntries(entries());
    view.refreshMemoStream = async () => {
      view.refreshes++;
      view.streamState.setEntries(entries());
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
  { name: 'archive', key: 'archived', field: 'archivedAt', notice: 'notices.memoArchived' },
  { name: 'pin', key: 'pinned', field: 'pinnedAt', notice: 'notices.memoPinned' },
  { name: 'delete', key: 'deleted', field: 'deletedAt', notice: 'notices.memoDeleted' },
];

for (const { name, key, field, notice } of statuses) {
  test(`stale ${name} result preserves the draft and skips the success feedback`, async () => {
    const { origin, peer, plugin, memo, entries, invalidateMemo } = setup();
    invalidateMemo();
    origin.inlineEdit.editingId = memo.id;
    origin.inlineEdit.target = memo;
    origin.inlineEdit.value = 'Uncommitted draft';

    await origin.toggleMemoStatus(memo, key);
    assert.equal(origin.inlineEdit.value, 'Uncommitted draft');
    assert.equal(origin.inlineEditingTarget, memo);
    assert.equal(origin.inlineEdit.editingId, memo.id);
    assert.equal(notices.includes(notice), false);
    assert.equal(origin.refreshes, 0);
    assert.equal(peer.refreshes, 0);
    assert.equal(await plugin.coordinator.toggleMemoStatus(memo, key, { refresh: false }), false);
    assert.equal(entries()[0].content, 'External edit');
    assert.equal(entries()[0][field], null);
  });

  test(`successful ${name} is visible in the originating and peer windows`, async () => {
    const { origin, peer, memo } = setup();

    await origin.toggleMemoStatus(memo, key);
    assert.ok(origin.streamState.entries[0][field]);
    assert.equal(peer.streamState.entries[0][field], origin.streamState.entries[0][field]);
    assert.equal(origin.refreshes, 1);
    assert.equal(peer.refreshes, 1);
    assert.equal(notices.filter(k => k === notice).length, 1);
  });
}

test('inline save updates the peer window when its own vault event is suppressed', async () => {
  const { origin, peer, memo } = setup();
  origin.inlineEdit.editingId = memo.id;
  origin.inlineEdit.target = memo;
  origin.inlineEdit.value = 'Saved draft';

  await origin.inlineEdit.save(memo);
  assert.equal(origin.streamState.entries[0].content, 'Saved draft');
  assert.equal(peer.streamState.entries[0].content, 'Saved draft');
  assert.equal(origin.refreshes, 1);
  assert.equal(peer.refreshes, 1);
  assert.equal(origin.inlineEdit.value, '');
});

test('capture from the composer also updates the peer window', async () => {
  const { origin, peer } = setup();
  origin.composer.value = 'New memo from the composer';
  origin.composer.setCollapsed = () => {};

  await origin.composer.save();

  assert.ok(origin.streamState.entries.some(memo => memo.content === 'New memo from the composer'));
  assert.deepEqual(peer.streamState.entries, origin.streamState.entries);
  assert.equal(origin.refreshes, 1);
  assert.equal(peer.refreshes, 1);
  assert.equal(origin.composer.value, '');
});

test('a competing archive of the same record preserves its marker and the stale editor draft', async () => {
  const { origin, peer, memo, entries, replaceStatus } = setup();
  const externalTimestamp = '20261209131500';
  replaceStatus({ archivedAt: externalTimestamp });
  origin.inlineEdit.editingId = memo.id;
  origin.inlineEdit.target = memo;
  origin.inlineEdit.value = 'Uncommitted draft';

  await origin.toggleMemoStatus(memo, 'archived');

  assert.equal(entries()[0].archivedAt, externalTimestamp);
  assert.equal(origin.inlineEditingTarget, memo);
  assert.equal(origin.inlineEdit.value, 'Uncommitted draft');
  assert.equal(notices.includes('notices.memoArchived'), false);
  assert.equal(peer.refreshes, 0);
});

test('permanentlyDeleteMemos trashes attachments, notifies once, and refreshes origin and peer once without double render', async () => {
  const { origin, peer, plugin, entries, replaceStatus } = setup();
  replaceStatus({ deletedAt: '20261209131500' });
  const deletedMemo = entries()[0];
  const trashed = [];
  plugin.app.fileManager = { trashFile: async (f) => { trashed.push(f.path); } };
  let beforeRefreshCalls = 0;

  const ok = await plugin.coordinator.permanentlyDeleteMemos([deletedMemo], [{ path: 'Assets/pic.png' }], {
    origin,
    single: true,
    onBeforeRefresh: () => { beforeRefreshCalls++; },
  });

  assert.equal(ok, true);
  assert.deepEqual(trashed, ['Assets/pic.png']);
  assert.equal(beforeRefreshCalls, 1);
  assert.equal(notices.filter((k) => k === 'notices.memoPermanentlyDeleted').length, 1);
  assert.equal(origin.refreshes, 1);
  assert.equal(peer.refreshes, 1);
  assert.equal(entries().length, 0);
});
