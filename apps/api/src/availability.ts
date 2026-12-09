// Decision 97 (assumed, 9 Dec 2026; v1 readiness A5): what is not Real in docs/gap-audit.md is not offered in v1. Each
// item here is built but not yet verified (Snowflake and Databricks on a live account) or not finished (single sign-on
// setup, phase 6). The api refuses it with nothing written, and the web app labels it "Not available yet", unless the
// deployment names it in SI_ENABLE_NOT_YET_AVAILABLE (comma-separated) to verify it. Existing connections keep working.
export const NOT_YET_AVAILABLE = ['snowflake', 'databricks', 'sso_setup'] as const;
export type NotYetAvailable = (typeof NOT_YET_AVAILABLE)[number];

/** The items still not available, given the deployment's comma-separated list of enabled ones. */
export function notYetAvailable(enabled: string | undefined): NotYetAvailable[] {
  const on = new Set((enabled ?? '').split(',').map((item) => item.trim()).filter(Boolean));
  return NOT_YET_AVAILABLE.filter((item) => !on.has(item));
}
