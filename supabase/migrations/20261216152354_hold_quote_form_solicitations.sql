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

-- Project database owners only. No browser or service-role recovery entry point.
-- A row lock serializes repeated/concurrent office decisions. The original
-- public submit stays completed; the new guard is used only to prepare intake.
create function quote_intake_private.recover_solicitation(
  p_organization_id uuid, p_request_reference text
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare
  v_hold quote_intake_private.solicitation_review%rowtype;
  v_guard uuid;
  v_lease uuid := gen_random_uuid();
  v_key text := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_intake jsonb;
  v_name text[];
  v_notes text;
  v_job uuid;
begin
  select * into strict v_hold
  from quote_intake_private.solicitation_review
  where organization_id = p_organization_id and request_reference = p_request_reference
  for update;

  if v_hold.disposition = 'recovered' then
    return v_hold.recovered_job_id;
  elsif v_hold.disposition <> 'needs_review' then
    raise exception 'Hold is not awaiting review' using errcode = '55000';
  end if;

  v_intake := v_hold.intake;
  v_name := regexp_split_to_array(v_intake->>'full_name', '[[:space:]]+');
  v_notes := v_intake->>'problem_description'
    || coalesce(E'\n\nLead detail: ' || (v_intake->>'lead_detail'), '')
    || coalesce(E'\nProperty type: ' || (v_intake->>'property_type'), '')
    || coalesce(E'\nProblem start date: ' || (v_intake->>'problem_start_date'), '');

  insert into public.quote_form_submission_guards
    (organization_id, idempotency_key_hash, request_fingerprint, request_reference, lease_token)
  values (p_organization_id, v_key, v_hold.request_fingerprint, p_request_reference, v_lease)
  returning id into v_guard;

  select result.job_id into strict v_job
  from public.prepare_quote_form_job(
    v_guard, p_organization_id, v_lease, v_name[1],
    coalesce(array_to_string(v_name[2:cardinality(v_name)], ' '), ''),
    v_intake->>'email', v_intake->>'phone_number', v_intake->>'address',
    v_intake->>'city', v_intake->>'state', v_intake->>'zip', v_notes
  ) as result;

  update public.quote_form_submission_guards
  set state = 'completed', updated_at = clock_timestamp()
  where id = v_guard;

  update quote_intake_private.solicitation_review
  set disposition = 'recovered', reviewed_at = clock_timestamp(), recovered_job_id = v_job
  where organization_id = p_organization_id and request_reference = p_request_reference;

  return v_job;
end;
$$;
revoke all on function quote_intake_private.recover_solicitation(uuid, text)
  from public, anon, authenticated, service_role;

commit;
