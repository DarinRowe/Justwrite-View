const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs } = require('./helpers/loadEntryStore.cjs');

function loadDraftStore(extraGlobals = {}) {
  const deviceStorage = loadTs('src/utils/deviceStorage.ts', {}, extraGlobals);
  return loadTs('src/memos/core/draftStore.ts', { '../../utils/deviceStorage': deviceStorage }, extraGlobals);
}

function loadEditorSession(memoEditor = { lockEditorControls: () => () => {}, autosizeTextarea() {} }, extraGlobals = {}) {
  return loadTs('src/editor/editorSession.ts', { './memoEditor': memoEditor }, extraGlobals);
}

test('draftStore persists composer and inline drafts per scope with TTL and empty cleanup', () => {
  const storage = new Map();
  const app = {
    loadLocalStorage: (k) => storage.get(k) ?? null,
    saveLocalStorage: (k, v) => {
      if (v === null) storage.delete(k);
      else storage.set(k, v);
    },
  };
  const store = loadDraftStore();
  const t0 = 1_700_000_000_000;

  // Main vs sidebar isolation + valid journalDay
  store.saveComposerDraft(app, 'main', { value: 'Main draft text', journalDay: '2026-12-27' }, t0);
  store.saveComposerDraft(app, 'sidebar', { value: 'Sidebar draft' }, t0);
  assert.deepEqual({ ...store.loadComposerDraft(app, 'main', t0 + 1000) }, {
    value: 'Main draft text',
    journalDay: '2026-12-27',
    updatedAt: t0,
  });
  assert.deepEqual({ ...store.loadComposerDraft(app, 'sidebar', t0 + 1000) }, {
    value: 'Sidebar draft',
    journalDay: undefined,
    updatedAt: t0,
  });

  // Expired draft is cleared automatically
  assert.equal(store.loadComposerDraft(app, 'main', t0 + store.DRAFT_TTL_MS + 1), null);
  assert.equal(storage.has(`${store.COMPOSER_DRAFT_KEY_PREFIX}main`), false);

  // Whitespace-only draft clears storage
  store.saveComposerDraft(app, 'sidebar', { value: '   \n\t ' }, t0);
  assert.equal(store.loadComposerDraft(app, 'sidebar', t0), null);
  assert.equal(storage.has(`${store.COMPOSER_DRAFT_KEY_PREFIX}sidebar`), false);

  // Inline edit draft skips unmodified content, persists modified content, and respects TTL
  store.saveInlineEditDraft(app, 'main', {
    editingId: 'k1',
    sourcePath: '2026-12-27.md',
    kind: 'journal',
    value: 'same',
    originalContent: 'same',
  }, t0);
  assert.equal(store.loadInlineEditDraft(app, 'main', t0), null);

  store.saveInlineEditDraft(app, 'main', {
    editingId: 'k1',
    sourcePath: '2026-12-27.md',
    kind: 'journal',
    value: 'edited body',
    originalContent: 'same',
  }, t0);
  assert.deepEqual({ ...store.loadInlineEditDraft(app, 'main', t0 + 5000) }, {
    editingId: 'k1',
    sourcePath: '2026-12-27.md',
    kind: 'journal',
    value: 'edited body',
    originalContent: 'same',
    updatedAt: t0,
  });
  assert.equal(store.loadInlineEditDraft(app, 'main', t0 + store.DRAFT_TTL_MS + 1), null);
});

