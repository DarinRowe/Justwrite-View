// Run inside Obsidian (desktop eval or the temporary mobile diagnostic command).
(async () => {
  const leaf = app.workspace.getLeavesOfType('memos-view').find(l => !l.view.isCompactLayout());
  if (!leaf) throw new Error('Open Justwrite in the main pane first');
  await app.workspace.revealLeaf(leaf);
  const v = leaf.view;
  const originalMode = v.getActiveSourceMode();
  const finished = new WeakSet();
  const original = v.populateMemoCardBody;
  v.populateMemoCardBody = async function (...args) {
    await original.apply(this, args);
    finished.add(args[0]);
  };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const rows = [];
  try {
    for (let i = 0; i < 16; i++) {
      const mode = v.getActiveSourceMode() === 'memos' ? 'journal' : 'memos';
      const button = [...v.contentEl.querySelectorAll(`[data-source-mode="${mode}"]`)].find(el => el.getBoundingClientRect().width > 0);
      if (!button) throw new Error('No visible source tab');
      const oldStream = v.contentEl.querySelector('.memos-stream');
      const start = performance.now();
      button.click();
      let first = null, page = null, firstFrames = 0, pageFrames = 0, count = 0;
      while (performance.now() - start < 10000) {
        await frame();
        const stream = v.contentEl.querySelector('.memos-stream');
        if (!stream || stream === oldStream || v.getActiveSourceMode() !== mode) continue;
        const cards = [...stream.querySelectorAll('.memos-card')];
        count = Math.min(v.streamState.visibleCount, v.streamState.getFilteredEntries().length);
        const rect = v.memoStream.containerEl.getBoundingClientRect();
        const visible = cards.filter(c => { const r = c.getBoundingClientRect(); return r.bottom > rect.top && r.top < rect.bottom; });
        const ready = c => finished.has(c) && [...c.querySelectorAll('img')].every(img => img.complete);
        const filled = cards.length === count || (cards.at(-1)?.getBoundingClientRect().bottom >= rect.bottom);
        firstFrames = visible.length && filled && visible.every(ready) ? firstFrames + 1 : 0;
        pageFrames = cards.length === count && cards.every(ready) ? pageFrames + 1 : 0;
        if (first === null && firstFrames >= 2) first = performance.now() - start;
        if (pageFrames >= 2) { page = performance.now() - start; break; }
      }
      if (first === null || page === null) throw new Error(`Readiness timed out: ${mode}`);
      if (i >= 4) rows.push({ mode, cards: count, firstViewportMs: +first.toFixed(1), firstPageMs: +page.toFixed(1) });
    }
    const median = values => { const a = values.sort((a,b)=>a-b); return +( (a[(a.length-1)>>1]+a[a.length>>1])/2 ).toFixed(1); };
    return { viewport: { width: v.contentEl.clientWidth, height: v.contentEl.clientHeight }, userAgent: navigator.userAgent,
      definition: 'Visible tab click through Markdown completion and two consecutive animation frames; includes visible image settlement. Paint opportunity, not GPU presentation timestamp.',
      warmup: 4, samples: rows, summary: ['memos','journal'].map(mode => ({mode, firstViewportMs: median(rows.filter(r=>r.mode===mode).map(r=>r.firstViewportMs)), firstPageMs: median(rows.filter(r=>r.mode===mode).map(r=>r.firstPageMs))})) };
  } finally {
    v.populateMemoCardBody = original;
    v.setSourceMode(originalMode);
  }
})()
