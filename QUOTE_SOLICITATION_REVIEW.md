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

Treat submission text and links as untrusted. The `intake` object contains a copy of all validated plumbing request details, including article attribution if applicable. A reviewer can open the row and transfer those details into ordinary **internal** intake without asking the customer to submit again. Check first for an existing customer/property/job for that request. Only after confirming the correct job was created or matched, update that row to `recovered` with the actual job UUID and `reviewed_at = now()`. Use the reference shown in the queue and include `disposition = 'needs_review'` in the update filter. A second reviewer must recheck the current disposition and existing jobs before creating anything. This is manual recovery, not a resubmit button, and sends nothing automatically. Mark confirmed pitches `sales_pitch` with `reviewed_at = now()` instead of deleting them. Do not copy the content into public channels or general-purpose trackers.