test('EditorSession owns IME flush, ownership guard, fullscreen draft mirroring, and focus restore through one interface', () => {
  let editorOpts = null;
  let textareaValue = '';
  const mountedTextarea = {
    get value() { return textareaValue; },
    set value(v) { textareaValue = v; },
    isConnected: true,
    tagName: 'TEXTAREA',
    selectionStart: 2,
    selectionEnd: 5,
    scrollTop: 40,
    classList: { contains: (c) => c === 'memos-composer-input' },
    ownerDocument: { activeElement: null, body: {} },
    focusCalls: [],
    selectionCalls: [],
    focus(opts) { this.focusCalls.push(opts); },
    setSelectionRange(s, e) { this.selectionCalls.push([s, e]); },
  };
  mountedTextarea.ownerDocument.activeElement = mountedTextarea;

  const memoEditor = {
    mountMemoEditor(opts) {
      editorOpts = opts;
      return {
        textareaEl: mountedTextarea,
        previewEl: { isConnected: true },
        selectionToolbarEl: {},
        renderPreviewState: async () => {},
        exitPreview() {},
        autosize() {},
        flushValue() {
          if (textareaValue !== opts.getValue()) opts.setValue(textareaValue);
        },
        dismissCompletion: () => false,
      };
    },
  };
  const { EditorSession } = loadEditorSession(memoEditor, { window: { setTimeout, clearTimeout } });

  let liveValue = '';
  let sharedStored = 'Other tab draft';
  const session = new EditorSession({
    textareaClass: 'memos-composer-input',
    getValue: () => liveValue,
    setValue: (v) => { liveValue = v; },
    canPersist: (v) => Boolean(v.trim()),
    saveDraft: (v) => { sharedStored = v; },
    scheduleTimeout: (cb) => cb(),
  });

  // Untouched empty session never wipes another tab's persisted draft
  session.flushAndPersist();
  assert.equal(sharedStored, 'Other tab draft');

  session.mount({
    host: {},
    editorWrapEl: {},
    toolsEl: {},
    previewClass: 'p',
    previewToggleClass: 't',
    placeholder: '',
    emptyPreviewText: '',
    sourcePath: 'a.md',
    getPreview: () => false,
    setPreview() {},
  });

  // IME commit in textarea without input event flushes on flushAndPersist()
  textareaValue = 'IME committed text';
  session.flushAndPersist();
  assert.equal(liveValue, 'IME committed text');
  assert.equal(sharedStored, 'IME committed text');

  // Fullscreen draft debounces typing, flushes synchronously on lifecycle flush/parent blur, and reconciles on cancel
  let saveCalls = 0;
  const origSave = session.config.saveDraft;
  session.config.saveDraft = (v) => { saveCalls++; origSave(v); };
  // Redundant persistNow with identical content is a no-op
  session.persistNow();
  assert.equal(saveCalls, 0);

  editorOpts.onFullscreenOpen();
  editorOpts.onFullscreenDraftChange('Fullscreen paragraph');
  // Typing in fullscreen schedules debounced persist instead of blocking on synchronous localStorage write
  assert.equal(saveCalls, 0);
  session.flushAndPersist();
  assert.equal(sharedStored, 'Fullscreen paragraph');
  assert.equal(saveCalls, 1);
  // Explicit lifecycle flush with identical value is deduplicated
  editorOpts.onFullscreenDraftFlush('Fullscreen paragraph');
  assert.equal(saveCalls, 1);
  editorOpts.onFullscreenDraftFlush('Fullscreen paragraph updated');
  assert.equal(sharedStored, 'Fullscreen paragraph updated');
  assert.equal(saveCalls, 2);
  editorOpts.onFullscreenCancel();
  assert.equal(sharedStored, 'IME committed text');

  // Focus capture & restore preserves selection range and scrollTop
  session.rememberFocus({ ownerDocument: mountedTextarea.ownerDocument, contains: (el) => el === mountedTextarea });
  mountedTextarea.ownerDocument.activeElement = mountedTextarea.ownerDocument.body;
  session.restorePendingFocus(true);
  assert.deepEqual(mountedTextarea.selectionCalls.at(-1), [2, 5]);
  assert.equal(mountedTextarea.scrollTop, 40);

  // Explicit clear wipes owned draft
  liveValue = '';
  session.clear();
  assert.equal(sharedStored, null);
});

