export type Mode = "entry" | "lunch" | "dinner";
export type Category = "A" | "B" | "C";
export type Role = "admin" | "volunteer";
export interface Staff {
  id: string;
  name: string;
  username?: string | null;
  removedAt?: string | null;
  role: Role;
  mode: Mode;
  day: number;
  active: boolean;
}
export interface VolunteerAccount {
  username: string;
  password: string;
  name: string;
  mode: Mode;
}
export interface Team {
  id: string;
  code: string;
  name: string;
  college: string;
  category: Category;
  members: string[];
  email?: string | null;
  memberCount?: number;
  active: boolean;
}
export type PassEmailStatus =
  | "missing"
  | "ready"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "review"
  | "changed";
export interface PassEmailRecipient {
  id: string;
  code: string;
  name: string;
  email: string | null;
  passVersion: number;
  detail?: string | null;
  status: PassEmailStatus;
}
export interface Claim {
  id: string;
  teamId: string;
  teamCode: string;
  teamName: string;
  category: Category;
  mode: Mode;
  day: number;
  at: string;
  actor: string;
  status: "confirmed" | "voided";
  reason?: string;
  memberIndices?: number[] | null;
  memberNames?: string[] | null;
  quantity?: number;
}
export interface Schedule {
  id: string;
  day: number;
  mode: Mode;
  opens: string;
  closes: string;
  enabled: boolean;
  revision: number;
}
export interface Audit {
  id: string;
  at: string;
  actor: string;
  action: string;
  detail: string;
}
export interface Snapshot {
  activeDay: number;
  teams: Team[];
  claims: Claim[];
  staff: Staff[];
  schedules: Schedule[];
  audit: Audit[];
  serverTime: string;
}
export interface Preview {
  id: string;
  team: Team;
  mode: Mode;
  day: number;
  expires: string;
  decision: "ELIGIBLE" | "ALREADY_CONFIRMED";
  previous?: Claim;
  checkedMemberIndices?: number[];
}
export interface Receipt {
  code: "CONFIRMED" | "ALREADY_CONFIRMED" | "VOIDED";
  claim: Claim;
  remainingCount?: number;
}
export interface Gateway {
  kind: "demo" | "supabase";
  account?: AccountAccess;
  session(): Promise<Staff | null>;
  login(identifier: string, password: string): Promise<Staff>;
  demoLogin(role: Role, mode?: Mode): Promise<Staff>;
  logout(): Promise<void>;
  snapshot(): Promise<Snapshot>;
  preview(token: string, day: number, mode: Mode): Promise<Preview>;
  confirm(
    previewId: string,
    requestId: string,
    memberIndices: number[],
  ): Promise<Receipt>;
  commandStatus(requestId: string): Promise<Receipt | null>;
  saveTeam(team: Omit<Team, "id"> & { id?: string }): Promise<void>;
  archiveTeam(teamId: string): Promise<void>;
  importTeams(teams: Array<Omit<Team, "id">>): Promise<void>;
  getPass(teamId: string): Promise<string>;
  getPasses(): Promise<Array<{ code: string; token: string }>>;
  getPassEmailRecipients(teamId?: string): Promise<PassEmailRecipient[]>;
  getPassEmailSettings(): Promise<{ configured: boolean; testSender?: boolean }>;
  sendPassEmail(
    recipient: PassEmailRecipient,
  ): Promise<{ status: PassEmailStatus; stopMessage?: string }>;
  rotatePass(teamId: string, reason: string): Promise<string>;
  voidClaim(claimId: string, reason: string): Promise<void>;
  saveSchedule(schedule: Schedule, reason: string): Promise<void>;
  setActiveDay(day: number): Promise<void>;
  assignStaff(staff: Staff): Promise<void>;
  createVolunteer(account: VolunteerAccount): Promise<void>;
  changeVolunteerPassword(volunteerId: string, password: string): Promise<void>;
  removeVolunteer(volunteerId: string): Promise<void>;
  exportData(): Promise<Snapshot>;
  resetDemo(): Promise<void>;
}
export interface AccountAccess {
  recoveryPending(): boolean;
  subscribe(listener: (event: string) => void): () => void;
  requestReset(email: string): Promise<void>;
  updatePassword(password: string): Promise<void>;
  mfaStatus(): Promise<{ verified: boolean; factorId?: string }>;
  enrollMfa(): Promise<{ id: string; qr: string; secret: string }>;
  verifyMfa(factorId: string, code: string): Promise<void>;
}
export const modes: Mode[] = ["entry", "lunch", "dinner"];
export const labels: Record<Mode, string> = {
  entry: "Entry",
  lunch: "Lunch",
  dinner: "Dinner",
};
export const categories: Record<Category, string> = {
  A: "Outside Nagpur",
  B: "Nagpur (Non-NIT)",
  C: "NIT Students",
};
export function formatTime(value: string) {
  return new Date(value).toLocaleTimeString("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  });
}
export class AppError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
