export const usernameInputPattern = "[A-Za-z0-9][A-Za-z0-9_\\-]{2,31}";
export const usernameHelp =
  "Use 3–32 characters: letters, numbers, underscores or hyphens. Start with a letter or number.";

export function normalizeUsername(value: string) {
  return value.trim().toLowerCase();
}

export function volunteerLoginEmail(eventId: string, username: string) {
  return `${normalizeUsername(username)}@${eventId.toLowerCase()}.volunteers.invalid`;
}

export function validVolunteerUsername(value: string) {
  return /^[a-z0-9][a-z0-9_-]{2,31}$/.test(value);
}

export function validVolunteerPassword(value: string) {
  return value.length >= 12 && new TextEncoder().encode(value).length <= 72;
}
