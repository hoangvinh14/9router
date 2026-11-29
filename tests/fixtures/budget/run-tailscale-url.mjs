import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
if(process.platform!=='linux'||process.version!=='v24.21.0'||process.argv.length!==2||process.env.NODE_OPTIONS||process.env.NODE_PATH)throw Error('Clean pinned Node required');
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const files=['src/shared/utils/tailscaleUrl.js','src/lib/tunnel/tailscale/tailscale.js','src/lib/tunnel/tailscale/manager.js','tests/unit/tailscale-browser-url.test.mjs','tests/fixtures/budget/tailscale-url-loader.mjs','tests/fixtures/budget/tailscale-url-stubs.mjs','src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js','node_modules/@babel/parser/package.json','node_modules/@babel/parser/lib/index.js'];
const args=['--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL','--ro-bind','/usr/lib','/usr/lib','--ro-bind','/lib','/lib'];
if(fs.existsSync('/lib64'))args.push('--ro-bind','/lib64','/lib64');
for(const file of [...files,'tests/fixtures/budget/module-scope.json']){
 const source=path.join(repo,file);for(let p=source;p!==path.dirname(p);p=path.dirname(p))if(fs.lstatSync(p).isSymbolicLink())throw Error('Symlink input');
 if(!fs.lstatSync(source).isFile())throw Error('Nonfile input');
 args.push('--ro-bind',source,file.endsWith('module-scope.json')?'/app/package.json':'/app/'+file);
}
args.push('--ro-bind',fs.realpathSync(process.execPath),'/runtime/node','--proc','/proc','--dev','/dev','--tmpfs','/tmp','--tmpfs','/sandbox');
for(const dir of ['home','tmp','data','config','cache'])args.push('--dir','/sandbox/'+dir);
args.push('--chdir','/app','--remount-ro','/','--','/runtime/node','--unhandled-rejections=strict','--experimental-loader','/app/tests/fixtures/budget/tailscale-url-loader.mjs','--test','--test-concurrency=1','/app/tests/unit/tailscale-browser-url.test.mjs');
const env={PATH:'/runtime',HOME:'/sandbox/home',TMPDIR:'/sandbox/tmp',DATA_DIR:'/sandbox/data',XDG_DATA_HOME:'/sandbox/data',XDG_CONFIG_HOME:'/sandbox/config',XDG_CACHE_HOME:'/sandbox/cache',NODE_ENV:'test',LANG:'C',TZ:'UTC',TAILSCALE_URL_SANDBOX:'1',BUDGET_OUTER_NET:fs.readlinkSync('/proc/self/ns/net')};
const r=spawnSync('/usr/bin/bwrap',args,{env,stdio:'inherit',timeout:30000,killSignal:'SIGKILL'});
if(r.error||r.signal||r.status!==0){console.error('Tailscale URL sandbox failed; no host fallback',r.error?.code,r.signal,r.status);process.exitCode=1;}
