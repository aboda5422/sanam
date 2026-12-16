/**
 * Synthetic email domain for staff who sign in with a username only.
 * Brand domain: @staff.sanam.
 */
export const STAFF_EMAIL_DOMAIN = "staff.sanam";

/** Email used to sign in with a username (or a full email typed by the user). */
export function staffEmailFromUsername(username: string): string {
  const candidates = staffLoginEmailCandidates(username);
  return candidates[0] || "";
}

/** Emails to try when signing in with username or email. Full emails are used as-is. */
export function staffLoginEmailCandidates(username: string): string[] {
  const u = username.trim().toLowerCase();
  if (!u) return [];
  if (u.includes("@")) return [u];
  return [`${u}@${STAFF_EMAIL_DOMAIN}`];
}

/** Preferred email for newly created staff accounts. */
export function staffEmailForNewAccount(username: string): string {
  const u = username.trim().toLowerCase();
  if (!u) return "";
  if (u.includes("@")) return u;
  return `${u}@${STAFF_EMAIL_DOMAIN}`;
}

export function isStaffSyntheticEmail(email: string): boolean {
  return email.trim().toLowerCase().endsWith(`@${STAFF_EMAIL_DOMAIN}`);
}

/** UI display helper for staff emails (kept as a passthrough so callers stay unchanged). */
export function displayStaffEmail(email: string | null | undefined): string {
  return (email || "").trim();
}
