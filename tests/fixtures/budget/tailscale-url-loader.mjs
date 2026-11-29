// Explicit unrelated native/DB/daemon seams; actual URL helper/login/funnel/manager.
export async function resolve(specifier,context,nextResolve){
 const parent=context.parentURL?new URL(context.parentURL).pathname:'';
 if(parent.endsWith('/src/lib/tunnel/tailscale/tailscale.js')){
  if(specifier==='@/lib/dataDir.js')return {url:'data:text/javascript,export const DATA_DIR="/sandbox/data";',shortCircuit:true};
  if(specifier==='@/mitm/dns/dnsConfig')return {url:'data:text/javascript,export function execWithPassword(){throw Error("Privileged execution not admitted");}',shortCircuit:true};
 }
 if(parent.endsWith('/src/lib/tunnel/tailscale/manager.js')){
  if(['../shared/state.js','./tailscale.js','./healthCheck.js','./config.js','@/lib/localDb','@/mitm/manager'].includes(specifier))return {url:new URL('./tailscale-url-stubs.mjs',import.meta.url).href,shortCircuit:true};
 }
 return nextResolve(specifier,context);
}
