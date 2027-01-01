const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs, loadEntryCoordinator } = require('./helpers/loadEntryStore.cjs');

const { MobileEntry } = loadTs('src/ui/mobileEntry.ts', {
  obsidian: { setIcon() {} },
  '../types': { VIEW_TYPE_MEMOS: 'memos-view' },
  '../i18n': { t: key => key },
});

function leaf(type, pinned = false) {
  return { view: { getViewType: () => type }, getViewState: () => ({ pinned }) };
}

function setup({ starting = true, auto = false, current = leaf('markdown'), existing } = {}) {
  const events = {};
  const calls = [];
  const button = { remove() { calls.push('removed'); } };
  const workspace = {
    containerEl: { createEl() { calls.push('created'); return button; } },
    onLayoutReady(fn) { events.ready = fn; },
    on(name, fn) { events[name] = fn; },
    getMostRecentLeaf: () => current,
    getLeavesOfType: () => existing ? [existing] : [],
    getLeaf(mode) { calls.push(mode); return leaf('empty'); },
    async revealLeaf(target) { calls.push(target); current = target; },
  };
  const plugin = {
    app: { workspace },
    settings: { mobileShowButton: true, mobileOpenOnStartup: auto },
    register(fn) { events.unload = fn; },
    registerDomEvent(el, name, fn) { events[name] = fn; },
    registerEvent() {},
    async activateMemosView(path, target) { calls.push(target); current = leaf('memos-view'); },
  };
  const entry = new MobileEntry(plugin, starting);
  return { plugin, button, calls, events, entry, select(next) { current = next; events['active-leaf-change'](); } };
}

test('mobile button keeps the current note open, ignores double taps and follows active tabs', async () => {
  const s = setup();
  s.events.ready();
  assert.deepEqual(s.calls, ['created']);
  assert.equal(s.button.hidden, false);
  const activate = s.plugin.activateMemosView;
  let finish;
  s.plugin.activateMemosView = (...args) => new Promise(resolve => {
    finish = () => resolve(activate(...args));
  });
  s.events.click();
  s.events.click();
  assert.deepEqual(s.calls, ['created', 'tab']);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.calls.length, 3);
  assert.equal(s.calls[1], 'tab');
  assert.equal(s.button.hidden, true);
  s.select(leaf('markdown'));
  assert.equal(s.button.hidden, false);
  s.plugin.settings.mobileShowButton = false;
  s.entry.refresh();
  assert.equal(s.button.hidden, true);
  s.events.unload();
  assert.equal(s.calls.at(-1), 'removed');
});

test('startup waits for layout, reveals the restored tab once and skips plugin reloads', async () => {
  const existing = leaf('memos-view');
  const s = setup({ auto: true, existing });
  assert.deepEqual(s.calls, []);
  s.events.ready();
  await new Promise(resolve => setImmediate(resolve));
  s.events['layout-change']();
  await s.entry.open();
  assert.deepEqual(s.calls, ['created', existing]);
  const reload = setup({ starting: false, auto: true });
  reload.events.ready();
  assert.deepEqual(reload.calls, ['created']);
  const cancelled = setup({ auto: true });
  cancelled.events.unload();
  cancelled.events.ready();
  assert.deepEqual(cancelled.calls, []);
});

test('settings shortcut works without a floating button and reuses only unpinned empty tabs', async () => {
  for (const pinned of [false, true]) {
    const current = leaf('empty', pinned);
    const s = setup({ current });
    s.plugin.settings.mobileShowButton = false;
    s.events.ready();
    assert.equal(s.button.hidden, true);
    await s.entry.open();
    assert.equal(s.calls.includes('tab'), pinned);
    assert.equal(s.calls.includes(current), !pinned);
  }
});

