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


import { stripTypeScriptTypes } from 'node:module';
import * as security from './supabase/functions/send-quote-email/quote-security.mjs';
let handler;
let jobs, emails, claims;
const chain={select:()=>chain,eq:()=>chain,gt:()=>chain,update:()=>chain,maybeSingle:async()=>({data:{id:'mock'}})};
const claim = { outcome:'owner', guard_id:'123e4567-e89b-42d3-a456-426614174000', lease_token:'mock-lease', created_at:'2026-12-14T00:00:00Z',office_email_status:'pending',customer_email_status:'pending' };
const admin={from:()=>chain,rpc:async(name,args)=>{
 if(name==='claim_quote_form_submission'){claims.push(args);return {data:[{...claim,request_reference:args.p_request_reference}]};}
 if(name==='prepare_quote_form_job'){jobs.push(args);return {data:[{job_id:'mock-job'}]};}
 throw Error('Unexpected RPC: '+name);
}};
const bundlerMock={...security,serve:fn=>handler=fn,createClient:()=>admin,Response,crypto,Deno:{env:{get:()=> 'mock-only-not-a-real-secret'}},fetch:async (_url,opts)=>{emails.push(JSON.parse(opts.body));return {ok:true};},console};
const handlerSrc=edge.replace(/import[\s\S]*?;\n/g,'');
vm.runInNewContext(stripTypeScriptTypes(handlerSrc),bundlerMock);
const input = {full_name:'Fictional Test',email:'customer@example.test', phone_number:'2145550100',address:'123 Example Drive',city:'Lucas',state:'TX',zip:'75002',property_type:'Residential',problem_description:'Water heater maintenance question',idempotency_key:'123e4567-e89b-42d3-a456-426614174001'};
const runs=[];
for (const value of [code,undefined,'<script>invalid</script>']) {
 jobs=[];emails=[];claims=[];
 const response=await handler(new Request('https://example.test/quote',{method:'POST',headers:{'cf-connecting-ip':'192.0.2.1'},body:JSON.stringify({...input,article_code:value})}));
 assert.equal(response.status,200,await response.text());
 assert.equal(jobs.length,1); assert.equal(emails.length,2); 
 assert.equal(jobs[0].p_problem_description,input.problem_description+(value===code?'\n\nLead detail: Blog: Water Heater Maintenance':''));
 assert.equal(emails[0].html.includes('Blog: Water Heater Maintenance'),value===code);
 assert.ok(!emails[1].html.includes('Blog: Water Heater Maintenance'));
 runs.push(claims[0].p_request_fingerprint);
}
assert.notEqual(runs[0],runs[1]);assert.equal(runs[1],runs[2]);
jobs=[];emails=[];claims=[];
const rejected=await handler(new Request('https://example.test/quote',{method:'POST',body:JSON.stringify({...input,unexpected_field:'test'})}));
assert.equal(rejected.status,400);assert.equal(jobs.length,0);assert.equal(emails.length,0);
console.log('Passed: the actual handler accepted tagged and direct requests, ignored unsupported tags, labeled the job and office only, and still rejected unrelated fields. All database and email calls mocked.');

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const fixtureDir = fs.mkdtempSync(join(tmpdir(), 'quote-retry-fixture-'));
const db = new DatabaseSync(join(fixtureDir, 'fixture.sqlite'));
process.on('exit', () => fs.rmSync(fixtureDir, {recursive:true, force:true}));
db.exec('CREATE TABLE guards (key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT); CREATE TABLE customers (email TEXT PRIMARY KEY, lead_source TEXT NOT NULL); CREATE TABLE jobs (guard_id TEXT PRIMARY KEY, customer_email TEXT REFERENCES customers(email), notes TEXT NOT NULL); CREATE TABLE mail (id INTEGER PRIMARY KEY, html TEXT NOT NULL)');
db.prepare('INSERT INTO customers VALUES (?, ?)').run(input.email, 'Neighbor referral');
let activeKey;
admin.rpc = async (name, args) => {
  if (name === 'claim_quote_form_submission') {
    activeKey = args.p_idempotency_key_hash;
    const original = db.prepare('SELECT fingerprint, result FROM guards WHERE key = ?').get(activeKey);
    if (original) return {data: [{
      outcome: original.fingerprint !== args.p_request_fingerprint ? 'conflict' : 'replay',
      result: JSON.parse(original.result), request_reference: args.p_request_reference,
    }]};
    db.prepare('INSERT INTO guards VALUES (?, ?, NULL)').run(activeKey, args.p_request_fingerprint);
    return {data: [{...claim, request_reference: args.p_request_reference}]};
  }
  if (name === 'prepare_quote_form_job') {
    db.prepare('INSERT INTO jobs VALUES (?, ?, ?)').run(args.p_guard_id, args.p_email, args.p_problem_description);
    return {data: [{job_id:'fixture-job'}]};
  }
  throw Error('Unexpected RPC: '+name);
};
admin.from = () => {
  let updates;
  const table = {...chain, update: (values) => {updates=values;return table;},
    eq: () => table, gt: () => table, select: () => table, maybeSingle: async () => {
      if (updates?.state === 'completed') db.prepare('UPDATE guards SET result = ? WHERE key = ?').run(JSON.stringify(updates.result),activeKey);
      return {data:{id:'fixture'}};
    }};
  return table;
};
bundlerMock.fetch = async (_url, opts) => {
  db.prepare('INSERT INTO mail (html) VALUES (?)').run(JSON.parse(opts.body).html);
  return {ok:true};
};
const browserStorage = new Map();
const seen = [];
const replies = [];
const event = {preventDefault(){}};
function bootForm(search, {dropResponse=false, issue=input.problem_description}={}) {
  const values = {name:input.full_name,phone:input.phone_number,email:input.email,address:input.address,city:input.city,state:input.state,zip:input.zip,problem_description:issue,property_type:input.property_type};
  const fields = Object.fromEntries(Object.entries(values).map(([k,value])=>[k,{value}]));
  const form = {...fields,querySelector:()=>({}),reset(){},addEventListener:(_n,cb)=>form.submit=cb};
  const message = {classList:{remove(){}},scrollIntoView(){}};
  vm.runInNewContext(front,{URLSearchParams,window:{location:{search}},crypto:{randomUUID},
    sessionStorage:{getItem:k=>browserStorage.get(k)??null,setItem:(k,v)=>browserStorage.set(k,v),removeItem:k=>browserStorage.delete(k)},
    document:{getElementById:id=>id==='quoteForm'?form:message,addEventListener:(_n,cb)=>cb()},
    fetch:async (_url,opts)=>{
      const body = JSON.parse(opts.body);
      seen.push(body);
      const response = await handler(new Request('https://example.test/quote',{method:'POST',headers:{'cf-connecting-ip':'192.0.2.1'},body:JSON.stringify(body)}));
      replies.push(response.status);
      if(dropResponse) throw Error('Simulated lost reply after the handler finished');
      return response;
  }});
  return {form,message};
}
const initial = bootForm('?from_article='+code,{dropResponse:true});
await initial.form.submit(event);
assert.match(initial.message.textContent,/Network error/);
const changed = bootForm('',{issue:'Different service details'});
await changed.form.submit(event);
assert.equal(replies[1],409);
const retry = bootForm('');
await retry.form.submit(event);
assert.equal(seen[2].article_code,code,'original article survives an untagged retry');
assert.equal(seen[0].idempotency_key,seen[2].idempotency_key);
assert.deepEqual(replies,[200,409,200]);
assert.match(retry.message.textContent,/submitted successfully/);
assert.deepEqual(db.prepare('SELECT notes FROM jobs').all().map(x=>x.notes),[input.problem_description+'\n\nLead detail: Blog: Water Heater Maintenance']);
const captured = db.prepare('SELECT html FROM mail ORDER BY id').all().map(x=>x.html);
assert.equal(captured.length,2);
assert.match(captured[0],/Blog: Water Heater Maintenance/);
assert.doesNotMatch(captured[1],/Blog: Water Heater Maintenance/);
assert.equal(db.prepare('SELECT lead_source FROM customers WHERE email = ?').get(input.email).lead_source,'Neighbor referral');
assert.notEqual(browserStorage.get('a1_quote_form_idempotency_key'),seen[0].idempotency_key);
assert.ok(!browserStorage.has('a1_quote_form_pending_article'));
db.close();
console.log('Passed: lost-reply browser replay, real changed-request conflict, one local saved job, original referral, and captured office/customer mail.');
