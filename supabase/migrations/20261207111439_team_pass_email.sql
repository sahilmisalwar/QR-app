create function ops.valid_team_email(value text) returns boolean
language sql immutable set search_path = '' as $$
  select length(value) <= 254 and value ~ '^[^[:space:]@<>(),;:"\[\]]+@([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z0-9]{2,63}$';
$$;
alter table ops.teams add column email text check (email is null or ops.valid_team_email(email));

create or replace function ops.save_team(p_event uuid, item jsonb) returns uuid language plpgsql set search_path = '' as $$
declare t ops.teams; member_names text[]; requested_id uuid; leader_email text;
begin
  if jsonb_typeof(item->'members') is distinct from 'array' then
    raise exception 'INVALID_INPUT|A team must include its member names.';
  end if;
  select array_agg(trim(value)) into member_names from jsonb_array_elements_text(item->'members');
  if member_names is null or cardinality(member_names) not between 1 and 30
    or exists(select from unnest(member_names) name where length(name) not between 1 and 120) then
    raise exception 'INVALID_INPUT|Enter between one and thirty valid member names.';
  end if;
  requested_id := nullif(item->>'id','')::uuid;
  if requested_id is not null then
    select * into t from ops.teams where event_id = p_event and id = requested_id;
    if not found then raise exception 'NOT_FOUND|Team not found in this event.'; end if;
  else
    select * into t from ops.teams where event_id = p_event and code = upper(trim(item->>'code'));
  end if;
  leader_email := case when item ? 'email' then nullif(btrim(item->>'email'),'') else t.email end;
  if leader_email is not null and not ops.valid_team_email(leader_email) then
    raise exception 'INVALID_EMAIL|Enter a valid team leader email address.';
  end if;
  if t.id is not null and t.members is distinct from member_names
    and exists(select 1 from ops.claims where event_id=p_event and team_id=t.id and status='confirmed') then
    raise exception 'ROSTER_LOCKED|Reverse this team''s confirmed check-ins before changing its member list.';
  end if;
  if t.id is null then
    insert into ops.teams(event_id,code,name,college,category,members,active,email)
    values(p_event,upper(trim(item->>'code')),trim(item->>'name'),trim(item->>'college'),item->>'category',member_names,coalesce((item->>'active')::boolean,true),leader_email)
    returning * into t;
    perform ops.issue_pass(t);
  else
    update ops.teams set code=upper(trim(item->>'code')),name=trim(item->>'name'),college=trim(item->>'college'),
      category=item->>'category',members=member_names,email=leader_email,active=coalesce((item->>'active')::boolean,true),revision=revision+1
    where event_id = p_event and id = t.id;
  end if;
  return t.id;
end $$;


create table ops.pass_emails (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null,
  team_id uuid not null,
  address text not null,
  pass_version integer not null,
  team_code text not null,
  team_name text not null,
  status text not null check (status in ('sending','sent','failed','unknown')),
  first_attempt timestamptz not null default clock_timestamp(),
  attempted_at timestamptz not null default clock_timestamp(),
  attempt_id uuid not null default gen_random_uuid(),
  uncertain boolean not null default false,
  provider_id text,
  detail text,
  foreign key(event_id,team_id) references ops.teams(event_id,id) on delete cascade,
  unique(event_id,team_id,address,pass_version)
);
alter table ops.pass_emails enable row level security;
create policy internal_access on ops.pass_emails to rih_executor using (true) with check (true);
grant select, insert, update on ops.pass_emails to rih_executor;
grant execute on function ops.valid_team_email(text) to rih_executor;

-- The roster preview is admin-only. The general scanner snapshot never carries emails.
create function ops.pass_email_recipients(p_event uuid,p_team uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare output jsonb;
begin
  if not ops.session_is_active() or (auth.jwt()->>'aal') is distinct from 'aal2'
    or not exists(select from ops.staff s join ops.events e on e.id=s.event_id and e.active
       where s.event_id=p_event and s.id=auth.uid() and s.role='admin' and s.active) then
    raise exception 'FORBIDDEN|Only a verified administrator can view team email addresses.';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
      'id',t.id,'code',t.code,'name',t.name,'email',t.email,'passVersion',t.token_version,
      'detail',m.detail,'status',case
        when t.email is null then 'missing'
        when m.status is null then 'ready'
        when m.status='sending' and m.attempted_at > clock_timestamp()-interval '90 seconds' then 'sending'
        when m.status in ('unknown','sending') and m.first_attempt < clock_timestamp()-interval '23 hours' then 'review'
        when m.status='sending' then 'unknown'
        else m.status end
    ) order by t.code),'[]'::jsonb) into output
  from ops.teams t left join ops.pass_emails m on m.event_id=t.event_id and m.team_id=t.id
    and m.address=t.email and m.pass_version=t.token_version
  where t.event_id=p_event and t.active and (p_team is null or t.id=p_team);
  return output;