test('MemoComposer restores draft expanded on mobile and clears persisted draft on save/clear', async () => {
  let savedDraft = { value: 'Recovered after app switch', journalDay: '2026-12-26', updatedAt: Date.now() };
  const editorMod = { lockEditorControls: () => () => {}, autosizeTextarea() {} };
  const editorSession = loadEditorSession(editorMod, { window: { setTimeout, clearTimeout } });
  const { MemoComposer } = loadTs('src/memos/ui/memoComposer.ts', {
    obsidian: { Component: class {}, Menu: class {}, Notice: class {}, Platform: { isMobile: true, isPhone: true }, setIcon() {} },
    '../../i18n': { t: (k) => k },
    '../core/journalCapture': { DEFAULT_JOURNAL_HEADINGS: [{ concept: 'Summary', heading: '## Summary' }] },
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
    '../../ui/einkMode': { isEinkModeActive: () => false },
  }, { window: { setTimeout, clearTimeout } });

  let savedMemoContent = '';
  const composer = new MemoComposer({
    getSourceMode: () => 'memos',
    getSourcePath: () => '2026-12-27.md',
    getRootContainer: () => null,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => undefined,
    onJournalConceptChange() {},
    createEditorHost: () => ({}),
    saveMemo: async (content) => { savedMemoContent = content; return true; },
    saveJournal: async () => true,
    openJournal: async () => {},
    getJournalToday: () => new Date('2026-12-27T00:00:00Z'),
    loadDraft: () => savedDraft,
    saveDraft: (draft) => { savedDraft = draft; },
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });

  // Even on phone (which defaults collapsed), a recovered draft opens expanded
  assert.equal(composer.value, 'Recovered after app switch');
  assert.equal(composer.journalDay, '2026-12-26');
  assert.equal(composer.isExpanded, true);

  // Saving clears persisted draft and collapses back on mobile
  await composer.save();
  assert.equal(savedMemoContent, 'Recovered after app switch');
  assert.equal(savedDraft, null);
  assert.equal(composer.value, '');
  assert.equal(composer.isExpanded, false);

  // Quoting persists immediately; requestClearDraft confirms before wiping; clearDraft removes it
  let pendingClearConfirm = null;
  const guardedComposer = new MemoComposer({
    getSourceMode: () => 'memos',
    getSourcePath: () => '2026-12-27.md',
    getRootContainer: () => null,
    getScrollContainer: () => null,
    getSavedJournalConcept: () => undefined,
    onJournalConceptChange() {},
    createEditorHost: () => ({}),
    saveMemo: async () => true,
    saveJournal: async () => true,
    openJournal: async () => {},
    getJournalToday: () => new Date('2026-12-27T00:00:00Z'),
    loadDraft: () => null,
    saveDraft: (draft) => { savedDraft = draft; },
    confirmClearDraft: (onConfirm) => { pendingClearConfirm = onConfirm; },
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });
  guardedComposer.quote({ kind: 'memo', dayKey: '2026-12-27', createdLabel: '10:00', content: 'Quote me' });
  assert.ok(savedDraft && savedDraft.value.includes('Quote me'));
  guardedComposer.requestClearDraft(false);
  assert.equal(typeof pendingClearConfirm, 'function');
  assert.ok(savedDraft && savedDraft.value.includes('Quote me'), 'unconfirmed clear must preserve draft');
  pendingClearConfirm();
  assert.equal(savedDraft, null);
  assert.equal(guardedComposer.value, '');

  // Empty draft skips confirmation
  pendingClearConfirm = null;
  guardedComposer.requestClearDraft(false);
  assert.equal(pendingClearConfirm, null);
});

