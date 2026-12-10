const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const ts=require('typescript');
function load(name,imports={}){const module={exports:{}};vm.runInNewContext(ts.transpileModule(fs.readFileSync(name,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{module,exports:module.exports,require:n=>imports[n],console,Date,Set,Map,Promise});return module.exports;}
class TFile {}
const Vault = { recurseChildren(folder, visit) {
 for (const child of folder.children) {
  visit(child);
  if (child.children) this.recurseChildren(child, visit);
 }
}};
const parser=load('src/memos/core/parser.ts');
const {MemoStoreCache,loadMemosFromDailyNotes:loadMemos,isMemoStorePath}=load('src/memos/core/memoStore.ts',{'./parser':parser,obsidian:{TFile,Vault}});
function setup(count=12,cache=new MemoStoreCache()){
 const files=Array.from({length:count},(_,i)=>Object.assign(new TFile(),{path:`Memos/2026-06-${String(i+1).padStart(2,'0')}.md`,basename:`2026-06-${String(i+1).padStart(2,'0')}`,stat:{mtime:1,size:30}}));
 let reads=0,active=0,peak=0;
 const content=new Map(files.map(f=>[f.path,'## Memos\n- 10:00\n  original #tag']));
 const app={vault:{getFolderByPath:name=>name==="Memos"?{children:files}:null,getMarkdownFiles:()=>files,cachedRead:async f=>{reads++;active++;peak=Math.max(peak,active);await Promise.resolve();active--;if(!content.has(f.path))throw Error('read failed');return content.get(f.path);}}};
 return {files,content,cache,app,stats:()=>({reads,peak}),read:(heading='Memos',exclude)=>loadMemos(app,'Memos','HH:mm','daily',heading,exclude,cache)};
}
test('warm refresh shares parsed entries and performs zero additional reads',async()=>{const s=setup(1000);const first=await s.read();const second=await s.read();assert.equal(first.length,1000);assert.equal(s.stats().reads,1000);assert.ok(s.stats().peak<=4);assert.equal(first[0],second[0]);});
test('invalidation catches same-stat writes and reloads only the changed file',async()=>{const s=setup();await s.read();s.content.set(s.files[0].path,'## Memos\n- 11:00\n  changed');s.cache.invalidate(s.files[0].path);const next=await s.read();assert.equal(s.stats().reads,13);assert.equal(next[0].content,'changed');});
test('rename/delete and heading changes do not leave stale results',async()=>{const s=setup(2);await s.read();const f=s.files[0],old=f.path;s.cache.invalidate(old);f.path='Memos/2026-07-01.md';f.basename='2026-07-01';s.content.set(f.path,s.content.get(old));let items=await s.read();assert.equal(items[0].sourcePath,f.path);assert.equal(items[0].dayKey,'2026-07-01');s.files.splice(1,1);items=await s.read();assert.equal(items.length,1);assert.equal((await s.read('Other')).length,0);assert.equal((await s.read('Memos',f.path)).length,0);});
test('concurrent callers share in-flight reads',async()=>{const s=setup(20);const [a,b]=await Promise.all([s.read(),s.read()]);assert.equal(a.length,b.length);assert.equal(s.stats().reads,20);});
test('cache capacity and clear release entries without dropping displayed memos',async()=>{const s=setup(2,new MemoStoreCache(1));const a=await s.read();await s.read();assert.equal(a.length,2);assert.equal(s.stats().reads,4);s.cache.clear();assert.equal((await s.read()).length,2);});
test('a failed read can recover on the next refresh',async()=>{const s=setup(1);s.content.clear();assert.equal((await s.read()).length,0);s.content.set(s.files[0].path,'## Memos\n- 12:00\n  recovered');assert.equal((await s.read())[0].content,'recovered');});
test('relevance respects folder boundaries, modes and file extension',()=>{assert.equal(isMemoStorePath('Journal/2026-01-01.md','Memos','daily'),false);assert.equal(isMemoStorePath('Memos-other/a.md','Memos','all'),false);assert.equal(isMemoStorePath('Memos/2026.md','Memos','daily'),false);assert.equal(isMemoStorePath('Memos/2026.md','Memos','yearly'),true);assert.equal(isMemoStorePath('Memos/a.png','Memos','all'),false);});
test('a scan above capacity retains warm files instead of cycling every entry',async()=>{const s=setup(3,new MemoStoreCache(16*1024*1024,2));await s.read();const before=s.stats().reads;await s.read();assert.equal(s.stats().reads-before,1);});
test('dedicated folder walks only its subtree, including nested notes', async () => {
 const s = setup(1);
 const file = s.files[0];
 const original = s.content.get(file.path);
 file.path = 'Memos/nested/' + file.basename + '.md';
 s.content.set(file.path, original);
 s.app.vault.getMarkdownFiles = () => assert.fail('whole vault enumerated');
 s.app.vault.getFolderByPath = name => name === 'Memos' ? {children:[{children:[file]}]} : null;
 assert.equal((await s.read())[0].sourcePath, file.path);
 assert.equal((await loadMemos(s.app, 'Missing', 'HH:mm', 'daily', 'Memos')).length, 0);
 s.app.vault.getMarkdownFiles = () => [file];
 assert.equal((await loadMemos(s.app, '/', 'HH:mm', 'daily', 'Memos')).length, 1);
});
test('tag-search skips rejected bodies and heatmap reads only visible previews', () => {
 const {filterMemos,buildMemoHeatmap} = load('src/memos/core/viewModel.ts');
 const date = new Date();
 const today = [date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
 let reads = 0;
 const make = (dayKey, tags) => ({dayKey,tags,sourceBasename:'note', get content() { reads++; return ' BODY '; }});
 const entries = [make('2000-01-01',[]), ...Array.from({length:9},()=>make(today,[])), make(today,['#a/b'])];
 assert.equal(filterMemos(entries,'body','#a',null,'created-desc','active').length,1);
 assert.equal(reads,1);
 reads=0;
 const {heatmap,totalDays} = buildMemoHeatmap(entries);
 const cell=heatmap.flatMap(w=>w.cells).find(c=>c.isToday);
 assert.equal(totalDays,2);
 assert.equal(cell.count,10);
 assert.equal(cell.previews.length,5);
 assert.equal(reads,5);
});
test('attachment filters scan one immutable record once, including empty results',()=>{
 const {filterMemos}=load('src/memos/core/viewModel.ts');
 let reads=0;
 const make = body=>({tags:[],get content(){reads++;return body;}});
 const photo=make('![[beach.PNG|summer]] ![audio](song.mp3?x=1)'), plain=make('just text');
 const apply=(records,kind)=>filterMemos(records,'',null,null,'created-desc','all',kind);
 assert.equal(apply([photo,plain],'has-image')[0],photo);
 assert.equal(apply([photo,plain],'has-audio')[0],photo);
 assert.equal(apply([photo,plain],'has-video').length,0);
 assert.equal(reads,2);
 assert.equal(apply([make('![[clip.mov]]'),plain],'has-video').length,1);
 assert.equal(reads,3);
});
test('wikilink suggestions retain ranking, Unicode paths and normalized paragraph offsets',async()=>{
 const {getWikilinkSuggestions,parseWikilinkContext}=load('src/memos/wikilink.ts',{obsidian:{TFile}});
 const files=['home/z.md','x/A.md','home/b.md','home/a.md'].map(path=>Object.assign(new TFile(),{path,basename:path.split('/').pop().slice(0,-3),parent:{path:path.split('/')[0]}}));
 const raw='---\r\nkey: x\r\n---\r\n\r\n# Header\r\n\r\n原文\r\n second  \r\n\r\nother ^known';
 const app={vault:{getMarkdownFiles:()=>files,getAbstractFileByPath:()=>files[0],cachedRead:async()=>raw},metadataCache:{getFileCache:()=>({headings:[{heading:'A'},{heading:'B'}],blocks:{abc:{}}})}};
 const query=(text,limit)=>getWikilinkSuggestions(app,parseWikilinkContext(text,text.length),files[0].path,null,limit);
 assert.deepEqual(Array.from(await query('[[',2),i=>i.path),['home/z.md','home/a.md']);
 assert.deepEqual(Array.from(await query('[[#',2),i=>i.heading),['A','B']);
 const [para]=await query('[[#^原',1);
 assert.equal(para.paragraphText,'原文 second');
 assert.ok(raw.replaceAll('\r\n','\n').slice(0,para.appendOffset).endsWith('second  '));
 assert.equal(parseWikilinkContext('[[old]] hello',13),null);
});
