const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs, loadEntryStoreModules } = require('./helpers/loadEntryStore.cjs');

class TFile {
  constructor(path, ext) {
    this.path = path;
    this.name = path.split('/').pop();
    this.extension = ext ?? (this.name.includes('.') ? this.name.split('.').pop() : '');
  }
}
class TFolder {}

function loadSettingsStore() {
  const obsidian = { normalizePath: (s) => s.replace(/\/+/g, '/') };
  const pathUtils = loadTs('src/utils/path.ts', { obsidian });
  const wechatTypes = loadTs('src/wechat/types.ts', {});
  return loadTs('src/settings/settingsStore.ts', {
    obsidian,
    '../utils/path': pathUtils,
    '../wechat/types': wechatTypes,
  });
}

function setupLegacy({ current, exists = false, legacy, configDir = '.obsidian' } = {}) {
  const { loadCompatibleSettings } = loadSettingsStore();
  const oldPath = `${configDir}/plugins/memos-view/data.json`;
  const newPath = `${configDir}/plugins/justwrite-view/data.json`;
  const files = new Map();
  if (legacy !== undefined) files.set(oldPath, legacy);
  if (exists) files.set(newPath, JSON.stringify(current ?? null));
  let saves = 0;
  const app = {
    vault: {
      configDir,
      adapter: {
        exists: async (p) => files.has(p),
        read: async (p) => files.get(p),
        write: async (p, value) => { files.set(p, value); },
      },
    },
  };
  const plugin = {
    loadData: async () => current,
    saveData: async (value) => {
      saves++;
      current = JSON.parse(JSON.stringify(value));
      files.set(newPath, JSON.stringify(value));
    },
  };
  return { app, plugin, files, oldPath, newPath, saves: () => saves, read: () => loadCompatibleSettings(app, plugin) };
}

test('SettingsStore enforces memoFolder, timezone, timestampFormat, and wechat folders identically on load', () => {
  const settingsStore = loadSettingsStore();

  const defaults = settingsStore.normalizeLoadedSettings({});
  assert.equal(defaults.mobileShowButton, true);
  assert.equal(defaults.mobileOpenOnStartup, false);
  const invalid = settingsStore.normalizeLoadedSettings({ mobileOpenOnStartup: 'false', mobileShowButton: 0 });
  assert.equal(invalid.mobileOpenOnStartup, false);
  assert.equal(invalid.mobileShowButton, true);
  const mobile = settingsStore.normalizeLoadedSettings({ mobileShowButton: false, mobileOpenOnStartup: true });
  assert.equal(mobile.mobileShowButton, false);
  assert.equal(mobile.mobileOpenOnStartup, true);

  // Invalid traversal folders & bad timezone rejected on load just like in Settings tab
  const loaded = settingsStore.normalizeLoadedSettings({
    boundFilePaths: ['Notes\\Inbox.md'],
    maxMemos: 999,
    memoFolder: '../secret',
    captureTimezone: 'Mars/Olympus',
    timestampFormat: '   ',
    defaultSourceMode: 'bogus',
    imageEmbedStyle: 'invalid',
    wechat: {
      attachmentFolder: '../escape',
      articleFolder: '.hidden/dir',
      clipConfirmKeyword: '  clip  ',
    },
  });
  assert.equal(loaded.boundFilePath, 'Notes/Inbox.md');
  assert.equal('maxMemos' in loaded, false);
  assert.equal(loaded.memoFolder, '');
  assert.equal(loaded.captureTimezone, '');
  assert.equal(loaded.timestampFormat, 'HH:mm');
  assert.equal(loaded.defaultSourceMode, 'memos');
  assert.equal(loaded.imageEmbedStyle, 'wikilink');
  assert.equal(loaded.wechat.attachmentFolder, settingsStore.DEFAULT_SETTINGS.wechat.attachmentFolder);
  assert.equal(loaded.wechat.articleFolder, settingsStore.DEFAULT_SETTINGS.wechat.articleFolder);
  assert.equal(loaded.wechat.clipConfirmKeyword, 'clip');

  // Valid values survive and normalize
  const valid = settingsStore.normalizeLoadedSettings({
    memoFolder: '/Memos/Daily/',
    captureTimezone: 'Asia/Shanghai',
    timestampFormat: ' HH:mm:ss ',
    defaultSourceMode: 'journal',
    imageEmbedStyle: 'markdown',
    wechat: {
      attachmentFolder: '/Media/WeChat/',
      articleFolder: 'Clippings/WeChat/',
    },
  });
  assert.equal(valid.memoFolder, 'Memos/Daily');
  assert.equal(valid.captureTimezone, 'Asia/Shanghai');
  assert.equal(valid.timestampFormat, 'HH:mm:ss');
  assert.equal(valid.defaultSourceMode, 'journal');
  assert.equal(valid.imageEmbedStyle, 'markdown');
  assert.equal(valid.wechat.attachmentFolder, 'Media/WeChat');
  assert.equal(valid.wechat.articleFolder, 'Clippings/WeChat');
});

