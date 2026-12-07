import { createClient } from "@supabase/supabase-js";
import { createAccountAccess } from "./account";
import { AppError } from "./types";
import type { Gateway, Staff, Snapshot, Preview, Receipt } from "./types";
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

  async function call<T>(operation: string, payload: object = {}): Promise<T> {
    if (!navigator.onLine)
      throw new AppError("OFFLINE", "Reconnect before continuing.");
    const { data, error } = await client.schema("api").rpc("call", {
      p_event: eventId,
      p_operation: operation,
      p_payload: payload,
    });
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
    async createVolunteer(volunteer) {
      const { error } = await client.functions.invoke("create-volunteer", {
        body: { ...volunteer, eventId },
      });
      if (error) {
        const body =
          error.context instanceof Response
            ? await error.context.json().catch(() => null)
            : null;
        throw new AppError(
          "ACCOUNT_CREATION_FAILED",
          typeof body?.message === "string" && error.context.status !== 404
            ? body.message
            : "Could not verify account creation. Check the volunteer list before retrying.",
        );
      }
    },
    exportData: () => call<Snapshot>("export"),
    async resetDemo() {
      throw new AppError(
        "FORBIDDEN",
        "Production data cannot be reset from this app.",
      );
    },
  };
}
