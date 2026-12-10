const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript');
const moduleUnderTest={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('src/settings/legacyMigration.ts','utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{module:moduleUnderTest,exports:moduleUnderTest.exports,require:()=>({normalizePath:p=>p.replace(/\/{2,}/g,'/')})});
const {loadCompatibleSettings}=moduleUnderTest.exports;
function setup({current,exists=false,legacy,configDir='.obsidian'}={}){
 const oldPath=`${configDir}/plugins/memos-view/data.json`,newPath=`${configDir}/plugins/justwrite-view/data.json`;
 const files=new Map();if(legacy!==undefined)files.set(oldPath,legacy);if(exists)files.set(newPath,JSON.stringify(current??null));
 let saves=0;const app={vault:{configDir,adapter:{exists:async p=>files.has(p),read:async p=>files.get(p),write:async(p,value)=>files.set(p,value)}}};
 const plugin={loadData:async()=>current,saveData:async value=>{saves++;current=JSON.parse(JSON.stringify(value));files.set(newPath,JSON.stringify(value));}};
 return {app,plugin,files,oldPath,newPath,saves:()=>saves,read:()=>loadCompatibleSettings(app,plugin)};
}
test('copies complete legacy settings once without modifying the old file',async()=>{const old={memoFolder:'Memos',captureTimezone:'Asia/Singapore',wechat:{botToken:'test-token',enabled:false},futureSetting:{nested:['keep']}};const raw=JSON.stringify(old);const s=setup({legacy:raw});assert.equal(JSON.stringify(await s.read()),raw);assert.equal(s.files.get(s.oldPath),raw);assert.equal(JSON.stringify(await s.read()),raw);assert.equal(s.saves(),1);});
test('existing new settings, including an empty object, always win',async()=>{for(const current of [{},{memoFolder:'New'}]){const s=setup({current,exists:true,legacy:'{"memoFolder":"Old"}'});assert.equal(await s.read(),current);assert.equal(s.saves(),0);}});
test('a corrupt or null new settings file cannot be replaced by legacy data',async()=>{const s=setup({exists:true,legacy:'{"memoFolder":"Old"}'});await assert.rejects(s.read(),/preserved/);assert.equal(s.saves(),0);});
test('invalid legacy JSON/object fails without saving or deleting either file',async()=>{for(const legacy of ['{broken','[]','null','"text"']){const s=setup({legacy});await assert.rejects(s.read());assert.equal(s.saves(),0);assert.equal(s.files.get(s.oldPath),legacy);assert.equal(s.files.has(s.newPath),false);}});
test('a fresh install needs no legacy folder or settings write',async()=>{const s=setup();assert.equal(JSON.stringify(await s.read()),'{}');assert.equal(s.saves(),0);});
test('respects a custom Obsidian config directory',async()=>{const s=setup({configDir:'custom-config',legacy:'{"memoFolder":"Notes/Memos"}'});assert.equal((await s.read()).memoFolder,'Notes/Memos');assert.equal(s.files.has(s.newPath),true);});
test('settings written concurrently before import take priority',async()=>{const s=setup({legacy:'{"memoFolder":"Old"}'});s.app.vault.adapter.read=async p=>{if(p===s.oldPath){s.files.set(s.newPath,'{"memoFolder":"Concurrent"}');return s.files.get(p);}return s.files.get(p);};assert.equal((await s.read()).memoFolder,'Concurrent');assert.equal(s.saves(),0);});
test('a failed new-settings save preserves the complete old settings',async()=>{const raw='{"memoFolder":"Memos"}';const s=setup({legacy:raw});s.plugin.saveData=async()=>{throw Error('disk full')};await assert.rejects(s.read(),/disk full/);assert.equal(s.files.get(s.oldPath),raw);});

test('preserves WeChat receive state before importing credentials and keeps existing new state',async()=>{for(const existing of [false,true]){const s=setup({legacy:'{"memoFolder":"Memos"}'});const old=s.oldPath.replace('data.json','wechat-state.json'),current=s.newPath.replace('data.json','wechat-state.json');s.files.set(old,'{"cursor":"old","seenMessageIds":["message-1"]}');if(existing)s.files.set(current,'{"cursor":"new"}');await s.read();assert.equal(s.files.get(current),existing?'{"cursor":"new"}':s.files.get(old));assert.ok(s.files.has(old));}});
