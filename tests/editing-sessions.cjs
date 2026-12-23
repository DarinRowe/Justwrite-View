const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs, loadEditingModules } = require('./helpers/loadEntryStore.cjs');

test('InlineEditSession atomically resets preview flag across save, cancel, source-mode switch, and clearIfMatching', async () => {
  const notices = [];
  const migrated = [];
  const replaced = [];
  let rerendered = 0;
  let afterSaves = 0;
  const savedCalls = [];

  const obsidian = {
    Notice: class { constructor(msg) { notices.push(msg); } },
    Platform: { isPhone: false },
    setIcon() {},
  };
  const { inlineEditSession } = loadEditingModules({
    obsidian,
    memoStream: { memoDisclosureKey: (m) => `${m.sourcePath}:${m.content}` },
  });
  const { InlineEditSession } = inlineEditSession;

  const memo = { id: 'm1', kind: 'memo', sourcePath: '2026-12-10.md', content: 'Hello\nWorld' };
  const journal = { id: 'j1', kind: 'journal', sourcePath: '2026-12-10.md', content: '## Summary\nGood day' };

  const session = new InlineEditSession({
    getRootContainer: () => null,
    createEditorHost: () => ({}),
    saveMemo: async (entry, content) => { savedCalls.push(['memo', entry.id, content]); return true; },
    saveJournal: async (entry, content) => { savedCalls.push(['journal', entry.id, content]); return true; },
    migrateExpandedDisclosureKey: (oldKey, nextKey) => migrated.push([oldKey, nextKey]),
    replaceVisibleCard: (entry) => { replaced.push(entry.id); return true; },
    rerenderStream: () => { rerendered++; },
    afterSave: async () => { afterSaves++; },
    scheduleTimeout: (cb) => cb(),
  });

  // 1. Save with preview enabled must reset isPreview to false and migrate Disclosure Key
  session.begin(memo);
  assert.equal(session.isActive(), true);
  session.isPreview = true;
  session.value = 'Hello\r\nUpdated  \n';
  await session.save();
  assert.equal(session.isActive(), false);
  assert.equal(session.isPreview, false);
  assert.equal(session.value, '');
  assert.equal(afterSaves, 1);
  assert.deepEqual(savedCalls[0], ['memo', 'm1', 'Hello\r\nUpdated  \n']);
  assert.deepEqual(migrated[0], ['2026-12-10.md:Hello\nWorld', '2026-12-10.md:Hello\nUpdated  ']);

  // 2. Unchanged CRLF/whitespace-only edit normalizes via parser.normalizeMemoBody and cancels cleanly without saving
  session.begin(memo);
  session.isPreview = true;
  session.value = '\nHello\r\nWorld\n\n';
  await session.save();
  assert.equal(savedCalls.length, 1);
  assert.equal(session.isActive(), false);
  assert.equal(session.isPreview, false);

  // 3. clearIfMatching (archive/delete) resets isPreview too
  session.begin(memo);
  session.isPreview = true;
  assert.equal(session.clearIfMatching(journal), false);
  assert.equal(session.isActive(), true);
  assert.equal(session.clearIfMatching(memo), true);
  assert.equal(session.isActive(), false);
  assert.equal(session.isPreview, false);

  // 4. Switching Source Mode away from edited kind resets all inline-edit fields
  session.begin(journal);
  session.isPreview = true;
  session.handleSourceModeChange('all');
  assert.equal(session.isActive(), true);
  session.handleSourceModeChange('memos');
  assert.equal(session.isActive(), false);
  assert.equal(session.isPreview, false);

  // 5. Stray click outside preserves dirty edits and cancels clean ones
  session.begin(memo);
  session.value = 'Dirty draft';
  session.handleOutsideClick({ target: { closest: () => null } });
  assert.equal(session.isActive(), true);
  session.value = memo.content;
  session.handleOutsideClick({ target: { closest: () => null } });
  assert.equal(session.isActive(), false);
  assert.equal(rerendered, 0);
  assert.ok(replaced.length >= 2);
});

