import {pathToFileURL} from 'node:url';
import {resolve as resolveMutation} from './mutation-loader.mjs';
export function resolve(specifier,context,nextResolve){
 if(decodeURIComponent(context.parentURL??'')==='file:///app/src/app/api/keys/[id]/route.js'){
  const aliases={'@/lib/localDb':'src/lib/db/index.js','@/shared/utils/keyAccess.js':'src/shared/utils/keyAccess.js'};
  if(specifier==='next/server')return {url:'data:text/javascript,export const NextResponse=Response',shortCircuit:true};
  const file=aliases[specifier]||(specifier.startsWith('@/lib/accounting/')?specifier.replace('@/','src/'):null);
  if(file)return nextResolve(pathToFileURL('/app/'+file).href,context);
 }
 if(context.parentURL==='file:///app/src/lib/accounting/management-auth.js'&&specifier==='../auth/dashboardSession.js')
  return nextResolve(pathToFileURL('/app/tests/fixtures/budget/management-session-stub.mjs').href,context);
 return resolveMutation(specifier,context,nextResolve);
}