end $$;

create function api.pass_email_recipients(p_event uuid,p_team uuid default null)
returns jsonb language sql security invoker set search_path = '' as $$
  select ops.pass_email_recipients(p_event,p_team);
$$;

create function ops.pass_email_worker(p_event uuid,p_actor uuid,p_action text,p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  t ops.teams;
  m ops.pass_emails;
  actor ops.staff;
  token text;
  outcome text;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_event::text,0));
  select s.* into actor from ops.staff s join ops.events e on e.id=s.event_id and e.active
  where s.event_id=p_event and s.id=p_actor and s.role='admin' and s.active;
  if not found then raise exception 'FORBIDDEN|Administrator access changed.'; end if;

  if p_action='claim' then
    select * into t from ops.teams where event_id=p_event and id=(p_payload->>'teamId')::uuid and active;
    if not found or t.email is null or t.email is distinct from p_payload->>'email'
      or t.token_version is distinct from (p_payload->>'passVersion')::integer then
      return jsonb_build_object('status','changed');
    end if;
    select * into m from ops.pass_emails where event_id=p_event and team_id=t.id
      and address=t.email and pass_version=t.token_version;
    if m.status='sent' then return jsonb_build_object('status','sent'); end if;
    if m.status='sending' and m.attempted_at > clock_timestamp()-interval '90 seconds' then
      return jsonb_build_object('status','sending');
    end if;
    if m.status in ('unknown','sending') and m.first_attempt < clock_timestamp()-interval '23 hours' then
      return jsonb_build_object('status','review');
    end if;
    select decrypted_secret into token from vault.decrypted_secrets where id=t.vault_id;
    if token is null then raise exception 'PASS_UNAVAILABLE|This team pass is unavailable.'; end if;
    if m.id is null then
      insert into ops.pass_emails(event_id,team_id,address,pass_version,team_code,team_name,status)
      values(p_event,t.id,t.email,t.token_version,t.code,t.name,'sending') returning * into m;
    else
      update ops.pass_emails set status='sending', attempted_at=clock_timestamp(), attempt_id=gen_random_uuid(),
        uncertain=(m.status in ('unknown','sending')),
        first_attempt=case when m.status='failed' then clock_timestamp() else m.first_attempt end,
        detail=null where id=m.id returning * into m;
    end if;
    return jsonb_build_object('status','claimed','id',m.id,'attemptId',m.attempt_id,'token',token,
      'email',m.address,'code',m.team_code,'name',m.team_name);
  elsif p_action='finish' then
    outcome := p_payload->>'status';
    if outcome is null or outcome not in ('sent','failed','unknown')
      or (outcome='sent' and nullif(p_payload->>'providerId','') is null) then
      raise exception 'INVALID_INPUT|Invalid delivery outcome.';
    end if;
    update ops.pass_emails set
      status=case when outcome='failed' and uncertain then 'unknown' else outcome end,
      provider_id=case when outcome='sent' then p_payload->>'providerId' end, detail=left(p_payload->>'detail',200)
    where event_id=p_event and id=(p_payload->>'id')::uuid
      and attempt_id=(p_payload->>'attemptId')::uuid and status='sending'
    returning * into m;
    if not found then raise exception 'CONTEXT_CHANGED|The delivery attempt changed.'; end if;
    if outcome='sent' then perform ops.write_audit(actor,'Pass emailed',m.team_code); end if;
    return jsonb_build_object('status',m.status);
  end if;
  raise exception 'INVALID_OPERATION|Invalid email operation.';
end $$;

create function api.pass_email_worker(p_event uuid,p_actor uuid,p_action text,p_payload jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select ops.pass_email_worker(p_event,p_actor,p_action,p_payload);
$$;

revoke all on function ops.pass_email_recipients(uuid,uuid),api.pass_email_recipients(uuid,uuid),
  ops.pass_email_worker(uuid,uuid,text,jsonb),api.pass_email_worker(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function ops.pass_email_recipients(uuid,uuid),api.pass_email_recipients(uuid,uuid) to authenticated;
grant usage on schema ops,api to service_role;
grant execute on function ops.pass_email_worker(uuid,uuid,text,jsonb),api.pass_email_worker(uuid,uuid,text,jsonb) to service_role;
grant create on schema ops to rih_executor;
alter function ops.pass_email_recipients(uuid,uuid) owner to rih_executor;
alter function ops.pass_email_worker(uuid,uuid,text,jsonb) owner to rih_executor;
revoke create on schema ops from rih_executor;
