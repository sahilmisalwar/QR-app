import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import {
  normalizeUsername,
  validVolunteerPassword,
  validVolunteerUsername,
  volunteerLoginEmail,
} from "../_shared/volunteer-credentials.ts";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const respond = (status: number, message: string) =>
  Response.json({ message }, { status, headers });
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const credentials = { persistSession: false, autoRefreshToken: false };

Deno.serve(async (request) => {
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers });
  if (request.method !== "POST")
    return respond(405, "Use POST to manage a volunteer account.");
  const authorization = request.headers.get("Authorization");
  const token = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return respond(401, "Sign in as an administrator.");

  const url = Deno.env.get("SUPABASE_URL");
  const publicKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !publicKey || !serviceKey)
    return respond(503, "Volunteer account management is unavailable.");

  try {
    const payload = await request.json().catch(() => null);
    const eventId =
      typeof payload?.eventId === "string" ? payload.eventId.toLowerCase() : "";
    if (!uuid.test(eventId)) return respond(400, "Choose a valid event.");

    const caller = createClient(url, publicKey, {
      auth: credentials,
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: verified, error: invalidToken } =
      await caller.auth.getClaims(token);
    if (invalidToken || !verified?.claims.sub)
      return respond(401, "Your session expired. Sign in again.");
    if (verified.claims.aal !== "aal2")
      return respond(
        403,
        "Verify your administrator authenticator code first.",
      );

    const { data: actor, error: accessError } = await caller
      .schema("api")
      .rpc("call", {
        p_event: eventId,
        p_operation: "context",
        p_payload: {},
      });
    if (
      accessError ||
      actor?.role !== "admin" ||
      actor.id !== verified.claims.sub
    )
      return respond(
        403,
        "Only an active event administrator can manage volunteers.",
      );

    if (
      typeof payload.password !== "string" ||
      !validVolunteerPassword(payload.password)
    )
      return respond(
        400,
        "Use a password of at least 12 characters and up to 72 UTF-8 bytes.",
      );
    const admin = createClient(url, serviceKey, { auth: credentials });

    if (payload.action === "reset-password") {
      const volunteerId = payload.volunteerId;
      if (typeof volunteerId !== "string" || !uuid.test(volunteerId))
        return respond(400, "Choose a valid volunteer account.");
      const { error: scopeError } = await caller
        .schema("api")
        .rpc("manage_volunteer", {
          p_event: eventId,
          p_volunteer: volunteerId,
          p_action: "password_target",
        });
      if (scopeError)
        return respond(
          403,
          scopeError.message.split("|")[1] ??
            "You cannot change this password.",
        );
      const { error } = await admin.auth.admin.updateUserById(volunteerId, {
        password: payload.password,
      });
      if (error?.code === "weak_password")
        return respond(400, "Choose a stronger password.");
      if (error)
        return respond(500, "Could not verify the password change. Try again.");
      return respond(200, "Volunteer password changed.");
    }
    if (payload.action !== undefined)
      return respond(400, "Choose a valid volunteer account action.");

    const username =
      typeof payload.username === "string"
        ? normalizeUsername(payload.username)
        : "";
    const name =
      typeof payload.name === "string"
        ? payload.name.trim() || username
        : username;
    if (!validVolunteerUsername(username))
      return respond(400, "Enter a valid username with 3–32 characters.");
    if (name.length > 120)
      return respond(400, "Enter a display name up to 120 characters.");
    if (!["entry", "lunch", "dinner"].includes(payload.mode))
      return respond(400, "Choose Entry, Lunch or Dinner.");

    const { error } = await admin.auth.admin.createUser({
      email: volunteerLoginEmail(eventId, username),
      password: payload.password,
      email_confirm: true,
      app_metadata: {
        rih_volunteer: {
          eventId,
          creatorId: actor.id,
          username,
          name,
          mode: payload.mode,
        },
      },
    });
    if (error?.code === "email_exists" || error?.code === "user_already_exists")
      return respond(409, "That username is already taken.");
    if (error?.code === "weak_password")
      return respond(400, "Choose a stronger password.");
    if (error)
      return respond(
        500,
        "Could not create the account. Check the volunteer list before retrying.",
      );
    return respond(201, "Volunteer account created.");
  } catch {
    return respond(
      500,
      "Could not verify the account update. Check the volunteer list before retrying.",
    );
  }
});
