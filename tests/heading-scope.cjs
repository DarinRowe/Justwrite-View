const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const ts = require('typescript');
const vm = require('node:vm');
function load(file, imports = {}) {
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
  const module = {exports:{}};
  vm.runInNewContext(code, {module,exports:module.exports,require:(name)=>imports[name], console,Date,Set,RegExp});
  return module.exports;
}
const p = load('src/memos/core/parser.ts');
class TFile {}
const writer = load('src/memos/core/memoWriter.ts', {'obsidian':{TFile,Notice:class{}},'./parser':p,'../../i18n':{t:s=>s}});
const file = Object.assign(new TFile(), {path:'Journal/2026-12-09.md',basename:'2026-12-09',stat:{mtime:0}});
const note = '---\ntest: true\n---\n\n## Diary\n- 09:30 diary bullet\n\n\n\n```md\n## Memos\n```\n\n## Memos draft\n- 10:00 draft\n\n## Memos\n- 14:00\n  desired memo\n  \n  - nested item\n\n## Later\n- 15:00 later diary';
test('strict heading uses global source indices and ignores prefix/fenced headings',()=>{
 const entries = p.parseDailyNoteToMemos(file,note.replaceAll('\n','\r\n'),'HH:mm','Memos');
 assert.equal(entries.length,1);
 assert.equal(entries[0].content,'desired memo\n\n- nested item');
 const block = p.getMemoBlockRanges(note)[entries[0].sourceIndex];
 assert.ok(block.raw.includes('desired memo'));
 assert.equal(note.split('\n')[entries[0].sourceLine], '- 14:00');
});
test('editing a filtered memo leaves diary bullets intact',async()=>{
 const memo=p.parseDailyNoteToMemos(file,note,'HH:mm','Memos')[0];
 const app={vault:{getAbstractFileByPath:()=>file,cachedRead:async()=>note}};
 const out=await writer.rewriteMemoBlock(app,memo,'HH:mm',b=>p.serializeMemoBlock('edited\n\n```sh\necho ok\n```',b.timestampLabel));
 assert.ok(out.content.includes('- 09:30 diary bullet'));
 assert.ok(out.content.includes('- 10:00 draft'));
 assert.ok(out.content.includes('## Later\n- 15:00 later diary'));
 assert.ok(out.content.includes('  edited'));
});
test('multi-paragraph Markdown roundtrip',()=>{
 const body='# Title\n\nParagraph 1.\n\n- parent\n  - child\n\n```js\nconst x=1;\n```';
 assert.equal(p.parseMemoBlock(p.serializeMemoBlock(body,'12:00'),'HH:mm').content,body);
});
test('capture date aligns with JustWrite across midnight',()=>{
 const {captureDate}=load('src/memos/core/captureClock.ts');
 const wall=captureDate(new Date('2026-12-09T18:00:00Z'),'Asia/Singapore');
 assert.equal(wall.getUTCDate(),10);
 assert.equal(wall.getUTCHours(),2);
 assert.equal(wall.getUTCMinutes(),0);
});
test('a shifted card edits the original body and preserves the inserted card',async()=>{
 const memo=p.parseDailyNoteToMemos(file,note,'HH:mm','Memos')[0];
 const changed=note.replace('## Memos\n','## Memos\n- 13:59\n  newly inserted\n');
 const app={vault:{getAbstractFileByPath:()=>file,cachedRead:async()=>changed}};
 const out=await writer.rewriteMemoBlock(app,memo,'HH:mm',b=>p.serializeMemoBlock('updated original',b.timestampLabel));
 assert.ok(out.content.includes('  newly inserted'));
 assert.ok(out.content.includes('  updated original'));
 assert.ok(out.content.includes('- 09:30 diary bullet'));
});
test('root code examples are not cards; nested broken fences cannot swallow later diary sections',()=>{
 const raw='```md\n- 12:00 fake memo\n```\n\n## Memos\n- 14:00\n  real\n  ```md\n  ## nested\n  ``` #annotation\n\n## Later\n- 16:00 diary';
 const memos=p.parseDailyNoteToMemos(file,raw,'HH:mm','Memos');
 assert.equal(memos.length,1);
 assert.ok(memos[0].content.startsWith('real'));
 assert.equal(p.parseDailyNoteToMemos(file,raw,'HH:mm').length,2);
});
test('code indentation, hard breaks, blank code lines and literal status markers survive',()=>{
 for(const body of ['    first indented code\n    second line','first line  \nsecond line','```python\ndef f():\n    x=1\n\n\n    return x\n```','```text\n[pinned::20261209120000]\n```']) {
  assert.equal(p.parseMemoBlock(p.serializeMemoBlock(body,'12:00'),'HH:mm').content,body);
 }
});
test('wall fields are independent of this computer daylight-saving gaps',()=>{
 const {captureDate}=load('src/memos/core/captureClock.ts');
 const wall=captureDate(new Date('2026-03-07T18:30:00Z'),'Asia/Singapore');
 assert.equal(wall.getUTCDate(),8);assert.equal(wall.getUTCHours(),2);assert.equal(wall.getUTCMinutes(),30);
});
test('atomic rewrite re-resolves shifted source against current text',async()=>{
 const memo=p.parseDailyNoteToMemos(file,note,'HH:mm','Memos')[0];
 let raw=note.replace('## Memos\n','## Memos\n- 13:59\n  another writer\n');
 const app={vault:{getAbstractFileByPath:()=>file,process:async(f,update)=>{raw=update(raw);}}};
 assert.equal(await writer.applyMemoRewrite(app,memo,'HH:mm',b=>p.serializeMemoBlock('atomic edit',b.timestampLabel)),true);
 assert.ok(raw.includes('another writer'));assert.ok(raw.includes('atomic edit'));assert.ok(raw.includes('diary bullet'));
});
test('bulk deletion preserves neighboring diary text and refuses restored targets',()=>{
 const mark='20261209150000';
 const raw='## Diary\n- 09:00 keep\n\n\n\n## Memos\n'+p.serializeMemoBlock('one','12:00',{deletedAt:mark})+'\n\n'+p.serializeMemoBlock('two','13:00',{deletedAt:mark})+'\n\n## Later\n- 17:00 keep too';
 const selected=p.parseDailyNoteToMemos(file,raw,'HH:mm','Memos');
 const inserted=raw.replace('## Memos\n','## Memos\n'+p.serializeMemoBlock('new live memo','14:00')+'\n\n');
 const result=writer.removeMarkedMemoContent(inserted,selected,'HH:mm');
 assert.ok(result.includes('## Diary\n- 09:00 keep\n\n\n\n## Memos'));
 assert.ok(result.includes('## Later\n- 17:00 keep too'));assert.ok(result.includes('new live memo'));
 assert.ok(!result.includes('  one'));assert.ok(!result.includes('  two'));
 assert.equal(writer.removeMarkedMemoContent(raw.replaceAll(`[deleted::${mark}]`,''),selected,'HH:mm'),null);
});
test('removed scoped memo cannot retarget same-text diary or another yearly day',async()=>{
 const daily='## Diary\n- 09:00\n  same\n\n## Memos\n- 09:00\n  same';
 const memo=p.parseDailyNoteToMemos(file,daily,'HH:mm','Memos')[0];
 assert.equal(writer.findCurrentMemoRange('## Diary\n- 09:00\n  same\n\n## Memos',memo,'HH:mm'),null);
 const yearly='## 2026-12-08\n- 09:00\n  same\n\n## 2026-12-09\n- 09:00\n  same';
 const selected=p.parseYearlyNoteToMemos(file,yearly,'HH:mm')[1];
 assert.equal(writer.findCurrentMemoRange('## 2026-12-08\n- 09:00\n  same\n\n## 2026-12-09',selected,'HH:mm'),null);
});
test('last-line Markdown hard-break spaces survive file parsing and status writes',()=>{
 const raw='## Memos\n- 09:00\n  last  \n';
 const memo=p.parseDailyNoteToMemos(file,raw,'HH:mm','Memos')[0];
 assert.equal(memo.content,'last  ');
 assert.equal(p.parseMemoBlock(p.serializeMemoBlock(memo.content,'09:00',{pinnedAt:'20261209100000'}),'HH:mm').content,'last  ');
});
test('date-only memo keeps its unknown time through reads and edits',()=>{
 const raw=p.serializeMemoBlock('No original time\n\n- original list','--:--');
 const parsed=p.parseMemoBlock(raw,'HH:mm');assert.equal(parsed.timestampLabel,'--:--');
 assert.equal(parsed.content,'No original time\n\n- original list');
 const memo=p.parseDailyNoteToMemos(file,'## Memos\n'+raw,'HH:mm','Memos')[0];
 assert.equal(memo.createdLabel,'--:--');assert.equal(memo.dayKey,'2026-12-09');
});
test('bulk removal validates duplicates, mixed sections and stale markers before writing',()=>{
 const mark='20261209150000';
 const block=p.serializeMemoBlock('same','12:00',{deletedAt:mark});
 const live=p.serializeMemoBlock('same','12:00');
 const raw='## A\n'+live+'\n## B\n'+block+'\n### Child\n'+p.serializeMemoBlock('other','15:00',{deletedAt:mark});
 const selected=p.parseDailyNoteToMemos(file,raw,'HH:mm','B');
 const result=writer.removeMarkedMemoContent(raw,[...selected,selected[0]],'HH:mm');
 assert.ok(result.includes('## A\n'+live));assert.equal(p.parseDailyNoteToMemos(file,result,'HH:mm','B').length,0);
 assert.equal(writer.removeMarkedMemoContent(raw+'\n'+live,selected,'HH:mm'),null);
 assert.equal(writer.removeMarkedMemoContent(raw,[{...selected[0],deletedAt:'changed'}],'HH:mm'),null);
 assert.equal(writer.removeMarkedMemoContent(raw,[{...selected[0],sourceSection:'## Missing'}],'HH:mm'),null);
});