test('MemoComposer routes writes by Source Mode, updates Journal placeholders, quotes, and clears drafts directly', async () => {
  const notices = [];
  const calls = [];
  const conceptChanges = [];
  const menuActions = [];
  class Menu {
    constructor() { menuActions.length = 0; }
    addItem(build) { build(this); }
    setUseNativeMenu() { return this; }
    setTitle() { return this; }
    setChecked() { return this; }
    setIcon() { return this; }
    onClick(action) { menuActions.push(action); }
    showAtPosition() {}
  }
  let sourceMode = 'journal';
  let savedConcept = undefined;
  let afterSaves = 0;

  const obsidian = {
    Notice: class { constructor(msg) { notices.push(msg); } },
    Platform: { isPhone: true }, Menu,
    setIcon() {},
  };
  const { memoComposer } = loadEditingModules({ obsidian });
  const { MemoComposer } = memoComposer;

  const makeEl = (cls = '') => ({
    classes: new Set(cls ? cls.split(' ') : []),
    dataset: {},
    hidden: false,
    textContent: '',
    value: '',
    placeholder: '',
    disabled: false,
    children: [],
    getBoundingClientRect() { return {left: 0, bottom: 0}; },
    createEl(tag, opts) {
      const el = makeEl(opts?.cls);
      this.children.push(el);
      return el;
    },
    createSpan(opts) { return this.createEl('span', opts); },
    createDiv(opts) { return this.createEl('div', opts); },
    addEventListener(event, callback) { this[event] = callback; },
    toggleClass(name, force) { if (force) this.classes.add(name); else this.classes.delete(name); },
    setAttribute() {},
    focus() {},
    setSelectionRange() {},
    querySelector(sel) {
      const name = sel.startsWith('.') ? sel.slice(1) : sel;
      for (const c of this.children) {
        if (c.classes.has(name)) return c;
        const found = c.querySelector(sel);
        if (found) return found;
      }
      return null;
    },
    querySelectorAll() { return []; },
  });

  const root = makeEl('memos-composer is-collapsed');
  const collapsedBar = makeEl('memos-composer-collapsed-bar');
  collapsedBar.dataset.placeholder = 'view.quickCaptureJournal';
  const collapsedIcon = makeEl('memos-composer-collapsed-icon');
  const collapsedText = makeEl('memos-composer-collapsed-text');
  const collapsedClear = makeEl('memos-composer-collapsed-clear');
  const footerClear = makeEl('memos-composer-clear');
  const textarea = makeEl('memos-composer-input');
  root.children.push(collapsedBar, collapsedIcon, collapsedText, collapsedClear, footerClear, textarea);

  const wrapper = makeEl('root');
  wrapper.children.push(root);

  let saveOk = false;
  let openedDay;
  const composer = new MemoComposer({
    getSourceMode: () => sourceMode,
    getSourcePath: () => '2026-12-10.md',
    getRootContainer: () => wrapper,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => savedConcept,
    onJournalConceptChange: (concept) => { savedConcept = concept; conceptChanges.push(concept); },
    createEditorHost: () => ({}),
    saveMemo: async (content) => { calls.push(['memo', content]); return true; },
    saveJournal: async (concept, content, day) => {
      if (saveOk) calls.push(['journal', concept, content, day]);
      return saveOk;
    },
    getJournalToday: () => new Date('2026-01-01T01:00:00Z'),
    openJournal: async (day) => { openedDay = day; },
    afterSave: async () => { afterSaves++; },
    scheduleTimeout: (cb) => cb(),
  });

  // Phone defaults collapsed
  assert.equal(composer.isExpanded, false);

  // Concept switching updates textarea placeholder directly
  composer.setJournalConcept('Done');
  assert.equal(textarea.placeholder, 'view.journalPlaceholderDone');
  assert.deepEqual(conceptChanges, ['Done']);

  // Quoting a memo populates draft, expands composer, and updates collapsed draft snippet
  composer.quote({ kind: 'memo', dayKey: '2026-12-10', createdLabel: '09:30', content: 'Shipped deep module' });
  assert.equal(composer.isExpanded, true);
  assert.equal(root.classes.has('has-draft'), true);
  assert.equal(collapsedText.textContent, 'view.draftPrefix:2026-12-10 09:30');
  assert.equal(collapsedClear.hidden, false);

  composer.renderJournalHeader(root);
  const date = root.querySelector('.memos-journal-date');
  const shortcut = root.querySelector('.memos-journal-day');
  assert.equal(date.value, '2026-01-01');
  shortcut.click();
  menuActions[1]();
  assert.equal(date.value, '2025-12-31');
  root.querySelector('.memos-journal-open-ghost').click();
  assert.equal(openedDay, date.value);
  shortcut.click();
  menuActions[2]();
  assert.equal(date.value, '2025-12-30');
  assert.equal(root.querySelector('.memos-journal-day-label').textContent, 'view.dayTwoDaysAgo');
  shortcut.click();
  menuActions[3]();
  assert.equal(date.value, '2025-12-29');
  assert.equal(root.querySelector('.memos-journal-day-label').textContent, 'view.dayThreeDaysAgo');
  shortcut.click();
  menuActions[0]();
  assert.equal(date.value, '2026-01-01');
  date.value = '2025-12-25';
  date.change();
  const draft = composer.value;
  await composer.save();
  assert.equal(composer.value, draft);
  assert.equal(composer.journalDay, '2025-12-25');
  saveOk = true;

  // Saving in journal mode routes to saveJournal and collapses back on phone
  await composer.save();
  assert.equal(calls[0][0], 'journal');
  assert.equal(calls[0][1], 'Done');
  assert.equal(calls[0][3], '2025-12-25');
  assert.equal(date.value, '2026-01-01');
  assert.equal(composer.value, '');
  assert.equal(composer.isExpanded, false);
  assert.equal(afterSaves, 1);

  // Saving in 'all' mode routes to saveMemo
  sourceMode = 'all';
  composer.value = 'All-mode memo';
  await composer.save();
  assert.deepEqual(calls[1], ['memo', 'All-mode memo']);
  assert.equal(notices.at(-1), 'notices.savedToToday');
});

