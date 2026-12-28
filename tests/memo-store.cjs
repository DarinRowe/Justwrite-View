const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load, loadEntryStoreModules, loadStreamStateModules } = require('./helpers/loadEntryStore.cjs');

class TFile {}
class TFolder {}
const Vault = {
  recurseChildren(folder, visit) {
    for (const child of folder.children) {
      visit(child);
      if (child.children) this.recurseChildren(child, visit);
    }
  },
};
const obsidian = { TFile, TFolder, Vault, normalizePath: (s) => s };
const { entryStore: { EntryStore, isMemoStorePath } } = loadEntryStoreModules(obsidian);

function setup(count = 12, storeOptions = {}) {
  const files = Array.from({ length: count }, (_, i) =>
    Object.assign(new TFile(), {
      path: `Memos/2026-06-${String(i + 1).padStart(2, '0')}.md`,
      basename: `2026-06-${String(i + 1).padStart(2, '0')}`,
      stat: { mtime: 1, size: 30 },
    }),
  );
  let reads = 0;
  let active = 0;
  let peak = 0;
  const content = new Map(files.map((f) => [f.path, '## Memos\n- 10:00\n  original #tag']));
  const settings = {
    memoFolder: 'Memos',
    timestampFormat: 'HH:mm',
    memoReadMode: 'daily',
    memoReadHeading: 'Memos',
    boundFilePath: '',
  };
  const app = {
    vault: {
      getFolderByPath: (name) => (name === 'Memos' ? { children: files } : null),
      getMarkdownFiles: () => files,
      getAbstractFileByPath: (p) => files.find((f) => f.path === p) ?? null,
      cachedRead: async (f) => {
        reads++;
        active++;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active--;
        if (!content.has(f.path)) throw Error('read failed');
        return content.get(f.path);
      },
      process: async (f, fn) => {
        const next = fn(content.get(f.path));
        content.set(f.path, next);
        return next;
      },
    },
    metadataCache: { getFileCache: () => ({ blocks: {} }) },
  };
  const store = new EntryStore(app, () => settings, storeOptions);
  return {
    files,
    content,
    settings,
    store,
    app,
    stats: () => ({ reads, peak }),
    read: (heading = 'Memos', exclude = '') => {
      settings.memoReadHeading = heading;
      settings.boundFilePath = exclude;
      return store.readMemos();
    },
  };
}

test('warm refresh shares parsed entries and performs zero additional reads', async () => {
  const s = setup(1000);
  const first = await s.read();
  const second = await s.read();
  assert.equal(first.length, 1000);
  assert.equal(s.stats().reads, 1000);
  assert.ok(s.stats().peak <= 4);
  assert.equal(first[0], second[0]);
});

test('invalidation catches same-stat writes and reloads only the changed file', async () => {
  const s = setup();
  await s.read();
  s.content.set(s.files[0].path, '## Memos\n- 11:00\n  changed');
  s.store.invalidateFile(s.files[0].path);
  const next = await s.read();
  assert.equal(s.stats().reads, 13);
  assert.equal(next[0].content, 'changed');
});

test('rename/delete and heading changes do not leave stale results', async () => {
  const s = setup(2);
  await s.read();
  const f = s.files[0];
  const old = f.path;
  s.store.invalidateFile(old);
  f.path = 'Memos/2026-07-01.md';
  f.basename = '2026-07-01';
  s.content.set(f.path, s.content.get(old));
  let items = await s.read();
  assert.equal(items[0].sourcePath, f.path);
  assert.equal(items[0].dayKey, '2026-07-01');
  s.files.splice(1, 1);
  items = await s.read();
  assert.equal(items.length, 1);
  assert.equal((await s.read('Other')).length, 0);
  assert.equal((await s.read('Memos', f.path)).length, 0);
});

test('concurrent callers share in-flight reads', async () => {
  const s = setup(20);
  const [a, b] = await Promise.all([s.read(), s.read()]);
  assert.equal(a.length, b.length);
  assert.equal(s.stats().reads, 20);
});

test('cache capacity and clear release entries without dropping displayed memos', async () => {
  const s = setup(2, { memoCacheBytes: 1 });
  const a = await s.read();
  await s.read();
  assert.equal(a.length, 2);
  assert.equal(s.stats().reads, 4);
  s.store.clearMemoCache();
  assert.equal((await s.read()).length, 2);
});

