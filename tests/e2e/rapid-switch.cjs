(async () => {
  const v = app.workspace.getLeavesOfType('memos-view').find(l => !l.view.isCompactLayout())?.view;
  if (!v || v.inlineEditingTarget || v.searchTerm || !v.streamState.isPlainAll()) throw new Error('Open unfiltered main view without inline edits');
  await app.workspace.revealLeaf(v.leaf);
  const read = v.readSnapshot, populate = v.populateMemoCardBody, state = v.getState();
  const originalVisibleCount = v.streamState.visibleCount;
  const completed = new WeakSet();
  const frame = () => new Promise(r => requestAnimationFrame(r));
  const click = mode => [...v.contentEl.querySelectorAll(`[data-source-mode="${mode}"]`)].find(el => el.clientWidth).click();
  const waitPage = async count => {
    const start = performance.now(); let frames = 0;
    while (performance.now()-start<10000) {
      await frame();
      const cards = [...v.contentEl.querySelectorAll('.memos-card')];
      frames = cards.length===count && cards.every(c=>completed.has(c)) ? frames+1 : 0;
      if (frames>=2) return;
    }
    throw new Error(`Page never completed: ${v.contentEl.querySelectorAll('.memos-card').length}/${count}`);
  };
  let delayed = [];
  v.populateMemoCardBody = async function (...args) {await populate.apply(this,args);completed.add(args[0]);};
  v.readSnapshot = function () {
    const request = read.call(this);
    if (this.getActiveSourceMode()!=='memos') return request;
    return new Promise((resolve,reject) => {delayed.push({request,resolve,reject});});
  };
  const results = [];
  try {
    for (const completeFirstPage of [false,true]) {
      v.state={...state,sourceMode:'journal'};v.streamState.resetPagination();v.renderedSettingsKey='';await v.render();
      const total=v.streamState.getFilteredEntries().length;
      const expected=Math.min(50,total);
      if (completeFirstPage) await waitPage(expected);
      const before=v.contentEl.querySelectorAll('.memos-card').length;
      const start=performance.now();
      click('memos');click('journal');
      await waitPage(expected);
      const next=Math.min(100,total);
      if(next>expected) {v.contentEl.querySelector('.memos-load-more-button').click();await waitPage(next);}
      for (const item of delayed) item.request.then(item.resolve,item.reject);
      delayed=[];
      await frame();await frame();
      const final=v.contentEl.querySelectorAll('.memos-card').length;
      if(final!==next||v.getActiveSourceMode()!=='journal'||v.contentEl.querySelectorAll('.memos-stream').length!==1) throw new Error('Stale stream won');
      results.push({completeFirstPage,before,firstPage:expected,afterLoadMore:final,elapsedMs:+(performance.now()-start).toFixed(1)});
    }
    return {passed:true,scenarios:results};
  } finally {
    for (const item of delayed) item.request.then(item.resolve,item.reject);
    v.readSnapshot=read;v.populateMemoCardBody=populate;v.state=state;v.streamState.visibleCount=originalVisibleCount;v.renderedSettingsKey='';await v.render();
  }
})()
