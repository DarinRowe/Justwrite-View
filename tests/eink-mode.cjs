const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { loadTs } = require('./helpers/loadEntryStore.cjs');

test('EinkModeController stores per-device state in localStorage and cleans up body class on unload', () => {
  const local = new Map();
  const classes = new Set();
  const cleanups = [];
  const changes = [];
  const doc = {
    body: {
      classList: {
        contains: (cls) => classes.has(cls),
        toggle: (cls, force) => (force ? classes.add(cls) : classes.delete(cls)),
        remove: (cls) => classes.delete(cls),
      },
    },
  };
  const plugin = {
    app: {
      loadLocalStorage: (k) => local.get(k) ?? null,
      saveLocalStorage: (k, v) => local.set(k, v),
    },
    register: (fn) => cleanups.push(fn),
  };

  const deviceStorage = loadTs('src/utils/deviceStorage.ts', {});
  const mod = loadTs('src/ui/einkMode.ts', { '../utils/deviceStorage': deviceStorage });
  const controller = new mod.EinkModeController(plugin, doc, (v) => changes.push(v));
  assert.equal(controller.isEnabled(), false);
  assert.equal(mod.isEinkModeActive(doc), false);

  assert.equal(controller.toggle(), true);
  assert.equal(local.get(mod.EINK_MODE_STORAGE_KEY), '1');
  assert.equal(mod.isEinkModeActive(doc), true);
  assert.deepEqual(changes, [true]);

  // Reloading restores local preference without touching data.json
  const controller2 = new mod.EinkModeController(plugin, doc);
  assert.equal(controller2.isEnabled(), true);

  // Unload removes body class cleanly
  while (cleanups.length) cleanups.pop()();
  assert.equal(mod.isEinkModeActive(doc), false);
});

