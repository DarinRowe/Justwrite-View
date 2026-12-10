const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const flags = process.argv.slice(2);
const repo = path.resolve(__dirname, '..');
const ref = flags.find((arg) => arg.startsWith('--ref='))?.slice(6);
const verifyBaseline = flags.includes('--baseline');
const ts = require(path.join(repo, 'node_modules/typescript'));

function load(relativePath, imports, context = {}) {
  const source = ref
    ? execFileSync('git', ['show', `${ref}:${relativePath}`], { cwd: repo, encoding: 'utf8' })
    : fs.readFileSync(path.join(repo, relativePath), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const module = { exports: {} };
  vm.runInNewContext(outputText, { exports: module.exports, require: (name) => imports[name] ?? {}, ...context });
  return module.exports;
}

class Element {
  constructor(tag = 'div', cls = '', parent = null) {
    this.tagName = tag.toUpperCase();
    this.cls = cls;
    this.classes = new Set(cls.split(' ').filter(Boolean));
    this.parent = parent;
    this.children = [];
    this.listeners = new Map();
    this.style = { setProperty() {} };
    this.dataset = {};
    this.attributes = new Map();
    this.clientHeight = 100;
    this.scrollHeight = 100;
    this.offsetHeight = 100;
    this.top = 0;
    this.scrollWrites = 0;
    this.root = false;
  }

  get isConnected() { return this.parent?.isConnected ?? this.root; }
  get scrollTop() { return this.top; }
  set scrollTop(value) { this.top = value; this.scrollWrites++; }
  get parentElement() { return this.parent; }

  createDiv(options) { return this.createEl('div', options); }
  createSpan(options) { return this.createEl('span', options); }
  createEl(tag, { cls = '', text = '', attr = {} } = {}) {
    const child = new Element(tag, cls, this);
    child.textContent = text;
    for (const [key, value] of Object.entries(attr)) child.setAttribute(key, value);
    this.children.push(child);
    return child;
  }

  appendChild(child) {
    child.remove();
    child.parent = this;
    this.children.push(child);
    return child;
  }

  replaceWith(child) {
    const parent = this.parent;
    child.remove();
    parent.children[parent.children.indexOf(this)] = child;
    child.parent = parent;
    this.parent = null;
  }
  append(child) { this.appendChild(child); }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  empty() { for (const child of [...this.children]) child.remove(); }
  contains(child) { return child === this || this.children.some((element) => element.contains(child)); }
  querySelectorAll(selector) {
    const matches = (element) => element.classes.has(selector.replace(/^:scope > /, '').slice(1));
    const direct = this.children.filter(matches);
    return selector.startsWith(':scope > ') ? direct : this.children.flatMap((element) => [
      ...(matches(element) ? [element] : []), ...element.querySelectorAll(selector),
    ]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  getBoundingClientRect() { return { top: 0, right: 0, width: 0 }; }
  addClass(cls) { this.classes.add(cls); }
  removeClass(cls) { this.classes.delete(cls); }
  toggleClass(cls, on) { if (on) this.addClass(cls); else this.removeClass(cls); }
  setText(text) { this.textContent = text; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  setAttr(name, value) { this.setAttribute(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  removeAttribute(name) { this.attributes.delete(name); }
  addEventListener(type, callback) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(callback);
  }
  removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
  emit(type) { for (const listener of this.listeners.get(type) ?? []) listener({ target: this }); }
}

function makeRoot() {
  const root = new Element();
  root.root = true;
  return root;
}

class Component {
  children = new Set();
  disposers = [];
  addChild(child) { this.children.add(child); return child; }
  removeChild(child) { if (this.children.delete(child)) child.unload(); return child; }
  load() {}
  unload() {
    for (const child of [...this.children]) this.removeChild(child);
    for (const dispose of this.disposers.splice(0)) dispose();
  }
  register(dispose) { this.disposers.push(dispose); }
  registerDomEvent(element, event, listener, options) {
    element.addEventListener(event, listener, options);
    this.register(() => element.removeEventListener(event, listener, options));
  }
}

function createHarness() {
  const timeouts = new Map();
  const frames = new Map();
  const pendingReads = [];
  const controllers = [];
  let nextId = 0;
  let markdownCalls = 0;
  let disclosureHashes = 0;
  const queue = (target, callback) => {
    const id = ++nextId;
    target.set(id, callback);
    return id;
  };
  const window = {
    setTimeout: (callback) => queue(timeouts, callback),
    clearTimeout: (id) => timeouts.delete(id),
    requestAnimationFrame: (callback) => queue(frames, callback),
    cancelAnimationFrame: (id) => frames.delete(id),
  };
  const document = { body: makeRoot() };
  document.body.ownerDocument = { defaultView: window };
  const controllerMock = class {
    constructor(_app, textarea) { this.textarea = textarea; controllers.push(this); }
    destroy() { this.destroyed = true; }
  };
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: {
      ItemView: Component,
      Component,
      Platform: { isPhone: false },
      setIcon() {},
      MarkdownRenderer: { async render() { markdownCalls++; } },
    },
    '../../i18n': { t: (key) => key },
    '../core/viewModel': load('src/memos/core/viewModel.ts', {}),
    '../core/memoStore': {
      loadMemosFromDailyNotes: () => new Promise((resolve) => pendingReads.push(resolve)),
    },
    '../../editor/wikilinkSuggest': { wikilinkSource() {} },
    '../../editor/tagSuggest': { tagSource() {} },
    '../../editor/completionPanel': { CompletionPanel: class extends controllerMock { constructor(textarea) { super(null, textarea); } } },
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoDisclosure': {
      attachMemoDisclosure(_stream, _owner, _card, _content, _body, isExpanded) { isExpanded(); },
      memoDisclosureKey: (memo) => { disclosureHashes++; return String(memo.createdAt); },
    },
  }, { ResizeObserver: class { observe() {} disconnect() {} }, window, document, HTMLElement: Element, HTMLTextAreaElement: Element, setTimeout: window.setTimeout, clearTimeout: window.clearTimeout });
  return {
    document,
    controllers,
    pendingReads,
    MemosView,
    get disclosureHashes() { return disclosureHashes; },
    get markdownCalls() { return markdownCalls; },
    async drain({ framesOnly = false } = {}) {
      while (frames.size || (!framesOnly && timeouts.size)) {
        const target = !framesOnly && timeouts.size ? timeouts : frames;
        const [id, callback] = target.entries().next().value;
        target.delete(id);
        callback();
        await Promise.resolve();
      }
    },
  };
}

function fixture(count) {
  return Array.from({ length: count }, (_, index) => ({
    content: 'Sample memo',
    tags: [],
    sourceBasename: 'note',
    sourcePath: 'Journal/note.md',
    dayKey: '2026-12-09',
    createdLabel: '10:00',
    createdAt: count - index,
  }));
}

async function pagination() {
  const harness = createHarness();
  const view = new harness.MemosView(null, { settings: {} });
  view.memoStreamContainerEl = makeRoot();
  view.forceCompactLayout = true;
  view.memos = fixture(150);
  view.bindRenderedInternalLinks = () => {};
  view.bindCardTagClick = () => {};
  view.highlightSearchMatches = () => {};
  let copiedEntries = 0;
  const renderStream = view.renderMemoStream.bind(view);
  view.renderMemoStream = (parent, memos) => {
    memos.slice = function (...args) {
      const slice = Array.prototype.slice.apply(this, args);
      copiedEntries += slice.length;
      return slice;
    };
    renderStream(parent, memos);
  };
  view.renderFilteredMemoStream();
  await harness.drain();
  const initialMarkdownCalls = harness.markdownCalls;
  view.memoStreamContainerEl.querySelector('.memos-load-more-button').emit('click');
  await harness.drain();
  const markdownCallsAfterFirstMore = harness.markdownCalls;
  assert.equal(view.memoStreamContainerEl.querySelectorAll(".memos-new-memo-hint").length, 1);
  view.memoStreamContainerEl.querySelector('.memos-load-more-button').emit('click');
  await harness.drain();
  assert.equal(view.memoStreamContainerEl.querySelectorAll(".memos-new-memo-hint").length, 1);
  if (!verifyBaseline) {
    assert.equal(copiedEntries, 0);
    assert.equal(harness.disclosureHashes, 0);
  }
  return {
    initialMarkdownCalls,
    markdownCallsAfterFirstMore,
    markdownCallsAfterSecondMore: harness.markdownCalls,
    liveCards: view.memoStreamContainerEl.querySelectorAll('.memos-card').length,
    scrollTopWrites: view.memoStreamContainerEl.scrollWrites,
  };
}

async function refresh() {
  const harness = createHarness();
  const view = new harness.MemosView(null, { getMemoFolder: () => 'Journal', settings: {} });
  view.contentEl = makeRoot();
  view.forceCompactLayout = true;
  view.renderTopbar = () => {};
  view.renderComposer = (parent) => {
    const textarea = parent.createEl('textarea');
    const panel = parent.createDiv();
    view.bindEditorCompletion(textarea, panel, parent.createDiv(), '', () => {});
    return textarea;
  };
  view.createBackToTopButton = () => {};
  view.bindMainInteractions = () => {};
  view.updateStickyDayHead = () => {};
  let detachedStreamRenders = 0;
  view.renderMemoStream = (parent) => { if (!parent.isConnected) detachedStreamRenders++; };

  const older = view.refresh();
  const newer = view.refresh();
  const newerMemos = fixture(2);
  harness.pendingReads[1](newerMemos);
  await newer;
  harness.pendingReads[0](fixture(1));
  await older;
  const latestSnapshotRetained = view.memos === newerMemos;
  const shell = view.contentEl.children[0];
  const unchanged = view.refresh();
  harness.pendingReads.at(-1)(newerMemos);
  await unchanged;
  assert.equal(view.contentEl.children[0], shell, 'unchanged snapshots keep the existing DOM');

  for (let index = 0; index < 20; index++) {
    const operation = view.refresh();
    harness.pendingReads.at(-1)([]);
    await operation;
  }

  const detachedUndestroyedEditors = harness.controllers.filter((controller) => (
    !controller.textarea.isConnected && !controller.destroyed
  )).length;
  return { latestSnapshotRetained, detachedStreamRenders, detachedUndestroyedEditors };
}

async function partialRefreshRace() {
  const h = createHarness();
  const view = new h.MemosView(null, { getMemoFolder: () => 'Memos', settings: {} });
  view.forceCompactLayout = true;
  view.contentEl = makeRoot();
  view.memoStreamContainerEl = makeRoot();
  for (const method of ['refreshSidebarStatusCounts','refreshSidebarTagTree','refreshSidebarHeatmap','renderFilteredMemoStream']) view[method] = () => {};
  const older = view.refresh();
  const newer = view.refreshMemoStream();
  const latest = fixture(2);
  h.pendingReads[1](latest);
  await newer;
  h.pendingReads[0](fixture(1));
  await older;
  assert.equal(view.memos,latest,'a stale full refresh must not overwrite a later save refresh');
}

function heatmap() {
  const harness = createHarness();
  const view = new harness.MemosView(null, { settings: {} });
  for (let index = 0; index < 20; index++) view.populateHeatmapSection(makeRoot(), [], []);
  return { popupsAfter20Populates: harness.document.body.querySelectorAll('.memos-heatmap-preview').length };
}

async function main() {
  if (!verifyBaseline) {
    const h = createHarness();
    const v = new h.MemosView(null, {settings:{}});
    v.memoStreamContainerEl = makeRoot();
    v.memoStreamContainerEl.scrollTop = 40;
    v.stickyDayHeadEl = makeRoot();
    const label = v.stickyDayHeadEl.createSpan({cls:'memos-sticky-day-head-label'});
    let reads = 0;
    let top = -2290;
    v.dayHeads = Array.from({length:256}, (_, i) => ({
      textContent: String(i),
      getBoundingClientRect() { reads++; return {top: top + i*10}; },
    }));
    v.updateStickyDayHead();
    assert.equal(label.textContent,'229');
    assert.ok(reads <= 9);
    top = 10;
    v.updateStickyDayHead();
    assert.equal(label.textContent,'');
  }
  if (!verifyBaseline) {
    const h = createHarness();
    const v = new h.MemosView(null, {settings:{}});
    v.memoStreamContainerEl = makeRoot();
    v.memos = fixture(50);
    v.renderInlineMemoEditor = () => {};
    v.bindRenderedInternalLinks = v.bindCardTagClick = v.highlightSearchMatches = () => {};
    v.renderFilteredMemoStream();
    await h.drain();
    const neighbor = v.renderedCards.get(v.memos[1]).card;
    await v.beginInlineEditingMemo(v.memos[0]);
    assert.equal(h.markdownCalls,50);
    v.cancelInlineEditing();
    await h.drain();
    assert.equal(h.markdownCalls,51);
    assert.ok(neighbor.isConnected);
  }
  if (!verifyBaseline) await partialRefreshRace();
  const results = { pagination: await pagination(), refresh: await refresh(), heatmap: heatmap() };
  console.log(JSON.stringify(results, null, 2));
  if (!verifyBaseline) {
    assert.equal(results.pagination.markdownCallsAfterSecondMore,150);
    assert.equal(results.pagination.liveCards,150);
    assert.equal(results.refresh.latestSnapshotRetained,true);
    assert.equal(results.refresh.detachedStreamRenders,0);
    assert.equal(results.refresh.detachedUndestroyedEditors,0);
    assert.equal(results.heatmap.popupsAfter20Populates,1);
  }
  if (verifyBaseline) {
    assert.deepEqual(results, {
      pagination: {
        initialMarkdownCalls: 50,
        markdownCallsAfterFirstMore: 150,
        markdownCallsAfterSecondMore: 300,
        liveCards: 150,
        scrollTopWrites: 39,
      },
      refresh: { latestSnapshotRetained: false, detachedStreamRenders: 1, detachedUndestroyedEditors: 21 },
      heatmap: { popupsAfter20Populates: 20 },
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
