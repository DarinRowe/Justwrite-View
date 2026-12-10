const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function loadParser() {
  let timeCompiles = 0;
  const context = {
    exports: {}, require: () => ({}),
    RegExp: class extends RegExp {
      constructor(...args) { super(...args); timeCompiles++; }
    },
  };
  const source = fs.readFileSync('src/memos/core/parser.ts', 'utf8');
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return { parser: context.exports, timeCompiles: () => timeCompiles };
}

test('custom timestamp compilation is bounded to the current format, including format changes', () => {
  const {parser, timeCompiles} = loadParser();
  for (let i = 0; i < 200; i++) {
    assert.equal(parser.parseMemoBlock('- 3时07分\n  memo', 'HH时mm分').timestampLabel, '03时07分');
  }
  assert.equal(timeCompiles(), 1);
  assert.equal(parser.parseMemoBlock('- --:-- historical', 'HH.mm').timestampLabel, '--:--');
  assert.equal(parser.parseMemoBlock('- 4.15 saved', 'HH.mm').timestampLabel, '04.15');
  assert.equal(parser.parseMemoBlock('- 3时07分 saved', 'HH时mm分').timestampLabel, '03时07分');
  assert.equal(timeCompiles(), 3);
});

test('encoding retains hard breaks, literal status examples and Unicode line separators', () => {
  const { parser } = loadParser();
  const pinned = '20261209070000';
  const archived = '20261209080000';
  const body = '段落  \r\n\r\n- 子项\r\n  续行\u2028next\r\n~~~\r\n[deleted::'+pinned+']\r\n~~~\r\ninline `[archived::'+archived+']` end  ';
  const raw = parser.serializeMemoBlock(body, '07:10', { pinnedAt: pinned, archivedAt: archived });
  const canonical = body.replaceAll('\r\n','\n');
  assert.equal(raw, '- 07:10\n' + (canonical + '\n[pinned::' + pinned + ']\n[archived::' + archived + ']').split('\n').map(x => '  '+x).join('\n'));
  const result = parser.parseMemoBlock(raw);
  assert.equal(result.content, canonical);
  assert.equal(result.pinnedAt,pinned);
  assert.equal(result.archivedAt,archived);
  assert.equal(result.deletedAt,null);
});
