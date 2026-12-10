const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync('src/memos/core/viewModel.ts', 'utf8');
const exportsObject = {};
vm.runInNewContext(ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: exportsObject });

const memo = (content, index, fields = {}) => ({
  id: String(index),
  content,
  sourceBasename: '',
  tags: [],
  createdAt: index,
  updatedAt: index,
  ...fields,
});

test('keyword search matches literal lowercase comparisons across memo, basename, and tags', () => {
  const bodies = [
    '会议记录 Meeting [topic]+?', 'plain', 'KELVIN Kelvin', 'İnbox',
    'Σ greek ὈΔΥΣΣΕΎΣ', 'ışık ſun', 'A.B^$(){}|*+?[]\\', 'quotes "double" and spaces',
    'mixed \u0000 null', 'X\u2028line separator', 'one two \t three', 'zero 😀 end',
    '길'.repeat(100), 'WORD'.repeat(80), 'mixed ' + 'X'.repeat(140),
  ];
  const entries = bodies.map((body, index) => memo(body, index));
  entries.push(memo('empty', 300, { sourceBasename: 'İDEA' }));
  entries.push(memo('empty', 301, { tags: ['#Key', '#Topic'] }));
  const queries = [
    'meeting', '会议记录', '[topic]+?', '^$()', ' ', 'ordinary miss', 'Kelvin', 'k',
    'idea', 'İ', 'i', 'inbox', 'i\u0307nbox', 'sun', 's', 'ς', 'Σ',
    'x\u2028', '\u0000 null', 'one two \t', '😀', '길', 'word'.repeat(33), 'x'.repeat(140),
  ];
  for (const query of queries) {
    const lowercase = query.trim().toLowerCase();
    const expected = entries.filter(entry => [entry.content, entry.sourceBasename, ...entry.tags]
      .some(value => value.toLowerCase().includes(lowercase))).reverse().map(entry => entry.id);
    const actual = Array.from(exportsObject.filterMemos(entries, query, null, null, 'created-desc', 'all'), entry => entry.id);
    assert.deepEqual(actual, expected, query);
  }
});

test('link and todo fast paths preserve multiline and punctuation behavior', () => {
  const texts = [
    '---', '- [ ] works', '+\t[X] checked', '*\n[x] split task', '\r+ [x] task',
    ' [ ] without marker', '- [x pending', ' - [ ] indented', 'a [x] checkbox',
    '[label](other)', '![[image]]', 'HTTPS://a.b', 'http:// ', 'x[y](', '[[a]]',
    '[cross\nline](file)', '[[cross\rline]]', '[other](cross\u2028line)',
    '[first]((broken [second](fine)', ' [[ [nested]] ]', 'a](' + '['.repeat(1400),
  ];
  const entries = texts.map((body, index) => memo(body, index));
  const cases = {
    'has-link': /\[.*?\]\(.*?\)|\[\[.*?\]\]|https?:\/\/\S+/i,
    todo: /^[-*+]\s+\[[ xX]\]/m,
  };
  for (const [filter, check] of Object.entries(cases)) {
    assert.deepEqual(
      Array.from(exportsObject.filterMemos(entries, '', null, null, 'created-asc', 'all', filter), entry => entry.id),
      entries.filter(entry => check.test(entry.content)).map(entry => entry.id),
    );
  }
});
