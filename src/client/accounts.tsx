import { useEffect, useState } from "react"
import { errorText, queryClient, rpc, toast } from "./api"
import { openExternal } from "./actions"
import { tn } from "./i18n"
import { Button, Icon, Spinner } from "./ui"

export interface HostAccount {
  forge: "github" | "gitlab"
  host: string
  ref: string
  configured: boolean
  source: string | null
  masked: string | null
  saved: boolean
  cli: boolean
  effective: "config" | "host" | "cli" | "global" | "env" | "none"
  env: string[]
  /** The GitLab personal-access-token page path this host serves. */
  tokenPath?: string
}

export interface CredentialInfo {
  ref: string
  configured: boolean
  source: string | null
  masked: string | null
  writable: boolean
}

export interface AccountsStatus {
  store: boolean
  hosts: HostAccount[]
  global: { github: CredentialInfo; gitlab: CredentialInfo }
}

type AccountForge = "github" | "gitlab"

/**
 * The hosts the user added, or that were seen in an earlier run. DSH's credential store cannot
 * enumerate its references, so this list is what makes a host keep showing up across restarts.
 */
const HOSTS_KEY = "dsh-gitlab-multi-repo.account-hosts"
/** Hosts the user deleted from the list; remembered so a seen remote or glab login doesn't bring them back. */
const HIDDEN_KEY = "dsh-gitlab-multi-repo.account-hidden"

function readHidden(): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]")
    return new Set(Array.isArray(parsed) ? parsed.filter((entry: any) => typeof entry === "string") : [])
  } catch {
    return new Set()
  }
}

function readHosts(): { forge: AccountForge; host: string }[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(HOSTS_KEY) ?? "[]")
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry: any) => (entry?.forge === "github" || entry?.forge === "gitlab") && typeof entry?.host === "string")
      .map((entry: any) => ({ forge: entry.forge as AccountForge, host: String(entry.host) }))
  } catch {
    return []
  }
}

function rememberHosts(hosts: { forge: string; host: string }[]) {
  const list = readHosts()
  const seen = new Set(list.map((entry) => `${entry.forge}:${entry.host}`))
  const hidden = readHidden()
  let changed = false
  for (const host of hosts) {
    const key = `${host.forge}:${host.host}`
    if (seen.has(key) || hidden.has(key) || (host.forge !== "github" && host.forge !== "gitlab")) continue
    seen.add(key)
    list.push({ forge: host.forge as AccountForge, host: host.host })
    changed = true
  }
  if (changed) localStorage.setItem(HOSTS_KEY, JSON.stringify(list))
}

function addStoredHost(forge: AccountForge, host: string): boolean {
  const hidden = readHidden()
  if (hidden.delete(hostKey(forge, host))) localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]))
  const list = readHosts()
  if (list.some((entry) => entry.forge === forge && entry.host === host)) return false
  list.push({ forge, host })
  localStorage.setItem(HOSTS_KEY, JSON.stringify(list))
  return true
}

function normalizeHostInput(raw: string): string | null {
  let host = raw.trim().toLowerCase()
  if (!host) return null
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "")
  return /^[a-z0-9][a-z0-9.-]*(?::\d+)?$/.test(host) ? host : null
}

function hostKey(forge: string, host: string) {
  return `${forge}:${host}`
}

/** The token-creation page of the host: GitLab asks for the api scope, GitHub for repo / read:org. */
function createTokenUrl(forge: "github" | "gitlab", host: string, tokenPath?: string): string {
  if (forge === "gitlab") return `https://${host}${tokenPath ?? "/-/user_settings/personal_access_tokens"}?name=DSH%20Git%20Multi-Repo&scopes=api`
  return `https://${host}/settings/tokens/new?description=DSH%20Git%20Multi-Repo&scopes=repo,read:org`
}

/** The source the plugin actually resolves first for this host. */
function hostStatusText(host: HostAccount): string {
  switch (host.effective) {
    case "config":
      return tn("Plugin config token is set")
    case "host":
      return host.source === "file"
        ? tn("Saved token {masked}", { masked: host.masked ?? "" })
        : tn("From environment {ref}", { ref: host.ref })
    case "cli":
      return host.forge === "gitlab" ? tn("glab CLI logged in: {hosts}", { hosts: host.host }) : tn("gh CLI logged in")
    case "global":
      return tn("Using global {ref}", { ref: host.forge === "gitlab" ? "GITLAB_TOKEN" : "GITHUB_TOKEN" })
    case "env":
      return tn("From environment {ref}", { ref: host.env.join(", ") })
    default:
      return tn("Not configured")
  }
}

