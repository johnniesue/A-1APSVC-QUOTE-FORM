-- Additive, inactive until the Edge Function flag is enabled.
begin;

create schema if not exists quote_intake_private;
revoke all on schema quote_intake_private from public, anon, authenticated, service_role;
grant usage on schema quote_intake_private to service_role;

create table quote_intake_private.solicitation_review (
  organization_id uuid not null,
  request_fingerprint text not null check (request_fingerprint ~ '^[0-9a-f]{64}$'),
  request_reference text not null,
  reason text not null check (reason in ('configured_advertiser_domain', 'review_removal_sales_pitch')),
  intake jsonb not null check (jsonb_typeof(intake) = 'object'),
  created_at timestamptz not null default now(),
  disposition text not null default 'needs_review'
    check (disposition in ('needs_review', 'sales_pitch', 'recovered')),
  reviewed_at timestamptz,
  recovered_job_id uuid,
  check ((disposition = 'needs_review') = (reviewed_at is null)),
  check ((disposition = 'recovered') = (recovered_job_id is not null)),
  primary key (organization_id, request_fingerprint),
  unique (organization_id, request_reference)
);
alter table quote_intake_private.solicitation_review enable row level security;
revoke all on quote_intake_private.solicitation_review from public, anon, authenticated, service_role;
grant insert, select on quote_intake_private.solicitation_review to service_role;
create index solicitation_review_pending_idx
  on quote_intake_private.solicitation_review (organization_id, created_at)
  where disposition = 'needs_review';

-- Invoker can only perform operations its service role already has access to.
-- Nothing is made visible through the public form or standard app login.
create function public.hold_quote_form_submission(
  p_organization_id uuid, p_guard_id uuid, p_lease_token uuid, p_reason text, p_intake jsonb
) returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_guard public.quote_form_submission_guards%rowtype;
  v_reference text;
  v_result jsonb;
begin
  select * into v_guard
  from public.quote_form_submission_guards
  where id = p_guard_id and organization_id = p_organization_id
    and lease_token = p_lease_token and lease_expires_at > clock_timestamp()
    and state = 'processing' and job_id is null
    and office_email_status = 'pending' and customer_email_status = 'pending'
    and office_email_attempted_at is null and customer_email_attempted_at is null
  for update;

  if not found then
    raise exception 'Quote does not have an eligible active lease' using errcode = '55000';
  end if;

  insert into quote_intake_private.solicitation_review
    (organization_id, request_fingerprint, request_reference, reason, intake)
  values (p_organization_id, v_guard.request_fingerprint, v_guard.request_reference, p_reason, p_intake)
  on conflict (organization_id, request_fingerprint) do nothing;

  select request_reference into strict v_reference
  from quote_intake_private.solicitation_review
  where organization_id = p_organization_id
    and request_fingerprint = v_guard.request_fingerprint;

  v_result := jsonb_build_object(
    'success', true, 'message', 'Submission received', 'request_reference', v_reference
  );

  update public.quote_form_submission_guards
  set state = 'completed', result = v_result, error_reference = null, updated_at = clock_timestamp()
  where id = p_guard_id;
  return v_result;
end;
$$;
revoke all on function public.hold_quote_form_submission(uuid, uuid, uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.hold_quote_form_submission(uuid, uuid, uuid, text, jsonb)
  to service_role;

commit;
