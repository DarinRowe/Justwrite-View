const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const cli = process.env.OBSIDIAN_CLI || '/Applications/Obsidian.app/Contents/MacOS/obsidian';
const call = args => execFileSync(cli, ['vault=obsidian-vault-backup', ...args], {encoding:'utf8', timeout:180000, maxBuffer:32*1024*1024});
const parse = raw => JSON.parse(raw.slice(raw.indexOf('{')));
const cdp = (method, params={}) => parse(call(['dev:cdp', `method=${method}`, `params=${JSON.stringify(params)}`]));
const out = process.argv[2] || 'docs/performance/long-profile.json';
cdp('Performance.enable');
cdp('Profiler.enable');
cdp('Profiler.setSamplingInterval', {interval:1000});
const before=cdp('Performance.getMetrics');
cdp('Profiler.start');
let result;
try {
  const prefix = process.argv.includes('--single') ? 'const stressFixture={journals:1,paragraphs:2000,codeLines:3000};\n' : '';
  const raw=call(['eval',`code=${prefix}${fs.readFileSync(path.join(__dirname,'long-journal.cjs'),'utf8')}`]);
  if (!raw.includes('=> ')) throw new Error(raw);
  result=JSON.parse(raw.slice(raw.indexOf('=> ')+3));
} finally {
  const stopped=cdp('Profiler.stop');
  const profile=stopped.profile;
  const after=cdp('Performance.getMetrics');
  const nodes=new Map(profile.nodes.map(n=>[n.id,n]));
  const parents=new Map();
  for(const node of profile.nodes) for(const child of node.children||[]) parents.set(child,node.id);
  const stacks=new Map();
  const times=new Map();
  for(let i=0;i<(profile.samples||[]).length;i++) {
    const n=nodes.get(profile.samples[i]);
    const f=n.callFrame;
    const key=JSON.stringify({name:f.functionName||'(anonymous)',url:f.url,line:f.lineNumber});
    if (['querySelectorAll','removeChild','getBoundingClientRect'].includes(f.functionName)) {
      const chain=[]; let current=n;
      while(current && chain.length<10) {chain.push(current.callFrame.functionName||'(anonymous)');current=nodes.get(parents.get(current.id));}
      const stack=chain.join(' <- ');stacks.set(stack,(stacks.get(stack)||0)+(profile.timeDeltas[i]||0)/1000);
    }
    times.set(key,(times.get(key)||0)+(profile.timeDeltas[i]||0)/1000);
  }
  const metrics=Object.fromEntries(after.metrics.filter(m=>/Duration|Count/.test(m.name)).map(m=>[m.name,m.value-(before.metrics.find(b=>b.name===m.name)?.value||0)]));
  const top=[...times].sort((a,b)=>b[1]-a[1]).slice(0,40).map(([k,ms])=>({...JSON.parse(k),selfMs:+ms.toFixed(1)}));
  const hotStacks=[...stacks].sort((a,b)=>b[1]-a[1]).slice(0,15).map(([stack,ms])=>({stack,ms:+ms.toFixed(1)}));
  fs.writeFileSync(out, JSON.stringify({metrics,top,hotStacks,result},null,2)+'\n');
  console.log(JSON.stringify({metrics,hotStacks,top:top.slice(0,8)},null,2));
  cdp('Profiler.disable');
  cdp('Performance.disable');
}
