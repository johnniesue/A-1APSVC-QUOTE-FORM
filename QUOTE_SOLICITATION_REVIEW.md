# Quote solicitation review: draft rollout and office procedure

Clear review-removal pitches are held before creating a job, a customer record, or either email. Neither links, ZIPs, nor generic vendor wording are enough on their own. Additional repeat advertisers can be listed by exact email domain in the server-only `QUOTE_SOLICITATION_ADVERTISER_DOMAINS` setting; the default is empty. Nothing in the browser's response discloses the review reason. Ordinary requests and blog attribution are unchanged.

## Activation checklist (staging first)

1. Apply the additive migration in staging, leaving `QUOTE_SOLICITATION_REVIEW_ENABLED` unset. Keep the private schema **out of** the exposed Data API schemas.
2. Deploy the Edge Function to staging with existing settings intact. Confirm `anon` and `authenticated` cannot access the schema/table or execute the intake RPC. Confirm authorized project admins can read it in the signed-in Supabase SQL Editor. This draft does not add an app dashboard page or elevate staff roles.
3. Enable `QUOTE_SOLICITATION_REVIEW_ENABLED=true` in staging. Test one synthetic ordinary quote, one synthetic pitch, and a retry of each with a staging-only mail sink and test records. Confirm the pitch is held once, no job or email is created, and ordinary requests proceed. Test a false-positive recovery with a designated reviewer. Test turning the flag off. Publish only after confirming which office staff can use the queue, and agree on review frequency and PII retention before activation. A reviewer who does not already have project-admin access should not be given it merely to view this queue.
4. After approval apply the migration before the live function and keep the flag off until the authorized reviewer is ready; disable that flag to suspend new holds without deleting existing records. Roll back the Edge Function before considering removal of any database objects. Never delete queue rows just to switch off this feature. This draft sets no retention/deletion schedule.

## Review and recover (project admins only)

In the project's private **SQL Editor**, list the pending holds (oldest first):

```sql
select request_reference, created_at, reason, intake
from quote_intake_private.solicitation_review
where disposition = 'needs_review'
order by created_at, request_reference
limit 50;
```

Treat submission text and links as untrusted. The `intake` object contains all validated plumbing request details. For an actual customer who was held by mistake, first look for an existing job for that request. If an exact, verified same-organization job is already present, record its UUID as `recovered_job_id`, set `disposition = 'recovered'` and `reviewed_at = now()` on the matching pending hold (reference and organization); do not create another job.

If there is no existing job, the authorized project database owner can use the following in the private SQL Editor, substituting the organization UUID and exact reference displayed on the queue row. Do not use this for confirmed pitches:

```sql
select quote_intake_private.recover_solicitation('<organization UUID>', '<request reference>');
```

The routine prepares one ordinary unscheduled Leads job from the saved submission, preserving the service address, description, and blog attribution. It returns the existing job if repeated or invoked at the same time by another authorized reviewer. Job creation and marking the hold recovered succeed or fail together. No new form submission, emailed confirmation, or office email is triggered. Open the returned job in internal intake and verify routing before contacting the customer; a billing office named in the notes is not automatically made the service address. If the submission is a pitch use `sales_pitch` with `reviewed_at = now()`, not deletion. Do not copy contents into public channels.

The hold records the review timestamp and recovered job ID. Do not interpret the shared SQL Editor database role as a specific staff member; record the reviewer in the existing internal audit process if individual accountability is required.

Local regression: `node --test test/*.test.mjs quote-pilot.test.mjs`. The optional PGlite rehearsal `test/quote-solicitation-postgres.rehearsal.mjs` exercises the real hold/recovery and original job-preparation SQL on in-memory fictional tables. Set `PGLITE_MODULE` to an isolated test-only install of `@electric-sql/pglite`; there is no hosted connection or email transport.
