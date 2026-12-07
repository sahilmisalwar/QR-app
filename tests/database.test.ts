import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";

const db = new PGlite();
const event = "10000000-0000-0000-0000-000000000001";
const admin = "20000000-0000-0000-0000-000000000001";
const volunteer = "20000000-0000-0000-0000-000000000002";
const session = "30000000-0000-0000-0000-000000000001";
let teamId: string;
let token: string;

async function actor(id: string, aal = "aal2") {
  await db.exec("reset role");
  await db.query(
    `select set_config('request.jwt.claim.sub',$1,false), set_config('request.jwt.claims',$2,false)`,
    [id, JSON.stringify({ session_id: session, aal })],
  );
  await db.query("update auth.sessions set user_id=$1 where id=$2", [
    id,
    session,
  ]);
  await db.exec("set role authenticated");
}
async function call(operation: string, payload: object = {}): Promise<any> {
  const result = await db.query<{ data: unknown }>(
    "select api.call($1::uuid,$2,$3::jsonb) as data",
    [event, operation, JSON.stringify(payload)],
  );
  return result.rows[0].data;
}

before(async () => {
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create schema vault;
    create table auth.users(id uuid primary key, email text unique, raw_app_meta_data jsonb, raw_user_meta_data jsonb,
      email_confirmed_at timestamptz, encrypted_password text);
    create table auth.sessions(id uuid primary key, user_id uuid);
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select current_setting('request.jwt.claims',true)::jsonb$$;
    create table vault.decrypted_secrets(id uuid primary key default gen_random_uuid(),name text,decrypted_secret text);
    create function vault.create_secret(secret text, name text default null, description text default '', key uuid default null)
      returns uuid language plpgsql security definer as $$declare generated uuid; begin
      insert into vault.decrypted_secrets(name,decrypted_secret) values(name,secret) returning id into generated; return generated; end$$;
  `);
  const folder = new URL("../supabase/migrations/", import.meta.url);
  const migrations = (await readdir(folder))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    const sql = (await readFile(new URL(file, folder), "utf8")).replace(
      "create extension if not exists supabase_vault with schema vault;",
      "",
    );
    await db.exec(sql);
  }
  await db.query("insert into auth.users(id) values ($1),($2)", [
    admin,
    volunteer,
  ]);
  await db.query("insert into auth.sessions values ($1,$2)", [session, admin]);
  await db.query(
    `insert into ops.events(id,name,active) values($1,'Test event',true)`,
    [event],
  );
  await db.query(
    `insert into ops.staff(event_id,id,name,role,mode) values($1,$2,'Admin','admin','entry'),($1,$3,'Volunteer','volunteer','lunch')`,
    [event, admin, volunteer],
  );
  await db.query(
    `insert into ops.schedules(event_id,day,mode,opens,closes,enabled,categories)
    select $1,day,mode,now()-interval '1 day',now()+interval '1 day',true,array['B'] from generate_series(1,2) day cross join unnest(array['entry','lunch','dinner']) mode`,
    [event],
  );
  await actor(admin);
  await call("save_team", {
    team: {
      code: "A-001",
      name: "Test Team",
      college: "Test College",
      category: "A",
      members: ["One", "Two"],
      active: true,
    },
  });
  teamId = (await call("snapshot")).teams[0].id;
  token = await call("pass", { teamId });
});
after(async () => {
  await db.close();
});

test("administrator data requires MFA, while context permits enrollment", async () => {
  await actor(admin, "aal1");
  assert.equal((await call("context")).role, "admin");
  await assert.rejects(call("snapshot"), /MFA_REQUIRED/);
  await assert.rejects(call("export"), /MFA_REQUIRED/);
  await assert.rejects(call("save_team", { team: {} }), /MFA_REQUIRED/);
  await actor(admin);
  assert.equal((await call("snapshot")).teams.length, 1);
});

test("private tables are inaccessible and volunteers receive scoped fields", async () => {
  await actor(volunteer);
  await assert.rejects(
    db.query("select * from ops.teams"),
    /permission denied/,
  );
  await assert.rejects(call("export"), /FORBIDDEN/);
  await assert.rejects(
    call("preview", { token, day: 1, mode: "entry" }),
    /FORBIDDEN/,
  );
  const snapshot = await call("snapshot");
  assert.deepEqual(snapshot.teams[0].members, []);
  assert.equal(snapshot.staff.length, 1);
  assert.equal(snapshot.schedules.length, 1);
  assert.deepEqual(snapshot.audit, []);
});

test("preview is read-only for claims and explicit member selection is required", async () => {
  await actor(volunteer);
  const draft = await call("preview", { token, day: 1, mode: "lunch" });
  assert.equal(draft.decision, "ELIGIBLE");
  assert.deepEqual(draft.team.members, ["One", "Two"]);
  assert.equal((await call("snapshot")).claims.length, 0);
  await assert.rejects(
    call("confirm", {
      previewId: draft.id,
      requestId: crypto.randomUUID(),
      memberIndices: [],
    }),
    /MEMBERS_REQUIRED/,
  );
  assert.equal((await call("snapshot")).claims.length, 0);
});

test("competing previews create one active claim and retries return the same receipt", async () => {
  await actor(volunteer);
  const first = await call("preview", { token, day: 1, mode: "lunch" });
  const second = await call("preview", { token, day: 1, mode: "lunch" });
  const requestId = crypto.randomUUID();
  const receipt = await call("confirm", {
    previewId: first.id,
    requestId,
    memberIndices: [0, 1],
  });
  assert.equal(receipt.code, "CONFIRMED");
  const duplicate = await call("confirm", {
    previewId: second.id,
    requestId: crypto.randomUUID(),
    memberIndices: [0, 1],
  });
  assert.equal(duplicate.code, "ALREADY_CONFIRMED");
  assert.equal(duplicate.claim.id, receipt.claim.id);
  assert.deepEqual(
    await call("confirm", {
      previewId: first.id,
      requestId,
      memberIndices: [0, 1],
    }),
    receipt,
  );
  assert.deepEqual(await call("receipt", { requestId }), receipt);
  await assert.rejects(
    call("confirm", { previewId: second.id, requestId, memberIndices: [0, 1] }),
    /REQUEST_CONFLICT/,
  );
  assert.equal((await call("snapshot")).claims.length, 1);
  await actor(admin);
  await call("void", {
    claimId: receipt.claim.id,
    reason: "Mistaken confirmation during test",
  });
  await actor(volunteer);
  assert.equal((await call("receipt", { requestId })).code, "VOIDED");
});

test("QR reissue invalidates old tokens and preexisting previews while preserving claims", async () => {
  await actor(volunteer);
  const draft = await call("preview", { token, day: 1, mode: "lunch" });
  await actor(admin);
  const replacement = await call("rotate", {
    teamId,
    reason: "Lost printed team pass",
  });
  assert.notEqual(replacement, token);
  assert.equal(await call("pass", { teamId }), replacement);
  await actor(volunteer);
  await assert.rejects(
    call("preview", { token, day: 1, mode: "lunch" }),
    /INVALID_QR/,
  );
  await assert.rejects(
    call("confirm", {
      previewId: draft.id,
      requestId: crypto.randomUUID(),
      memberIndices: [0, 1],
    }),
    /CONTEXT_CHANGED/,
  );
  token = replacement;
  assert.equal((await call("snapshot")).claims.length, 1);
});

test("assignment revocation and schedule revision invalidate a preview", async () => {
  await actor(volunteer);
  const draft = await call("preview", { token, day: 1, mode: "lunch" });
  await actor(admin);
  const staff = (await call("snapshot")).staff.find(
    (s: any) => s.id === volunteer,
  );
  await call("assign", { staff: { ...staff, mode: "dinner" } });
  await actor(volunteer);
  await assert.rejects(
    call("confirm", {
      previewId: draft.id,
      requestId: crypto.randomUUID(),
      memberIndices: [0, 1],
    }),
    /CONTEXT_CHANGED/,
  );
  await actor(admin);
  const snapshot = await call("snapshot");
  const schedule = snapshot.schedules.find(
    (s: any) => s.mode === "dinner" && s.day === 1,
  );
  await actor(volunteer);
  const dinner = await call("preview", { token, day: 1, mode: "dinner" });
  await actor(admin);
  await call("schedule", {
    schedule: { ...schedule, enabled: false },
    reason: "Close for test rehearsal",
  });
  await actor(volunteer);
  await assert.rejects(
    call("confirm", {
      previewId: dinner.id,
      requestId: crypto.randomUUID(),
      memberIndices: [0, 1],
    }),
    /CONTEXT_CHANGED/,
  );
  await assert.rejects(
    call("preview", { token, day: 1, mode: "dinner" }),
    /WINDOW_CLOSED/,
  );
});

test("roster import is atomic and preserves existing team and QR identity", async () => {
  await actor(admin);
  const valid = {
    code: "A-001",
    name: "Updated Team",
    college: "Test College",
    category: "A",
    members: ["One", "Two"],
    active: true,
  };
  await assert.rejects(
    call("import_teams", {
      teams: [valid, { ...valid, code: "B-002", category: "INVALID" }],
    }),
  );
  assert.equal((await call("snapshot")).teams[0].name, "Test Team");
  await call("import_teams", { teams: [valid] });
  assert.equal((await call("snapshot")).teams[0].id, teamId);
  assert.equal(await call("pass", { teamId }), token);
});

test("active day protects the switch, isolates windows and claims, and preserves receipts", async () => {
  await actor(admin);
  const day2Lunch = (await call("snapshot")).schedules.find(
    (schedule: any) => schedule.day === 2 && schedule.mode === "lunch",
  );
  const staff = (await call("snapshot")).staff.find(
    (person: any) => person.id === volunteer,
  );
  await call("assign", { staff: { ...staff, mode: "lunch" } });
  await call("save_team", {
    team: {
      code: "DAY-TEST",
      name: "Switch Test",
      college: "Test College",
      category: "A",
      members: ["One", "Two"],
    },
  });
  const team = (await call("snapshot")).teams.find(
    (item: any) => item.code === "DAY-TEST",
  );
  const passes = await call("batch_passes");
  const pass = passes.find((item: any) => item.code === team.code).token;
  assert.equal(pass, await call("pass", { teamId: team.id }));
  await call("schedule", {
    schedule: { ...day2Lunch, enabled: false },
    reason: "Separate Day 2 window",
  });

  await actor(volunteer);
  await assert.rejects(call("active_day", { day: 2 }), /FORBIDDEN/);
  await assert.rejects(call("batch_passes"), /FORBIDDEN/);
  const preview = await call("preview", { token: pass, day: 1, mode: "lunch" });
  const requestId = crypto.randomUUID();
  await call("confirm", {
    previewId: preview.id,
    requestId,
    memberIndices: [0],
  });
  const stale = await call("preview", { token: pass, day: 1, mode: "lunch" });

  await actor(admin, "aal1");
  await assert.rejects(call("active_day", { day: 2 }), /MFA_REQUIRED/);
  await actor(admin);
  await call("active_day", { day: 2 });
  await actor(volunteer);
  const day2Snapshot = await call("snapshot");
  assert.equal(day2Snapshot.activeDay, 2);
  assert.equal(day2Snapshot.staff[0].day, 2);
  assert.deepEqual(day2Snapshot.claims, []);
  await assert.rejects(
    call("preview", { token: pass, day: 2, mode: "lunch" }),
    /WINDOW_CLOSED/,
  );
  await assert.rejects(
    call("preview", { token: pass, day: 1, mode: "lunch" }),
    /CONTEXT_CHANGED/,
  );
  assert.equal((await call("receipt", { requestId })).claim.day, 1);

  await actor(admin);
  const fresh = (await call("snapshot")).schedules.find(
    (item: any) => item.id === day2Lunch.id,
  );
  await call("schedule", {
    schedule: { ...fresh, enabled: true },
    reason: "Open Day 2 lunch",
  });
  await actor(volunteer);
  const day2 = await call("preview", { token: pass, day: 2, mode: "lunch" });
  assert.deepEqual(day2.checkedMemberIndices, []);
  assert.equal(
    (
      await call("confirm", {
        previewId: day2.id,
        requestId: crypto.randomUUID(),
        memberIndices: [0],
      })
    ).claim.day,
    2,
  );

  await actor(admin);
  const reports = (await call("export")).claims.filter(
    (claim: any) => claim.teamId === team.id,
  );
  assert.deepEqual(reports.map((claim: any) => claim.day).sort(), [1, 2]);
  await call("active_day", { day: 1 });
  await actor(volunteer);
  await assert.rejects(
    call("confirm", {
      previewId: stale.id,
      requestId: crypto.randomUUID(),
      memberIndices: [1],
    }),
    /CONTEXT_CHANGED/,
  );
});

test("trusted Auth provisioning creates only a volunteer and rolls back on assignment failure", async () => {
  const assignedId = "20000000-0000-0000-0000-000000000043";
  const input = {
    eventId: event,
    creatorId: admin,
    username: "entry_lead",
    name: "Entry Lead",
    mode: "entry",
    role: "admin",
  };
  const email = `entry_lead@${event}.volunteers.invalid`;
  await db.exec("reset role");
  // Auth Admin creates the row before applying the trusted app metadata.
  await db.query("insert into auth.users(id,email) values ($1,$2)", [
    assignedId,
    email,
  ]);
  await db.query("update auth.users set raw_app_meta_data=$2 where id=$1", [
    assignedId,
    JSON.stringify({ rih_volunteer: input }),
  ]);
  await actor(assignedId, "aal1");
  const created = await call("context");
  assert.equal(created.role, "volunteer");
  assert.equal(created.mode, "entry");
  assert.equal(created.username, "entry_lead");
  await actor(admin);
  await call("assign", {
    staff: { ...created, mode: "dinner", active: false },
  });
  await db.exec("reset role");
  await db.query(
    "update auth.users set raw_app_meta_data=raw_app_meta_data where id=$1",
    [assignedId],
  );
  const preserved = (
    await db.query("select mode,active from ops.staff where id=$1", [
      assignedId,
    ])
  ).rows[0];
  assert.deepEqual(preserved, { mode: "dinner", active: false });

  await db.exec("reset role");
  const rejectedId = crypto.randomUUID();
  await assert.rejects(
    db.query(
      "insert into auth.users(id,email,raw_app_meta_data) values ($1,$2,$3)",
      [
        rejectedId,
        `bad_creator@${event}.volunteers.invalid`,
        JSON.stringify({
          rih_volunteer: {
            ...input,
            username: "bad_creator",
            creatorId: assignedId,
          },
        }),
      ],
    ),
    /active administrator/,
  );
  assert.equal(
    (await db.query("select id from auth.users where id=$1", [rejectedId])).rows
      .length,
    0,
  );

  const untrusted = crypto.randomUUID();
  await db.query(
    "insert into auth.users(id,raw_user_meta_data) values ($1,$2)",
    [untrusted, JSON.stringify({ rih_volunteer: input })],
  );
  await actor(untrusted, "aal2");
  await assert.rejects(call("context"), /FORBIDDEN/);
  await actor(admin);
  const audit = (await call("snapshot")).audit;
  assert.ok(
    audit.some(
      (entry: any) =>
        entry.action === "Volunteer created" &&
        entry.detail.includes("entry_lead"),
    ),
  );
});

test("only an MFA-verified admin can manage event volunteers", async () => {
  const manage = (action: string, target = volunteer) =>
    db.query("select api.manage_volunteer($1::uuid,$2::uuid,$3)", [
      event,
      target,
      action,
    ]);
  await actor(volunteer);
  await assert.rejects(manage("remove"), /FORBIDDEN/);
  await assert.rejects(manage("password_target"), /FORBIDDEN/);
  await actor(admin, "aal1");
  await assert.rejects(manage("remove"), /MFA_REQUIRED/);
  await assert.rejects(manage("password_target"), /MFA_REQUIRED/);
  await actor(admin);
  await assert.rejects(manage("remove", admin), /NOT_FOUND/);
  await assert.rejects(manage("password_target", admin), /NOT_FOUND/);
  await manage("password_target");
  const before = await call("snapshot");
  await manage("remove");
  await manage("remove");
  await assert.rejects(manage("password_target"), /NOT_FOUND/);
  const after = await call("snapshot");
  const target = after.staff.find((person: any) => person.id === volunteer);
  assert.equal(target.active, false);
  assert.ok(target.removedAt);
  assert.deepEqual(after.claims, before.claims);
  assert.equal(
    after.audit.filter((entry: any) => entry.action === "Volunteer removed")
      .length,
    1,
  );
  await assert.rejects(
    call("assign", { staff: { ...target, active: true } }),
    /removed_volunteer_is_inactive/,
  );
  await actor(volunteer);
  await assert.rejects(call("context"), /FORBIDDEN/);
});

test("QR email is admin-only, preserves old imports, and retries each pass safely", async () => {
  await actor(admin);
  const team = {
    code: "EMAIL-TEST",
    name: "Email Test",
    college: "Test College",
    category: "A",
    members: ["One"],
    active: true,
    email: "team.leader+rih@example.com",
  };
  await call("save_team", { team });
  await assert.rejects(
    call("import_teams", { teams: [{ ...team, email: "bad-address" }] }),
    /INVALID_EMAIL/,
  );
  const { email, ...oldFormat } = team;
  await call("import_teams", { teams: [oldFormat] });
  const readRecipients = async () =>
    (
      await db.query<{ rows: any[] }>(
        "select api.pass_email_recipients($1::uuid) as rows",
        [event],
      )
    ).rows[0].rows;
  const picked = (await readRecipients()).find((row) => row.code === team.code);
  assert.equal(picked.email, email);
  assert.equal(picked.status, "ready");
  assert.equal(
    (await call("snapshot")).teams.find((row: any) => row.code === team.code)
      .email,
    undefined,
  );

  await actor(volunteer);
  await assert.rejects(readRecipients(), /FORBIDDEN/);
  const work = async (action: string, payload: object) =>
    (
      await db.query<{ result: any }>(
        "select api.pass_email_worker($1,$2,$3,$4) as result",
        [event, admin, action, JSON.stringify(payload)],
      )
    ).rows[0].result;
  await assert.rejects(work("claim", {}), /permission denied/);
  await db.exec("reset role");
  await db.exec("set role service_role");
  const selection = {
    teamId: picked.id,
    email,
    passVersion: picked.passVersion,
  };
  assert.equal(
    (await work("claim", { ...selection, email: "different@example.com" }))
      .status,
    "changed",
  );
  const first = await work("claim", selection);
  assert.equal(first.status, "claimed");
  assert.equal(first.email, email);
  assert.ok(first.token);
  assert.equal((await work("claim", selection)).status, "sending");
  await work("finish", {
    id: first.id,
    attemptId: first.attemptId,
    status: "failed",
    detail: "quota reached",
  });
  const second = await work("claim", selection);
  assert.equal(second.id, first.id);
  assert.notEqual(second.attemptId, first.attemptId);
  await assert.rejects(
    work("finish", {
      id: first.id,
      attemptId: first.attemptId,
      status: "failed",
    }),
    /CONTEXT_CHANGED/,
  );
  await work("finish", {
    id: second.id,
    attemptId: second.attemptId,
    status: "sent",
    providerId: "fake-provider-id",
  });
  assert.equal((await work("claim", selection)).status, "sent");

  await actor(admin);
  assert.equal(
    (await readRecipients()).find((row) => row.id === picked.id).status,
    "sent",
  );
  await call("rotate", { teamId: picked.id, reason: "Replaced test pass" });
  assert.equal(
    (await readRecipients()).find((row) => row.id === picked.id).status,
    "ready",
  );
  await call("import_teams", { teams: [{ ...team, email: null }] });
  assert.equal(
    (await readRecipients()).find((row) => row.id === picked.id).status,
    "missing",
  );
});
