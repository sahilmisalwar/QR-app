alter table ops.staff add column username text;
alter table ops.staff add constraint volunteer_username_format check (
  username is null or (role = 'volunteer' and username ~ '^[a-z0-9][a-z0-9_-]{2,31}$')
);
create unique index staff_event_username on ops.staff(event_id,username) where username is not null;

create or replace function ops.staff_json(s ops.staff) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('id',s.id,'name',s.name,'role',s.role,'mode',s.mode,'day',s.day,
    'active',s.active,'username',s.username);
$$;

-- This metadata is written by the server's Auth Admin API. Creating the Auth
-- user and their station assignment succeeds or rolls back as one transaction.
create function ops.provision_volunteer() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  details jsonb := new.raw_app_meta_data->'rih_volunteer';
  target_event uuid;
  creator ops.staff;
  active_day integer;
  login_name text;
begin
  if details is null then return new; end if;
  target_event := (details->>'eventId')::uuid;
  login_name := details->>'username';
  if login_name is null or new.email is distinct from
    (login_name || '@' || target_event::text || '.volunteers.invalid') then
    raise exception 'Volunteer sign-in identity is invalid.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(target_event::text,0));
  select e.active_day into active_day from ops.events e where e.id=target_event and e.active;
  if not found then raise exception 'Event is unavailable.'; end if;
  select * into creator from ops.staff where event_id=target_event
    and id=(details->>'creatorId')::uuid and role='admin' and active;
  if not found then raise exception 'An active administrator is required.'; end if;

  insert into ops.staff(event_id,id,name,username,role,mode,day)
  values(target_event,new.id,details->>'name',login_name,'volunteer',details->>'mode',active_day);
  perform ops.write_audit(creator,'Volunteer created',login_name || ' assigned to ' || (details->>'mode'));
  return new;
end $$;

revoke all on function ops.provision_volunteer() from public,anon,authenticated;
create trigger provision_event_volunteer after insert on auth.users
for each row execute function ops.provision_volunteer();
grant create on schema ops to rih_executor;
alter function ops.provision_volunteer() owner to rih_executor;
revoke create on schema ops from rih_executor;
