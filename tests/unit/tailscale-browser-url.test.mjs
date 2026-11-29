import fs from 'node:fs';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {test,mock} from 'node:test';
import {parse} from '@babel/parser';
import {validateTailscaleBrowserUrl as valid,extractTailscaleBrowserUrl as extract,openTailscaleBrowserUrl as open} from '../../src/shared/utils/tailscaleUrl.js';
assert.equal(process.env.TAILSCALE_URL_SANDBOX,'1');
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'),process.env.BUDGET_OUTER_NET);
const token='https://login.tailscale.com/a/privateFixtureToken';
test('HTTPS destinations preserve token/query/fragment and custom HTTPS, invalid URLs never open',()=>{
 for(const url of [token,token+'?q=exact%2Ftoken#step','https://custom.example:8443/auth?token=x','HTTPS://custom.example/auth']){
  assert.equal(valid(url),url);const calls=[];assert.equal(open(url,(...args)=>calls.push(args)),true);assert.deepEqual(calls,[[url,'tailscale_auth','width=600,height=700,noopener,noreferrer']]);
 }
 for(const url of [null,{},'', 'javascript:alert(1)','data:text/html,x','file:///etc/passwd','http://custom.example/a','//login.tailscale.com/a/x',' https://login.tailscale.com/a/x',token+'\n',token+'\u0000','https://user:pass@login.tailscale.com/a/x','https://login.tailscale.com\\@evil.example/a/x','https:///a']){
  assert.equal(valid(url),null,String(url));assert.equal(open(url,()=>assert.fail('opened invalid destination')),false);
 }
});
test('stdout extraction validates whole authority and waits across chunks/exit until complete',()=>{
 assert.equal(extract(token,{login:true}),null);
 assert.equal(extract(token+'\n',{login:true}),token);
 assert.equal(extract(token,{login:true,final:true}),token);
 for(const bad of [token+'@evil.example', 'https://login.tailscale.com.evil.example/a/x','https://login.tailscale.com:444/a/x','https://login.tailscale.com\\evil/a/x'])assert.equal(extract(bad+'\n',{login:true,final:true}),null);
 assert.equal(extract('https://login.tailscale.com/f/funnel?token=x\n'),'https://login.tailscale.com/f/funnel?token=x');
});
test('actual Endpoint storage and popup callbacks validate independently, including tampered state',()=>{
 const source=fs.readFileSync('/app/src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js','utf8');
 const ast=parse(source,{sourceType:'module',plugins:['jsx']});let storeNode;let openNode;
 function visit(node){
  if(!node||typeof node!=='object')return;
  if(node.type==='VariableDeclarator'&&node.id?.name==='requestUserAuth')storeNode=node.init;
  if(node.type==='JSXAttribute'&&node.name?.name==='onClick'&&node.value?.expression?.type==='ArrowFunctionExpression'){
   const candidate=node.value.expression;if(source.slice(candidate.start,candidate.end).includes('openTailscaleBrowserUrl(tsAuthUrl,'))openNode=candidate;
  }
  for(const value of Object.values(node))if(Array.isArray(value))value.forEach(visit);else if(value&&typeof value==='object')visit(value);
 }
 visit(ast);assert.ok(storeNode);assert.ok(openNode);
 let stored='';let label='';let cleared=0;let status;const opened=[];
 const store=Function('validateTailscaleBrowserUrl','setTsAuthUrl','setTsAuthLabel',`return (${source.slice(storeNode.start,storeNode.end)});`)(valid,value=>{stored=value;},value=>{label=value;});
 store(token,'Login');assert.equal(stored,token);assert.equal(label,'Login');
 assert.throws(()=>store('javascript:privateFixtureToken','Bad'),e=>e.message.includes('invalid')&&!e.message.includes('privateFixtureToken'));assert.equal(stored,token);
 for(const url of [token,'javascript:privateFixtureToken']){
  const callback=Function('openTailscaleBrowserUrl','tsAuthUrl','window','clearUserAuth','setTsStatus',`return (${source.slice(openNode.start,openNode.end)});`)(open,url,{open:(...args)=>opened.push(args)},()=>{cleared++;},value=>{status=value;});callback();
 }
 assert.deepEqual(opened,[[token,'tailscale_auth','width=600,height=700,noopener,noreferrer']]);assert.equal(cleared,1);assert.equal(status.type,'error');assert.equal(JSON.stringify(status).includes('privateFixtureToken'),false);
 // Actual callback execution, not mounted Endpoint/DOM, server/auth E2E or a trusted-host guarantee.
});
let ordinal=0;
async function nativeScenario(run){
 const children=[];const intervals=[];const timeouts=[];const logs=[];let auth=null;
 const restore=[];
 const patch=(object,name,fn)=>{const m=mock.method(object,name,fn);restore.push(()=>m.mock.restore());};
 patch(Date,'now',()=>100);
 patch(fs,'existsSync',p=>p==='/sandbox/data/bin/tailscale');
 patch(childProcess,'execSync',command=>{
  if(command.startsWith('pgrep '))return 'tailscaled --socket=/sandbox/data/tailscale/tailscaled.sock';
  if(command.includes('status --json'))return JSON.stringify({BackendState:'NeedsLogin',AuthURL:auth});
  if(command.includes('funnel --bg reset'))return '';
  throw Error('Unadmitted command');
 });
 patch(childProcess,'exec',(...args)=>{const callback=args.at(-1);callback(null,JSON.stringify({BackendState:'NeedsLogin'}),'');return new EventEmitter();});
 patch(childProcess,'spawn',()=>{const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.unref=()=>{};child.kill=()=>true;children.push(child);return child;});
 for(const method of ['log','error','warn'])patch(console,method,(...args)=>logs.push(args.join(' ')));
 patch(globalThis,'setInterval',fn=>{intervals.push(fn);return intervals.length;});patch(globalThis,'clearInterval',()=>{});
 patch(globalThis,'setTimeout',fn=>{timeouts.push(fn);return timeouts.length;});patch(globalThis,'clearTimeout',()=>{});
 syncBuiltinESMExports();
 try{
  const api=await import(`../../src/lib/tunnel/tailscale/tailscale.js?case=${ordinal++}`);
  await run({api,children,intervals,timeouts,logs,setAuth:value=>{auth=value;}});
 }finally{for(const undo of restore.reverse())undo();syncBuiltinESMExports();}
}
test('actual login status blocks active schemes then returns exact custom HTTPS URL to browser guard',async()=>{
 await nativeScenario(async({api,children,intervals,setAuth})=>{
  let settled=false;const promise=api.startLogin('fixture').then(value=>{settled=true;return value;});
  setAuth('javascript:privateFixtureToken');intervals[0]();await Promise.resolve();assert.equal(settled,false);
  setAuth('https://custom.example/auth?token=privateFixtureToken');intervals[0]();
  const result=await promise;assert.equal(result.authUrl,'https://custom.example/auth?token=privateFixtureToken');
  const calls=[];open(result.authUrl,(...args)=>calls.push(args));assert.equal(calls.length,1);assert.equal(children.length,1);
 });
});
test('actual login exit before trailing data cannot truncate token; close ends stream',async()=>{
 await nativeScenario(async({api,children})=>{
  let settled=false;const promise=api.startLogin('fixture').then(value=>{settled=true;return value;});
  const child=children[0];child.stdout.emit('data',Buffer.from('https://login.tailscale.com/a/private'));
  child.emit('exit',0);await Promise.resolve();assert.equal(settled,false);
  child.stdout.emit('data',Buffer.from('FixtureToken'));await Promise.resolve();assert.equal(settled,false);
  child.emit('close',0);assert.equal((await promise).authUrl,token);
 });
});
test('actual login timeout never finalizes incomplete stdout and errors/logs omit token',async()=>{
 await nativeScenario(async({api,children,timeouts,logs})=>{
  const promise=api.startLogin('fixture');children[0].stderr.emit('data',Buffer.from(token));
  const rejected=assert.rejects(promise,e=>!e.message.includes('privateFixtureToken')&&e.message.includes('timed out'));
  timeouts[0]();await rejected;assert.equal(logs.join('\n').includes('privateFixtureToken'),false);
 });
});
test('actual funnel chunk/exit-close preserves full URL and failure output is not leaked',async()=>{
 await nativeScenario(async({api,children,logs})=>{
  let settled=false;const promise=api.startFunnel(20128).then(v=>{settled=true;return v;});const child=children[0];
  child.stderr.emit('data',Buffer.from('Funnel is not enabled\nhttps://login.tailscale.com/f/private'));
  child.emit('exit',1);await Promise.resolve();assert.equal(settled,false);
  child.stderr.emit('data',Buffer.from('FixtureToken'));child.emit('close',1);
  assert.deepEqual(await promise,{funnelNotEnabled:true,enableUrl:'https://login.tailscale.com/f/privateFixtureToken'});
  assert.equal(logs.join('\n').includes('privateFixtureToken'),false);
 });
 await nativeScenario(async({api,children,logs})=>{
  const promise=api.startFunnel(20128);const rejected=assert.rejects(promise,e=>!e.message.includes('privateFixtureToken')&&e.message.includes('failed'));
  children[0].stderr.emit('data',Buffer.from('privateFixtureToken'));children[0].emit('close',1);await rejected;
  assert.equal(logs.join('\n').includes('privateFixtureToken'),false);
 });
});
test('actual manager needs-login response preserves URL without logging authorization token',async()=>{
 const logs=[];const capture=mock.method(console,'log',(...args)=>logs.push(args.join(' ')));
 try{const {enableTailscale}=await import('../../src/lib/tunnel/tailscale/manager.js');const result=await enableTailscale();assert.equal(result.authUrl,token);assert.equal(result.needsLogin,true);assert.equal(logs.join('\n').includes('privateFixtureToken'),false);}finally{capture.mock.restore();}
});
