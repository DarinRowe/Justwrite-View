const test = require('node:test');
const assert = require('node:assert/strict');
const {loadTs} = require('./helpers/loadEntryStore.cjs');

test('highlight skips entire code subtrees while preserving literal body matches', () => {
  let forbiddenReads = 0;
  let visited = 0;
  class TextNode {
    nodeType = 3;
    constructor(text) { this.textContent = text; }
    replaceWith(fragment) { this.replacement = fragment; }
  }
  const el = (tag, children = []) => ({nodeType: 1, tag, children, matches: selector => selector.split(', ').includes(tag)});
  const code = new TextNode('needle');
  Object.defineProperty(code, 'textContent', {get() { forbiddenReads++; return 'needle'; }});
  const prose = new TextNode('before a+b after');
  const root = el('div', [el('pre', Array(10000).fill(code)), el('p', [prose]), el('mark', [code])]);
  root.closest = () => null;
  const filters = {SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3};
  const document = {
    createTreeWalker(root, mask, filter) {
      const output = [];
      const walk = node => {
        visited++;
        const result = (mask & (node.nodeType === 1 ? 1 : 4)) ? filter.acceptNode(node) : 3;
        if (result === 2) return;
        if (result === 1) output.push(node);
        for (const child of node.children ?? []) walk(child);
      };
      for (const node of root.children) walk(node);
      return {nextNode: () => output.shift() ?? null};
    },
    createDocumentFragment() { return {children: [], append(value) { this.children.push(value); }}; },
    createElement() { return {addClass() {}, textContent: ''}; },
  };
  const {highlightSearchMatches} = loadTs('src/memos/ui/memoStream.ts', {obsidian: {}}, {document, NodeFilter: filters, Text: TextNode});
  highlightSearchMatches(root, 'a+b');
  assert.equal(forbiddenReads, 0);
  assert.equal(visited, 4);
  assert.equal(prose.replacement.children[1].textContent, 'a+b');
  assert.equal(prose.replacement.children[0], 'before ');
});
