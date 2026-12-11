const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const { loadEntryStoreModules } = require('./helpers/loadEntryStore.cjs');

class Element {
  constructor(doc) {
    this.ownerDocument = doc; this.children = []; this.listeners = new Map(); this.attrs = new Map();
    this.style = { removeProperty(k) { delete this[k]; } }; this.value = ''; this.selectionStart = this.selectionEnd = 0;
    this.clientWidth = 300; this.clientHeight = 100;
    this.classList = {add() {}, remove() {}};
  }
  addEventListener(type, fn) { const entries=this.listeners.get(type) ?? new Set(); entries.add(fn); this.listeners.set(type, entries); }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, props={}) {
    const e={type,key:'',preventDefault(){this.defaultPrevented=true;},stopPropagation(){},...props};
    for(const fn of [...this.listeners.get(type) ?? []]) fn(e);
    return e;
  }
  dispatchEvent(e) { this.emit(e.type); }
  createEl() { const el=new Element(this.ownerDocument);this.children.push(el);return el; }
  createSpan(){return this.createEl();} createDiv(){return this.createEl();}
  setText(){} setCssStyles(){} getBoundingClientRect(){return {width:200};}
  appendChild(el){this.children.push(el);} remove(){} scrollIntoView(){} addClass(){}
  empty(){this.children=[];} setAttr(k,v){this.attrs.set(k,v);} removeAttribute(k){this.attrs.delete(k);}
  hasAttribute(k){return this.attrs.has(k);}
  focus(){this.ownerDocument.activeElement=this;}
  setSelectionRange(start,end){this.selectionStart=start;this.selectionEnd=end;}
  setRangeText(value,start,end){this.value=this.value.slice(0,start)+value+this.value.slice(end);this.setSelectionRange(start+value.length,start+value.length);}
}
function setup(options = {}) {
  const document={createElement:()=>new Element(document), defaultView:{getComputedStyle:()=>({fontSize:'16',lineHeight:'20'})}};
  document.body=new Element(document);
  const input=new Element(document), wikiPanel=new Element(document),tagPanel=new Element(document);
  class TFile {}
  class TFolder {}
  const obsidian = { TFile, TFolder, Vault: { recurseChildren() {} }, normalizePath: (s) => s };
  const imports={obsidian,'../i18n':{t:key=>key}};
  const load=name=>{
    const source=fs.readFileSync(name,'utf8');
    const context={exports:{},require:key=>imports[key],document,window:document.defaultView,Event};
    vm.runInNewContext(ts.transpileModule(source,{compilerOptions:{module:1,target:9}}).outputText,context);
    return context.exports;
  };
  imports['../utils/text']=load('src/utils/text.ts');
  imports['../memos/core/parser']=load('src/memos/core/parser.ts');
  const wiki=load('src/editor/wikilink.ts');
  let tagQueries=0; const pending=[];
  imports['./wikilink']={...wiki,getWikilinkSuggestions:()=>new Promise(resolve=>pending.push(resolve))};
  const {CompletionPanel}=imports['./completionPanel']=load('src/editor/completionPanel.ts');
  const {wikilinkSource}=load('src/editor/wikilinkSuggest.ts');
  const {tagSource}=load('src/editor/tagSuggest.ts');
  const app={vault:{getAbstractFileByPath:()=>null}};
  const controller=new CompletionPanel(
    input,
    [
      wikilinkSource({
        app,
        input,
        panel: wikiPanel,
        sourcePath: 'Memos/a.md',
        onChange: () => {},
        ensureBlockId: options.ensureBlockId ?? (async () => ({ status: 'ok', blockId: 'id' })),
        onBlockError: options.onBlockError,
      }),
      tagSource(input,tagPanel,()=>{tagQueries++;return ['#one','#two'];},()=>{}),
    ],
    options.placement,
  );
  const enter=value=>{input.value=value;input.setSelectionRange(value.length,value.length);input.emit('input');};
  return {controller,input,wikiPanel,tagPanel,pending,enter,tagQueries:()=>tagQueries,TFile,obsidian};
}
const settle=()=>new Promise(r=>setImmediate(r));
const choice=name=>({type:'file',path:name+'.md',file:{basename:name},displayText:name});
test('one event path for both sources; arrows retain rows and Tab inserts the selected item',async()=>{
 const h=setup(); h.enter('#');const tagRows=[...h.tagPanel.children];assert.equal(tagRows.length,2);
 h.input.emit('keydown',{key:'ArrowDown'});assert.equal(tagRows[1],h.tagPanel.children[1]);
 h.input.emit('keydown',{key:'Tab'});assert.equal(h.input.value,'#two ');
 h.enter('[[');h.pending.shift()([choice('A'),choice('B')]);await settle();
 const rows=[...h.wikiPanel.children];assert.equal(rows.length,2);
 h.input.emit('keydown',{key:'ArrowDown'});assert.equal(rows[1],h.wikiPanel.children[1]);
 h.input.emit('keydown',{key:'Tab'});assert.equal(h.input.value,'[[B|B]]');
});
test('IME, competing contexts, blur and destruction cannot resurrect stale completions',async()=>{
 const h=setup(); h.input.emit('compositionstart');h.enter('#o');h.enter('[[');
 assert.equal(h.pending.length,0);assert.equal(h.tagQueries(),0);
 h.input.emit('compositionend');h.input.emit('input');assert.equal(h.pending.length,1);
 h.enter('#'); const old=h.pending.shift();old([choice('obsolete')]);await settle();
 assert.equal(h.wikiPanel.children.length,0);assert.equal(h.tagPanel.children.length,2);
 h.input.emit('compositionstart');assert.equal(h.input.emit('keydown',{key:'Enter',isComposing:true}).defaultPrevented,undefined);
 h.input.emit('compositionend');h.enter('[[');const blurred=h.pending.shift();h.input.emit('blur');blurred([choice('blurred')]);await settle();
 assert.equal(h.wikiPanel.children.length,0);
 h.enter('[[');const detached=h.pending.shift();h.controller.destroy();detached([choice('late')]);await settle();
 assert.equal(h.wikiPanel.children.length,0);assert.equal([...h.input.listeners.values()].reduce((n,v)=>n+v.size,0),0);
});

