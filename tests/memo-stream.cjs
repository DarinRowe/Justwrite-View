const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs: load } = require('./helpers/loadEntryStore.cjs');

class FakeComponent {
  constructor() {
    this.children = new Set();
    this.cleanups = [];
    this.unloaded = false;
  }
  addChild(child) {
    this.children.add(child);
    return child;
  }
  removeChild(child) {
    this.children.delete(child);
    child?.unload?.();
    return child;
  }
  register(fn) {
    this.cleanups.push(fn);
  }
  registerDomEvent(el, event, fn) {
    el.addEventListener(event, fn);
    this.cleanups.push(() => el.removeEventListener(event, fn));
  }
  unload() {
    this.unloaded = true;
    for (const child of [...this.children]) child.unload?.();
    this.children.clear();
    while (this.cleanups.length) this.cleanups.pop()();
  }
}

class FakeEl {
  constructor(tag, opts = {}, ownerDoc = null) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.classes = new Set((opts.cls ?? '').split(/\s+/).filter(Boolean));
    this.attrs = { ...(opts.attr ?? {}) };
    this.textContent = opts.text ?? '';
    this.hidden = false;
    this.id = '';
    this.listeners = new Map();
    this.scrollTop = 0;
    this.scrollHeight = 100;
    this.clientHeight = 100;
    this.rectTop = 0;
    this.ownerDocument = ownerDoc;
    this.scrollCalls = [];
  }
  get isConnected() {
    let cur = this;
    while (cur.parentElement) cur = cur.parentElement;
    return Boolean(cur._root);
  }
  appendChild(child) {
    child.remove();
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, opts) {
    return this.appendChild(new FakeEl(tag, opts, this.ownerDocument));
  }
  createDiv(opts) { return this.createEl('div', opts); }
  createSpan(opts) { return this.createEl('span', opts); }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  replaceWith(next) {
    const parent = this.parentElement;
    if (!parent) return;
    const idx = parent.children.indexOf(this);
    next.remove();
    next.parentElement = parent;
    parent.children.splice(idx, 1, next);
    this.parentElement = null;
  }
  addClass(cls) { this.classes.add(cls); }
  removeClass(cls) { this.classes.delete(cls); }
  hasClass(cls) { return this.classes.has(cls); }
  toggleClass(cls, force) {
    if (force) this.classes.add(cls);
    else this.classes.delete(cls);
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  emit(type, event = {}) {
    event.stopPropagation ??= () => {};
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  closest(selector) {
    const cls = selector.startsWith('.') ? selector.slice(1) : '';
    let cur = this;
    while (cur) {
      if (cls && cur.classes.has(cls)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector) {
    const direct = selector.startsWith(':scope > ');
    const cls = (direct ? selector.slice(9) : selector).replace(/^\./, '');
    if (direct) return this.children.filter((c) => c.classes.has(cls));
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.classes.has(cls)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  getBoundingClientRect() { return { top: this.rectTop }; }
  scrollTo(opts) { this.scrollCalls.push(opts); }
  scrollIntoView(opts) { this.scrollCalls.push({ intoView: opts }); }
}

function makeRoot() {
  const root = new FakeEl('div');
  root._root = true;
  return root;
}

function loadMemoStreamHarness(extraGlobals = {}) {
  const observers = [];
  const timeouts = new Map();
  let nextId = 1;
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = new Set();
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.observed.add(target); }
    unobserve(target) { this.observed.delete(target); }
    disconnect() { this.disconnected = true; this.observed.clear(); }
    trigger(targets = [...this.observed]) {
      this.cb(targets.map((target) => ({ target })));
    }
  }
  const win = {
    setTimeout(fn) { const id = nextId++; timeouts.set(id, fn); return id; },
    clearTimeout(id) { timeouts.delete(id); },
  };
  const i18n = {
    t: (key, ...args) => (args.length ? `${key}:${args.join(',')}` : key),
    isZhLocale: () => false,
  };
  const obsidianMock = {
    Component: FakeComponent,
    setIcon() {},
    MarkdownRenderer: { async render(_app, content, el) { el.textContent = content; } },
  };
  const globals = {
    ResizeObserver: FakeResizeObserver,
    window: win,
    HTMLElement: FakeEl,
    HTMLAnchorElement: FakeEl,
    HTMLInputElement: FakeEl,
    ...extraGlobals,
  };
  const memoCardRenderer = load('src/memos/ui/memoCardRenderer.ts', {
    obsidian: obsidianMock,
    '../../i18n': i18n,
    '../../editor/markdownFormat': { toggleTaskCheckboxAtIndex: () => null },
    '../core/parser': { normalizeMemoBody: (v) => v },
    './memosSidebarPanel': { getViewFilterLabel: (v) => v },
    './renderedLinks': { bindRenderedInternalLinks() {} },
  }, globals);
  const mod = load('src/memos/ui/memoStream.ts', {
    obsidian: obsidianMock,
    '../../i18n': i18n,
    './memoCardRenderer': memoCardRenderer,
  }, globals);
  return { mod, observers, timeouts };
}

test('MemoStream mounts desktop vs compact scroll controls and pins bottom on compact updates', () => {
  const { mod, observers } = loadMemoStreamHarness();
  const parent = new FakeComponent();

  // Desktop mode: arrow-up button on mainEl, visible when scrollTop > 240
  const desktopMain = makeRoot();
  const desktopStream = new mod.MemoStream({ compact: false, parentComponent: parent });
  const desktopMounted = desktopStream.mount(desktopMain, (cb) => cb());
  assert.equal(desktopMounted.scrollButtonEl.parentElement, desktopMain);
  assert.equal(desktopMounted.scrollButtonEl.hasClass('memos-scroll-to-bottom'), false);
  desktopMounted.bodyEl.scrollTop = 100;
  assert.equal(desktopStream.isScrollButtonVisible(desktopMounted.bodyEl), false);
  desktopMounted.bodyEl.scrollTop = 300;
  assert.equal(desktopStream.isScrollButtonVisible(desktopMounted.bodyEl), true);

  // Compact mode: arrow-down button inside bodyEl, visible when >240px from bottom, pins on resize until user wheels
  const compactMain = makeRoot();
  const compactStream = new mod.MemoStream({ compact: true, parentComponent: parent });
  const { bodyEl, scrollButtonEl } = compactStream.mount(compactMain, (cb) => cb());
  assert.equal(scrollButtonEl.parentElement, bodyEl);
  assert.equal(scrollButtonEl.hasClass('memos-scroll-to-bottom'), true);

  bodyEl.scrollHeight = 1000;
  bodyEl.clientHeight = 400;
  bodyEl.scrollTop = 550; // 50px from bottom -> near bottom, button hidden
  assert.equal(compactStream.isNearBottom(), true);
  assert.equal(compactStream.isScrollButtonVisible(bodyEl), false);

  bodyEl.createDiv({ cls: 'memos-stream' });
  compactStream.scrollToNewMemoIfNeeded(true);
  assert.equal(bodyEl.scrollTop, 600);

  // Async content grows -> ResizeObserver keeps scroll pinned
  bodyEl.scrollHeight = 1200;
  observers.at(-1).trigger();
  assert.equal(bodyEl.scrollTop, 800);

  // User wheels -> layout tracking stops immediately
  bodyEl.emit('wheel');
  assert.equal(observers.at(-1).disconnected, true);
  bodyEl.scrollHeight = 1500;
  assert.equal(bodyEl.scrollTop, 800);

  compactStream.dispose();
  desktopStream.dispose();
});

test('MemoStream handles batched Load More, in-place replaceVisibleCard, and long-memo disclosure', () => {
  const { mod, observers } = loadMemoStreamHarness();
  const parent = new FakeComponent();
  const mainEl = makeRoot();
  const stream = new mod.MemoStream({ compact: true, pageSize: 2, batchSize: 1, parentComponent: parent });
  const { bodyEl } = stream.mount(mainEl, (cb) => cb());

  const memos = [
    { id: '1', dayKey: '2026-12-10', createdAt: 100, sourcePath: 'a.md', content: 'First memo' },
    { id: '2', dayKey: '2026-12-10', createdAt: 200, sourcePath: 'a.md', content: 'Second memo' },
    { id: '3', dayKey: '2026-12-11', createdAt: 300, sourcePath: 'b.md', content: 'Third memo' },
  ];
  let visibleCount = 2;
  let renderedCount = 0;
  const scheduled = [];
  let latestCardBody = null;

  stream.render(bodyEl, memos, {
    renderActiveFilterBar() {},
    renderEmptyState() {},
    renderCard(listEl, memo, owner, opts) {
      renderedCount++;
      const card = listEl.createDiv({ cls: 'memos-card', text: `${memo.content}#${renderedCount}` });
      if (opts.previous) opts.previous.replaceWith(card);
      const content = card.createDiv({ cls: 'memos-card-content' });
      content.scrollHeight = 500; // long memo
      const body = content.createDiv({ cls: 'memos-markdown-body' });
      latestCardBody = { card, content, body };
      stream.attachDisclosure(owner, card, content, body, () => mod.memoDisclosureKey(memo));
      return card;
    },
    getPendingInlineTarget: () => null,
    getVisibleCount: () => visibleCount,
    onLoadMore: (step) => { visibleCount += step; },
    scheduleTimeout: (cb) => { scheduled.push(cb); },
    scheduleFrame: (cb) => cb(),
    isClosed: () => false,
  });

  // First batch renders 1 card; drain remaining batch for page 1
  assert.equal(bodyEl.querySelectorAll('.memos-card').length, 1);
  while (scheduled.length) scheduled.shift()();
  assert.equal(bodyEl.querySelectorAll('.memos-card').length, 2);
  assert.equal(bodyEl.querySelectorAll('.memos-load-more-button').length, 1);
  assert.equal(bodyEl.querySelectorAll('.memos-new-memo-hint').length, 1);

  // Initial geometry is delivered by ResizeObserver before paint.
  observers.at(-1).trigger();
  // Disclosure collapses long card by default and toggles on click + focusin
  const { card, content } = latestCardBody;
  const disclosureBtn = card.querySelector('.memos-disclosure');
  assert.equal(disclosureBtn.hidden, false);
  assert.equal(content.hasClass('is-preview'), true);
  disclosureBtn.emit('click');
  assert.equal(content.hasClass('is-preview'), false);
  disclosureBtn.emit('click');
  assert.equal(content.hasClass('is-preview'), true);
  content.emit('focusin');
  assert.equal(content.hasClass('is-preview'), false);

  // Compact IM timeline shows newest tail (memos[1], memos[2]); in-place replacement swaps memos[1] without touching memos[2]
  const secondCardBefore = bodyEl.querySelectorAll('.memos-card')[1];
  assert.equal(stream.replaceVisibleCard(memos[0]), false);
  assert.equal(stream.replaceVisibleCard(memos[1]), true);
  assert.equal(bodyEl.querySelectorAll('.memos-card')[1], secondCardBefore);
  assert.equal(secondCardBefore.isConnected, true);

  // Load More appends remaining memo without re-rendering existing cards
  const countBeforeMore = renderedCount;
  bodyEl.querySelector('.memos-load-more-button').emit('click');
  while (scheduled.length) scheduled.shift()();
  assert.equal(renderedCount, countBeforeMore + 1);
  assert.equal(bodyEl.querySelectorAll('.memos-card').length, 3);
  assert.equal(bodyEl.querySelectorAll('.memos-day-head').length, 2);
  assert.equal(bodyEl.querySelectorAll('.memos-new-memo-hint').length, 1);

  // Disposing disconnects shared ResizeObserver cleanly
  stream.dispose();
  assert.ok(observers.every((obs) => obs.disconnected));
});

test('MemosSidebarView composes MemosView compact options without overriding protected hooks', () => {
  const captured = [];
  class BaseMemosView {
    constructor(leaf, plugin, options) {
      captured.push({ leaf, plugin, options });
    }
  }
  const { MemosSidebarView } = load('src/memos/ui/memosSidebar.ts', {
    '../../types': { VIEW_TYPE_MEMOS_SIDEBAR: 'memos-view-sidebar' },
    '../../i18n': { t: (k) => k },
    './memosView': { MemosView: BaseMemosView },
  });
  const view = new MemosSidebarView('leaf-1', 'plugin-1');
  assert.equal(view.getViewType(), 'memos-view-sidebar');
  assert.equal(view.getDisplayText(), 'view.sidebarDisplayName');
  assert.equal(captured.length, 1);
  assert.deepEqual({ ...captured[0].options }, { compact: true, defaultSortOrder: 'created-asc' });
  const ownMethods = Object.getOwnPropertyNames(MemosSidebarView.prototype).filter((n) => n !== 'constructor');
  assert.deepEqual(ownMethods.sort(), ['getDisplayText', 'getIcon', 'getViewType']);
});

test('disclosure hashes reuse immutable entries and tracker cleanups stay bounded', () => {
  const { mod, observers } = loadMemoStreamHarness();
  let reads = 0;
  const memo = { sourcePath: 'a', createdAt: 1, get content() { reads++; return 'long body'.repeat(1000); } };
  const key = mod.memoDisclosureKey(memo);
  const initial = reads;
  for (let i = 0; i < 100; i++) assert.equal(mod.memoDisclosureKey(memo), key);
  assert.equal(reads, initial);
  const stream = new mod.MemoStream({ compact: true, parentComponent: new FakeComponent() });
  const { bodyEl } = stream.mount(makeRoot(), cb => cb());
  bodyEl.createDiv({ cls: 'memos-stream' });
  const cleanups = stream.memoRenderOwner.cleanups.length;
  for (let i = 0; i < 100; i++) stream.trackLayout(() => {});
  assert.equal(stream.memoRenderOwner.cleanups.length, cleanups);
  stream.expandedIds.add('old');
  stream.dispose();
  assert.equal(stream.expandedIds.size, 0);
  assert.ok(observers.every(o => o.disconnected));
});

test('disclosure batches all geometry reads before DOM writes and avoids synchronous mount layout', () => {
  const { mod, observers } = loadMemoStreamHarness();
  const stream = new mod.MemoStream({ compact: false, parentComponent: new FakeComponent() });
  const root = makeRoot();
  const events = [];
  for (let i = 0; i < 3; i++) {
    const card = root.createDiv({ cls: 'memos-card' });
    const content = card.createDiv({ cls: 'memos-card-content' });
    const body = content.createDiv({ cls: 'memos-markdown-body' });
    Object.defineProperty(content, 'scrollHeight', { get() { events.push('read'); return 500; } });
    const toggle = content.toggleClass.bind(content);
    content.toggleClass = (...args) => { events.push('write'); toggle(...args); };
    stream.attachDisclosure(new FakeComponent(), card, content, body, () => String(i));
  }
  assert.deepEqual(events, []);
  observers.at(-1).trigger();
  assert.deepEqual(events, ['read', 'read', 'read', 'write', 'write', 'write']);
  stream.dispose();
});

test('expensive cards yield within the budget and superseded streams stop pending work', () => {
  let now = 0;
  class Clock extends Date { static now() { return now; } }
  const { mod } = loadMemoStreamHarness({ Date: Clock });
  const stream = new mod.MemoStream({ compact: false, parentComponent: new FakeComponent() });
  const root = makeRoot();
  const scheduled = [];
  let rendered = 0;
  const entries = Array.from({length: 25}, (_, i) => ({content: String(i), dayKey: '2026-12-10'}));
  const callbacks = {
    renderActiveFilterBar() {}, renderEmptyState() {},
    renderCard(el) { rendered++; now += 4; return el.createDiv({cls: 'memos-card'}); },
    getPendingInlineTarget: () => null, getVisibleCount: () => 25, onLoadMore() {},
    scheduleTimeout: cb => scheduled.push(cb), scheduleFrame: cb => cb(), isClosed: () => false,
  };
  stream.render(root, entries, callbacks);
  assert.equal(rendered, 2, 'yield after two 4ms cards instead of blocking for ten');
  stream.cancelPendingRender();
  while (scheduled.length) scheduled.shift()();
  assert.equal(rendered, 2, 'old batches must stop while replacement data loads');
  stream.render(root, entries, callbacks);
  while (scheduled.length) scheduled.shift()();
  assert.equal(rendered, 27);
  assert.equal(root.querySelectorAll('.memos-card').length, 25);
  stream.dispose();
});

test('sticky date at scroll origin clears without forcing a long document layout', () => {
  const {mod} = loadMemoStreamHarness();
  const stream = new mod.MemoStream({compact:false,parentComponent:new FakeComponent()});
  const {bodyEl,stickyDayHeadEl} = stream.mount(makeRoot(), cb=>cb());
  const label = stickyDayHeadEl.querySelector('.memos-sticky-day-head-label');
  label.textContent='stale day';
  stickyDayHeadEl.addClass('is-visible');
  bodyEl.getBoundingClientRect = () => { throw new Error('forced layout at origin'); };
  stream.dayHeads = [{getBoundingClientRect() {throw new Error('header layout at origin');}}];
  stream.updateStickyDayHead();
  assert.equal(label.textContent,'');
  assert.equal(stickyDayHeadEl.hasClass('is-visible'),false);
  assert.equal(stream.activeDayHeadEl,null);
  stream.dispose();
});

test('formatReadableDay includes date and weekday for today and yesterday', () => {
  const { loadTs } = require('./helpers/loadEntryStore.cjs');
  const createMod = (zh) => loadTs('src/memos/ui/memoStream.ts', {
    obsidian: { Component: FakeComponent, setIcon() {} },
    '../../i18n': {
      isZhLocale: () => zh,
      t: (key, ...args) => {
        const map = zh
          ? { 'view.dayToday': '今天', 'view.dayYesterday': '昨天', 'view.dayLabel': '{} · {}' }
          : { 'view.dayToday': 'Today', 'view.dayYesterday': 'Yesterday', 'view.dayLabel': '{} · {}' };
        let out = map[key] ?? key;
        for (const arg of args) out = out.replace('{}', String(arg));
        return out;
      },
    },
  });
  const keys = { todayKey: '2026-12-23', yesterdayKey: '2026-12-22' };
  const zhMod = createMod(true);
  assert.equal(zhMod.formatReadableDay('2026-12-23', keys), '今天 · 2026-12-23 · 星期三');
  assert.equal(zhMod.formatReadableDay('2026-12-22', keys), '昨天 · 2026-12-22 · 星期二');
  assert.equal(zhMod.formatReadableDay('2026-12-21', keys), '2026-12-21 · 星期一');

  const enMod = createMod(false);
  assert.equal(enMod.formatReadableDay('2026-12-23', keys), 'Today · 2026-12-23 · Wednesday');
  assert.equal(enMod.formatReadableDay('2026-12-22', keys), 'Yesterday · 2026-12-22 · Tuesday');
  assert.equal(enMod.formatReadableDay('2026-12-21', keys), '2026-12-21 · Monday');
});

test('long-memo disclosure toggles is-expanded, anchors scroll on expand/collapse, and blurs pointer taps', () => {
  const { mod, observers } = loadMemoStreamHarness();
  const stream = new mod.MemoStream({ compact: false, parentComponent: new FakeComponent() });
  const mainEl = makeRoot();
  const { bodyEl, scrollButtonEl } = stream.mount(mainEl, (cb) => cb());
  bodyEl.rectTop = 100;
  bodyEl.scrollTop = 120;

  const listEl = bodyEl.createDiv({ cls: 'memos-stream' });
  const card = listEl.createDiv({ cls: 'memos-card' });
  card.rectTop = 140;
  const content = card.createDiv({ cls: 'memos-card-content' });
  content.scrollHeight = 1600;
  const body = content.createDiv({ cls: 'memos-markdown-body' });

  const owner = new FakeComponent();
  stream.attachDisclosure(owner, card, content, body, () => 'long-card-1');
  observers.at(-1).trigger();

  const btn = card.querySelector('.memos-disclosure');
  let blurCount = 0;
  btn.blur = () => { blurCount++; };

  assert.equal(content.hasClass('is-preview'), true);
  assert.equal(card.hasClass('is-expanded'), false);

  // Simulate Chromium scroll-anchoring shifting scrollTop downward when expanding via pointer tap.
  const origToggle = content.toggleClass.bind(content);
  content.toggleClass = (cls, force) => {
    origToggle(cls, force);
    if (cls === 'is-preview' && force === false) {
      bodyEl.scrollTop = 980;
    }
  };
  btn.emit('click', { detail: 1 });
  assert.equal(content.hasClass('is-preview'), false);
  assert.equal(card.hasClass('is-expanded'), true);
  assert.equal(blurCount, 1, 'pointer click should blur disclosure button so mobile WebView does not lock focus offscreen');
  assert.equal(bodyEl.scrollTop, 120, 'expand should restore scrollTop if browser scroll-anchoring jumped');

  // Keyboard collapse preserves focus (detail === 0) and pulls an above-viewport card back into view cleanly.
  bodyEl.scrollTop = 500;
  card.rectTop = -260;
  btn.emit('click', { detail: 0 });
  assert.equal(content.hasClass('is-preview'), true);
  assert.equal(card.hasClass('is-expanded'), false);
  assert.equal(blurCount, 1, 'keyboard activation should keep focus on the button');
  assert.equal(bodyEl.scrollTop, 100, 'collapse should scroll card back below sticky header (500 + (-260 - 100) - 40 = 100)');
  assert.equal(scrollButtonEl.hasClass('is-visible'), false, 'scroll indicators should refresh after collapse');

  // Focusin inside collapsed content expands, preserves scroll anchor, and applies is-expanded class.
  bodyEl.scrollTop = 180;
  card.rectTop = 150;
  content.emit('focusin');
  assert.equal(card.hasClass('is-expanded'), true);
  assert.equal(bodyEl.scrollTop, 180, 'focusin expand should preserve scroll anchor');
  stream.dispose();
});

test('MemoStream mounts disclosure inside card-body wrapper, refuses in-place replace for outsideFilter cards, and syncs scroll button on pageBy', () => {
  const { mod, observers } = loadMemoStreamHarness();
  const stream = new mod.MemoStream({ compact: false, parentComponent: new FakeComponent() });
  const mainEl = makeRoot();
  const { bodyEl, scrollButtonEl } = stream.mount(mainEl, (cb) => cb());
  bodyEl.clientHeight = 400;
  bodyEl.scrollHeight = 1400;

  // Disclosure mounts inside .memos-card-body (below .memos-card-meta) so sticky never covers card meta
  const card = bodyEl.createDiv({ cls: 'memos-card' });
  const cardBody = card.createDiv({ cls: 'memos-card-body' });
  const content = cardBody.createDiv({ cls: 'memos-card-content' });
  content.scrollHeight = 800;
  const body = content.createDiv({ cls: 'memos-markdown-body' });
  stream.attachDisclosure(new FakeComponent(), card, content, body, () => 'wrapped-card');
  observers.at(-1).trigger();
  const btn = card.querySelector('.memos-disclosure');
  assert.equal(btn.parentElement, cardBody, 'disclosure button should mount inside .memos-card-body');

  // pageBy updates back-to-top button visibility
  assert.equal(scrollButtonEl.hasClass('is-visible'), false);
  assert.equal(stream.pageBy(1), true);
  assert.equal(scrollButtonEl.hasClass('is-visible'), true);

  // outsideFilter pinned cards return false from replaceVisibleCard so cancel triggers full rerender
  const pinnedMemo = { id: 'p1', dayKey: '2026-12-01', createdAt: 1, sourcePath: 'p.md', content: 'Pinned' };
  stream.registerRenderedCard(pinnedMemo, card, new FakeComponent(), true);
  assert.equal(stream.replaceVisibleCard(pinnedMemo), false);
  stream.dispose();
});

test('MemoStream.renderStream renders filter bar, cards, empty state, and migrates disclosure keys cleanly', async () => {
  const { mod } = loadMemoStreamHarness();
  const { loadStreamStateModules } = require('./helpers/loadEntryStore.cjs');
  const { streamState: streamStateMod } = loadStreamStateModules();
  const state = new streamStateMod.StreamState(50);
  const stream = new mod.MemoStream({ compact: false, parentComponent: new FakeComponent() });
  const mainEl = makeRoot();
  const { bodyEl } = stream.mount(mainEl, (cb) => cb());

  const memo = {
    id: 'm-1',
    kind: 'memo',
    dayKey: '2026-12-27',
    createdAt: 1,
    createdLabel: '09:30',
    sourcePath: 'Memos/2026-12-27.md',
    sourceLine: 2,
    content: 'Deep stream card',
    tags: [],
  };
  const transitions = [];
  let switchedToAll = 0;
  const host = {
    streamState: state,
    getPendingInlineTarget: () => null,
    scheduleTimeout: (cb) => cb(),
    scheduleFrame: (cb) => cb(),
    isClosed: () => false,
    cardActions: {
      app: {},
      hoverParent: {},
      getSourceMode: () => 'memos',
      getSearchTerm: () => state.searchTerm,
      isClosed: () => false,
      isEditingMemo: () => false,
      renderInlineEditor() {},
      beginInlineEdit() {},
      openSourceAtLine: async () => {},
      quoteMemo() {},
      shareMemo() {},
      togglePin: async () => {},
      toggleArchive: async () => {},
      toggleDelete: async () => {},
      permanentlyDelete() {},
      saveTaskToggle: async () => true,
      afterTaskToggle: async () => {},
      onTransition: (res) => transitions.push(res),
      onSwitchToAll: () => { switchedToAll++; },
    },
  };

  // Renders filter chips + cards directly from StreamState
  state.setSearch('Deep');
  stream.renderStream(bodyEl, [memo], host);
  await Promise.resolve();
  assert.equal(bodyEl.querySelectorAll('.memos-active-filter-bar').length, 1);
  assert.equal(bodyEl.querySelectorAll('.memos-card').length, 1);
  assert.equal(bodyEl.querySelector('.memos-markdown-body').textContent, 'Deep stream card');

  // Empty state renders Search in All CTA when filters are active
  stream.renderStream(bodyEl, [], host);
  assert.equal(bodyEl.querySelectorAll('.memos-empty').length, 1);
  bodyEl.querySelector('.memos-empty-action').emit('click');
  assert.equal(switchedToAll, 1);

  // migrateDisclosureKey moves only previously expanded keys
  assert.equal(stream.migrateDisclosureKey('absent', 'next'), false);
  stream.expandedIds.add('old-key');
  assert.equal(stream.migrateDisclosureKey('old-key', 'new-key'), true);
  assert.equal(stream.expandedIds.has('old-key'), false);
  assert.equal(stream.expandedIds.has('new-key'), true);
  stream.dispose();
});
