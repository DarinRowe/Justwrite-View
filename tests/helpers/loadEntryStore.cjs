const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function loadTs(filePath, imports = {}, extraGlobals = {}) {
  const code = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  vm.runInNewContext(
    code,
    {
      module: mod,
      exports: mod.exports,
      require: (name) => imports[name] ?? {},
      console,
      Date,
      Set,
      Map,
      WeakMap,
      Promise,
      RegExp,
      setTimeout,
      clearTimeout,
      window: { setTimeout, clearTimeout },
      ...extraGlobals,
    },
    { filename: filePath },
  );
  return mod.exports;
}

function loadEntryStoreModules(obsidian, options = {}) {
  const pathUtils = loadTs('src/utils/path.ts', { obsidian });
  const embed = loadTs('src/utils/embed.ts', {});
  const viewModel = loadTs('src/memos/core/viewModel.ts', { '../../utils/embed': embed });
  const parser = loadTs('src/memos/core/parser.ts', { obsidian });
  const journalParser = loadTs('src/memos/core/journalParser.ts', {
    obsidian,
    './parser': parser,
    '../../utils/path': pathUtils,
  });
  const memoCapture = loadTs('src/memos/core/memoCapture.ts', { './parser': parser });
  const journalCapture = loadTs('src/memos/core/journalCapture.ts', { './parser': parser });
  const memoWriter = loadTs('src/memos/core/memoWriter.ts', { './parser': parser });
  const template = options.template ?? {
    readDailyNoteTemplate: async () => '',
    renderDailyNoteTemplate: (t) => t,
  };
  const entryStore = loadTs('src/memos/core/entryStore.ts', {
    obsidian,
    '../../utils/path': pathUtils,
    '../../utils/embed': embed,
    './parser': parser,
    './journalParser': journalParser,
    './memoCapture': memoCapture,
    './journalCapture': journalCapture,
    './memoWriter': memoWriter,
    '../../dailyNotes/template': template,
  });
  return { pathUtils, embed, viewModel, parser, journalParser, memoCapture, journalCapture, memoWriter, entryStore };
}

function loadStreamStateModules() {
  const embed = loadTs('src/utils/embed.ts', {});
  const viewModel = loadTs('src/memos/core/viewModel.ts', { '../../utils/embed': embed });
  const streamState = loadTs('src/memos/core/streamState.ts', { './viewModel': viewModel });
  return { embed, viewModel, streamState };
}

function loadEditingModules(deps = {}, extraGlobals = {}) {
  const obsidian = deps.obsidian ?? {};
  const i18n = deps.i18n ?? { t: (k, arg) => (arg !== undefined ? `${k}:${arg}` : k) };
  const parser = deps.parser ?? loadTs('src/memos/core/parser.ts', { obsidian });
  const journalCapture = deps.journalCapture ?? loadTs('src/memos/core/journalCapture.ts', { './parser': parser });
  const memoEditor = deps.memoEditor ?? {
    autosizeTextarea() {},
    lockEditorControls: () => () => {},
    mountMemoEditor: () => ({
      textareaEl: { value: '', focus() {}, setSelectionRange() {}, isConnected: false, addEventListener() {} },
      previewEl: { isConnected: false },
      selectionToolbarEl: {},
      renderPreviewState: async () => {},
      exitPreview() {},
      autosize() {},
      dismissCompletion: () => false,
    }),
  };
  const editorMod = { lockEditorControls: () => () => {}, autosizeTextarea() {}, ...memoEditor };
  const editorSession = deps.editorSession ?? loadTs('src/editor/editorSession.ts', {
    './memoEditor': editorMod,
  }, extraGlobals);
  const memoStream = deps.memoStream ?? { memoDisclosureKey: (m) => m.id };
  const types = deps.types ?? { VIEW_TYPE_MEMOS: 'memos-view' };
  const memoComposer = loadTs('src/memos/ui/memoComposer.ts', {
    obsidian,
    '../../i18n': i18n,
    '../core/journalCapture': journalCapture,
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
  }, extraGlobals);
  const inlineEditSession = loadTs('src/memos/ui/inlineEditSession.ts', {
    obsidian,
    '../../i18n': i18n,
    '../core/parser': parser,
    '../../editor/memoEditor': editorMod,
    '../../editor/editorSession': editorSession,
    './memoStream': memoStream,
  }, extraGlobals);
  const renderedLinks = loadTs('src/memos/ui/renderedLinks.ts', {
    '../../types': types,
  }, extraGlobals);
  const memosSidebarPanel = loadTs('src/memos/ui/memosSidebarPanel.ts', {
    obsidian,
    '../../i18n': i18n,
  }, extraGlobals);
  return { parser, journalCapture, memoComposer, inlineEditSession, renderedLinks, memosSidebarPanel };
}

function loadEntryCoordinator(deps = {}, extraGlobals = {}) {
  const obsidian = deps.obsidian ?? {};
  const i18n = deps.i18n ?? { t: (k) => k };
  const types = deps.types ?? { VIEW_TYPE_MEMOS: 'main', VIEW_TYPE_MEMOS_SIDEBAR: 'side' };
  const pathUtil = deps.pathUtil ?? { normalizeBoundPath: (p) => (p ?? '').trim() };
  return loadTs('src/memos/entryCoordinator.ts', {
    obsidian,
    './ui/memosView': { MemosView: deps.MemosView ?? class {} },
    '../types': types,
    '../i18n': i18n,
    '../utils/path': pathUtil,
  }, extraGlobals);
}

module.exports = { loadTs, loadEntryStoreModules, loadStreamStateModules, loadEditingModules, loadEntryCoordinator };