test('typing with the same candidates reuses rows and inserts against the latest cursor', async () => {
 const h = setup();
 h.enter('#'); const tagRow = h.tagPanel.children[1];
 h.enter('#t');
 assert.notEqual(h.tagPanel.children[0], tagRow);
 const narrowedRow = h.tagPanel.children[0];
 h.enter('prefix #tw');
 assert.equal(h.tagPanel.children[0], narrowedRow);
 narrowedRow.emit('mousedown');
 assert.equal(h.input.value, 'prefix #two ');

 h.enter('[['); h.pending.shift()([choice('A'), choice('B')]); await settle();
 const firstRow = h.wikiPanel.children[0];
 h.enter('prefix [[A');
 assert.ok(h.wikiPanel.hasAttribute('hidden'));
 firstRow.emit('mousedown');
 assert.equal(h.input.value, 'prefix [[A');
 h.pending.shift()([choice('A'), choice('B')]); await settle();
 assert.equal(h.wikiPanel.children[0], firstRow);
 firstRow.emit('mousedown');
 assert.equal(h.input.value, 'prefix [[A|A]]');
});

test('paragraph completion persists CRLF-preserving block ID via EntryStore and placement flips above without CSS selectors', async () => {
  let raw = '---\r\ntitle: demo\r\n---\r\n\r\nFirst paragraph line\r\n\r\nSecond paragraph';
  let file;
  let store;
  const errors = [];
  const h = setup({
    placement: { preferAbove: () => true },
    ensureBlockId: (path, offset, createId) => store.ensureParagraphBlockId(path, offset, createId),
    onBlockError: (reason) => errors.push(reason),
  });
  file = Object.assign(new h.TFile(), { path: 'Notes/demo.md', basename: 'demo', stat: { mtime: 1, size: raw.length } });
  const { entryStore: { EntryStore } } = loadEntryStoreModules(h.obsidian);
  store = new EntryStore(
    {
      vault: {
        getAbstractFileByPath: (p) => (p === file.path ? file : null),
        process: async (_f, fn) => { raw = fn(raw); return raw; },
      },
      metadataCache: { getFileCache: () => ({ blocks: {} }) },
    },
    () => ({}),
  );

  const normalized = raw.replace(/\r\n/g, '\n');
  const appendOffset = normalized.indexOf('First paragraph line') + 'First paragraph line'.length;
  h.enter('[[demo#^First');
  h.pending.shift()([{
    type: 'paragraph',
    file,
    path: file.path,
    displayText: 'First paragraph line',
    paragraphText: 'First paragraph line',
    appendOffset,
  }]);
  await settle();
  assert.ok(h.wikiPanel.style.bottom, 'preferAbove positions completion panel above textarea');
  assert.equal(h.wikiPanel.style.top, undefined);

  h.input.emit('keydown', { key: 'Enter' });
  await settle();
  assert.equal(errors.length, 0);
  const idMatch = raw.match(/First paragraph line \^([a-z0-9]+)\r\n\r\nSecond paragraph$/);
  assert.ok(idMatch, 'paragraph block ID written atomically while preserving CRLF');
  assert.equal(h.input.value, `[[Notes/demo#^${idMatch[1]}|demo]]`);
});