test('a failed read can recover on the next refresh', async () => {
  const s = setup(1);
  s.content.clear();
  assert.equal((await s.read()).length, 0);
  s.content.set(s.files[0].path, '## Memos\n- 12:00\n  recovered');
  assert.equal((await s.read())[0].content, 'recovered');
});

test('relevance respects folder boundaries, modes and file extension', () => {
  assert.equal(isMemoStorePath('Journal/2026-01-01.md', 'Memos', 'daily'), false);
  assert.equal(isMemoStorePath('Memos-other/a.md', 'Memos', 'all'), false);
  assert.equal(isMemoStorePath('Memos/2026.md', 'Memos', 'daily'), false);
  assert.equal(isMemoStorePath('Memos/2026.md', 'Memos', 'yearly'), true);
  assert.equal(isMemoStorePath('Memos/a.png', 'Memos', 'all'), false);
});

test('a scan above capacity retains warm files instead of cycling every entry', async () => {
  const s = setup(3, { memoCacheFiles: 2 });
  await s.read();
  const before = s.stats().reads;
  await s.read();
  assert.equal(s.stats().reads - before, 1);
});

test('dedicated folder walks only its subtree, including nested notes', async () => {
  const s = setup(1);
  const file = s.files[0];
  const original = s.content.get(file.path);
  file.path = 'Memos/nested/' + file.basename + '.md';
  s.content.set(file.path, original);
  s.app.vault.getMarkdownFiles = () => assert.fail('whole vault enumerated');
  s.app.vault.getFolderByPath = (name) => (name === 'Memos' ? { children: [{ children: [file] }] } : null);
  assert.equal((await s.read())[0].sourcePath, file.path);

  s.settings.memoFolder = 'Missing';
  assert.equal((await s.read()).length, 0);

  s.app.vault.getMarkdownFiles = () => [file];
  s.settings.memoFolder = '/';
  assert.equal((await s.read()).length, 1);
});

test('ensureParagraphBlockId writes atomically and preserves CRLF line endings', async () => {
  const s = setup(1);
  const file = s.files[0];
  const crlfRaw = '---\r\nkey: x\r\n---\r\n\r\nFirst line\r\nSecond line\r\n\r\nNext para';
  s.content.set(file.path, crlfRaw);
  const normalized = crlfRaw.replace(/\r\n/g, '\n');
  const appendOffset = normalized.indexOf('Second line') + 'Second line'.length;

  const res = await s.store.ensureParagraphBlockId(file.path, appendOffset, () => 'blk123');
  assert.deepEqual({ ...res }, { status: 'ok', blockId: 'blk123' });
  const updated = s.content.get(file.path);
  assert.equal(updated, '---\r\nkey: x\r\n---\r\n\r\nFirst line\r\nSecond line ^blk123\r\n\r\nNext para');
  // Re-running on a line that already has a block ID reuses it without duplicating
  const res2 = await s.store.ensureParagraphBlockId(file.path, appendOffset + ' ^blk123'.length, () => 'blk999');
  assert.deepEqual({ ...res2 }, { status: 'ok', blockId: 'blk123' });
});

test('tag-search skips rejected bodies and heatmap reads only visible previews', () => {
  const { viewModel: { filterMemos, buildMemoHeatmap } } = loadStreamStateModules();
  const date = new Date();
  const today = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  let reads = 0;
  const make = (dayKey, tags) => ({ dayKey, tags, sourceBasename: 'note', get content() { reads++; return ' BODY '; } });
  const entries = [make('2000-01-01', []), ...Array.from({ length: 9 }, () => make(today, [])), make(today, ['#a/b'])];
  assert.equal(filterMemos(entries, 'body', '#a', null, 'created-desc', 'active').length, 1);
  assert.equal(reads, 1);
  reads = 0;
  const { heatmap, totalDays } = buildMemoHeatmap(entries);
  const cell = heatmap.flatMap((w) => w.cells).find((c) => c.isToday);
  assert.equal(totalDays, 2);
  assert.equal(cell.count, 10);
  assert.equal(cell.previews.length, 5);
  assert.equal(reads, 5);
});

test('attachment filters scan one immutable record once, including empty results', () => {
  const { viewModel: { filterMemos } } = loadStreamStateModules();
  let reads = 0;
  const make = (body) => ({ tags: [], get content() { reads++; return body; } });
  const photo = make('![[beach.PNG|summer]] ![audio](song.mp3?x=1)');
  const plain = make('just text');
  const apply = (records, kind) => filterMemos(records, '', null, null, 'created-desc', 'all', kind);
  assert.equal(apply([photo, plain], 'has-image')[0], photo);
  assert.equal(apply([photo, plain], 'has-audio')[0], photo);
  assert.equal(apply([photo, plain], 'has-video').length, 0);
  assert.equal(reads, 2);
  assert.equal(apply([make('![[clip.mov]]'), plain], 'has-video').length, 1);
  assert.equal(reads, 3);
});