test('mobile commands preserve notes and use the active view for explicit journal requests', async () => {
  const { plugin, entry, events, calls } = setup();
  class View {
    getViewType() { return 'memos-view'; }
    setSourceMode(mode) { this.mode = mode; }
  }
  const entryCoordinator = loadEntryCoordinator({
    obsidian: { Plugin: class {} },
    MemosView: View,
    types: { VIEW_TYPE_MEMOS: 'memos-view' },
  });
  const Plugin = loadTs('src/main.ts', {
    obsidian: { Plugin: class {} },
    './settings': { DEFAULT_SETTINGS: {} },
    './wechat/wechatPlugin': { WechatIntegration: class {} },
    './memos/entryCoordinator': entryCoordinator,
    './memos/ui/memosView': { MemosView: View },
    './types': { VIEW_TYPE_MEMOS: 'memos-view' },
  }).default;
  plugin.mobileEntry = entry;
  Object.defineProperty(plugin, 'coordinator', Object.getOwnPropertyDescriptor(Plugin.prototype, 'coordinator'));
  plugin.activateMemosView = Plugin.prototype.activateMemosView;
  const tab = { view: {}, async setViewState(state) { this.state = state; this.view = new View(); } };
  plugin.app.workspace.getLeaf = mode => { assert.equal(mode, 'tab'); return tab; };
  events.ready();
  await plugin.activateMemosView();
  assert.equal(calls.at(-1), tab);
  await plugin.activateMemosView(undefined, undefined, 'journal');
  assert.equal(tab.view.mode, 'journal');
  assert.equal(calls.length, 3);
});

test('a deferred open cannot reveal a tab after unload, and only the active bound note switches', async () => {
  class MarkdownView { constructor() { this.file = { path: 'Bound.md' }; } }
  const entryCoordinator = loadEntryCoordinator({
    obsidian: { Plugin: class {}, MarkdownView },
    types: { VIEW_TYPE_MEMOS: 'memos-view' },
    pathUtil: { normalizeBoundPath: path => path },
  });
  const Plugin = loadTs('src/main.ts', {
    obsidian: { Plugin: class {}, MarkdownView },
    './settings': { DEFAULT_SETTINGS: { boundFilePath: 'Bound.md' } },
    './wechat/wechatPlugin': { WechatIntegration: class {} },
    './memos/entryCoordinator': entryCoordinator,
    './memos/ui/memosView': { MemosView: class {} },
    './types': { VIEW_TYPE_MEMOS: 'memos-view' },
  }).default;
  const plugin = new Plugin();
  let active, switched, revealed = false;
  const target = { view: new MarkdownView(), async setViewState() { switched = this; } };
  plugin.app = { workspace: { getMostRecentLeaf: () => active, revealLeaf() { revealed = true; } } };
  await plugin.coordinator.handleFileOpen(target.view.file);
  assert.equal(switched, undefined);
  active = target;
  const pending = plugin.coordinator.handleFileOpen(target.view.file);
  plugin.unloading = true;
  await pending;
  assert.equal(switched, target);
  assert.equal(revealed, false);
});