test('SettingsStore stateful updates validate edits, skip no-ops, and emit exact change-impact flags', async () => {
  const { SettingsStore } = loadSettingsStore();
  let saved = 0;
  const observedEffects = [];
  const store = new SettingsStore({
    getApp: () => ({ vault: { configDir: '.obsidian', adapter: { exists: async () => false } } }),
    loadData: async () => null,
    saveData: async () => { saved++; },
    onEffects: (effects) => { observedEffects.push({ ...effects }); },
  });

  // Invalid memoFolder, captureTimezone, and WeChat folder traversal are rejected without saving
  const badFolder = await store.update('memoFolder', '../outside');
  assert.equal(badFolder.invalid, true);
  assert.equal(badFolder.changed, false);
  const badTz = await store.update('captureTimezone', 'Mars/Phobos');
  assert.equal(badTz.invalid, true);
  const badWechatFolder = await store.updateWechat('attachmentFolder', '.secret/files');
  assert.equal(badWechatFolder.invalid, true);
  assert.equal((await store.update('displayName', {})).invalid, true);
  assert.equal((await store.update('mobileShowButton', 'false')).invalid, true);
  assert.equal((await store.updateWechat('attachmentFolder', [])).invalid, true);
  assert.equal((await store.updateWechat('useMessageTime', 'false')).invalid, true);
  assert.equal(saved, 0);

  // boundFilePath normalizes, persists, and triggers refreshViews
  const bound = await store.update('boundFilePath', 'Notes\\Inbox.md');
  assert.equal(store.current.boundFilePath, 'Notes/Inbox.md');
  assert.equal(bound.changed, true);
  assert.equal(bound.refreshViews, true);
  assert.equal(bound.updateHeaders, false);
  assert.equal(saved, 1);

  // Unchanged value is a no-op
  const noop = await store.update('boundFilePath', 'Notes/Inbox.md');
  assert.equal(noop.changed, false);
  assert.equal(saved, 1);

  // displayName triggers both header update and view refresh
  const display = await store.update('displayName', '  Darin  ');
  assert.equal(store.current.displayName, 'Darin');
  assert.equal(display.updateHeaders, true);
  assert.equal(display.refreshViews, true);

  // memoStoreMode triggers tab redraw + view refresh
  const mode = await store.update('memoStoreMode', 'yearly');
  assert.equal(mode.redrawTab, true);
  assert.equal(mode.refreshViews, true);

  // mobileShowButton triggers mobileEntry refresh without rebuilding views
  const mobile = await store.update('mobileShowButton', false);
  assert.equal(mobile.refreshMobileEntry, true);
  assert.equal(mobile.refreshViews, false);

  // Valid WeChat folder normalizes cleanly
  const wechat = await store.updateWechat('articleFolder', '/Saved/Articles/');
  assert.equal(wechat.changed, true);
  assert.equal(store.current.wechat.articleFolder, 'Saved/Articles');
  assert.equal(observedEffects.length, 5);
});

