// One bounded diagnostic matrix; NOT a replacement for failed lint equality.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {ESLint} from 'eslint';
assert.equal(process.env.BUDGET_LINT_SANDBOX,'1');
assert.notEqual(fs.readlinkSync('/proc/self/ns/net'),process.env.BUDGET_OUTER_NET);
const file='/app/src/app/(dashboard)/dashboard/endpoint/EndpointPageClient.js';
const head=fs.readFileSync(0,'utf8');
const current=fs.readFileSync(file,'utf8');
const throwing='throw new Error("Tailscale returned an invalid browser authorization URL");';
const oldStore=`  const requestUserAuth = (url, label) => {
    setTsAuthUrl(url);
    setTsAuthLabel(label);
  };`;
const newStore=`  const requestUserAuth = (url, label) => {
    const safeUrl = validateTailscaleBrowserUrl(url);
    if (!safeUrl) throw new Error("Tailscale returned an invalid browser authorization URL");
    setTsAuthUrl(safeUrl);
    setTsAuthLabel(label);
  };`;
const binding='import { validateTailscaleBrowserUrl, openTailscaleBrowserUrl } from "@/shared/utils/tailscaleUrl.js";';
function replaceOnce(source,oldText,newText){assert.equal(source.split(oldText).length,2);return source.replace(oldText,newText);}
assert.ok(current.includes(newStore));
const noThrow=replaceOnce(current,throwing,'return;');
const transplanted=replaceOnce(replaceOnce(head,oldStore,newStore),'import PropTypes from "prop-types";','import PropTypes from "prop-types";\n'+binding);
const variants=[['HEAD',head],['CURRENT',current],['CURRENT_THROW_TO_RETURN',noThrow],['HEAD_STORAGE_CHANGE',transplanted]];
for(const [label,source] of variants){
 console.log('VARIANT_SOURCE_BEGIN',label);console.log(source);console.log('VARIANT_SOURCE_END',label);
 const eslint=new ESLint({cwd:'/app',overrideConfigFile:'/app/eslint.config.mjs',cache:false});
 const results=await eslint.lintText(source,{filePath:file});assert.equal(results.length,1);
 const r=results[0];console.log('VARIANT_RESULT',JSON.stringify({label,errors:r.errorCount,warnings:r.warningCount,fatal:r.fatalErrorCount}));
 for(const m of r.messages)console.log('DIAGNOSTIC',JSON.stringify({label,...m,implicatedSource:source.split('\n')[m.line-1]?.trim()}));
}
console.log('MATRIX_COMPLETE; diagnostic only; original failed equality remains unresolved; no production source changed.');