test('InlineEditSession restores interrupted edit draft for matching card, preserves cross-mode draft, and guards modal Escape', async () => {
  const { memoDisclosureKey } = loadTs('src/memos/ui/memoStream.ts', {
    obsidian: { Component: class {}, setIcon() {} },
    '../../i18n': { t: (k) => k, isZhLocale: () => false },
    '../../ui/einkMode': { isEinkModeActive: () => false },
  });
  const journalMemo = {
    id: 'j-1',
    kind: 'journal',
    sourcePath: '2026-12-27.md',
    createdAt: 100,
    content: 'Original journal text',
  };
  const key = memoDisclosureKey(journalMemo);

  let storedDraft = {
    editingId: key,
    sourcePath: journalMemo.sourcePath,
    kind: 'journal',
    value: 'Edited journal before switching app',
    originalContent: journalMemo.content,
    updatedAt: Date.now(),
  };

  let modalOpen = true;
  const editorMod = { lockEditorControls: () => () => {} };
  const editorSession = loadEditorSession(editorMod, { window: { setTimeout, clearTimeout } });
  class FakeNode {}
  const fakeTarget = new FakeNode();
  const { InlineEditSession } = loadTs('src/memos/ui/inlineEditSession.ts', {
    obsidian: { Component: class {}, Notice: class {} },
    '../../i18n': { t: (k) => k },
    '../core/parser': { normalizeMemoBody: (s) => s.trim() },
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
    './memoStream': { memoDisclosureKey },
  }, {
    Node: FakeNode,
    HTMLInputElement: class extends FakeNode {},
    window: { setTimeout, clearTimeout },
    document: { activeElement: fakeTarget, body: { querySelector: (sel) => (modalOpen && sel.includes('.modal-container') ? {} : null) } },
  });

  let pendingDiscardConfirm = null;
  const session = new InlineEditSession({
    getRootContainer: () => null,
    createEditorHost: () => ({}),
    saveMemo: async () => true,
    saveJournal: async () => true,
    migrateExpandedDisclosureKey() {},
    replaceVisibleCard: () => true,
    rerenderStream() {},
    loadDraft: () => storedDraft,
    saveDraft: (d) => { storedDraft = d; },
    confirmDiscard: (onConfirm) => { pendingDiscardConfirm = onConfirm; },
    afterSave: async () => {},
    scheduleTimeout: (cb) => cb(),
  });

  // Wrong source mode ("memos") leaves the journal draft intact even across blur/dispose
  assert.equal(session.restoreDraftIfMatching([], 'memos'), false);
  session.flushAndPersist();
  session.dispose();
  assert.equal(storedDraft?.value, 'Edited journal before switching app');

  // Matching source mode ("journal") resumes inline editing with recovered text
  assert.equal(session.restoreDraftIfMatching([journalMemo], 'journal'), true);
  assert.equal(session.isActive(), true);
  assert.equal(session.editingId, key);
  assert.equal(session.value, 'Edited journal before switching app');

  // Escape while a modal is open must not cancel inline edit
  assert.equal(session.handleWindowEscape({ target: null, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }, { contains: () => true }), false);
  assert.equal(session.isActive(), true);

  // Escape on dirty inline edit asks for confirmation instead of silently wiping edits
  modalOpen = false;
  assert.equal(session.handleWindowEscape({ target: null, preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} }, { contains: () => true }), true);
  assert.equal(typeof pendingDiscardConfirm, 'function');
  assert.equal(session.isActive(), true);
  assert.equal(storedDraft?.value, 'Edited journal before switching app');

  // Confirming discard clears session and stored draft
  pendingDiscardConfirm();
  assert.equal(session.isActive(), false);
  assert.equal(storedDraft, null);

  // Clean (unmodified) inline edit cancels immediately without confirmation
  pendingDiscardConfirm = null;
  session.begin(journalMemo);
  session.requestCancel();
  assert.equal(pendingDiscardConfirm, null);
  assert.equal(session.isActive(), false);
});

