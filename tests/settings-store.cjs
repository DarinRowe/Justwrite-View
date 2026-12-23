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

test('SettingsStore enforces memoFolder, timezone, timestampFormat, and legacy migration identically on load', () => {
  const obsidian = { normalizePath: (s) => s.replace(/\/+/g, '/') };
  const pathUtils = loadTs('src/utils/path.ts', { obsidian });
  const wechatTypes = loadTs('src/wechat/types.ts', {});
  const settingsStore = loadTs('src/settings/settingsStore.ts', {
    '../utils/path': pathUtils,
    '../wechat/types': wechatTypes,
    './legacyMigration': { loadCompatibleSettings: async () => ({}) },
  });

  const defaults = settingsStore.normalizeLoadedSettings({});
  assert.equal(defaults.mobileShowButton, true);
  assert.equal(defaults.mobileOpenOnStartup, false);
  const invalid = settingsStore.normalizeLoadedSettings({ mobileOpenOnStartup: 'false', mobileShowButton: 0 });
  assert.equal(invalid.mobileOpenOnStartup, false);
  assert.equal(invalid.mobileShowButton, true);
  const mobile = settingsStore.normalizeLoadedSettings({ mobileShowButton: false, mobileOpenOnStartup: true });
  assert.equal(mobile.mobileShowButton, false);
  assert.equal(mobile.mobileOpenOnStartup, true);

  // Invalid traversal folder & bad timezone rejected on load just like in Settings tab
  const loaded = settingsStore.normalizeLoadedSettings({
    boundFilePaths: ['Notes\\Inbox.md'],
    maxMemos: 999,
    memoFolder: '../secret',
    captureTimezone: 'Mars/Olympus',
    timestampFormat: '   ',
    defaultSourceMode: 'bogus',
    imageEmbedStyle: 'invalid',
  });
  assert.equal(loaded.boundFilePath, 'Notes/Inbox.md');
  assert.equal('maxMemos' in loaded, false);
  assert.equal(loaded.memoFolder, '');
  assert.equal(loaded.captureTimezone, '');
  assert.equal(loaded.timestampFormat, 'HH:mm');
  assert.equal(loaded.defaultSourceMode, 'memos');
  assert.equal(loaded.imageEmbedStyle, 'wikilink');

  // Valid values survive and normalize
  const valid = settingsStore.normalizeLoadedSettings({
    memoFolder: '/Memos/Daily/',
    captureTimezone: 'Asia/Shanghai',
    timestampFormat: ' HH:mm:ss ',
    defaultSourceMode: 'journal',
    imageEmbedStyle: 'markdown',
  });
  assert.equal(valid.memoFolder, 'Memos/Daily');
  assert.equal(valid.captureTimezone, 'Asia/Shanghai');
  assert.equal(valid.timestampFormat, 'HH:mm:ss');
  assert.equal(valid.defaultSourceMode, 'journal');
  assert.equal(valid.imageEmbedStyle, 'markdown');
});

test('EntryStore.collectDeletableAttachments scans once and viewModel classifies ico/avif uniformly', () => {
  const obsidian = { TFile, TFolder, Vault: { recurseChildren() {} }, normalizePath: (s) => s };
  const { viewModel, entryStore } = loadEntryStoreModules(obsidian);

  assert.equal(viewModel.classifyAttachmentExtension('ICO'), 'image');
  assert.equal(viewModel.classifyAttachmentExtension('avif'), 'image');
  assert.equal(viewModel.classifyAttachmentExtension('opus'), 'audio');
  assert.equal(viewModel.classifyAttachmentExtension('m4v'), 'video');
  assert.equal(viewModel.classifyAttachmentExtension('pdf'), 'file');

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
