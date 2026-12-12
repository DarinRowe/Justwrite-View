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
  let sourceMode = 'journal';
  let savedConcept = undefined;
  let afterSaves = 0;

  const obsidian = {
    Notice: class { constructor(msg) { notices.push(msg); } },
    Platform: { isPhone: true },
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

  const composer = new MemoComposer({
    getSourceMode: () => sourceMode,
    getSourcePath: () => '2026-12-10.md',
    getRootContainer: () => wrapper,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => savedConcept,
    onJournalConceptChange: (concept) => { savedConcept = concept; conceptChanges.push(concept); },
    createEditorHost: () => ({}),
    saveMemo: async (content) => { calls.push(['memo', content]); return true; },
    saveJournal: async (concept, content) => { calls.push(['journal', concept, content]); return true; },
    openTodayJournal: async () => {},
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

  // Saving in journal mode routes to saveJournal and collapses back on phone
  await composer.save();
  assert.equal(calls[0][0], 'journal');
  assert.equal(calls[0][1], 'Done');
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