test('wikilink suggestions retain ranking, Unicode paths and normalized paragraph offsets', async () => {
  const parser = load('src/memos/core/parser.ts', { obsidian: { TFile } });
  const { getWikilinkSuggestions, parseWikilinkContext } = load('src/editor/wikilink.ts', {
    obsidian: { TFile },
    '../memos/core/parser': parser,
  });
  const files = ['home/z.md', 'x/A.md', 'home/b.md', 'home/a.md'].map((path) =>
    Object.assign(new TFile(), { path, basename: path.split('/').pop().slice(0, -3), parent: { path: path.split('/')[0] } }),
  );
  const raw = '---\r\nkey: x\r\n---\r\n\r\n# Header\r\n\r\n原文\r\n second  \r\n\r\nother ^known';
  const app = {
    vault: { getMarkdownFiles: () => files, getAbstractFileByPath: () => files[0], cachedRead: async () => raw },
    metadataCache: { getFileCache: () => ({ headings: [{ heading: 'A' }, { heading: 'B' }], blocks: { abc: {} } }) },
  };
  const query = (text, limit) => getWikilinkSuggestions(app, parseWikilinkContext(text, text.length), files[0].path, null, limit);
  assert.deepEqual(Array.from(await query('[[', 2), (i) => i.path), ['home/z.md', 'home/a.md']);
  assert.deepEqual(Array.from(await query('[[#', 2), (i) => i.heading), ['A', 'B']);
  const [para] = await query('[[#^原', 1);
  assert.equal(para.paragraphText, '原文 second');
  assert.ok(raw.replaceAll('\r\n', '\n').slice(0, para.appendOffset).endsWith('second  '));
  assert.equal(parseWikilinkContext('[[old]] hello', 13), null);
});

test('clearing a cache stops queued reads and never repopulates it after view close', async () => {
  const s = setup(1000);
  const pending = s.read();
  assert.equal(s.stats().reads, 4);
  s.store.clearAllCaches();
  assert.equal((await pending).length, 0);
  assert.equal(s.stats().reads, 4);
  assert.equal(s.store.memoCache.bytes, 0);
  assert.equal((await s.read()).length, 1000);
  assert.equal(s.stats().reads, 1004);
});

test('obsolete views stop scheduling reads without cancelling another view', async () => {
  const s = setup(100);
  let stale = false;
  const first = s.store.readEntries('memos', () => stale);
  stale = true;
  const second = s.store.readEntries('memos');
  assert.equal((await first).length, 0);
  assert.equal((await second).length, 100);
  assert.equal(s.stats().reads, 100);
});

test('implicit root reads only daily and yearly notes, never unrelated or nested notes', async () => {
  const s = setup(0);
  s.settings.memoFolder = '';
  s.settings.memoReadMode = 'all';
  s.store.dailyNotesConfig = { folder: '', format: 'YYYY-MM-DD' };
  for (const path of ['2026-12-01.md', '2026.md', 'other.md', 'Private/2026-12-01.md']) {
    s.files.push(Object.assign(new TFile(), { path, basename: path.slice(0, -3), stat: { mtime: 1, size: 40 } }));
    s.content.set(path, '## Memos\n- 10:00\n  visible');
  }
  assert.equal((await s.read())[0].content, 'visible');
  assert.equal(s.stats().reads, 2);
  assert.equal(s.store.handleVaultChange(s.files[2], undefined, { hasOpenJournalView: false }), false);
});

test('mixed view shares concurrent reads of the same daily notes without retaining raw text', async () => {
  const s = setup(24);
  s.store.dailyNotesConfig = { folder: 'Memos', format: 'YYYY-MM-DD' };
  for (const file of s.files) s.content.set(file.path, 'Journal text\n## Memos\n- 10:00\n  memo');
  const entries = await s.store.readEntries('all');
  assert.equal(entries.length, 48);
  assert.equal(s.stats().reads, 24);
  assert.equal(s.stats().peak, 4);
  s.store.clearAllCaches();
  await s.store.readEntries('all');
  assert.equal(s.stats().reads, 48);
});
