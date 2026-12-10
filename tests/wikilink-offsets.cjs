const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const tsSource = fs.readFileSync('src/memos/wikilink.ts', 'utf8');
const {outputText} = ts.transpileModule(tsSource, {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}});
const context = {exports: {}, require: () => ({})};
vm.runInNewContext(outputText, context);
const {getWikilinkSuggestions} = context.exports;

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