test('MemoStream omits pager bar UI, supports hardware pageBy with auto-load, and uses instant scroll in E-ink mode', () => {
  const classes = new Set(['justwrite-eink-mode']);
  const doc = { body: { classList: { contains: (c) => classes.has(c) } } };
  const scrollCalls = [];
  class Component {
    addChild(c) { return c; }
    removeChild() {}
    register() {}
    unload() {}
  }
  class El {
    constructor(cls = '', parent = null) {
      this.cls = cls;
      this.parentElement = parent;
      this.ownerDocument = doc;
      this.children = [];
      this.listeners = new Map();
      this.classes = new Set(cls.split(' ').filter(Boolean));
      this.isConnected = true;
      this.scrollTop = 0;
      this.clientHeight = 500;
      this.scrollHeight = 1400;
      this.textContent = '';
    }
    createDiv({ cls = '' } = {}) { const c = new El(cls, this); this.children.push(c); return c; }
    createSpan({ cls = '', text = '' } = {}) { const c = new El(cls, this); c.textContent = text; this.children.push(c); return c; }
    createEl(_tag, { cls = '', text = '' } = {}) { const c = new El(cls, this); c.textContent = text; this.children.push(c); return c; }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    hasClass(c) { return this.classes.has(c); }
    toggleClass(c, force) { if (force) this.classes.add(c); else this.classes.delete(c); }
    scrollTo(opts) { scrollCalls.push(opts); }
    getBoundingClientRect() { return { top: 0 }; }
    querySelector(sel) {
      const cls = sel.replace(/^\./, '');
      const walk = (node) => {
        for (const child of node.children) {
          if (child.classes.has(cls)) return child;
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(this);
    }
    click() { this.listeners.get('click')?.(); }
  }

  const deviceStorage = loadTs('src/utils/deviceStorage.ts', {});
  const einkMod = loadTs('src/ui/einkMode.ts', { '../utils/deviceStorage': deviceStorage });
  const { MemoStream } = loadTs('src/memos/ui/memoStream.ts', {
    obsidian: { Component, setIcon() {} },
    '../../i18n': { t: (k) => k, isZhLocale: () => false },
    '../../ui/einkMode': einkMod,
  }, {});

  const stream = new MemoStream({ compact: false, parentComponent: new Component() });
  const mainEl = new El('memos-main');
  const { bodyEl, scrollButtonEl } = stream.mount(mainEl, (cb) => cb());

  assert.equal(mainEl.querySelector('.memos-eink-pager'), null, 'does not mount pager bar UI');

  // Hardware PageDown advances by floor(500 * 0.88) = 440px
  assert.equal(stream.pageBy(1), true);
  assert.equal(bodyEl.scrollTop, 440);
  assert.equal(stream.pageBy(-1), true);
  assert.equal(bodyEl.scrollTop, 0);
  assert.equal(stream.pageBy(-1), false);

  // Hardware PageDown at bottom auto-loads more
  bodyEl.scrollTop = 900;
  let loadedMore = false;
  const loadMoreBtn = bodyEl.createEl('button', { cls: 'memos-load-more-button' });
  loadMoreBtn.addEventListener('click', () => {
    loadedMore = true;
    bodyEl.scrollHeight = 2200;
  });
  assert.equal(stream.pageBy(1), true);
  assert.equal(loadedMore, true);
  assert.equal(bodyEl.scrollTop, 1340);

  // Back-to-top scroll button uses instant behavior in E-ink mode
  scrollButtonEl.click();
  assert.equal(scrollCalls.at(-1)?.behavior, 'auto');

  // Outside E-ink mode, back-to-top uses smooth scrolling
  classes.delete('justwrite-eink-mode');
  scrollButtonEl.click();
  assert.equal(scrollCalls.at(-1)?.behavior, 'smooth');
});

test('styles.css implements high-contrast monochrome E-ink mode with zero motion and monochrome back-to-top', () => {
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.doesNotMatch(css, /\.memos-eink-pager/);
  assert.match(css, /body\.justwrite-eink-mode\s+\.memos-shell,\s*body\.justwrite-eink-mode\s+\.memos-shell\s*\*/);
  assert.match(css, /transition:\s*none\s*!important;\s*animation:\s*none\s*!important;/);
  assert.match(css, /body\.justwrite-eink-mode\s+\.memos-heatmap-level-4/);
  assert.match(css, /body\.justwrite-eink-mode\s+\.memos-back-to-top\s*\{/);
});

test('MemoComposer defaults to collapsed and collapses after save in E-ink mode even on tablet/desktop', async () => {
  const classes = new Set(['justwrite-eink-mode']);
  const doc = { body: { classList: { contains: (c) => classes.has(c) } } };
  const rootEl = {
    ownerDocument: doc,
    classes: new Set(),
    toggleClass(c, f) { if (f) this.classes.add(c); else this.classes.delete(c); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  const deviceStorage = loadTs('src/utils/deviceStorage.ts', {});
  const einkMod = loadTs('src/ui/einkMode.ts', { '../utils/deviceStorage': deviceStorage });
  const editorMod = { lockEditorControls: () => () => {} };
  const editorSession = loadTs('src/editor/editorSession.ts', { './memoEditor': editorMod });
  const { MemoComposer } = loadTs('src/memos/ui/memoComposer.ts', {
    obsidian: { Component: class {}, Menu: class {}, Notice: class {}, Platform: { isPhone: false }, setIcon() {} },
    '../../i18n': { t: (k) => k },
    '../core/journalCapture': { DEFAULT_JOURNAL_HEADINGS: [] },
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
    '../../ui/einkMode': einkMod,
  }, { document: doc });

  let collapseEvents = [];
  const composer = new MemoComposer({
    getSourceMode: () => 'memos',
    getSourcePath: () => '2026-12-23.md',
    getRootContainer: () => rootEl,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => undefined,
    onJournalConceptChange() {},
    createEditorHost: () => ({}),
    saveMemo: async () => true,
    saveJournal: async () => true,
    openJournal: async () => {},
    getJournalToday: () => new Date('2026-12-23T00:00:00Z'),
    onCollapseChange: (c) => collapseEvents.push(c),
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });

  // Tablet/desktop with E-ink active defaults collapsed
  assert.equal(composer.isExpanded, false);

  // Expanding and saving collapses composer back to keep reading space clear
  composer.setCollapsed(false);
  assert.equal(composer.isExpanded, true);
  composer.value = 'E-ink quick note';
  await composer.save();
  assert.equal(composer.isExpanded, false);
  assert.deepEqual(collapseEvents, [false, true]);

  // Turning off E-ink mode restores desktop expanded default, while mobile tablets still default collapsed
  classes.delete('justwrite-eink-mode');
  const desktopComposer = new MemoComposer({
    getSourceMode: () => 'memos',
    getSourcePath: () => '2026-12-23.md',
    getRootContainer: () => rootEl,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => undefined,
    onJournalConceptChange() {},
    createEditorHost: () => ({}),
    saveMemo: async () => true,
    saveJournal: async () => true,
    openJournal: async () => {},
    getJournalToday: () => new Date('2026-12-23T00:00:00Z'),
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });
  assert.equal(desktopComposer.isExpanded, true);

  const { MemoComposer: TabletComposer } = loadTs('src/memos/ui/memoComposer.ts', {
    obsidian: { Component: class {}, Menu: class {}, Notice: class {}, Platform: { isMobile: true, isPhone: false }, setIcon() {} },
    '../../i18n': { t: (k) => k },
    '../core/journalCapture': { DEFAULT_JOURNAL_HEADINGS: [] },
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
    '../../ui/einkMode': einkMod,
  }, { document: doc });
  const tabletComposer = new TabletComposer({
    getSourceMode: () => 'memos',
    getSourcePath: () => '2026-12-23.md',
    getRootContainer: () => rootEl,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => undefined,
    onJournalConceptChange() {},
    createEditorHost: () => ({}),
    saveMemo: async () => true,
    saveJournal: async () => true,
    openJournal: async () => {},
    getJournalToday: () => new Date('2026-12-23T00:00:00Z'),
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });
  assert.equal(tabletComposer.isExpanded, false);
});