test('MemosFullscreenEditorModal preserves live draft on passive dismiss and confirms modified cancel', () => {
  const docListeners = new Map();
  const winListeners = new Map();
  const ownerDoc = {
    visibilityState: 'visible',
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type) { docListeners.delete(type); },
    defaultView: {
      addEventListener(type, fn) { winListeners.set(type, fn); },
      removeEventListener(type) { winListeners.delete(type); },
    },
  };
  class El {
    constructor() {
      this.listeners = new Map();
      this.value = '';
      this.ownerDocument = ownerDoc;
    }
    addClass() {}
    removeClass() {}
    empty() {}
    createEl(_tag, opts = {}) {
      const el = new El();
      el.cls = opts.cls ?? '';
      if (el.cls === 'memos-fs-editor-input') this.textarea = el;
      if (el.cls.includes('is-cancel')) this.cancelBtn = el;
      return el;
    }
    createDiv() { return this; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    focus() {}
  }
  class Modal {
    constructor(app) {
      this.app = app;
      this.modalEl = new El();
      this.contentEl = new El();
    }
    close() { this.onClose(); }
  }
  const confirmCalls = [];
  class ConfirmModal {
    constructor(_app, text, onConfirm, confirmText) {
      this.text = text;
      this.onConfirm = onConfirm;
      this.confirmText = confirmText;
    }
    open() { confirmCalls.push(this); }
  }
  const { MemosFullscreenEditorModal } = loadTs('src/memos/ui/modals/fullscreenEditorModal.ts', {
    obsidian: { Modal },
    '../../../i18n': { t: (k) => k },
    './confirmModal': { ConfirmModal },
  }, { window: { setTimeout() { return 1; }, clearTimeout() {}, addEventListener() {}, removeEventListener() {} }, document: ownerDoc });

  const drafts = [];
  const submitted = [];
  let cancelled = 0;

  // 1. Background lifecycle events flush draft; explicit Cancel on modified text asks confirmation
  const modal = new MemosFullscreenEditorModal(
    {},
    'Initial',
    (v) => { submitted.push(v); },
    {
      onDraftChange: (v) => drafts.push(v),
      onCancel: () => { cancelled++; },
    },
  );
  modal.onOpen();
  modal.contentEl.textarea.value = 'Typed in fullscreen';
  ownerDoc.visibilityState = 'hidden';
  docListeners.get('visibilitychange')();
  docListeners.get('freeze')();
  winListeners.get('pagehide')();
  winListeners.get('beforeunload')();
  assert.deepEqual(drafts, ['Typed in fullscreen', 'Typed in fullscreen', 'Typed in fullscreen', 'Typed in fullscreen']);

  modal.contentEl.cancelBtn.listeners.get('click')();
  assert.equal(confirmCalls.length, 1, 'modified Cancel must request confirmation');
  assert.equal(cancelled, 0);
  assert.equal(submitted.length, 0);
  confirmCalls[0].onConfirm();
  assert.equal(cancelled, 1);
  assert.equal(submitted.length, 0);
  assert.equal(docListeners.size, 0);
  assert.equal(winListeners.size, 0);

  // 2. Explicit Cancel on unmodified text discards immediately without confirmation
  const modalUnmodified = new MemosFullscreenEditorModal(
    {},
    'Initial',
    (v) => { submitted.push(v); },
    {
      onDraftChange: (v) => drafts.push(v),
      onCancel: () => { cancelled++; },
    },
  );
  modalUnmodified.onOpen();
  modalUnmodified.contentEl.cancelBtn.listeners.get('click')();
  assert.equal(confirmCalls.length, 1);
  assert.equal(cancelled, 2);

  // 3. Passive dismiss (Escape / backdrop / Android Back / close X) preserves text via onSubmit instead of losing it
  const modal2 = new MemosFullscreenEditorModal(
    {},
    'Initial',
    (v) => { submitted.push(v); },
    {
      onDraftChange: (v) => drafts.push(v),
      onCancel: () => { cancelled++; },
    },
  );
  modal2.onOpen();
  modal2.contentEl.textarea.value = 'Edited then accidentally dismissed';
  winListeners.get('blur')();
  assert.equal(drafts.at(-1), 'Edited then accidentally dismissed');
  modal2.close();
  assert.equal(cancelled, 2, 'passive dismiss must not cancel/wipe fullscreen edits');
  assert.deepEqual(submitted, ['Edited then accidentally dismissed']);
  assert.equal(winListeners.size, 0);
});