test('SettingsStore legacy migration copies once, protects corrupt/existing files, and preserves WeChat state', async () => {
  // Copies complete legacy settings once without modifying the old file
  const old = { memoFolder: 'Memos', captureTimezone: 'Asia/Singapore', wechat: { botToken: 'test-token', enabled: false }, futureSetting: { nested: ['keep'] } };
  const raw = JSON.stringify(old);
  const copyCase = setupLegacy({ legacy: raw });
  assert.equal(JSON.stringify(await copyCase.read()), raw);
  assert.equal(copyCase.files.get(copyCase.oldPath), raw);
  assert.equal(JSON.stringify(await copyCase.read()), raw);
  assert.equal(copyCase.saves(), 1);

  // Existing new settings, including empty object, always win
  for (const current of [{}, { memoFolder: 'New' }]) {
    const s = setupLegacy({ current, exists: true, legacy: '{"memoFolder":"Old"}' });
    assert.equal(await s.read(), current);
    assert.equal(s.saves(), 0);
  }

  // Corrupt or null new settings file cannot be replaced by legacy data
  const corrupt = setupLegacy({ exists: true, legacy: '{"memoFolder":"Old"}' });
  await assert.rejects(corrupt.read(), /preserved/);
  assert.equal(corrupt.saves(), 0);

  // Invalid legacy JSON/object fails without saving or deleting either file
  for (const legacy of ['{broken', '[]', 'null', '"text"']) {
    const s = setupLegacy({ legacy });
    await assert.rejects(s.read());
    assert.equal(s.saves(), 0);
    assert.equal(s.files.get(s.oldPath), legacy);
    assert.equal(s.files.has(s.newPath), false);
  }

  // Fresh install needs no legacy folder or settings write
  const fresh = setupLegacy();
  assert.equal(JSON.stringify(await fresh.read()), '{}');
  assert.equal(fresh.saves(), 0);

  // Respects custom Obsidian config directory
  const custom = setupLegacy({ configDir: 'custom-config', legacy: '{"memoFolder":"Notes/Memos"}' });
  assert.equal((await custom.read()).memoFolder, 'Notes/Memos');
  assert.equal(custom.files.has(custom.newPath), true);

  // Settings written concurrently before import take priority
  const concurrent = setupLegacy({ legacy: '{"memoFolder":"Old"}' });
  concurrent.app.vault.adapter.read = async (p) => {
    if (p === concurrent.oldPath) {
      concurrent.files.set(concurrent.newPath, '{"memoFolder":"Concurrent"}');
      return concurrent.files.get(p);
    }
    return concurrent.files.get(p);
  };
  assert.equal((await concurrent.read()).memoFolder, 'Concurrent');
  assert.equal(concurrent.saves(), 0);

  // Failed new-settings save preserves old settings
  const failed = setupLegacy({ legacy: '{"memoFolder":"Memos"}' });
  failed.plugin.saveData = async () => { throw Error('disk full'); };
  await assert.rejects(failed.read(), /disk full/);
  assert.equal(failed.files.get(failed.oldPath), '{"memoFolder":"Memos"}');

  // Preserves WeChat receive state before importing credentials and keeps existing new state
  for (const existing of [false, true]) {
    const s = setupLegacy({ legacy: '{"memoFolder":"Memos"}' });
    const oldState = s.oldPath.replace('data.json', 'wechat-state.json');
    const curState = s.newPath.replace('data.json', 'wechat-state.json');
    s.files.set(oldState, '{"cursor":"old","seenMessageIds":["message-1"]}');
    if (existing) s.files.set(curState, '{"cursor":"new"}');
    await s.read();
    assert.equal(s.files.get(curState), existing ? '{"cursor":"new"}' : s.files.get(oldState));
    assert.ok(s.files.has(oldState));
  }
});

test('EntryStore.collectDeletableAttachments scans once and embed classifies ico/avif uniformly', () => {
  const obsidian = { TFile, TFolder, Vault: { recurseChildren() {} }, normalizePath: (s) => s };
  const { embed, entryStore } = loadEntryStoreModules(obsidian);

  assert.equal(embed.classifyAttachmentExtension('ICO'), 'image');
  assert.equal(embed.classifyAttachmentExtension('avif'), 'image');
  assert.equal(embed.classifyAttachmentExtension('opus'), 'audio');
  assert.equal(embed.classifyAttachmentExtension('m4v'), 'video');
  assert.equal(embed.classifyAttachmentExtension('pdf'), 'file');

  const files = new Map([
    ['img/a.avif', new TFile('img/a.avif')],
    ['img/shared.ico', new TFile('img/shared.ico')],
  ]);
  let lookups = 0;
  const app = {
    vault: {
      getAbstractFileByPath: (p) => { lookups++; return files.get(p) ?? null; },
    },
    metadataCache: {
      getFirstLinkpathDest: (target) => { lookups++; return files.get(target) ?? null; },
    },
  };

  const store = new entryStore.EntryStore(app, () => ({}));
  const target = [{ sourcePath: '2026-12-10.md', content: '![[img/a.avif]] ![[img/shared.ico]]' }];
  const remaining = [{ sourcePath: '2026-12-09.md', content: '![[img/shared.ico]]' }];
  const found = store.collectDeletableAttachments(target, remaining);

  assert.deepEqual(
    Array.from(found, (item) => ({ path: item.file.path, ref: item.referencedElsewhere })),
    [
      { path: 'img/a.avif', ref: false },
      { path: 'img/shared.ico', ref: true },
    ],
  );
  assert.equal(lookups, 3);
});
