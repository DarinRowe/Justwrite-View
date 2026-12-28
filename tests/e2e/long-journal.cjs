// In-memory stress fixture: never writes synthetic entries into the vault.
/* global stressFixture */
(async () => {
  const fixture = typeof stressFixture === 'undefined' ? {journals:50, paragraphs:200, codeLines:300} : stressFixture;
  const journalCount = fixture.journals;
  const timings = [];
  const v = app.workspace.getLeavesOfType('memos-view').find(l => !l.view.isCompactLayout())?.view;
  if (!v) throw new Error('Open the main Justwrite view');
  await app.workspace.revealLeaf(v.leaf);
  if (v.inlineEditingTarget || v.searchTerm || !v.streamState.isPlainAll()) throw new Error('Clear filters/inline editing first');
  const read = v.readSnapshot, populate = v.populateMemoCardBody, state = v.getState();
  const originalVisibleCount = v.streamState.visibleCount;
  const completed = new WeakSet();
  const paragraph = 'Long journal needle with **bold**, [link](https://example.com), and Unicode 中文.\n\n';
  const content = '# Synthetic journal\n\n' + paragraph.repeat(fixture.paragraphs) + '\n```text\n' + 'needle code sample\n'.repeat(fixture.codeLines) + '```\n\n| A | B |\n|---|---|\n| one | two |\n\nEND-OF-JOURNAL';
  const entries = Array.from({length: journalCount}, (_, i) => ({
    id: `synthetic-${i}`, kind: 'journal', content, sourcePath: '__performance_fixture__.md', sourceBasename: 'Synthetic',
    sourceLine: 0, sourceIndex: i, dayKey: '2026-12-10', createdAt: 10000-i, updatedAt: 10000-i, createdLabel: '12:00', tags: [],
  }));
  v.readSnapshot = function () { return this.getActiveSourceMode() === 'journal' ? Promise.resolve(entries) : read.call(this); };
  v.populateMemoCardBody = async function (...args) {
    const start = performance.now();
    const pending = populate.apply(this,args);
    const synchronousMs = performance.now()-start;
    await pending;
    if (args[3].kind === 'journal') timings.push({characters:args[3].content.length,synchronousMs:+synchronousMs.toFixed(1),settledMs:+(performance.now()-start).toFixed(1)});
    completed.add(args[0]);
  };
  const frame = () => new Promise(r => requestAnimationFrame(r));
  const rows = [];
  try {
    for (let i = 0; i < 4; i++) {
      v.setSourceMode('memos');
      await v.refresh();
      await frame(); await frame();
      v.streamState.setSearch(i >= 2 ? 'needle' : '');
      const button = [...v.contentEl.querySelectorAll('[data-source-mode="journal"]')].find(el => el.clientWidth);
      const search = v.contentEl.querySelector('.memos-search');
      search.value = v.streamState.searchTerm;
      const before = v.contentEl.querySelector('.memos-stream');
      const start = performance.now();
      button.click();
      let first = null, firstFrames = 0, pageFrames = 0;
      while (performance.now()-start < 30000) {
        await frame();
        const stream = v.contentEl.querySelector('.memos-stream');
        if (stream === before) continue;
        const cards = [...stream.querySelectorAll('.memos-card')];
        const rect = v.memoStream.containerEl.getBoundingClientRect();
        const visible = cards.filter(c => {const r=c.getBoundingClientRect();return r.bottom>rect.top&&r.top<rect.bottom;});
        const filled = cards.length===journalCount || cards.at(-1)?.getBoundingClientRect().bottom>=rect.bottom;
        firstFrames = filled && visible.length && visible.every(c=>completed.has(c)) ? firstFrames+1 : 0;
        if (first===null && firstFrames>=2) first=performance.now()-start;
        pageFrames = cards.length===journalCount && cards.every(c=>completed.has(c)) ? pageFrames+1 : 0;
        if (pageFrames<2) continue;
        if (cards.some(c=>!c.textContent.includes('END-OF-JOURNAL') || !c.querySelector('table') || !c.querySelector('pre'))) throw new Error('Truncated Markdown');
        for (const card of cards) {
          const paragraphs = [...card.querySelectorAll('p')].filter(p => p.textContent.startsWith('Long journal needle'));
          if (paragraphs.length !== fixture.paragraphs) throw new Error('Missing prose paragraphs');
          const code = card.querySelector('pre code')?.textContent || '';
          if (code.split('needle code sample').length-1 !== fixture.codeLines) throw new Error('Missing fenced code lines');
        }
        if (stream.querySelector('pre mark')) throw new Error('Code must not be highlighted');
        const firstContent = cards[0].querySelector('.memos-card-content');
        const disclosure = cards[0].querySelector('.memos-disclosure');
        if (!firstContent.classList.contains('is-preview') || disclosure.hidden) throw new Error('Long journal must collapse');
        const checkAlignment = () => {
          const rect = disclosure.getBoundingClientRect();
          const gap = disclosure.parentElement.getBoundingClientRect().right - rect.right;
          if (!rect.width || Math.abs(gap) > 1) throw new Error('Disclosure must align to the right of the card body');
          return rect.width;
        };
        const collapsedWidth = checkAlignment();
        disclosure.click();
        if (firstContent.classList.contains('is-preview')) throw new Error('Expand failed');
        if (Math.abs(checkAlignment() - collapsedWidth) > 1) throw new Error('Disclosure shifted horizontally on expand');
        disclosure.click();
        if (!firstContent.classList.contains('is-preview')) throw new Error('Collapse failed');
        if (Math.abs(checkAlignment() - collapsedWidth) > 1) throw new Error('Disclosure shifted horizontally on collapse');
        rows.push({search:i>=2,firstViewportMs:+first.toFixed(1),firstPageMs:+(performance.now()-start).toFixed(1),cards:cards.length,marks:stream.querySelectorAll('mark').length});
        break;
      }
      if (rows.length!==i+1) throw new Error('Stress readiness timeout');
    }
    return {charactersPerJournal:content.length,syntheticJournals:journalCount, timings,samples:rows};
  } finally {
    v.readSnapshot=read;v.populateMemoCardBody=populate;v.streamState.setSearch('');
    v.state=state;v.streamState.visibleCount=originalVisibleCount;v.renderedSettingsKey=null;await v.render();
  }
})()