test('mobile launcher CSS adapts to Android native chrome, iOS phones, and tablets via Obsidian safe-area tokens', () => {
  const fs = require('node:fs');
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.match(css, /body\.is-mobile\s+button\.justwrite-mobile-launcher\s*\{[^}]*var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+button\.justwrite-mobile-launcher\s*\{[^}]*inset-inline-end:\s*calc\(var\(--safe-area-inline-end,\s*var\(--safe-area-inset-right,\s*env\(safe-area-inset-right,\s*0px\)\)\)\s*\+\s*20px\)/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+button\.justwrite-mobile-launcher\s*\{[^}]*bottom:\s*calc\(\s*var\(--navbar-bottom-offset,\s*calc\(var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)\s*\+\s*16px\)\)\s*\+\s*var\(--navbar-height,\s*64px\)\s*\+\s*8px\s*\)/);
  assert.match(css, /body\.is-mobile\.is-ios\.is-phone\s+button\.justwrite-mobile-launcher\s*\{[^}]*inset-inline-end:\s*max\(28px,\s*var\(--safe-area-inline-end,/);
  assert.match(css, /body\.is-mobile\.is-tablet\s+button\.justwrite-mobile-launcher\s*\{[^}]*bottom:\s*calc\(var\(--safe-area-inset-bottom,/);
});

test('mobile back-to-top reserves a toolbar slot outside the reading area', () => {
  const css = require('node:fs').readFileSync('styles.css', 'utf8');
  assert.match(css, /\.memos-topbar\s+\.memos-back-to-top:not\(\.is-visible\)\s*\{[^}]*visibility:\s*hidden/);
  assert.match(css, /\.memos-back-to-top:not\(\.memos-topbar-icon-button\)\s*\{[^}]*position:\s*absolute/);
  assert.doesNotMatch(css, /\.memos-back-to-top(?:\.is-visible)?\s*\{[^}]*(?:position:\s*absolute|transform:\s*translate)/);
});

test('iPad tablet and mobile touch-scroll CSS keep topbar visible, avoid content-visibility scroll traps, and style sticky disclosure', () => {
  const fs = require('node:fs');
  const css = fs.readFileSync('styles.css', 'utf8');
  assert.doesNotMatch(css, /body\.is-mobile\s+\.memos-shell:not\(\.is-compact\)\s+\.memos-main-header:has\(\.memos-composer:not\(\.is-collapsed\)\)/);
  assert.match(css, /body\.is-mobile\.is-phone\s+\.memos-shell:not\(\.is-compact\)\s+\.memos-main-header:has\(\.memos-composer:not\(\.is-collapsed\)\)\s+\.memos-topbar/);
  assert.match(css, /body\.is-mobile\.is-phone\s+\.memos-shell\.is-composer-expanded\s+\.memos-sticky-day-head/);
  assert.doesNotMatch(css, /body\.is-mobile:has\(/);
  assert.doesNotMatch(css, /\.memos-shell:has\(/);
  assert.doesNotMatch(css, /\.memos-card-content\.is-preview\s*\{[^}]*mask-image:/);
  assert.match(css, /body\.is-mobile\.is-tablet\s+\.memos-shell\s+button\.memos-heatmap-cell\s*\{[^}]*padding:\s*0/);
  assert.match(css, /body\.is-mobile\.is-tablet\s+\.memos-shell\s+button\.memos-tool-button\s*\{[^}]*padding:\s*0/);
  assert.match(css, /body\.is-mobile\.is-tablet\s+\.memos-shell\s+button\.memos-menu-button\s*\{[^}]*padding:\s*0/);
  assert.match(css, /body\.is-mobile\.is-tablet\s+\.memos-shell\s+button\.memos-status-all-toggle\s*\{[^}]*padding:\s*0/);
  // Long-card touch scrolling safety: no content-visibility display locking, no layout containment on scrollers,
  // and no ancestor touch-action: pan-y that would block horizontal pre/table/toolbar scrolling or pinch-zoom
  assert.doesNotMatch(css, /content-visibility:\s*auto/);
  assert.match(css, /\.workspace-leaf-content\[data-type="memos-view"\]\s+\.view-content[^}]*flex:\s*1\s+1\s+0;\s*height:\s*auto;\s*min-height:\s*0/);
  assert.match(css, /\.memos-layout\s*\{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.memos-main-body\s*\{[^}]*overscroll-behavior-y:\s*contain[^}]*padding:\s*0/);
  assert.doesNotMatch(css, /\.memos-main-body\s*\{[^}]*(?:contain:\s*layout|touch-action:\s*pan-y)/);
  assert.doesNotMatch(css, /\.memos-sidebar\s*\{[^}]*(?:contain:\s*layout|touch-action:\s*pan-y)/);
  assert.match(css, /\.memos-sticky-day-head\s*\{[^}]*z-index:\s*4/);
  assert.match(css, /\.memos-card:not\(\.is-editing\)\s*\{[^}]*contain:\s*style/);
  assert.match(css, /\.memos-disclosure\s*\{[^}]*height:\s*auto[^}]*margin:\s*10px\s+0\s+0\s+auto[^}]*color:\s*var\(--text-accent\)\s*!important/);
  assert.match(css, /\.memos-card\.is-expanded\s+\.memos-disclosure\s*\{[^}]*position:\s*sticky[^}]*background:\s*var\(--background-primary\)\s*!important/);
  assert.doesNotMatch(css, /\.memos-card\.is-expanded\s+\.memos-disclosure:hover\s*\{[^}]*background:\s*var\(--background-modifier-hover\)/);
  assert.match(css, /@media\s*\(hover:\s*hover\)\s*\{[\s\S]*?\.memos-card\.is-expanded\s+\.memos-disclosure:hover/);
  assert.match(css, /body\.is-mobile\.is-android\.is-phone\s+\.memos-shell:not\(\.is-compact\)\s+\.memos-card\.is-expanded\s+\.memos-disclosure/);
});
