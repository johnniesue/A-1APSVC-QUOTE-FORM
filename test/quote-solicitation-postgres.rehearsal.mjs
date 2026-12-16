// Opt-in, isolated in-memory Postgres. Set PGLITE_MODULE to a temporary
// installed copy of @electric-sql/pglite. Never connect to a hosted database.
import assert from "node:assert/strict";
import fs from "node:fs";
const moduleName=process.env.PGLITE_MODULE;
if(!moduleName) throw new Error("Set PGLITE_MODULE to a temporary PGlite install");
const {PGlite}=await import(moduleName);
const db=new PGlite();
await db.exec(`
create role anon; create role authenticated; create role service_role bypassrls;
create table customers (id uuid default gen_random_uuid() primary key, organization_id uuid,
 first_name text, last_name text, mobile_phone text, email text, lead_source text);
create table properties (id uuid default gen_random_uuid() primary key, customer_id uuid, organization_id uuid,
 name text, address text, city text, state text, zip text, is_primary boolean);
create table addresses (id uuid default gen_random_uuid() primary key, customer_id uuid, organization_id uuid,
 address text, street1 text, city text, state text, zip text, address_type text, is_primary boolean);
create table jobs (id uuid default gen_random_uuid() primary key, customer_id uuid, property_id uuid, address_id uuid,
 organization_id uuid, job_type text, priority_level text, job_status text, assigned_technician text,
 scheduled_date timestamptz, job_notes text check (job_notes not like 'Synthetic fail%'));
`);
const read=(p)=>fs.readFileSync(new URL("../supabase/migrations/"+p,import.meta.url),"utf8");
const old=read("20260904183807_secure_public_quote_submissions.sql");
await db.exec(old.slice(old.indexOf("create table if not exists public.quote_form_submission_guards"),old.indexOf("create index if not exists quote_form_rate_limits_expires_at_idx")));
await db.exec(old.slice(old.indexOf("create or replace function public.prepare_quote_form_job"),old.indexOf("create or replace function public.cleanup_quote_form_security_records")));
await db.exec(read("20261216150000_hold_quote_form_solicitations.sql"));

const ORG="11111111-1111-4111-8111-111111111111";
const ALT="11111111-1111-4111-8111-111111111110";
const LEASE="11111111-1111-4111-8111-111111111112";
const cases=["a","b","c","d","e"];
const id=(i)=>"11111111-1111-4111-8111-11111111111"+cases[i];
const params=(i,reason="configured_advertiser_domain")=>[ORG,id(i),LEASE,reason,JSON.stringify({
 full_name:"Fictional Property Manager",email:"billing@example.test",phone_number:"2145550100",
 address:"123 Example Dr",city:"Allen",state:"TX",zip:"75002",property_type:"Residential",
 problem_start_date:"2026-12-16",
 problem_description:i===2?"Synthetic fail control": "Water heater leaking in an Allen rental; billing office is in Oregon.",
 lead_detail:"Blog: Water Heater Maintenance",
})];
const hold="select public.hold_quote_form_submission($1,$2,$3,$4,$5) as result";
const recover="select quote_intake_private.recover_solicitation($1,$2) as job_id";
const counts=async()=> (await db.query(`select (select count(*)::int from jobs) jobs,
 (select count(*)::int from customers) customers,(select count(*)::int from properties) properties,
 (select count(*)::int from addresses) addresses`)).rows[0];
