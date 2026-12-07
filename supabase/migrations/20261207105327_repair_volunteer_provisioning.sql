-- Auth Admin inserts the user before writing app metadata. Watch both writes.
create or replace function ops.provision_volunteer() returns trigger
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
  -- Metadata updates can also occur later. Never re-enable or reassign an existing volunteer.
  if exists(select 1 from ops.staff where event_id=target_event and id=new.id) then
    return new;
  end if;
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

create or replace trigger provision_event_volunteer
after insert or update of raw_app_meta_data on auth.users
for each row execute function ops.provision_volunteer();

-- Re-run provisioning for confirmed username accounts missing their assignment.
-- An equivalent metadata write fires the trigger without changing credentials.
update auth.users u set raw_app_meta_data=u.raw_app_meta_data
where u.raw_app_meta_data ? 'rih_volunteer'
  and u.email_confirmed_at is not null
  and coalesce(u.encrypted_password,'') <> ''
  and exists(
    select 1 from ops.events e join ops.staff creator on creator.event_id=e.id
    where e.active and e.id::text=u.raw_app_meta_data#>>'{rih_volunteer,eventId}'
      and creator.id::text=u.raw_app_meta_data#>>'{rih_volunteer,creatorId}'
      and creator.role='admin' and creator.active
      and u.email=(u.raw_app_meta_data#>>'{rih_volunteer,username}') || '@' || e.id::text || '.volunteers.invalid'
      and not exists(select 1 from ops.staff s where s.event_id=e.id and s.id=u.id)
  );
