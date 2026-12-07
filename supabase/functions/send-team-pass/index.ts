import { createClient } from "npm:@supabase/supabase-js@2.119.0";
import QRCode from "npm:qrcode@1.5.4";

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const respond = (status: number, body: object) =>
  Response.json(body, { status, headers });
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const credentials = { persistSession: false, autoRefreshToken: false };

Deno.serve(async (request) => {
  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers });
  if (request.method !== "POST")
    return respond(405, { message: "Use POST for QR pass email." });
  const token = request.headers
    .get("Authorization")
    ?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return respond(401, { message: "Sign in as an administrator." });

  const url = Deno.env.get("SUPABASE_URL");
  const publicKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !publicKey || !serviceKey)
    return respond(503, { message: "QR email is unavailable." });

  try {
    const payload = await request.json().catch(() => null);
    if (typeof payload?.eventId !== "string" || !uuid.test(payload.eventId))
      return respond(400, { message: "Choose a valid event." });
    const eventId = payload.eventId;
    const caller = createClient(url, publicKey, {
      auth: credentials,
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: verified, error: invalidToken } =
      await caller.auth.getClaims(token);
    if (invalidToken || !verified?.claims.sub)
      return respond(401, { message: "Sign in again to continue." });
    if (verified.claims.aal !== "aal2")
      return respond(403, {
        message: "Verify your administrator authenticator code first.",
      });
    const { data: actor, error: authError } = await caller
      .schema("api")
      .rpc("call", {
        p_event: eventId,
        p_operation: "context",
        p_payload: {},
      });
    if (
      authError ||
      actor?.role !== "admin" ||
      actor.id !== verified.claims.sub
    )
      return respond(403, {
        message: "Only an active event administrator can send passes.",
      });

    const apiKey = Deno.env.get("RESEND_API_KEY");
    const from = Deno.env.get("RIH_QR_EMAIL_FROM");
    const testSender = /@resend\.dev\s*>?\s*$/i.test(from ?? "");
    if (payload.action === "status")
      return respond(200, { configured: Boolean(apiKey && from), testSender });
    if (
      payload.action !== "send" ||
      typeof payload.teamId !== "string" ||
      !uuid.test(payload.teamId) ||
      typeof payload.email !== "string" ||
      payload.email.length > 254 ||
      !Number.isInteger(payload.passVersion)
    )
      return respond(400, {
        message: "Choose a valid team from the email preview.",
      });
    if (!apiKey || !from)
      return respond(503, {
        message: "Connect a verified email sender before sending passes.",
      });

    const admin = createClient(url, serviceKey, { auth: credentials });
    const work = (action: string, data: object) =>
      admin.schema("api").rpc("pass_email_worker", {
        p_event: eventId,
        p_actor: actor.id,
        p_action: action,
        p_payload: data,
      });
    const { data: pass, error: claimError } = await work("claim", {
      teamId: payload.teamId,
      email: payload.email,
      passVersion: payload.passVersion,
    });
    if (claimError || !pass)
      return respond(409, {
        message: "Could not prepare this pass. Refresh the recipient list.",
      });
    if (pass.status !== "claimed") return respond(200, { status: pass.status });

    let status: "sent" | "failed" | "unknown" = "failed";
    let detail = "The QR attachment could not be generated.";
    let providerId: string | undefined;
    let stopMessage: string | undefined;
    try {
      const png = await QRCode.toDataURL(pass.token, {
        width: 460,
        margin: 4,
        errorCorrectionLevel: "M",
      });
      const email = {
        from,
        to: [pass.email],
        subject: `Your Rising India Hackathon 2.0 QR pass · ${pass.code}`,
        text: `Hello ${pass.name},\n\nYour team QR pass for Rising India Hackathon 2.0 is attached.\n\nTeam: ${pass.name}\nTeam ID: ${pass.code}\n\nShow this QR code on your phone at Entry and meal checkpoints. Your team uses the same pass on both event days. Please share it only with your registered team members.\n\nRising India Hackathon 2.0\n`,
        attachments: [
          { filename: `${pass.code}-QR.png`, content: png.split(",")[1] },
        ],
      };
      status = "unknown";
      detail = "The email service did not confirm the result.";
      const result = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `rih-qr-pass/${pass.id}`,
        },
        body: JSON.stringify(email),
        signal: AbortSignal.timeout(12000),
      });
      if (result.ok) {
        const data = await result.json();
        if (typeof data.id === "string") {
          status = "sent";
          providerId = data.id;
          detail = "Accepted by the email service.";
        }
      } else if (
        result.status < 500 &&
        ![408, 409, 425].includes(result.status)
      ) {
        status = "failed";
        detail = "The email service rejected this email.";
        if (result.status === 429) {
          detail = "The email service reached a sending limit.";
          stopMessage =
            "The email service reached a sending limit. Resume once the limit resets.";
        } else if ([401, 403].includes(result.status)) {
          const problem = await result.json().catch(() => null);
          if (
            testSender &&
            result.status === 403 &&
            typeof problem?.message === "string" &&
            /testing emails|own email address/i.test(problem.message)
          ) {
            detail = "This address is outside the Resend test account.";
            stopMessage =
              "Resend’s test sender only delivers to the email address registered with Resend. A verified sending domain is needed for other recipients.";
          } else {
            stopMessage =
              "The email service rejected the sender or credentials. Check the sending configuration.";
          }
        }
      }
    } catch {
      if (status === "unknown")
        stopMessage =
          "The email service stopped responding. Retry with the same send record.";
    }
    const { data: saved, error: finishError } = await work("finish", {
      id: pass.id,
      attemptId: pass.attemptId,
      status,
      providerId,
      detail,
    });
    if (finishError || !saved)
      return respond(503, {
        message:
          "The send result could not be recorded. Wait a moment and reopen the recipients before retrying.",
      });
    return respond(200, { status: saved.status, stopMessage });
  } catch {
    return respond(500, {
      message:
        "Could not verify QR email delivery. Check the recipient status before retrying.",
    });
  }
});
