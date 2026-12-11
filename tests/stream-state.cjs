const test = require('node:test');
const assert = require('node:assert/strict');
const { loadStreamStateModules } = require('./helpers/loadEntryStore.cjs');

const { streamState: { StreamState, buildTagTree, getAncestorTagPaths } } = loadStreamStateModules();

function makeEntry(overrides = {}) {
  return {
    id: overrides.id ?? 'Memos/2026-12-10.md::0',
    kind: overrides.kind,
    content: overrides.content ?? 'Hello #work/ai',
    sourcePath: overrides.sourcePath ?? 'Memos/2026-12-10.md',
    sourceBasename: overrides.sourceBasename ?? '2026-12-10',
    sourceIndex: 0,
    sourceLine: 1,
    tags: overrides.tags ?? ['#work/ai'],
    createdAt: overrides.createdAt ?? 1000,
    createdLabel: overrides.createdLabel ?? '10:00',
    updatedAt: overrides.updatedAt ?? 1000,
    dayKey: overrides.dayKey ?? '2026-12-10',
    deletedAt: overrides.deletedAt ?? null,
    archivedAt: overrides.archivedAt ?? null,
    pinnedAt: overrides.pinnedAt ?? null,
  };
}

test('StreamState enforces cross-field invariants and signals tagTreeChanged on heatmap status reset', () => {
  const state = new StreamState(50);
  const active = makeEntry({ id: 'a', dayKey: '2026-12-10', tags: ['#active/deep'] });
  const archived = makeEntry({ id: 'b', dayKey: '2026-12-09', tags: ['#old'], archivedAt: '20261209120000' });
  const deleted = makeEntry({ id: 'c', dayKey: '2026-12-08', tags: ['#trash'], deletedAt: '20261208120000' });
  state.setEntries([active, archived, deleted]);

  assert.deepEqual({ ...state.getStatusCounts() }, { all: 1, active: 1, archived: 1, deleted: 1 });
  assert.deepEqual({ ...state.getSummaryStats() }, { totalMemos: 1, totalTags: 1, totalDays: 1 });

  // Switch to archived: tag tree scopes to archived entries
  const toArchived = state.selectStatus('archived');
  assert.equal(toArchived.tagTreeChanged, true);
  assert.deepEqual(Array.from(state.getScopedTagTree(), (n) => n.path), ['#old']);

  // Clicking a heatmap day while in archived resets status to 'all' AND reports tagTreeChanged: true
  const onDay = state.toggleDay('2026-12-10');
  assert.equal(state.statusFilter, 'all');
  assert.equal(state.activeDayKey, '2026-12-10');
  assert.equal(onDay.tagTreeChanged, true);
  assert.deepEqual(Array.from(state.getScopedTagTree(), (n) => n.path), ['#active']);
  assert.deepEqual(Array.from(state.getFilteredEntries(), (e) => e.id), ['a']);
});

test('StreamState caches projections, preserves search on mode switch, and diffs snapshots by value', () => {
  const state = new StreamState(2);
  const m1 = makeEntry({ id: '1', content: 'alpha #a/b', tags: ['#a/b'], createdAt: 10 });
  const m2 = makeEntry({ id: '2', content: 'beta - [ ] todo', tags: ['#c'], createdAt: 20 });
  const j1 = makeEntry({ id: 'j', kind: 'journal', content: 'alpha journal', tags: [], createdAt: 30 });
  state.setEntries([m1, m2, j1]);

  // Same values in a fresh array match snapshot
  assert.equal(state.matchesSnapshot([makeEntry({ ...m1 }), makeEntry({ ...m2 }), makeEntry({ ...j1 })]), true);
  assert.equal(state.matchesSnapshot([makeEntry({ ...m1, content: 'edited' }), m2, j1]), false);

  // Caching returns identical projection instances until state mutates
  const filtered1 = state.getFilteredEntries();
  const filtered2 = state.getFilteredEntries();
  assert.equal(filtered1, filtered2);
  assert.deepEqual([...state.getSuggestionTags()], ['#a/b', '#c']);

  // Mode switch to journal resets archived status while preserving search term
  state.selectStatus('archived');
  state.setSearch('alpha');
  const modeRes = state.applySourceMode('journal');
  assert.equal(state.statusFilter, 'all');
  assert.equal(state.searchTerm, 'alpha');
  assert.equal(modeRes.tagTreeChanged, true);
  assert.equal(state.getActiveFilterChips().length, 1);
  assert.equal(state.getActiveFilterChips()[0].kind, 'search');

  // Tag selection expands ancestors and clearAllFilters resets everything cleanly
  state.collapsedTagPaths.add('#a');
  state.toggleTag('#a/b');
  assert.equal(state.collapsedTagPaths.has('#a'), false);
  assert.deepEqual([...getAncestorTagPaths('#a/b/c')], ['#a', '#a/b']);
  assert.equal(buildTagTree([{ tag: '#a/b', count: 2 }])[0].children[0].count, 2);

  state.loadMore();
  assert.equal(state.visibleCount, 4);
  state.clearAllFilters();
  assert.equal(state.hasActiveFilters(), false);
  assert.equal(state.visibleCount, 2);
});

test('equal snapshots preserve projections but source metadata changes invalidate them', () => {
  const state = new StreamState();
  const memo = makeEntry();
  state.setEntries([memo]);
  const filtered = state.getFilteredEntries();
  const tree = state.getScopedTagTree();
  state.setEntries([makeEntry({ ...memo })]);
  assert.equal(state.getFilteredEntries(), filtered);
  assert.equal(state.getScopedTagTree(), tree);
  state.setEntries([makeEntry({ ...memo, sourceBasename: 'renamed' })]);
  assert.notEqual(state.getFilteredEntries(), filtered);
});

test('repeated todo and link filters reuse immutable body flags', () => {
  const state = new StreamState();
  let reads = 0;
  const memo = makeEntry();
  Object.defineProperty(memo, 'content', { get() { reads++; return '- [ ] task https://example.com'; } });
  state.setEntries([memo]);
  state.selectViewFilter('todo');
  state.getFilteredEntries();
  state.selectViewFilter('has-link');
  state.getFilteredEntries();
  const initial = reads;
  for (let i = 0; i < 100; i++) {
    state.selectViewFilter(i % 2 ? 'todo' : 'has-link');
    state.getFilteredEntries();
  }
  assert.equal(reads, initial);
});


test('StreamState.selectTag and toggleTag report tagTreeChanged accurately when expanding collapsed ancestors', () => {
  const { StreamState } = loadStreamStateModules().streamState;
  const state = new StreamState(50);
  state.setEntries([
    {
      id: 'm1',
      kind: 'memo',
      dayKey: '2026-12-10',
      createdAt: 1000,
      updatedAt: 1000,
      content: 'Nested #work/proj/alpha',
      tags: ['#work/proj/alpha'],
      archivedAt: null,
      deletedAt: null,
      pinnedAt: null,
    },
  ]);

  // Collapse ancestor #work, then select child tag -> must report tagTreeChanged: true
  state.collapsedTagPaths.add('#work');
  const first = state.selectTag('#work/proj/alpha');
  assert.equal(first.changed, true);
  assert.equal(first.tagTreeChanged, true);
  assert.equal(state.collapsedTagPaths.has('#work'), false);

  // Ancestors already expanded -> tagTreeChanged must be false
  const second = state.toggleTag('#work/proj/alpha');
  assert.equal(second.changed, true);
  assert.equal(second.tagTreeChanged, false);
});
