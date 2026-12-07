alter table ops.staff add column removed_at timestamptz;
alter table ops.staff add constraint removed_volunteer_is_inactive
  check (removed_at is null or (role='volunteer' and not active));

create or replace function ops.staff_json(s ops.staff) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('id',s.id,'name',s.name,'role',s.role,'mode',s.mode,'day',s.day,
    'active',s.active,'username',s.username,'removedAt',s.removed_at);
$$;

create function ops.manage_volunteer(p_event uuid, p_volunteer uuid, p_action text)
returns void language plpgsql security definer set search_path = '' as $$
declare actor ops.staff; target ops.staff;
begin
  if auth.uid() is null or not ops.session_is_active() then
    raise exception 'SESSION_EXPIRED|Sign in again to manage volunteer accounts.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_event::text,0));
  select * into actor from ops.staff where event_id=p_event and id=auth.uid() and role='admin' and active;
  if not found or not exists(select 1 from ops.events where id=p_event and active) then
    raise exception 'FORBIDDEN|Only an active event administrator can manage volunteers.';
  end if;
  if (auth.jwt()->>'aal') is distinct from 'aal2' then
    raise exception 'MFA_REQUIRED|Verify your administrator authenticator code first.';
  end if;
  select * into target from ops.staff where event_id=p_event and id=p_volunteer and role='volunteer';
  if not found then raise exception 'NOT_FOUND|Volunteer not found in this event.'; end if;

  if p_action='remove' then
    if target.removed_at is not null then return; end if;
    update ops.staff set active=false, removed_at=clock_timestamp(), revision=revision+1
      where event_id=p_event and id=p_volunteer;
    perform ops.write_audit(actor,'Volunteer removed',target.name);
  elsif p_action='password_target' then
    if target.removed_at is not null then
      raise exception 'NOT_FOUND|This volunteer was removed.';
    end if;
    if exists(select 1 from ops.staff where id=p_volunteer and event_id<>p_event) then
      raise exception 'FORBIDDEN|This account is shared by multiple events. Ask the project owner to change its password.';
    end if;
  else
    raise exception 'INVALID_OPERATION|Choose a valid volunteer account action.';
  end if;
end $$;

create function api.manage_volunteer(p_event uuid,p_volunteer uuid,p_action text)
returns void language sql security invoker set search_path = '' as $$
  select ops.manage_volunteer(p_event,p_volunteer,p_action);
$$;

revoke all on function ops.manage_volunteer(uuid,uuid,text),api.manage_volunteer(uuid,uuid,text) from public,anon,authenticated;
grant execute on function ops.manage_volunteer(uuid,uuid,text),api.manage_volunteer(uuid,uuid,text) to authenticated;
grant create on schema ops to rih_executor;
alter function ops.manage_volunteer(uuid,uuid,text) owner to rih_executor;
revoke create on schema ops from rih_executor;