for(const [i,c] of cases.entries()){
 await db.query(`insert into public.quote_form_submission_guards
   (id,organization_id,idempotency_key_hash,request_fingerprint,request_reference,lease_token)
   values($1,$2,$3,$4,$5,$6)`,[id(i),ORG,c.repeat(64),(i===1?"a":c).repeat(64),"fixture-"+i,LEASE]);
}
await db.query("update public.quote_form_submission_guards set lease_expires_at=now()-interval '1 minute' where id=$1",[id(3)]);
await db.query("update public.quote_form_submission_guards set office_email_attempted_at=now() where id=$1",[id(4)]);
for(const role of ["anon","authenticated","service_role"]){
 await db.exec("set role "+role);
 await assert.rejects(db.query(recover,[ORG,"fixture-0"]),{code:"42501"});
 if(role!=="service_role"){
   await assert.rejects(db.query(hold,params(0)),{code:"42501"});
   await assert.rejects(db.query("select * from quote_intake_private.solicitation_review"),{code:"42501"});
 }
 await db.exec("reset role");
}
await db.exec("set role service_role");
for(const i of [3,4]) await assert.rejects(db.query(hold,params(i)),{code:"55000"});
await assert.rejects(db.query(hold,params(0,"bad-reason")),{code:"23514"});
assert.equal((await db.query("select state from public.quote_form_submission_guards where id=$1",[id(0)])).rows[0].state,"processing");
const first=(await db.query(hold,params(0))).rows[0].result.request_reference;
assert.equal((await db.query(hold,params(1))).rows[0].result.request_reference,first);
await db.query(hold,params(2));
assert.equal((await db.query("select count(*)::int n from quote_intake_private.solicitation_review")).rows[0].n,2);
await assert.rejects(db.query("delete from quote_intake_private.solicitation_review"),{code:"42501"});
await db.exec("reset role");
assert.deepEqual(await counts(),{jobs:0,customers:0,properties:0,addresses:0});
const shown=(await db.query("select intake from quote_intake_private.solicitation_review where request_reference=$1",[first])).rows[0].intake;
assert.equal(shown.city,"Allen"); assert.equal(shown.email,"billing@example.test");
await assert.rejects(db.query(recover,[ALT,first]),{code:"P0002"});
await assert.rejects(db.query(recover,[ORG,"fixture-2"]),{code:"23514"});
assert.deepEqual(await counts(),{jobs:0,customers:0,properties:0,addresses:0});
assert.equal((await db.query("select disposition from quote_intake_private.solicitation_review where request_reference='fixture-2'")).rows[0].disposition,"needs_review");
const attempts=await Promise.all([db.query(recover,[ORG,first]),db.query(recover,[ORG,first])]);
const job=attempts[0].rows[0].job_id;
assert.equal(attempts[1].rows[0].job_id,job);
assert.deepEqual(await counts(),{jobs:1,customers:1,properties:1,addresses:1});
const record=(await db.query(`select j.job_status,j.scheduled_date,j.job_notes,a.city,a.state,a.zip,c.email,c.first_name,c.last_name
 from jobs j join addresses a on a.id=j.address_id join customers c on c.id=j.customer_id
 where j.id=$1`,[job])).rows[0];
assert.deepEqual([record.job_status,record.scheduled_date,record.city,record.state,record.zip,record.email,record.first_name,record.last_name],
 ["Leads",null,"Allen","TX","75002","billing@example.test","Fictional","Property Manager"]);
assert.match(record.job_notes,/Blog: Water Heater Maintenance/u);
const disposition=(await db.query("select disposition,reviewed_at,recovered_job_id from quote_intake_private.solicitation_review where request_reference=$1",[first])).rows[0];
assert.equal(disposition.disposition,"recovered");
assert.ok(disposition.reviewed_at);
assert.equal(disposition.recovered_job_id,job);
assert.equal((await db.query(`select count(*)::int n from public.quote_form_submission_guards
 where job_id=$1 and office_email_attempted_at is null and customer_email_attempted_at is null`,[job])).rows[0].n,1);
assert.equal((await db.query("select count(*)::int n from public.quote_form_submission_guards")).rows[0].n,6);
await db.close();
console.log("Passed isolated Postgres: permissions, hold/recovery dedup, no intake before approval, one recovered Leads job, retained attribution and service/billing details, atomic rollback, and zero automatic notices.");
