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

function createHarness(isMobile = false) {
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
  const memoStreamGlobals = {
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    window,
    document,
    HTMLElement: Element,
    HTMLTextAreaElement: Element,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
  };
  const viewObsidian = {
    ItemView: Component,
    Component,
    Platform: { isMobile, isPhone: isMobile },
    setIcon() {},
    MarkdownRenderer: { async render() { markdownCalls++; } },
  };
  const viewI18n = { t: (key) => key, isZhLocale: () => false };
  const renderedLinks = load('src/memos/ui/renderedLinks.ts', { '../../types': { VIEW_TYPE_MEMOS: 'memos-view' } }, memoStreamGlobals);
  const memosSidebarPanel = load('src/memos/ui/memosSidebarPanel.ts', { obsidian: viewObsidian, '../../i18n': viewI18n }, memoStreamGlobals);
  const parser = load('src/memos/core/parser.ts', { obsidian: viewObsidian }, memoStreamGlobals);
  const memoCardRenderer = load('src/memos/ui/memoCardRenderer.ts', {
    obsidian: viewObsidian,
    '../../i18n': viewI18n,
    '../../editor/markdownFormat': { toggleTaskCheckboxAtIndex: () => null },
    '../core/parser': parser,
    './memosSidebarPanel': memosSidebarPanel,
    './renderedLinks': renderedLinks,
  }, memoStreamGlobals);
  const memoStreamMod = load('src/memos/ui/memoStream.ts', {
    obsidian: { Component, setIcon() {} },
    '../../i18n': viewI18n,
    './memoCardRenderer': memoCardRenderer,
  }, memoStreamGlobals);
  const originalResolve = memoStreamMod.MemoStream.prototype.resolveDisclosureKey;
  memoStreamMod.MemoStream.prototype.resolveDisclosureKey = function (memo) {
    disclosureHashes++;
    return originalResolve.call(this, memo);
  };
  const trackedMemoStream = {
    ...memoStreamMod,
    memoDisclosureKey: (memo) => { disclosureHashes++; return memoStreamMod.memoDisclosureKey(memo); },
    highlightSearchMatches() {},
  };
  const viewMemoEditor = {
    autosizeTextarea() {},
    lockEditorControls: () => () => {},
    mountMemoEditor({ host, editorWrapEl }) {
      const textareaEl = editorWrapEl.createEl('textarea');
      const panel = new controllerMock(null, textareaEl);
      host.owner.register(() => { panel.destroy(); });
      return {
        textareaEl,
        previewEl: editorWrapEl.createDiv(),
        selectionToolbarEl: editorWrapEl.createDiv(),
        renderPreviewState: async () => {},
        exitPreview() {},
        autosize() {},
        dismissCompletion: (target) => panel.dismiss?.(target) ?? false,
      };
    },
  };
  const journalCapture = load('src/memos/core/journalCapture.ts', { './parser': parser }, memoStreamGlobals);
  const viewEditorSession = load('src/editor/editorSession.ts', { './memoEditor': viewMemoEditor }, memoStreamGlobals);
  const memoComposer = load('src/memos/ui/memoComposer.ts', {
    obsidian: viewObsidian,
    '../../i18n': viewI18n,
    '../core/journalCapture': journalCapture,
    '../../editor/memoEditor': viewMemoEditor,
    '../../editor/editorSession': viewEditorSession,
  }, memoStreamGlobals);
  const inlineEditSession = load('src/memos/ui/inlineEditSession.ts', {
    obsidian: viewObsidian,
    '../../i18n': viewI18n,
    '../core/parser': parser,
    '../../editor/memoEditor': viewMemoEditor,
    '../../editor/editorSession': viewEditorSession,
    './memoStream': trackedMemoStream,
  }, memoStreamGlobals);
  const { MemosView } = load('src/memos/ui/memosView.ts', {
    obsidian: viewObsidian,
    '../../i18n': viewI18n,
    '../core/streamState': (() => {
      const embed = load('src/utils/embed.ts', {});
      const viewModel = load('src/memos/core/viewModel.ts', { '../../utils/embed': embed });
      return load('src/memos/core/streamState.ts', { './viewModel': viewModel });
    })(),
    '../../editor/memoEditor': viewMemoEditor,
    './memoComposer': memoComposer,
    './inlineEditSession': inlineEditSession,
    './memosSidebarPanel': memosSidebarPanel,
    './memoCardRenderer': memoCardRenderer,
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': trackedMemoStream,
  }, memoStreamGlobals);
  return {
    document,
    controllers,
    pendingReads,
    CompletionPanel: class extends controllerMock { constructor(textarea) { super(null, textarea); } },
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
  const view = new harness.MemosView(null, { settings: {} }, { compact: true });
  view.memoStream.containerEl = makeRoot();
  view.streamState.setEntries(fixture(150));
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
  view.memoStream.containerEl.querySelector('.memos-load-more-button').emit('click');
  await harness.drain();
  const markdownCallsAfterFirstMore = harness.markdownCalls;
  assert.equal(view.memoStream.containerEl.querySelectorAll(".memos-new-memo-hint").length, 1);
  view.memoStream.containerEl.querySelector('.memos-load-more-button').emit('click');
  await harness.drain();
  assert.equal(view.memoStream.containerEl.querySelectorAll(".memos-new-memo-hint").length, 1);
  if (!verifyBaseline) {
    assert.equal(copiedEntries, 0);
    assert.equal(harness.disclosureHashes, 0);
  }
  return {
    initialMarkdownCalls,
    markdownCallsAfterFirstMore,
    markdownCallsAfterSecondMore: harness.markdownCalls,
    liveCards: view.memoStream.containerEl.querySelectorAll('.memos-card').length,
    scrollTopWrites: view.memoStream.containerEl.scrollWrites,
  };
}

async function refresh() {
  const harness = createHarness();
  const view = new harness.MemosView(null, {
    entryStore: { readEntries: () => new Promise((resolve) => harness.pendingReads.push(resolve)) },
    settings: {},
  }, { compact: true });
  view.contentEl = makeRoot();
  view.renderTopbar = () => {};
  const stubComposer = (parent, owner = view.shellRenderOwner) => {
    const textarea = parent.createEl('textarea');
    const panel = new harness.CompletionPanel(textarea);
    if (view.completionPanels) view.completionPanels.push(panel);
    owner.register(() => {
      panel.destroy();
      if (view.completionPanels) {
        const idx = view.completionPanels.indexOf(panel);
        if (idx >= 0) view.completionPanels.splice(idx, 1);
      }
    });
    return textarea;
  };
  view.renderComposer = stubComposer;
  if (view.composer) view.composer.render = stubComposer;
  let detachedStreamRenders = 0;
  view.renderMemoStream = (parent) => { if (!parent.isConnected) detachedStreamRenders++; };

  const stickyUpdate = view.memoStream.updateStickyDayHead;
  view.memoStream.updateStickyDayHead = () => { throw new Error('new shell must not force sticky geometry'); };
  const older = view.refresh();
  const newer = view.refresh();
  const newerMemos = fixture(2);
  harness.pendingReads[1](newerMemos);
  await newer;
  view.memoStream.updateStickyDayHead = stickyUpdate;
  harness.pendingReads[0](fixture(1));
  await older;
  const latestSnapshotRetained = view.streamState.entries === newerMemos;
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
  const view = new h.MemosView(null, {
    entryStore: { readEntries: () => new Promise((resolve) => h.pendingReads.push(resolve)) },
    settings: {},
  }, { compact: true });
  view.contentEl = makeRoot();
  view.memoStream.containerEl = makeRoot();
  for (const method of ['refreshSidebarStatusCounts','refreshSidebarTagTree','refreshSidebarHeatmap','renderFilteredMemoStream']) view[method] = () => {};
  const older = view.refresh();
  const newer = view.refreshMemoStream();
  const latest = fixture(2);
  h.pendingReads[1](latest);
  await newer;
  h.pendingReads[0](fixture(1));
  await older;
  assert.equal(view.streamState.entries,latest,'a stale full refresh must not overwrite a later save refresh');
}

function heatmap() {
  const harness = createHarness();
  const view = new harness.MemosView(null, { settings: {} });
  for (let index = 0; index < 20; index++) {
    if (view.sidebarPanel) view.sidebarPanel.populateHeatmapSection(makeRoot(), [], []);
    else view.populateHeatmapSection(makeRoot(), [], []);
  }
  return { popupsAfter20Populates: harness.document.body.querySelectorAll('.memos-heatmap-preview').length };
}

async function returnToInterruptedMode(completeFirstPage = false) {
  const h = createHarness();
  const v = new h.MemosView(null, {
    settings: {},
    entryStore: { readEntries: () => new Promise(resolve => h.pendingReads.push(resolve)) },
  });
  v.contentEl = makeRoot();
  v.memoStream.containerEl = makeRoot();
  v.state = {sourceMode: 'memos'};
  v.streamState.setEntries(fixture(100));
  v.renderTopbar = v.renderComposer = v.populateSidebar = () => {};
  if (v.composer) v.composer.render = () => {};
  if (v.sidebarPanel) v.sidebarPanel.mount = () => {};
  v.renderedSettingsKey = v.computeSettingsKey();
  v.renderFilteredMemoStream();
  if (completeFirstPage) await h.drain();
  v.setSourceMode('journal');
  v.setSourceMode('memos');
  const snapshot = v.streamState.entries;
  h.pendingReads[1](snapshot);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  await h.drain();
  assert.equal(v.memoStream.containerEl.querySelectorAll('.memos-card').length, 50,
    'returning to the interrupted mode must finish its page');
  v.memoStream.containerEl.querySelector('.memos-load-more-button').emit('click');
  await h.drain();
  assert.equal(v.memoStream.containerEl.querySelectorAll('.memos-card').length, 100);
  h.pendingReads[0]([]);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(v.memoStream.containerEl.querySelectorAll('.memos-card').length, 100);
}

async function searchComposition() {
  const h = createHarness();
  const v = new h.MemosView(null, {settings:{}}, {compact:true});
  const queries = [];
  v.updateSearch = term => queries.push(term);
  v.renderTitleDateState = () => {};
  const input = v.renderTopbar(makeRoot());
  input.value = 'a';
  input.emit('input');
  input.emit('compositionstart');
  input.value = 'azhong';
  input.emit('input');
  await h.drain();
  assert.deepEqual(queries, []);
  input.value = 'a中';
  input.emit('compositionend');
  assert.deepEqual(queries, ['a中']);
  input.emit('compositionstart');
  v.shellRenderOwner.unload();
  const next = v.renderTopbar(makeRoot());
  next.value = 'b';
  next.emit('input');
  await h.drain();
  assert.deepEqual(queries, ['a中', 'b']);
}

async function mobileScrollButton() {
  const h = createHarness(true);
  const v = new h.MemosView(null, { settings: {} });
  v.contentEl = makeRoot();
  v.readSnapshot = async () => [];
  v.renderTitleDateState = () => {};
  v.composer.render = v.sidebarPanel.mount = v.renderMemoStream = () => {};
  await v.render();
  const topbar = v.contentEl.querySelector('.memos-topbar');
  const buttons = v.contentEl.querySelectorAll('.memos-back-to-top');
  assert.equal(buttons.length, 1);
  const button = buttons[0];
  assert.equal(button.parentElement === topbar, true, 'mobile arrow belongs in the toolbar');
  assert.equal(topbar.children.indexOf(button), topbar.children.indexOf(topbar.querySelector('.memos-source-switcher')) - 1);
  const body = v.memoStream.containerEl;
  body.scrollTo = ({ top }) => { body.scrollTop = top; body.emit('scroll'); };
  for (const top of [240, 241]) {
    body.scrollTo({ top });
    await h.drain();
    assert.equal(button.classes.has('is-visible'), top > 240);
  }
  button.emit('click');
  await h.drain();
  assert.equal(body.scrollTop, 0);
  assert.equal(button.classes.has('is-visible'), false);
}

async function main() {
  if (!verifyBaseline) await mobileScrollButton();
  if (!verifyBaseline) await searchComposition();
  if (!verifyBaseline) {
    const h = createHarness();
    const v = new h.MemosView(null, {settings:{}});
    v.memoStream.containerEl = makeRoot();
    v.memoStream.containerEl.scrollTop = 40;
    v.memoStream.stickyDayHeadEl = makeRoot();
    const label = v.memoStream.stickyDayHeadEl.createSpan({cls:'memos-sticky-day-head-label'});
    let reads = 0;
    let top = -2290;
    v.memoStream.dayHeads = Array.from({length:256}, (_, i) => ({
      textContent: String(i),
      getBoundingClientRect() { reads++; return {top: top + i*10}; },
    }));
    v.memoStream.updateStickyDayHead();
    assert.equal(label.textContent,'229');
    assert.ok(reads <= 9);
    top = 10;
    v.memoStream.updateStickyDayHead();
    assert.equal(label.textContent,'');
  }
  if (!verifyBaseline) {
    const h = createHarness();
    const v = new h.MemosView(null, {settings:{}});
    v.memoStream.containerEl = makeRoot();
    v.streamState.setEntries(fixture(50));
    v.renderFilteredMemoStream();
    await h.drain();
    const cards = v.memoStream.containerEl.querySelectorAll('.memos-card');
    const neighbor = cards[1];
    v.inlineEdit.begin(v.streamState.entries[0]);
    assert.equal(h.markdownCalls,50);
    v.inlineEdit.cancel();
    await h.drain();
    assert.equal(h.markdownCalls,51);
    assert.ok(neighbor.isConnected);
  }
  if (!verifyBaseline) await partialRefreshRace();
  if (!verifyBaseline) { await returnToInterruptedMode(); await returnToInterruptedMode(true); }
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
