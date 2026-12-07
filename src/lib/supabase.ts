import { createClient } from "@supabase/supabase-js";
import { createAccountAccess } from "./account";
import { AppError } from "./types";
import type {
  Gateway,
  Staff,
  Snapshot,
  Preview,
  Receipt,
  PassEmailRecipient,
  PassEmailStatus,
} from "./types";
import {
  normalizeUsername,
  validVolunteerUsername,
  volunteerLoginEmail,
} from "../../supabase/functions/_shared/volunteer-credentials";

export function createSupabaseGateway(
  url: string,
  publishableKey: string,
  eventId: string,
): Gateway {
  if (!url || !publishableKey || !eventId) {
    throw new AppError(
      "CONFIGURATION",
      "Set the Supabase URL, publishable key and event ID before connecting.",
    );
  }
  const client = createClient(url, publishableKey);
  const account = createAccountAccess(client);

  async function rpc<T>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    if (!navigator.onLine)
      throw new AppError("OFFLINE", "Reconnect before continuing.");
    const { data, error } = await client
      .schema("api")
      .rpc(name, { ...args, p_event: eventId });
    if (error) {
      const [code, ...message] = error.message.split("|");
      throw new AppError(
        message.length ? code : "REQUEST_FAILED",
        message.length
          ? message.join("|")
          : "The service could not verify this request. Check the connection and try again.",
      );
    }
    return data as T;
  }

  const call = <T>(operation: string, payload: object = {}) =>
    rpc<T>("call", { p_operation: operation, p_payload: payload });

  async function updateVolunteer(body: object) {
    const { error } = await client.functions.invoke("create-volunteer", {
      body: { ...body, eventId },
    });
    if (!error) return;
    const response = error.context instanceof Response ? error.context : null;
    const result = await response?.json().catch(() => null);
    throw new AppError(
      "ACCOUNT_UPDATE_FAILED",
      typeof result?.message === "string" && response?.status !== 404
        ? result.message
        : "Could not verify the volunteer account update. Check your connection and try again.",
    );
  }

  async function passEmail<T>(body: object): Promise<T> {
    const { data, error } = await client.functions.invoke<T>("send-team-pass", {
      body: { ...body, eventId },
    });
    if (!error && data) return data;
    const response = error?.context instanceof Response ? error.context : null;
    const result = await response?.json().catch(() => null);
    throw new AppError(
      "PASS_EMAIL_FAILED",
      typeof result?.message === "string" && response?.status !== 404
        ? result.message
        : "Could not verify the email service. Check your connection and reopen the recipients.",
    );
  }

  return {
    kind: "supabase",
    account,
    async session() {
      const { data, error } = await client.auth.getSession();
      if (error)
        throw new AppError(
          "SESSION_EXPIRED",
          "Your session could not be restored. Sign in again.",
        );
      if (!data.session) return null;
      return call<Staff>("context");
    },
    async login(identifier, password) {
      const username = normalizeUsername(identifier);
      const email = identifier.includes("@")
        ? identifier.trim()
        : volunteerLoginEmail(eventId, username);
      if (!identifier.includes("@") && !validVolunteerUsername(username))
        throw new AppError(
          "SIGN_IN_FAILED",
          "Enter your username or email address.",
        );
      const { error } = await client.auth.signInWithPassword({
        email,
        password,
      });
      if (error) throw new AppError("SIGN_IN_FAILED", error.message);
      return call<Staff>("context");
    },
    async demoLogin() {
      throw new AppError("FORBIDDEN", "Use your assigned staff account.");
    },
    async logout() {
      const { error } = await client.auth.signOut();
      if (error)
        throw new AppError(
          "SIGN_OUT_FAILED",
          "Could not end the session. Reconnect and try again.",
        );
    },
    snapshot: () => call<Snapshot>("snapshot"),
    preview: (token, day, mode) =>
      call<Preview>("preview", { token, day, mode }),
    confirm: (previewId, requestId, memberIndices) =>
      call<Receipt>("confirm", { previewId, requestId, memberIndices }),
    commandStatus: (requestId) =>
      call<Receipt | null>("receipt", { requestId }),
    async saveTeam(team) {
      await call("save_team", { team });
    },
    async archiveTeam(teamId) {
      await call("archive_team", { teamId });
    },
    async importTeams(teams) {
      await call("import_teams", { teams });
    },
    getPass: (teamId) => call<string>("pass", { teamId }),
    getPasses: () =>
      call<Array<{ code: string; token: string }>>("batch_passes"),
    getPassEmailRecipients: (teamId) =>
      rpc<PassEmailRecipient[]>("pass_email_recipients", {
        p_team: teamId ?? null,
      }),
    getPassEmailSettings: () =>
      passEmail<{ configured: boolean; testSender?: boolean }>({
        action: "status",
      }),
    sendPassEmail: ({ id, email, passVersion }) =>
      passEmail<{ status: PassEmailStatus; stopMessage?: string }>({
        action: "send",
        teamId: id,
        email,
        passVersion,
      }),
    rotatePass: (teamId, reason) => call<string>("rotate", { teamId, reason }),
    async voidClaim(claimId, reason) {
      await call("void", { claimId, reason });
    },
    async saveSchedule(schedule, reason) {
      await call("schedule", { schedule, reason });
    },
    async setActiveDay(day) {
      await call("active_day", { day });
    },
    async assignStaff(staff) {
      await call("assign", { staff });
    },
    createVolunteer: updateVolunteer,
    changeVolunteerPassword: (volunteerId, password) =>
      updateVolunteer({ action: "reset-password", volunteerId, password }),
    removeVolunteer: (volunteerId) =>
      rpc<void>("manage_volunteer", {
        p_volunteer: volunteerId,
        p_action: "remove",
      }),
    exportData: () => call<Snapshot>("export"),
    async resetDemo() {
      throw new AppError(
        "FORBIDDEN",
        "Production data cannot be reset from this app.",
      );
    },
  };
}
