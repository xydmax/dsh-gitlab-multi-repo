/**
 * Credential references for the account manager.
 *
 * Tokens belong to a host (a GitLab or GitHub instance), not to a repository: every checkout
 * whose remote points at the same host shares its token. The DSH credential store is addressed
 * by environment-variable-shaped names, so a host becomes a name-derived reference such as
 * `GITLAB_TOKEN_GITLAB_HZLINKS_NET`. Plain `GITLAB_TOKEN` / `GITHUB_TOKEN` stay as the global
 * fallback.
 */
export type AccountForge = "github" | "gitlab"

/** The global fallback reference per forge. For GitHub it is also the github.com account. */
export const GLOBAL_REF: Record<AccountForge, string> = { github: "GITHUB_TOKEN", gitlab: "GITLAB_TOKEN" }

export function isAccountForge(value: unknown): value is AccountForge {
  return value === "github" || value === "gitlab"
}

const HOST_PATTERN = /^[a-z0-9][a-z0-9.-]*(?::\d+)?$/

/** Accept a bare hostname, or a URL whose host is taken; returns the lowercase host or null. */
export function normalizeHost(raw: unknown): string | null {
  let host = String(raw ?? "").trim().toLowerCase()
  if (!host) return null
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "")
  return HOST_PATTERN.test(host) ? host : null
}

/**
 * The credential reference holding one host's token.
 *
 * github.com keeps the conventional `GITHUB_TOKEN` so an existing environment token and the
 * account row are the same thing; every other host gets its own derived reference.
 */
export function hostRef(forge: AccountForge, host: string): string {
  const clean = normalizeHost(host)
  if (!clean) throw new Error("Enter a hostname such as gitlab.example.com.")
  if (forge === "github" && clean === "github.com") return GLOBAL_REF.github
  const suffix = clean.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase()
  return `${GLOBAL_REF[forge]}_${suffix}`
}
