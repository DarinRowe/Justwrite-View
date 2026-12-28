const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load, loadEntryStoreModules, loadEntryCoordinator } = require('./helpers/loadEntryStore.cjs');

class TFile { constructor(path) { this.path = path; this.extension = 'md'; } }
class TFolder { constructor(path) { this.path = path; } }
class View { async refresh() {} includesJournalSource() { return false; } includesMemoSource() { return true; } }

const obsidian = { Plugin: class {}, TFile, TFolder, Vault: { recurseChildren() {} }, normalizePath: (s) => s };
const { entryStore } = loadEntryStoreModules(obsidian);
const entryCoordinator = loadEntryCoordinator({ obsidian, MemosView: View });
const Plugin = load('src/main.ts', {
  obsidian,
  './settings': { DEFAULT_SETTINGS: {} },
  './wechat/wechatPlugin': { WechatIntegration: class { stop() {} } },
  './memos/core/entryStore': entryStore,
  './memos/entryCoordinator': entryCoordinator,
  './memos/ui/memosView': { MemosView: View },
  './types': { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' },
}).default;

const wait = () => new Promise((r) => setTimeout(r, 160));

function setup() {
  const p = new Plugin();
  p.settings = { memoFolder: 'Memos', memoReadMode: 'daily', boundFilePath: '' };
  p.app = { workspace: { getLeavesOfType: type => type === 'main' ? [{view:new View()}] : [] } };
  let calls = 0;
  p.coordinator.refreshAllViews = async () => { calls++; };
  return { p, calls: () => calls };
}

test('unrelated diary/attachment edits cause no Memos refresh', async () => {
  const s = setup();
  s.p.coordinator.handleVaultChange(new TFile('Journal/a.md'));
  s.p.coordinator.handleVaultChange(new TFile('Memos/a.png'));
  await wait();
  assert.equal(s.calls(), 0);
});

test('a burst coalesces and an external write immediately after a local write still refreshes', async () => {
  const s = setup();
  let invalidations = 0;
  s.p.entryStore.invalidateFile = () => { invalidations++; };
  for (let i = 0; i < 20; i++) s.p.coordinator.handleVaultChange(new TFile('Memos/a.md'));
  await wait();
  assert.equal(s.calls(), 1);
  s.p.entryStore.invalidateFile('Memos/a.md');
  s.p.coordinator.handleVaultChange(new TFile('Memos/a.md'));
  assert.equal(invalidations, 22);
  await wait();
  assert.equal(s.calls(), 2);
});

test('rename out of the memo folder and parent-folder rename trigger refresh', async () => {
  const s = setup();
  s.p.coordinator.handleVaultChange(new TFile('Archive/a.md'), 'Memos/a.md');
  await wait();
  assert.equal(s.calls(), 1);
  s.p.coordinator.handleVaultChange(new TFolder('Moved'), 'Memos');
  await wait();
  assert.equal(s.calls(), 2);
});

test('overlapping view refreshes serialize with one trailing refresh', async () => {
  const p = new Plugin();
  let release;
  let calls = 0;
  let active = 0;
  let peak = 0;
  const v = new View();
  v.refresh = async () => {
    calls++;
    active++;
    peak = Math.max(peak, active);
    if (calls === 1) await new Promise((r) => { release = r; });
    active--;
  };
  p.app = { workspace: { getLeavesOfType: (type) => (type === 'main' ? [{ view: v }] : []) } };
  const first = p.refreshAllMemosViews();
  const second = p.refreshAllMemosViews();
  const third = p.refreshAllMemosViews();
  release();
  await Promise.all([first, second, third]);
  assert.equal(calls, 2);
  assert.equal(peak, 1);
});

test('explicit root folder still refreshes root Markdown changes', async () => {
  const s = setup();
  s.p.settings.memoFolder = '/';
  s.p.coordinator.handleVaultChange(new TFile('2026-12-09.md'));
  await wait();
  assert.equal(s.calls(), 1);
});