/** The short wording of the Authorization column badge. */
function hostAuthBadge(host: HostAccount): string {
  switch (host.effective) {
    case "config":
      return tn("Plugin config")
    case "host":
      return host.source === "file" ? tn("Access token") : tn("Environment")
    case "cli":
      return host.forge === "gitlab" ? "glab CLI" : "gh CLI"
    case "global":
      return "GITLAB_TOKEN"
    case "env":
      return tn("Environment")
    default:
      return "—"
  }
}

/**
 * Account management for both forges, laid out like the Connectors settings list: each host is a
 * row with its icon, name and source, an authorization badge, a connection dot and its actions.
 * A token belongs to a host (a GitLab or GitHub instance), not to a repository; the global
 * GITLAB_TOKEN stays as the fallback for GitLab hosts that have no token of their own.
 */
export function AccountsPanel(props: { onChanged?: () => void }) {
  const [status, setStatus] = useState<AccountsStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const [adding, setAdding] = useState<AccountForge | null>(null)
  const [newHost, setNewHost] = useState("")
  const [addError, setAddError] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [showGlobal, setShowGlobal] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)

  const load = async (): Promise<AccountsStatus | null> => {
    try {
      const next = await rpc<AccountsStatus>("accountStatus", { hosts: readHosts() })
      setStatus(next)
      setLoadError(null)
      rememberHosts(next.hosts)
      return next
    } catch (error) {
      setLoadError(errorText(error))
      return null
    }
  }

  useEffect(() => {
    void load()
  }, [])

  const apply = async (id: string, work: () => Promise<AccountsStatus>, done: string): Promise<boolean> => {
    if (busy) return false
    setBusy(id)
    try {
      const next = await work()
      setStatus(next)
      rememberHosts(next.hosts)
      toast({ tone: "success", title: done })
      void queryClient.invalidateQueries()
      props.onChanged?.()
      return true
    } catch (error) {
      toast({ tone: "error", title: tn("Could not update the token"), description: errorText(error) })
      return false
    } finally {
      setBusy(null)
    }
  }

  const saveHost = async (forge: AccountForge, host: string) => {
    const key = hostKey(forge, host)
    const token = (draft[key] ?? "").trim()
    if (!token || busy) return
    const done = await apply(key, () => rpc<AccountsStatus>("accountSave", { forge, host, token, hosts: readHosts() }), tn("Token saved"))
    if (done) {
      setDraft((current) => ({ ...current, [key]: "" }))
      setEditing(null)
    }
  }

  const clearHost = (forge: AccountForge, host: string) =>
    void apply(`${hostKey(forge, host)}:clear`, () => rpc<AccountsStatus>("accountClear", { forge, host, hosts: readHosts() }), tn("Saved token removed"))

  /** Delete a host row: clear its saved token, forget it and remember it as hidden. */
  const removeHost = async (host: HostAccount) => {
    if (busy) return
    const key = hostKey(host.forge, host.host)
    setBusy(`${key}:delete`)
    try {
      if (host.saved) await rpc<AccountsStatus>("accountClear", { forge: host.forge, host: host.host, hosts: readHosts() })
      localStorage.setItem(HOSTS_KEY, JSON.stringify(readHosts().filter((entry) => !(entry.forge === host.forge && entry.host === host.host))))
      const hidden = readHidden()
      hidden.add(key)
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]))
      setConfirming(null)
      setEditing(null)
      setDraft((current) => ({ ...current, [key]: "" }))
      await load()
      toast({ tone: "success", title: tn("Host removed") })
      void queryClient.invalidateQueries()
      props.onChanged?.()
    } catch (error) {
      toast({ tone: "error", title: tn("Could not update the token"), description: errorText(error) })
    } finally {
      setBusy(null)
    }
  }

  const saveGlobal = async () => {
    const token = (draft["gitlab:"] ?? "").trim()
    if (!token || busy) return
    const done = await apply("gitlab:", () => rpc<AccountsStatus>("accountSave", { forge: "gitlab", token, hosts: readHosts() }), tn("Token saved"))
    if (done) setDraft((current) => ({ ...current, "gitlab:": "" }))
  }

  const clearGlobal = () =>
    void apply("gitlab::clear", () => rpc<AccountsStatus>("accountClear", { forge: "gitlab", hosts: readHosts() }), tn("Saved token removed"))

  const startAdd = (forge: AccountForge) => {
    setAdding(forge === adding ? null : forge)
    setNewHost("")
    setAddError(null)
  }

  const confirmAdd = (forge: AccountForge) => {
    const host = normalizeHostInput(newHost)
    if (!host) {
      setAddError(tn("Enter a hostname such as gitlab.example.com."))
      return
    }
    addStoredHost(forge, host)
    setAdding(null)
    setNewHost("")
    setAddError(null)
    void load()
  }

  const hostRow = (host: HostAccount) => {
    const key = hostKey(host.forge, host.host)
    const open = editing === key
    const connected = host.effective !== "none"
    return (
      <div key={key} className="glp-acct-item">
        <div className="glp-acct-row">
          <span className="glp-acct-icon"><Icon name={host.forge} size={18} /></span>
          <div className="glp-acct-main">
            <div className="glp-acct-name" title={host.host}>{host.host}</div>
            <div className="glp-acct-desc" title={hostStatusText(host)}>{hostStatusText(host)}</div>
          </div>
          <span className="glp-acct-colauth"><span className="glp-acct-badge" title={host.ref}>{hostAuthBadge(host)}</span></span>
          <span className="glp-acct-colstatus"><span className="glp-acct-dot" data-on={connected ? "" : undefined} />{connected ? tn("Connected") : tn("Not connected")}</span>
          <div className="glp-acct-colactions">
            <Button size="sm" onClick={() => setEditing(open ? null : key)}>{host.saved ? tn("Change token") : tn("Set token")}</Button>
            {host.saved ? (
              <Button size="sm" variant="danger" disabled={!!busy} busy={busy === `${key}:clear`} onClick={() => clearHost(host.forge, host.host)}>{tn("Disconnect")}</Button>
            ) : null}
            <Button size="sm" variant="danger" icon="trash" onClick={() => setConfirming(confirming === key ? null : key)}>{tn("Delete host")}</Button>
          </div>
        </div>
        {confirming === key ? (
          <div className="glp-acct-confirm">
            <span>{tn("Remove {host} from the list? Any saved token for it is deleted too.", { host: host.host })}</span>
            <Button size="sm" variant="danger" disabled={!!busy} busy={busy === `${key}:delete`} onClick={() => void removeHost(host)}>{tn("Delete host")}</Button>
            <Button size="sm" onClick={() => setConfirming(null)}>{tn("Cancel")}</Button>
          </div>
        ) : null}
        {open ? (
          <div className="glp-acct-editor">
            <div className="glp-row">
              <input
                className="glp-input"
                style={{ flex: 1 }}
                type="password"
                autoComplete="off"
                aria-label={`${host.host} token`}
                value={draft[key] ?? ""}
                placeholder={host.forge === "github" ? tn("GitHub token") : tn("GitLab token")}
                disabled={!status?.store || !!busy}
                onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void saveHost(host.forge, host.host)
                }}
              />
              <Button size="sm" disabled={!status?.store || !(draft[key] ?? "").trim() || !!busy} busy={busy === key} onClick={() => void saveHost(host.forge, host.host)}>{tn("Save token")}</Button>
              <Button size="sm" onClick={() => setEditing(null)}>{tn("Cancel")}</Button>
            </div>
            <div className="glp-row">
              <Button size="sm" icon="external" onClick={() => openExternal(createTokenUrl(host.forge, host.host, host.tokenPath))}>{tn("Create a token")}</Button>
              <span className="glp-faint" style={{ fontSize: 11 }}>{tn("Credential ref")}: <code>{host.ref}</code></span>
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  const gitlabGlobal = status?.global.gitlab
  const hosts = (status?.hosts ?? []).filter((host) => !readHidden().has(hostKey(host.forge, host.host)))

  return (
    <div className="glp-acct">
      <div className="glp-acct-head">
        <strong className="glp-acct-title">{tn("Accounts & tokens")}</strong>
        <span style={{ flex: 1 }} />
        <Button size="sm" icon="plus" onClick={() => startAdd("github")}>{tn("Add GitHub host")}</Button>
        <Button size="sm" icon="plus" onClick={() => startAdd("gitlab")}>{tn("Add GitLab host")}</Button>
      </div>
      <div className="glp-acct-sub">
        {tn("Tokens are saved per host: every repository on a host shares one token. A host's own token wins over glab/gh CLI logins, and those win over the global fallback. Tokens go to DSH's credential store (not the plugin config) and apply immediately.")}
      </div>
      {loadError ? <div className="glp-alert" data-tone="error">{loadError}</div> : null}
      {!status && !loadError ? <div className="glp-row"><Spinner /><span className="glp-dim">{tn("Loading…")}</span></div> : null}
      {adding ? (
        <div className="glp-acct-add">
          <div className="glp-row">
            <span className="glp-acct-sub" style={{ width: 116 }}>{adding === "gitlab" ? tn("Add GitLab host") : tn("Add GitHub host")}</span>
            <input
              className="glp-input"
              style={{ flex: 1 }}
              value={newHost}
              placeholder="gitlab.example.com"
              aria-label={tn("Hostname")}
              onChange={(event) => setNewHost(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") confirmAdd(adding)
              }}
            />
            <Button size="sm" onClick={() => confirmAdd(adding)}>{tn("Add")}</Button>
            <Button size="sm" onClick={() => { setAdding(null); setNewHost(""); setAddError(null) }}>{tn("Cancel")}</Button>
          </div>
          {addError ? <div className="glp-faint" style={{ fontSize: 11, color: "var(--glp-danger)" }}>{addError}</div> : null}
        </div>
      ) : null}
      {status ? (
        <>
          <div className="glp-acct-cols">
            <span style={{ width: 36, flex: "none" }} />
            <span style={{ flex: 1 }}>{tn("Host")}</span>
            <span className="glp-acct-colauth">{tn("Authorization")}</span>
            <span className="glp-acct-colstatus">{tn("Status")}</span>
            <span className="glp-acct-colactions" />
          </div>
          <div className="glp-acct-list">
            {hosts.map(hostRow)}
            {hosts.length === 0 ? <div className="glp-faint" style={{ fontSize: 12, padding: "8px 4px" }}>{tn("No hosts yet — add a host above.")}</div> : null}
          </div>
          {gitlabGlobal ? (
            <div className="glp-acct-global">
              <div className="glp-row">
                <Button size="sm" variant="ghost" onClick={() => setShowGlobal((value) => !value)}>
                  {showGlobal ? "▾ " : "▸ "}{tn("Advanced: global GITLAB_TOKEN fallback")}
                </Button>
                <span className="glp-faint" style={{ flex: 1, fontSize: 11 }}>
                  {gitlabGlobal.configured
                    ? gitlabGlobal.source === "file"
                      ? tn("Saved token {masked}", { masked: gitlabGlobal.masked ?? "" })
                      : tn("From environment {ref}", { ref: "GITLAB_TOKEN" })
                    : tn("Not configured")}
                </span>
              </div>
              {showGlobal ? (
                <div className="glp-col" style={{ gap: 4 }}>
                  <div className="glp-faint" style={{ fontSize: 11 }}>{tn("Global fallback applies to hosts without their own token.")}</div>
                  <div className="glp-row">
                    <input
                      className="glp-input"
                      style={{ flex: 1 }}
                      type="password"
                      autoComplete="off"
                      aria-label="GITLAB_TOKEN"
                      value={draft["gitlab:"] ?? ""}
                      placeholder={tn("GitLab token")}
                      disabled={!status.store || !!busy}
                      onChange={(event) => setDraft((current) => ({ ...current, "gitlab:": event.target.value }))}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void saveGlobal()
                      }}
                    />
                    <Button size="sm" disabled={!status.store || !(draft["gitlab:"] ?? "").trim() || !!busy} busy={busy === "gitlab:"} onClick={() => void saveGlobal()}>{tn("Save token")}</Button>
                    {gitlabGlobal.configured && gitlabGlobal.source === "file" ? (
                      <Button size="sm" variant="danger" disabled={!!busy} busy={busy === "gitlab::clear"} onClick={clearGlobal}>{tn("Remove saved token")}</Button>
                    ) : null}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      ) : null}
      {status && !status.store ? <div className="glp-faint" style={{ fontSize: 11 }}>{tn("This DSH build has no credential store to save tokens into.")}</div> : null}
      <div className="glp-faint" style={{ fontSize: 11 }}>{tn("GitLab token needs the api scope.")}</div>
      <div className="glp-faint" style={{ fontSize: 11 }}>{tn("GitHub token needs the repo and read:org scopes.")}</div>
    </div>
  )
}
