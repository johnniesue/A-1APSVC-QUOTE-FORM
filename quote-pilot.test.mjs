import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const front=fs.readFileSync('submit-v2.js','utf8');
const edge=fs.readFileSync('supabase/functions/send-quote-email/index.ts','utf8');
const code='water-heater-maintenance';
for(const [query,expected] of [['?from_article='+code,code],['',null],['?from_article=arbitrary',null],['?from_article='+code+'&from_article='+code,null],['?utm_source=google',null],['?from_article='+code+'&utm_source=facebook',code]]) {
  const fields=Object.fromEntries(['name','phone','email','address','city','state','zip','problem_description'].map(k=>[k,{value:'Sample'}]));
  const fake={...fields, querySelector:()=>({}), addEventListener:(_event,cb)=>fake.submit=cb};
  let body;
  vm.runInNewContext(front,{URLSearchParams,window:{location:{search:query}},crypto:{randomUUID:()=> 'mock-key'},sessionStorage:{getItem:()=>null,setItem(){}},document:{getElementById:id=>id==='quoteForm'?fake:{classList:{remove(){},add(){}},scrollIntoView(){}},addEventListener:(_event,cb)=>cb()},fetch:async (_url,opts)=>{body=JSON.parse(opts.body);return {ok:false,json:async()=>({})}}});
  await fake.submit({preventDefault(){}});
  assert.equal(body.article_code??null,expected);
  assert.equal(body.problem_description,'Sample');
}
const helper=edge.match(/function getArticleLeadDetail\(code: unknown\): string \| null \{[^}]+\}/)[0].replace('(code: unknown): string | null','(code)');
const lookup=vm.runInNewContext(helper+'; getArticleLeadDetail');
assert.equal(lookup(code),'Blog: Water Heater Maintenance');
for(const junk of [undefined,null,{tag:code},['water-heater-maintenance'],'<b>x</b>'])assert.equal(lookup(junk),null);
assert.ok(edge.includes('Lead detail: ${leadDetail}'));
assert.ok(!edge.slice(edge.indexOf('claim.customer_email_status')).includes('escapeHtml(leadDetail)'));
console.log('Passed: 6 real form-script submissions with mocked network; exact server allowlist; source in job/office only.');
