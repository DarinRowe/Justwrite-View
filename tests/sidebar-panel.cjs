const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStreamStateModules, loadEditingModules } = require('./helpers/loadEntryStore.cjs');

function createFakeDom() {
  class FakeElement {
    constructor(tag = 'div', opts = {}) {
      this.tagName = tag.toUpperCase();
      this.classes = new Set((opts.cls || '').split(/\s+/).filter(Boolean));
      this.attrs = { ...(opts.attr || {}) };
      this.dataset = {};
      this.textContent = opts.text || '';
      this.hidden = false;
      this.disabled = false;
      this.children = [];
      this.parent = null;
      this.listeners = new Map();
      this.style = { setProperty() {} };
      for (const [k, v] of Object.entries(this.attrs)) {
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = v;
        }
      }
    }
    get isConnected() { return true; }
    createEl(tag, opts) {
      const el = new FakeElement(tag, opts);
      el.parent = this;
      this.children.push(el);
      return el;
    }
    createDiv(opts) { return this.createEl('div', opts); }
    createSpan(opts) { return this.createEl('span', opts); }
    empty() { this.children = []; }
    remove() {
      if (!this.parent) return;
      const idx = this.parent.children.indexOf(this);
      if (idx >= 0) this.parent.children.splice(idx, 1);
      this.parent = null;
    }
    after(node) {
      if (!this.parent) return;
      node.remove();
      const idx = this.parent.children.indexOf(this);
      node.parent = this.parent;
      this.parent.children.splice(idx + 1, 0, node);
    }
    setText(text) { this.textContent = text; }
    addClass(...names) { names.forEach((n) => this.classes.add(n)); }
    removeClass(...names) { names.forEach((n) => this.classes.delete(n)); }
    toggleClass(name, force) { if (force) this.classes.add(name); else this.classes.delete(name); }
    setAttribute(k, v) {
      this.attrs[k] = v;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) {
      (this.listeners.get(type) || []).forEach((fn) => fn({ preventDefault() {}, stopPropagation() {}, ...ev }));
    }
    querySelectorAll(sel) {
      const cls = sel.startsWith('.') ? sel.slice(1).split(' ')[0] : '';
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (cls && c.classes.has(cls)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }
  const body = new FakeElement('body');
  return { FakeElement, document: { body } };
}

test('MemosSidebarPanel reconciles View Filter table, tag tree ancestor expansion, and drawer state in-process', () => {
  class Component {
    constructor() { this.children = []; this.cleanups = []; }
    addChild(c) { this.children.push(c); return c; }
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.unload();
      return c;
    }
    register(fn) { this.cleanups.push(fn); }
    unload() {
      this.children.splice(0).forEach((c) => c.unload());
      this.cleanups.splice(0).forEach((fn) => fn());
    }
  }

  const dom = createFakeDom();
  const obsidian = { Component, setIcon() {}, Menu: class {}, MarkdownRenderer: { async render() {} } };
  const { StreamState } = loadStreamStateModules().streamState;
  const { memosSidebarPanel } = loadEditingModules(
    { obsidian, i18n: { t: (k) => k } },
    { document: dom.document, HTMLElement: dom.FakeElement },
  );
  const { MemosSidebarPanel, getViewFilterLabel, isAttachmentViewFilter } = memosSidebarPanel;

  // Single descriptor table covers all View Filters consistently
  assert.equal(getViewFilterLabel('has-image'), 'viewFilters.attachmentImage');
  assert.equal(getViewFilterLabel('todo'), 'viewFilters.todo');
  assert.equal(getViewFilterLabel('none'), '');
  assert.equal(isAttachmentViewFilter('has-video'), true);
  assert.equal(isAttachmentViewFilter('todo'), false);

  const state = new StreamState(50);
  state.setEntries([
    {
      id: 'm1',
      kind: 'memo',
      dayKey: '2026-12-10',
      createdAt: 1000,
      updatedAt: 1000,
      content: 'Photo ![[cat.png]] #work/proj',
      tags: ['#work/proj'],
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
    },
  ]);
  state.collapsedTagPaths.add('#work');

  const shellOwner = new Component();
  const panel = new MemosSidebarPanel({
    getApp: () => ({}),
    getStreamState: () => state,
    getSourceMode: () => 'memos',
    getShellOwner: () => shellOwner,
    renderSourceModeSwitcher: () => {},
    onTransition: (res, opts) => panel.syncTransition(res, Boolean(opts?.closeSidebar)),
    onOpenDeletedMenu: () => {},
  });

  const sidebarEl = new dom.FakeElement('div', { cls: 'memos-sidebar' });
  const overlayEl = new dom.FakeElement('div', { cls: 'memos-sidebar-overlay' });
  panel.mount(sidebarEl, overlayEl, false);

  // Collapsed ancestor #work hides child #work/proj initially
  assert.deepEqual(
    sidebarEl.querySelectorAll('.memos-filter-item').map((b) => b.dataset.tagPath),
    ['#work'],
  );

  // Selecting #work/proj through StreamState triggers tagTreeChanged and reveals child without manual refresh
  panel.open();
  assert.equal(panel.isOpen, true);
  const transition = state.selectTag('#work/proj');
  panel.syncTransition(transition, true);
  assert.equal(panel.isOpen, false);
  assert.deepEqual(
    sidebarEl.querySelectorAll('.memos-filter-item').map((b) => b.dataset.tagPath),
    ['#work', '#work/proj'],
  );

  // Expanding View Filters shows counts and updates attachment button label/count when subtype selected
  panel.toggleAllViewsExpanded(true);
  panel.syncTransition(state.selectViewFilter('has-image'), false);
  const attachBtn = sidebarEl.querySelectorAll('.memos-view-filter-button').find((b) => b.dataset.viewFilter === 'has-attachment');
  assert.equal(attachBtn.classes.has('is-active'), true);
  assert.equal(attachBtn.querySelector('.memos-view-filter-label').textContent, 'viewFilters.attachmentImage');
  assert.equal(attachBtn.querySelector('.memos-view-filter-count').textContent, '1');

  // Re-populating heatmap never leaks extra body preview popovers
  const heatmapSection = sidebarEl.querySelector('.memos-heatmap-section');
  for (let i = 0; i < 5; i++) {
    panel.populateHeatmapSection(heatmapSection, [], []);
  }
  assert.equal(dom.document.body.querySelectorAll('.memos-heatmap-preview').length, 1);
  shellOwner.unload();
  assert.equal(dom.document.body.querySelectorAll('.memos-heatmap-preview').length, 0);
});