test('draftStore cleans fallback window.localStorage on clear and never resurrects zombie drafts', () => {
  const fallback = new Map();
  const winStorage = {
    getItem: (k) => fallback.get(k) ?? null,
    setItem: (k, v) => fallback.set(k, v),
    removeItem: (k) => fallback.delete(k),
  };
  let failAppSave = true;
  const appStorage = new Map();
  const app = {
    appId: 'vault-1',
    loadLocalStorage: (k) => appStorage.get(k) ?? null,
    saveLocalStorage: (k, v) => {
      if (failAppSave) throw new Error('quota');
      if (v === null) appStorage.delete(k);
      else appStorage.set(k, v);
    },
  };
  const store = loadDraftStore({ window: { localStorage: winStorage } });
  const t0 = 1_700_000_000_000;

  store.saveComposerDraft(app, 'main', { value: 'Fallback draft' }, t0);
  assert.equal(fallback.size, 1);

  failAppSave = false;
  store.saveComposerDraft(app, 'main', null, t0 + 100);
  assert.equal(fallback.size, 0);
  assert.equal(store.loadComposerDraft(app, 'main', t0 + 200), null);
});

test('MemosView.onOpen flushes drafts on freeze, beforeunload, and workspace quit', async () => {
  const domHandlers = [];
  const docDirectListeners = new Map();
  const workspaceHandlers = new Map();
  const cleanups = [];
  const ownerWin = { tag: 'win' };
  const ownerDoc = {
    tag: 'doc',
    visibilityState: 'hidden',
    defaultView: ownerWin,
    addEventListener(type, fn) { docDirectListeners.set(type, fn); },
    removeEventListener(type) { docDirectListeners.delete(type); },
  };
  class Component {
    addChild(child) { return child; }
    removeChild() {}
    register(fn) { cleanups.push(fn); }
    unload() { while (cleanups.length) cleanups.pop()(); }
  }
  class ItemView extends Component {
    constructor(leaf) {
      super();
      this.leaf = leaf;
      this.containerEl = { addClass() {}, ownerDocument: ownerDoc };
      this.app = {
        scope: {},
        workspace: {
          on(name, fn) {
            workspaceHandlers.set(name, fn);
            return { name };
          },
        },
      };
    }
    registerDomEvent(target, type, fn) { domHandlers.push({ target, type, fn }); }
    registerEvent() {}
  }
  const { MemosView } = loadTs('src/memos/ui/memosView.ts', {
    obsidian: {
      Component,
      ItemView,
      Menu: class {},
      Notice: class {},
      Platform: { isMobile: false, isPhone: false },
      Scope: class { register() {} },
      TFile: class {},
      setIcon() {},
    },
    '../../i18n': { t: (k) => k },
    '../core/streamState': { StreamState: class { setSortOrder() {} } },
    '../../editor/memoEditor': { autosizeTextarea() {} },
    '../core/journalCapture': {},
    '../core/viewModel': {},
    './voiceRecorder': { VoiceRecorder: class { cancel() {} } },
    './memoStream': {
      MemoStream: class { dispose() {} },
      highlightSearchMatches() {},
      memoDisclosureKey: (m) => m.id,
    },
  }, { window: { requestAnimationFrame: () => 1, cancelAnimationFrame() {} }, document: ownerDoc });

  const view = new MemosView(null, { settings: { defaultSourceMode: 'memos' } });
  let flushes = 0;
  view._composer = { flushAndPersist() { flushes++; } };
  view._inlineEdit = { flushAndPersist() { flushes++; } };
  await view.onOpen();

  const findDom = (target, type) => domHandlers.find((h) => h.target === target && h.type === type);
  assert.ok(docDirectListeners.has('freeze'), 'registers document freeze handler');
  assert.ok(findDom(ownerWin, 'beforeunload'), 'registers window beforeunload handler');
  assert.ok(workspaceHandlers.has('quit'), 'registers workspace quit handler');

  docDirectListeners.get('freeze')();
  assert.equal(flushes, 2);
  findDom(ownerWin, 'beforeunload').fn();
  assert.equal(flushes, 4);
  workspaceHandlers.get('quit')();
  assert.equal(flushes, 6);

  view.unload();
  assert.equal(docDirectListeners.size, 0, 'removes document freeze handler on unload');
});
