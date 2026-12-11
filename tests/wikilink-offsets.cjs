const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs, loadEntryStoreModules } = require('./helpers/loadEntryStore.cjs');

class TFile {
  constructor(path) { this.path = path; this.basename = path.split('/').pop().replace(/\.md$/, ''); }
}
class TFolder {}
const obsidian = { TFile, TFolder, Vault: { recurseChildren() {} }, normalizePath: (s) => s };
const { parser, entryStore } = loadEntryStoreModules(obsidian);
const { getWikilinkSuggestions } = loadTs('src/editor/wikilink.ts', {
  obsidian,
  '../memos/core/parser': parser,
});

test('link paragraph suggestions stream CRLF with exact normalized offsets and Unicode whitespace', async () => {
  const file = {path: 'Area/Foo.md', basename: 'Foo'};
  const app = {
    vault: {cachedRead: async () => draft},
    metadataCache: {getFirstLinkpathDest: () => file, getFileCache: () => ({})},
  };
  const draft = '---\r\nkey: yes\r\n---\r\n \r\n# Heading\r\n\r\nA\uFEFFΣ first\nnext line  \r\n\r\nEnd \u212A raw';
  const query = filterPart => getWikilinkSuggestions(app, {separator:'#', filePart:'Foo', filterPart:'^'+filterPart}, 'Memos/Today.md');
  const [ascii] = await query('first');
  const [phrase] = await query('first next');
  const [sigma] = await query('σ');
  const [kelvin] = await query('k');
  assert.equal(ascii.paragraphText, 'A Σ first next line');
  assert.equal(phrase.paragraphText, ascii.paragraphText);
  assert.equal(sigma.paragraphText, ascii.paragraphText);
  assert.equal(kelvin.paragraphText, 'End K raw');
  const normalized = draft.replace(/\r\n/g, '\n');
  assert.equal(ascii.appendOffset, normalized.indexOf('next line  ') + 'next line  '.length);
  assert.equal(kelvin.appendOffset, normalized.length);
});

test('WikilinkCompletion and EntryStore share canonical underscore block-ID rules', async () => {
  const file = new TFile('Area/Blocks.md');
  let raw = 'Paragraph with id ^my_block\r\n\r\nPlain paragraph';
  const app = {
    vault: {
      cachedRead: async () => raw,
      getAbstractFileByPath: (p) => (p === file.path ? file : null),
      process: async (_f, fn) => { raw = fn(raw); return raw; },
    },
    metadataCache: { getFirstLinkpathDest: () => file, getFileCache: () => ({}) },
  };

  // WikilinkCompletion skips paragraphs that already end with ^my_block
  const items = await getWikilinkSuggestions(app, { separator: '#', filePart: 'Blocks', filterPart: '^' }, 'Memos/Today.md');
  assert.deepEqual(Array.from(items, (i) => i.paragraphText), ['Plain paragraph']);

  // EntryStore recognizes ^my_block at the exact same offset and reuses it without appending a duplicate
  const store = new entryStore.EntryStore(app, () => ({ memoReadMode: 'daily' }));
  const firstLineEnd = 'Paragraph with id ^my_block'.length;
  const reused = await store.ensureParagraphBlockId(file.path, firstLineEnd, () => 'should_not_generate');
  assert.deepEqual({ ...reused }, { status: 'ok', blockId: 'my_block' });
  assert.equal(raw, 'Paragraph with id ^my_block\r\n\r\nPlain paragraph');
});
