import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { stripTypeScriptTypes } from "node:module";
import * as security from "../supabase/functions/send-quote-email/quote-security.mjs";

const edge = fs.readFileSync(new URL("../supabase/functions/send-quote-email/index.ts", import.meta.url), "utf8")
  .replace(/import[\s\S]*?;\n/g, "");
const sent = "We remove bad reviews from your Google Business Profile. Book a call today.";
const intake = {
  full_name: "Fictional Request",
  email: "tenant@example.test",
  phone_number: "2145550100",
  address: "123 Example Drive",
  city: "Lucas",
  state: "TX",
  zip: "75002",
  property_type: "Residential",
  problem_description: "Water heater leaking. Photo: https://example.test/photo",
  idempotency_key: "123e4567-e89b-42d3-a456-426614174001",
  article_code: "water-heater-maintenance",
};
const pitch = {...intake, problem_description:sent};
const recognized = {
  outcome:"owner", guard_id:crypto.randomUUID(), lease_token:crypto.randomUUID(),
  created_at:"2026-12-16T00:00:00Z", office_email_status:"pending", customer_email_status:"pending",
};

function setup({ enabled = true, prior = {}, holdError = false } = {}) {
  const jobs = [], mail = [], holds = [], guards = new Map();
  let activeKey;
  const chain = {select:()=>chain,eq:()=>chain,gt:()=>chain,maybeSingle:async()=>({data:{id:"fixture"}}),
    update(values) {
      if (values.state === "completed") guards.set(activeKey, values.result);
      return chain;
    }};
  const admin = {from:()=>chain, rpc:async(name,args)=>{
    if (name === "claim_quote_form_submission") {
      activeKey = args.p_idempotency_key_hash;
      const original = guards.get(activeKey);
      return {data:[original
        ? {outcome:"replay",result:original,request_reference:original.request_reference}
        : {...recognized,...prior,request_reference:args.p_request_reference}]};
    }
    if (name === "hold_quote_form_submission") {
      if (holdError) return {error:{message:"unavailable"}};
      const result = {success:true,message:"Submission received",request_reference:"hold-fixture"};
      holds.push(args);
      guards.set(activeKey,result);
      return {data:result};
    }
    if (name === "prepare_quote_form_job") {
      jobs.push(args);
      return {data:[{job_id:"fictional-job"}]};
    }
    throw new Error(name);
  }};
  let handler;
  vm.runInNewContext(stripTypeScriptTypes(edge), {
    ...security, serve:fn=>handler=fn, createClient:()=>admin, Response, crypto, console:{error(){}},
    Deno:{env:{get:(key)=>key === "QUOTE_SOLICITATION_REVIEW_ENABLED" ? (enabled?"true":"false") : "test"}},
    fetch:async (_url, opts) => { mail.push(JSON.parse(opts.body)); return {ok:true}; },
  });
  return {
    jobs,mail,holds,
    submit:input=>handler(new Request("https://example.test/quote",{
      method:"POST",headers:{"cf-connecting-ip":"192.0.2.1"},body:JSON.stringify(input),
    })),
  };
}

test("classification needs a narrow combination or an exact configured domain", () => {
  const classify = security.classifyQuoteSolicitation;
  assert.equal(classify(pitch),"review_removal_sales_pitch");
  assert.equal(classify(intake),null);
  assert.equal(classify({...intake,problem_description:"Your bad Google reviews worry me. Is the water heater work guaranteed?"}),null);
  assert.equal(classify({...intake,problem_description:"Please call. We manage this property from another state and need a quote."}),null);
  assert.equal(classify({...intake,email:"one@example.test"},"EXAMPLE.TEST"),"configured_advertiser_domain");
  assert.equal(classify({...intake,email:"one@not-example.test"},"example.test"),null);
});

test("actual handler stores one hold and returns the same result on retry without creating a job or requesting email",async () => {
  const fx = setup();
  const a=await fx.submit(pitch); const b=await fx.submit(pitch);
  assert.equal(a.status,200); assert.equal(b.status,200); assert.deepEqual(await a.json(),await b.json());
  assert.equal(fx.jobs.length,0); assert.equal(fx.mail.length,0); assert.equal(fx.holds.length,1);
  assert.equal(fx.holds[0].p_intake.lead_detail,"Blog: Water Heater Maintenance");
  assert.equal(fx.holds[0].p_intake.problem_description,sent);
  assert.equal(fx.holds[0].p_intake.idempotency_key,undefined);
});

test("Allen homeowner with a water-heater product/photo link and local rental with out-of-state billing proceed",async () => {
  const candidates = [
    {...intake, city:"Allen", zip:"75002",
      problem_description:"Our water heater is leaking. Product label and installation photo: https://example.test/heater"},
    {...intake, city:"Plano", zip:"75024", email:"property.manager@example.test",
      problem_description:"The rental in Plano has no hot water. The owner billing office is in Oregon; please use the Plano service address."},
  ];
  for (const input of candidates) {
    const fx = setup();
    const response = await fx.submit(input);
    assert.equal(response.status, 200);
    assert.equal(fx.jobs.length, 1); assert.equal(fx.mail.length, 2); assert.equal(fx.holds.length, 0);
    assert.equal(fx.jobs[0].p_city, input.city);
    assert.equal(fx.jobs[0].p_email, input.email);
    assert.equal(fx.jobs[0].p_problem_description, input.problem_description + "\n\nLead detail: Blog: Water Heater Maintenance");
  }
});

test("failed hold is not lost or turned into a job or email",async () => {
  const fx=setup({holdError:true});
  const response=await fx.submit(pitch);
  assert.equal(response.status,500);
  assert.equal(fx.jobs.length,0); assert.equal(fx.mail.length,0);
});

test("flag off and pre-existing side effects retain the original path",async () => {
  for (const options of [{enabled:false},{prior:{job_id:"old-job"}},{prior:{office_email_attempted_at:"2026-12-16T00:00:00Z",office_email_status:"sent"}},{prior:{customer_email_attempted_at:"2026-12-16T00:00:00Z",customer_email_status:"sent"}}]) {
    const fx=setup(options);
    assert.equal((await fx.submit(pitch)).status,200);
    assert.equal(fx.jobs.length,1);
    assert.equal(fx.holds.length,0);
  }
});
