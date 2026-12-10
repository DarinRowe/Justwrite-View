const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
function load(file, imports) {
 const code = ts.transpileModule(fs.readFileSync(file,'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const exports = {};
 vm.runInNewContext(code, {exports, require:n=>imports[n]??{}, Date, console});
 return exports;
}
class TFile {constructor(path){this.path=path;this.basename=path.split('/').at(-1).slice(0,-3);this.stat={mtime:1};}}
const obsidian={Plugin:class{},Notice:class{},TFile,normalizePath:s=>s};
const parser=load('src/memos/core/parser.ts',{obsidian});
const writer=load('src/memos/core/memoWriter.ts',{obsidian,'./parser':parser,'../../i18n':{t:s=>s}});
const imports={obsidian,'./memos/core/parser':parser,'./memos/core/memoWriter':writer,'./memos/core/captureClock':{captureDate:d=>d},'./dailyNotes/template':{readDailyNoteTemplate:async()=>'',renderDailyNoteTemplate:t=>t},'./i18n':{t:s=>s}};
imports['./memos/core/memoCapture']=load('src/memos/core/memoCapture.ts',{obsidian,'./parser':parser});
const Plugin=load('src/main.ts',imports).default;
function fixture(mode,initial,competitor) {
 const plugin=Object.create(Plugin.prototype);
 const file=new TFile('Memos/'+(mode==='daily'?'2026-12-09':'2026')+'.md');
 let raw=initial;
 const vault={
  getAbstractFileByPath:p=>p===file.path&&raw!==undefined?file:null,
  createFolder:async()=>{},cachedRead:async()=>raw,modify:async(f,value)=>{raw=value;},
  async create(path,value){await Promise.resolve();if(competitor!==undefined&&raw===undefined)raw=competitor;if(raw!==undefined)throw Error('already exists');raw=value;return file;},
  async process(f,transform){await Promise.resolve();raw=transform(raw);return raw;},
 };
 plugin.app={vault};plugin.settings={memoStoreMode:mode,memoFolder:'Memos',timestampFormat:'HH:mm',memoStoreHeading:'Memos'};
 plugin.invalidateMemoFile=()=>{};plugin.refreshAllMemosViews=async()=>{};
 const capture=s=>plugin.appendMemoToToday(s,{refresh:false,timestamp:new Date('2026-12-09T11:30:00Z')});
 const read=()=>mode==='daily'?parser.parseDailyNoteToMemos(file,raw,'HH:mm','Memos'):parser.parseYearlyNoteToMemos(file,raw,'HH:mm');
 return {plugin,file,capture,read,raw:()=>raw};
}
for(const mode of ['daily','yearly']){
 for(const state of ['existing','first creation','external creator']){
  test(mode+' concurrent captures preserve both records on '+state,async()=>{
   const old=mode==='daily'?'## Memos\n- 09:01 previous':'# 2026\n## 2026-12-09 Wed\n- 09:01 previous';
   const f=fixture(mode,state==='existing'?old:undefined,state==='external creator'?old:undefined);
   const results=await Promise.all([f.capture('first'),f.capture('second')]);assert.ok(results.every(Boolean));
   const expected=['first','second'];if(state!=='first creation')expected.push('previous');
   assert.deepEqual(Array.from(f.read(),m=>m.content).sort(),expected.sort());
  });
 }
}
test('annual capture ignores fence examples, matches localized suffix, stops at unrelated H2',async()=>{
 const e='\r\n';
 const front=['---','kind: year','---','','# 2026','','```md','## 2026-12-09 周三','- 10:00 sample','```','','','## 2026-12-09 Wednesday',''].join(e);
 const tail=['- 09:00 previous','','','','## Journal','- 10:00 personal',''].join(e);
 const f=fixture('yearly',front+tail);
 await f.capture('new line');assert.ok(f.raw().startsWith(front));assert.ok(f.raw().endsWith(tail));
 assert.deepEqual(Array.from(f.read(),m=>m.content),['new line','previous']);
 const m=f.read()[0];assert.equal(f.raw().split(e)[m.sourceLine],'- 11:30');assert.equal(m.sourceSection,'## 2026-12-09 Wednesday');
 assert.ok(await writer.applyMemoRewrite(f.plugin.app,m,'HH:mm',b=>parser.serializeMemoBlock('edited',b.timestampLabel)));
 assert.deepEqual(Array.from(f.read(),m=>m.content),['edited','previous']);
 assert.ok(f.raw().startsWith(front));assert.ok(f.raw().endsWith(tail));
});
test('duplicate annual headings resolve unique cards across occurrences and refuse ambiguous identity',()=>{
 const f=fixture('yearly','## 2026-12-09 Wed\n- 09:00 same\n\n## 2026-12-09 Wed\n- 09:00 unique\n- 09:00 same');
 const [first,second]=f.read();assert.ok(writer.findCurrentMemoRange(f.raw(),second,'HH:mm'));assert.equal(writer.findCurrentMemoRange(f.raw(),first,'HH:mm'),null);
});

for (const mode of ['daily','yearly']) {
 test(mode+' capture during editing keeps both mutations and all non-target bytes',async()=>{
  const heading=mode==='daily'?'## Memos':'## 2026-12-09 Wed';
  const f=fixture(mode,'---\r\na: b\r\n---\r\n\r\n'+heading+'\r\n- 09:01\r\n  old\r\n\r\n\r\n## Journal\r\nunchanged  \r\n');
  const [old]=f.read();
  const [capture,edit]=await Promise.all([f.capture('incoming'),writer.applyMemoRewrite(f.plugin.app,old,'HH:mm',m=>parser.serializeMemoBlock('updated',m.timestampLabel))]);
  assert.ok(capture);assert.ok(edit);
  assert.deepEqual(Array.from(f.read(),m=>m.content),['incoming','updated']);
  assert.ok(f.raw().endsWith('\r\n\r\n\r\n## Journal\r\nunchanged  \r\n'));
 });
}

const {WechatAgent}=load('src/wechat/agent.ts',{obsidian,'../memos/core/memoCapture':imports['./memos/core/memoCapture'],'../i18n':{isZhLocale:()=>false},'./types':{MessageItemType:{TEXT:1}}});
for(const mode of ['yearly','daily']){
 test(mode+' WeChat undo accepts CRLF and keeps simultaneous capture, literal examples and Journal',async()=>{
  const heading=mode==='daily'?'## Memos':'## 2026-12-09 Wednesday';
  const before='---\r\nkind: memo\r\n---\r\n\r\n'+heading+'\r\n';
  const after='```md\r\n- 11:30\r\n  wx\r\n```\r\n\r\n\r\n## Journal\r\n- 11:30\r\n  wx\r\n';
  const f=fixture(mode,before+after);const agent=new WechatAgent({plugin:f.plugin,wechat:{clipConfirmKeyword:''}});
  agent.lastMemo=await f.capture('wx');
  const [reply]=await Promise.all([agent.handle({item_list:[{type:1,text_item:{text:'undo'}}]}),f.capture('concurrent')]);
  assert.equal(reply,'The last memo was removed');assert.ok(f.raw().startsWith(before));assert.ok(f.raw().endsWith(after));
  assert.deepEqual(Array.from(f.read(),m=>m.content),['concurrent']);
 });
}
test('WeChat undo refuses an exact duplicate, retains annotations and changed records',async()=>{
 const f=fixture('daily','## Memos\n- 11:30\n  wx\n');
 const agent=new WechatAgent({plugin:f.plugin,wechat:{clipConfirmKeyword:''}});
 agent.lastMemo=await f.capture('wx');
 const before=f.raw();assert.match(await agent.undo(),/ambiguous/);assert.equal(f.raw(),before);
 agent.lastMemo=await f.capture('only');const m=f.read()[0];
 assert.ok(await writer.applyMemoRewrite(f.plugin.app,m,'HH:mm',b=>parser.serializeMemoBlock(b.content,b.timestampLabel,{pinnedAt:'20261209113000'})));
 const changed=f.raw();assert.match(await agent.undo(),/Cannot undo/);assert.equal(f.raw(),changed);
});

test('explicit legacy literal heading stays readable and writable',async()=>{
 const f=fixture('daily','#inbox\n- 09:01 previous\n\n## Other\n- 09:02 unrelated');
 f.plugin.settings.memoStoreHeading='#inbox';await f.capture('new');
 assert.equal(f.raw().split('#inbox').length,2);
 const entries=parser.parseDailyNoteToMemos(f.file,f.raw(),'HH:mm','#inbox');
 assert.deepEqual(Array.from(entries,m=>m.content),['new','previous']);
 assert.ok(writer.findCurrentMemoRange(f.raw(),entries[0],'HH:mm'));
});
