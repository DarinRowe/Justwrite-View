const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs } = require('./helpers/loadEntryStore.cjs');

const {
  applyTextEdit,
  clearWrapFormatting,
  isSelectionFormatted,
  toggleCodeText,
  toggleLinePrefixText,
  toggleOrderedListText,
  toggleWrapText,
} = loadTs('src/editor/markdownFormat.ts');

test('toggleWrapText wraps, unwraps outer markers, unwraps inner markers, and handles empty selection', () => {
  // Wrap plain selection
  const wrapped = applyTextEdit('hello world', toggleWrapText('hello world', 6, 11, '**', '**'));
  assert.equal(wrapped.value, 'hello **world**');
  assert.equal(wrapped.start, 8);
  assert.equal(wrapped.end, 13);

  // Unwrap when markers surround selection
  const unwrappedOuter = applyTextEdit(wrapped.value, toggleWrapText(wrapped.value, wrapped.start, wrapped.end, '**', '**'));
  assert.equal(unwrappedOuter.value, 'hello world');
  assert.equal(unwrappedOuter.start, 6);
  assert.equal(unwrappedOuter.end, 11);

  // Unwrap when markers are inside selection
  const unwrappedInner = applyTextEdit('hello **world**', toggleWrapText('hello **world**', 6, 15, '**', '**'));
  assert.equal(unwrappedInner.value, 'hello world');
  assert.equal(unwrappedInner.start, 6);
  assert.equal(unwrappedInner.end, 11);

  // Empty selection inserts placeholder
  const empty = applyTextEdit('a ', toggleWrapText('a ', 2, 2, '`', '`'));
  assert.equal(empty.value, 'a `text`');
  assert.equal(empty.start, 3);
  assert.equal(empty.end, 7);
});

test('isSelectionFormatted distinguishes * from ** and $ from $$', () => {
  assert.equal(isSelectionFormatted('**bold**', 2, 6, '**', '**'), true);
  assert.equal(isSelectionFormatted('**bold**', 2, 6, '*', '*'), false);
  assert.equal(isSelectionFormatted('**bold**', 0, 8, '*', '*'), false);
  assert.equal(isSelectionFormatted('*italic*', 1, 7, '*', '*'), true);
  assert.equal(isSelectionFormatted('$$math$$', 2, 6, '$', '$'), false);
  assert.equal(isSelectionFormatted('$x$', 1, 2, '$', '$'), true);
  assert.equal(isSelectionFormatted('plain', 2, 2, '**', '**'), false);
});

test('clearWrapFormatting strips outer inline markers and returns null on plain text', () => {
  assert.equal(clearWrapFormatting('plain', 0, 5), null);
  assert.equal(clearWrapFormatting('plain', 2, 2), null);
  const res = applyTextEdit('say **bold** now', clearWrapFormatting('say **bold** now', 4, 12));
  assert.equal(res.value, 'say bold now');
  assert.equal(res.start, 4);
  assert.equal(res.end, 8);
});

test('toggleLinePrefixText and toggleOrderedListText toggle multi-line blocks cleanly', () => {
  const raw = 'first\nsecond\nthird';
  const taskAdded = applyTextEdit(raw, toggleLinePrefixText(raw, 2, 10, '- [ ] '));
  assert.equal(taskAdded.value, '- [ ] first\n- [ ] second\nthird');

  const taskRemoved = applyTextEdit(taskAdded.value, toggleLinePrefixText(taskAdded.value, 0, 20, '- [ ] '));
  assert.equal(taskRemoved.value, raw);

  const ordered = applyTextEdit(raw, toggleOrderedListText(raw, 0, raw.length));
  assert.equal(ordered.value, '1. first\n2. second\n3. third');

  const unordered = applyTextEdit(ordered.value, toggleOrderedListText(ordered.value, 0, ordered.value.length));
  assert.equal(unordered.value, raw);
});

test('task buttons switch status without stacking markers and leave an empty task ready for typing', () => {
  const empty = applyTextEdit('', toggleLinePrefixText('', 0, 0, '- [x] '));
  assert.equal(empty.value, '- [x] ');
  assert.equal(empty.start, 6);
  assert.equal(empty.end, 6);
  const raw = '- [ ] write\n  - [X] test\n- publish';
  const done = applyTextEdit(raw, toggleLinePrefixText(raw, 0, raw.length, '- [x] '));
  assert.equal(done.value, '- [x] write\n  - [x] test\n- [x] publish');
  const todo = applyTextEdit(done.value, toggleLinePrefixText(done.value, 0, done.value.length, '- [ ] '));
  assert.equal(todo.value, '- [ ] write\n  - [ ] test\n- [ ] publish');
});

test('toggleCodeText handles empty line fences, mid-line inline pairs, and single/multi-line selections', () => {
  // Empty line -> inserts fenced block with caret inside, second tap removes it
  const block = applyTextEdit('', toggleCodeText('', 0, 0));
  assert.equal(block.value, '```\n\n```');
  assert.equal(block.start, 4);
  assert.equal(block.end, 4);
  const removedBlock = applyTextEdit(block.value, toggleCodeText(block.value, block.start, block.end));
  assert.equal(removedBlock.value, '');
  assert.equal(removedBlock.start, 0);

  // Mid-line cursor -> inserts inline backticks with caret inside, second tap removes them
  const inlineEmpty = applyTextEdit('run ', toggleCodeText('run ', 4, 4));
  assert.equal(inlineEmpty.value, 'run ``');
  assert.equal(inlineEmpty.start, 5);
  assert.equal(inlineEmpty.end, 5);
  const removedInline = applyTextEdit(inlineEmpty.value, toggleCodeText(inlineEmpty.value, 5, 5));
  assert.equal(removedInline.value, 'run ');
  assert.equal(removedInline.start, 4);

  // Single-line selection -> wraps and unwraps inline code
  const single = applyTextEdit('run npm test', toggleCodeText('run npm test', 4, 12));
  assert.equal(single.value, 'run `npm test`');
  const singleUnwrapped = applyTextEdit(single.value, toggleCodeText(single.value, single.start, single.end));
  assert.equal(singleUnwrapped.value, 'run npm test');

  // Multi-line selection -> wraps and unwraps fenced block (and expands fence for inner backticks)
  const multi = applyTextEdit('const a = 1;\nconst b = 2;', toggleCodeText('const a = 1;\nconst b = 2;', 0, 25));
  assert.equal(multi.value, '```\nconst a = 1;\nconst b = 2;\n```');
  const multiUnwrapped = applyTextEdit(multi.value, toggleCodeText(multi.value, multi.start, multi.end));
  assert.equal(multiUnwrapped.value, 'const a = 1;\nconst b = 2;');

  const nested = applyTextEdit('```\ncode\n```', toggleCodeText('```\ncode\n```', 0, 12));
  assert.equal(nested.value, 'code');

  const withInnerTicks = applyTextEdit('line 1\n```js\nline 2', toggleCodeText('line 1\n```js\nline 2', 0, 19));
  assert.equal(withInnerTicks.value, '````\nline 1\n```js\nline 2\n````');
});