test('i18n unifies all save/submit button labels to Save / 保存 across memos, journal, and inline editing', () => {
  const i18n = loadTs('src/i18n/index.ts');
  i18n.setLocale('en');
  assert.equal(i18n.t('view.save'), 'Save');
  assert.equal(i18n.t('view.saveMemo'), 'Save');
  assert.equal(i18n.t('view.saveJournal'), 'Save');

  i18n.setLocale('zh-CN');
  assert.equal(i18n.t('view.save'), '保存');
  assert.equal(i18n.t('view.saveMemo'), '保存');
  assert.equal(i18n.t('view.saveJournal'), '保存');
});

test('switching card or mode cannot replace a dirty or saving inline draft', () => {
  const { inlineEditSession } = loadEditingModules({ obsidian: { Notice: class {} } });
  const s = new inlineEditSession.InlineEditSession({ replaceVisibleCard: () => true });
  const a = { id: 'a', kind: 'memo', content: 'original' };
  s.begin(a);
  s.value = 'new draft';
  s.begin({ ...a });
  s.begin({ ...a, id: 'b' });
  assert.equal(s.handleSourceModeChange('journal'), false);
  assert.equal(s.handleSourceModeChange('all'), true);
  assert.equal(s.value, 'new draft');
  assert.equal(s.target, a);
  s.value = a.content;
  s.isSaving = true;
  assert.equal(s.handleSourceModeChange('journal'), false);
  s.isSaving = false;
  assert.equal(s.handleSourceModeChange('journal'), true);
  assert.equal(s.target, null);
});

test('pasting an image cannot overwrite typing during an asynchronous attachment write', async () => {
  const { handleImagePaste } = loadTs('src/editor/memoEditor.ts', {
    obsidian: { Notice: class {} }, '../i18n': { t: key => key },
    '../utils/embed': { buildAttachmentEmbedLink: () => '![[image.png]]' },
  }, { Event });
  const host = {
    app: { fileManager: { getAvailablePathForAttachment: async () => 'image.png' }, vault: { createBinary: async () => ({}) } },
    getImageEmbedStyle: () => 'wikilink',
  };
  const input = { value: 'A', selectionStart: 1, selectionEnd: 1, isConnected: true,
    setRangeText(text, start, end) { this.value = this.value.slice(0, start) + text + this.value.slice(end); },
    dispatchEvent() {},
  };
  const image = { type: 'image/png', arrayBuffer: async () => new ArrayBuffer(0) };
  const paste = { preventDefault() {}, clipboardData: { items: [{ type: image.type, getAsFile: () => image }] } };
  const pending = handleImagePaste(host, paste, input, 'note.md');
  input.value = 'AB';
  input.selectionStart = input.selectionEnd = 2;
  await pending;
  assert.equal(input.value, 'AB![[image.png]]');
});
