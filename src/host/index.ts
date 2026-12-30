import type { IncomingMessage, ServerResponse } from "node:http"
import { createAgent } from "./agent"
import { createGit } from "./git"
import { createGitLab } from "./gitlab"
import { createGitHub } from "./github"
import { createForge } from "./forge"
import { createStore } from "./store"
import { environmentDirectories } from "./environment"
import { GLOBAL_REF, hostRef, isAccountForge, normalizeHost, type AccountForge } from "./account-refs"
import type { ApiResponse, Overview } from "../shared/types"

type Ctx = any

export const name = "gitlab-multi-repo"
export const inject = ["webServer", "tools", "workingDirectory"]

export interface Config {
  /** GitLab host, such as gitlab.com or gitlab.example.com. Read from the remote when omitted. */
  host?: string
  /** Project path (group/project), when the checkout has no GitLab remote or points elsewhere. */
  project?: string
  /** GitLab base URL, such as https://gitlab.example.com. */
  apiBase?: string
  /** Personal access token with api scope. Prefer GITLAB_TOKEN or `glab auth login` over a config file. */
  token?: string
  /** Environment variable that holds the token. Defaults to GITLAB_TOKEN. */
  tokenEnv?: string
  /** Hosting platform. "auto" (the default) uses the remote host; set it to force one provider. */
  provider?: "auto" | "gitlab" | "github"
  /** Self-hosted GitHub Enterprise hostname. Public github.com is detected automatically. */
  githubHost?: string
  /** GitHub API base, e.g. https://api.github.com or https://github.example.com/api/v3. */
  githubApiBase?: string
  /** GitHub token. Prefer GITHUB_TOKEN/GH_TOKEN or `gh auth login` over a config file. */
  githubToken?: string
  /** Environment variable that holds the GitHub token. */
  githubTokenEnv?: string
  /** The remote's default branch, when it cannot be read from refs/remotes/<remote>/HEAD. */
  defaultBranch?: string
}

const ROUTE = "/gitlab-multi-repo"
const MAX_BODY = 32 * 1024 * 1024

export function apply(ctx: Ctx, config: Config = {}) {
  const log = (level: "debug" | "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => {
    const line = `[gitlab-multi-repo] ${message}`
    if (level === "error") console.error(line, data ?? "")
    else if (level === "warn") console.warn(line, data ?? "")
  }
  const store = createStore(log)
  const listeners = new Set<ServerResponse>()

  const broadcast = (event: Record<string, unknown>) => {
    const payload = `data: ${JSON.stringify(event)}\n\n`
    for (const response of listeners) {
      try {
        response.write(payload)
      } catch {
        listeners.delete(response)
      }
    }
  }

  const credentialService = (): any => ctx.get?.("credentials")
  /** Resolve a credential reference: the DSH credential store wins, the launch environment is the fallback. */
  const readCredential = async (name: string): Promise<string | undefined> => {
    const service = credentialService()
    if (service?.resolve) {
      try {
        const hit = await service.resolve(name)
        if (hit?.value) return hit.value
      } catch (error) {
        log("warn", "credentials.resolve failed", { ref: name, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return process.env[name] || undefined
  }

  // Hosts the account manager should list: remotes the panel has resolved, plus whatever the
  // client remembers (DSH's credential store cannot enumerate references by itself).
  const seenHosts = new Map<string, { forge: AccountForge; host: string }>()
  const noteHost = (forge: AccountForge, host: string) => {
    const clean = normalizeHost(host)
    if (clean) seenHosts.set(`${forge}:${clean}`, { forge, host: clean })
  }
  if (config.host) noteHost("gitlab", config.host)
  if (config.githubHost) noteHost("github", config.githubHost)

  const git = createGit({
    log,
    emitChanged: (event) => broadcast({ type: "changed", ...event }),
    host: config.host || process.env.GITLAB_HOST,
    project: config.project || process.env.GITLAB_PROJECT,
    apiBase: config.apiBase || process.env.GITLAB_API_BASE || process.env.GITLAB_URL,
    provider: config.provider,
    githubHost: config.githubHost || process.env.GITHUB_HOST,
    githubApiBase: config.githubApiBase || process.env.GITHUB_API_URL,
    defaultBranch: config.defaultBranch,
  })

  const reasonCache = new Map<string, import("../shared/types").CloseReason>()
  void store.read().then((state) => {
    for (const [key, value] of Object.entries(state.reasons)) reasonCache.set(key, value)
  })
  const gitlab = createGitLab({
    log,
    readCredential,
    config: {
      token: config.token,
      tokenEnv: config.tokenEnv,
      host: config.host || process.env.GITLAB_HOST,
      project: config.project || process.env.GITLAB_PROJECT,
      apiBase: config.apiBase || process.env.GITLAB_API_BASE || process.env.GITLAB_URL,
    },
    reasonOf: (repo, number) => reasonCache.get(`${repo}#${number}`),
    setReason: (repo, number, reason) => {
      const key = `${repo}#${number}`
      if (reason) reasonCache.set(key, reason)
      else reasonCache.delete(key)
      void store.setReason(repo, number, reason)
    },
    itemChanged: (repo, number) => broadcast({ type: "item", repo, number }),
    runChanged: (repo, id) => broadcast({ type: "run", repo, id }),
    inboxChanged: () => broadcast({ type: "inbox" }),
  })

  const github = createGitHub({
    log,
    readCredential,
    config: {
      token: config.githubToken,
      tokenEnv: config.githubTokenEnv,
    },
    reasonOf: (repo, number) => reasonCache.get(`${repo}#${number}`),
    setReason: (repo, number, reason) => {
      const key = `${repo}#${number}`
      if (reason) reasonCache.set(key, reason)
      else reasonCache.delete(key)
      void store.setReason(repo, number, reason)
    },
    itemChanged: (repo, number) => broadcast({ type: "item", repo, number }),
    runChanged: (repo, id) => broadcast({ type: "run", repo, id }),
    inboxChanged: () => broadcast({ type: "inbox" }),
  })

  const forge = createForge(gitlab, github)
  const agent = createAgent({ ctx, store, git, gitlab: forge, log, emit: broadcast })

  const overview = async (params: { cwd: string }): Promise<Overview | null> => {
    const result = await git.overview(params)
    if (!result) return null
    if (!result.remote) {
      result.gitlab = "No GitHub or GitLab remote found for this repository. Add one, or set GITLAB_PROJECT."
      return result
    }
    forge.rememberRemote(result.remote)
    if (result.remote.provider === "github" || result.remote.provider === "gitlab") noteHost(result.remote.provider, result.remote.host)
    try {
      await forge.viewer(result.remote)
      result.gitlab = null
    } catch (error) {
      result.gitlab = error instanceof Error ? error.message : String(error)
    }
    return result
  }

  const withRemote = async (cwd: string) => {
    const remote = await git.remote(cwd)
    if (remote) {
      forge.rememberRemote(remote)
      if (remote.provider === "github" || remote.provider === "gitlab") noteHost(remote.provider, remote.host)
    }
    return remote
  }

  // ---- Accounts: per-host tokens in the DSH credential store --------------------------------
  // A token belongs to a host (a GitLab or GitHub instance), not to a repository: every
  // checkout whose remote points at the same host shares its token. The store holds one
  // reference per host (GITLAB_TOKEN_GITLAB_HZLINKS_NET, GITHUB_TOKEN_GHE_EXAMPLE_COM, ...)
  // plus the global fallback GITLAB_TOKEN / GITHUB_TOKEN.

  type CredentialStatus = { configured: boolean; source: string | null; masked: string | null; writable: boolean }

  const describeCredential = async (ref: string): Promise<CredentialStatus> => {
    const service = credentialService()
    if (!service?.describe) return { configured: false, source: null, masked: null, writable: false }
    try {
      const described = await service.describe(ref)
      return {
        configured: !!described?.configured,
        source: described?.source ?? null,
        masked: described?.masked ?? null,
        writable: !!described?.writable,
      }
    } catch (error) {
      log("warn", "credentials.describe failed", { ref, error: error instanceof Error ? error.message : String(error) })
      return { configured: false, source: null, masked: null, writable: false }
    }
  }

  const mergeHosts = (hosts: unknown) => {
    if (!Array.isArray(hosts)) return
    for (const entry of hosts) {
      if (!entry || typeof entry !== "object") continue
      const { forge, host } = entry as { forge?: unknown; host?: unknown }
      if (isAccountForge(forge)) noteHost(forge, String(host ?? ""))
    }
  }

  // GitLab moved the personal-access-token page from `/-/profile/...` to
  // `/-/user_settings/...`. gitlab.com serves only the new route, many
  // self-managed instances still serve the old one, and versions that have
  // both keep the old page working (it redirects to the new one once retired),
  // so the legacy path wins whenever it answers. Probe it once per host: it
  // redirects to sign-in when it exists and 404s when only the new route does.
  const tokenPagePaths = new Map<string, Promise<string>>()
  const gitlabTokenPath = (host: string): Promise<string> => {
    const current = "/-/user_settings/personal_access_tokens"
    const legacy = "/-/profile/personal_access_tokens"
    if (host === "gitlab.com") return Promise.resolve(current)
    let path = tokenPagePaths.get(host)
    if (!path) {
      path = fetch(`https://${host}${legacy}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) })
        .then((response) => (response.status === 404 ? current : legacy))
        .catch(() => legacy)
      tokenPagePaths.set(host, path)
    }
    return path
  }

  const accountStatus = async (params: { hosts?: unknown } = {}) => {
    mergeHosts(params.hosts)
    // The public hosts are always offered; the rest comes from seen remotes and CLI logins.
    noteHost("github", "github.com")
    noteHost("gitlab", "gitlab.com")

    let gitlabSources: any = null
    let githubSources: any = null
    try {
      gitlabSources = (await (gitlab as any).authSources?.()) ?? null
    } catch (error) {
      log("warn", "authSources failed", { forge: "gitlab", error: error instanceof Error ? error.message : String(error) })
    }
    for (const host of gitlabSources?.cliHosts ?? []) noteHost("gitlab", host)

    // gh logins are per host: ask about the GitHub hosts already known.
    const githubHostNames = [...seenHosts.values()].filter((entry) => entry.forge === "github").map((entry) => entry.host)
    try {
      githubSources = (await (github as any).authSources?.(githubHostNames)) ?? null
    } catch (error) {
      log("warn", "authSources failed", { forge: "github", error: error instanceof Error ? error.message : String(error) })
    }
    for (const host of githubSources?.cliHosts ?? []) noteHost("github", host)

    const global = {
      github: { ref: GLOBAL_REF.github, ...(await describeCredential(GLOBAL_REF.github)) },
      gitlab: { ref: GLOBAL_REF.gitlab, ...(await describeCredential(GLOBAL_REF.gitlab)) },
    }

    const hosts: unknown[] = []
    for (const { forge: name, host } of seenHosts.values()) {
      const ref = hostRef(name, host)
      const own = await describeCredential(ref)
      const cliHosts: string[] = (name === "gitlab" ? gitlabSources?.cliHosts : githubSources?.cliHosts) ?? []
      const cli = cliHosts.includes(host)
      const sources = name === "gitlab" ? gitlabSources : githubSources
      const config = !!(sources?.config || sources?.tokenEnvSet)
      const env: string[] = sources?.env ?? []

      let effective: "config" | "host" | "cli" | "global" | "env" | "none" = "none"
      if (config) effective = "config"
      else if (own.configured) effective = "host"
      else if (name === "gitlab") {
        if (cli) effective = "cli"
        else if (global[name].configured) effective = "global"
        else if (env.length) effective = "env"
      } else {
        if (global[name].configured) effective = "global"
        else if (env.length) effective = "env"
        else if (cli) effective = "cli"
      }

      hosts.push({
        forge: name,
        host,
        ref,
        configured: own.configured,
        source: own.source,
        masked: own.masked,
        saved: own.configured && own.source === "file",
        cli,
        effective,
        env,
        tokenPath: name === "gitlab" ? await gitlabTokenPath(host) : undefined,
      })
    }

    const primary = (host: string) => host === "github.com" || host === "gitlab.com" ? 0 : 1
    hosts.sort((a: any, b: any) => a.forge === b.forge ? primary(a.host) - primary(b.host) || a.host.localeCompare(b.host) : a.forge === "github" ? -1 : 1)

    return { store: !!credentialService()?.describe, hosts, global }
  }

  const resetAuth = (forge: string) => {
    if (forge === "gitlab") (gitlab as any).resetAuth?.()
    else if (forge === "github") (github as any).resetAuth?.()
  }

  const accountTarget = (params: { forge?: unknown; host?: unknown }): { forge: AccountForge; host: string | null; ref: string } => {
    if (!isAccountForge(params.forge)) throw new Error("Unknown account.")
    const raw = params.host
    if (raw === undefined || raw === null || raw === "") return { forge: params.forge, host: null, ref: GLOBAL_REF[params.forge] }
    const host = normalizeHost(raw)
    if (!host) throw new Error("Enter a hostname such as gitlab.example.com.")
    return { forge: params.forge, host, ref: hostRef(params.forge, host) }
  }

  const accountSave = async (params: { forge?: unknown; host?: unknown; token?: unknown; hosts?: unknown }) => {
    const service = credentialService()
    if (!service?.set || !service?.describe) throw new Error("This DSH installation has no credential store, so a token cannot be saved here. Set GITHUB_TOKEN / GITLAB_TOKEN in the environment instead.")
    const target = accountTarget(params)
    const value = String(params.token ?? "").trim()
    if (!value) throw new Error("Paste a token first.")
    if (!/^[\x21-\x7E]+$/.test(value)) throw new Error("A token can only contain printable ASCII characters with no spaces.")
    await service.set(target.ref, value)
    if (target.host) noteHost(target.forge, target.host)
    resetAuth(target.forge)
    return accountStatus({ hosts: params.hosts })
  }

  const accountClear = async (params: { forge?: unknown; host?: unknown; hosts?: unknown }) => {
    const service = credentialService()
    if (!service?.unset) throw new Error("This DSH installation has no credential store.")
    const target = accountTarget(params)
    await service.unset(target.ref)
    resetAuth(target.forge)
    return accountStatus({ hosts: params.hosts })
  }

  const api: Record<string, (params: any) => Promise<unknown>> = {
    ...(agent.methods as unknown as Record<string, (params: any) => Promise<unknown>>),
    overview,
    accountStatus,
    accountSave,
    accountClear,
    repositories: async ({ cwd, sessionId }) => git.repositories(cwd, environmentDirectories(ctx, sessionId) ?? undefined),
    mrs: async ({ cwd, fresh }) => {
      if (!await git.factsOf(cwd)) return { error: "This repository is not available. Reopen its parent repository and select another checkout.", items: [] }
      const remote = await withRemote(cwd)
      const branch = await git.currentBranch(cwd).catch(() => null)
      return forge.mrs({ cwd, fresh, branch }, remote)
    },
    branchMrs: async ({ cwd, names, fresh }) => {
      if (!await git.factsOf(cwd)) return { error: "This repository is not available. Reopen its parent repository and select another checkout.", items: [] }
      const remote = await withRemote(cwd)
      return forge.branchMrs({ names }, remote)
    },
    createIssue: async ({ cwd, title, body }) => {
      const remote = await withRemote(cwd)
      if (!remote) throw new Error("No GitHub or GitLab remote found for this repository.")
      return forge.createIssue({ remote, title, body })
    },
    createMr: async ({ cwd, title, body, base, draft }) => {
      const remote = await withRemote(cwd)
      if (!remote) throw new Error("No GitHub or GitLab remote found for this repository.")
      // Pushing writes to this checkout, so it takes the same per-repository queue as every other git mutation;
      // `mutate` also broadcasts the change the old manual emit did.
      return git.mutate(cwd, async () => {
        const source = await git.ensurePushed(cwd)
        return forge.createMergeRequest({ repo: remote.path, source, title, body, base, draft, removeSource: false })
      }, true)
    },
    checkoutMr: async ({ cwd, repo, number }) => {
      const item = await forge.item({ repo, number, kind: "mr" })
      if (!item.pr) throw new Error(`${repo}#${number} is not a pull/merge request.`)
      const output = await git.checkoutMrs({ cwd, mr: { number, head: item.pr.head }, provider: forge.remoteOf(repo)?.provider })
      broadcast({ type: "changed", cwd, remote: true })
      return output
    },
    mergeMr: async ({ repo, number, squash, deleteBranch }) => {
      const result = await forge.mergeMr({ repo, number, squash, deleteBranch })
      broadcast({ type: "item", repo, number, state: "MERGED" })
      return result
    },
    inbox: async ({ fresh }) => {
      try {
        return await forge.inbox({ fresh })
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), notifications: [], reviews: [], assigned: [], authored: [] }
      }
    },
    reasonOf: async ({ repo, number }) => store.reasonOf(repo, number),
  }

  // Only the panel's own snapshot of methods is reachable: internal helpers (raw requests, queue primitives) stay inside.
  const gitMethods = [
    "log", "show", "branches", "mergedBranches", "outgoing", "diff", "mrDefaults", "stage", "unstage", "discard",
    "commit", "checkout", "createBranch", "createTag", "deleteBranch", "deleteBranches", "undoCommit", "deleteRemoteBranch", "merge",
    "rebase", "cherryPick", "revert", "abort", "continue", "fetch", "pull", "pullFrom", "push", "pushBranch",
    "stash", "stashList", "stashShow", "stashApply", "stashPop", "stashDrop",
    "worktreeAdd", "worktreeRemove",
  ] as const
  for (const method of gitMethods) api[method] = (params) => (git as any)[method](params)
  const gitlabMethods = [
    "search", "item", "comment", "setState", "edit", "setDraft", "repoMeta", "remoteCommit", "files",
    "reviews", "submitReview", "replyThread", "resolveThread", "lineComment", "createReview", "runs", "run", "jobLog",
    "rerun", "cancelRun", "retryJob", "cancelJob", "markRead",
  ] as const
  for (const method of gitlabMethods) api[method] = (params) => (forge as any)[method](params)

  const allowed = new Set(Object.keys(api))

  const reject = (req: IncomingMessage, res: ServerResponse) => {
    const connection = ctx.get?.("connection")
    if (!connection?.requestRejection) return false
    const status = connection.requestRejection(req)
    if (status === undefined) return false
    res.statusCode = status
    res.end()
    return true
  }

  const sendJson = (res: ServerResponse, status: number, value: unknown) => {
    res.statusCode = status
    res.setHeader("content-type", "application/json; charset=utf-8")
    res.setHeader("cache-control", "no-store")
    res.end(JSON.stringify(value))
  }

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve, rejectBody) => {
      let size = 0
      const chunks: Buffer[] = []
      req.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_BODY) {
          rejectBody(new Error("Request body is too large."))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      req.on("error", rejectBody)
    })

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    if (reject(req, res)) return
    const url = new URL(req.url ?? "/", "http://localhost")
    const path = url.pathname.replace(/\/+$/, "")

    if (path === `${ROUTE}/events` || path === `${ROUTE}/events/`) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only." })
      res.statusCode = 200
      res.setHeader("content-type", "text/event-stream; charset=utf-8")
      res.setHeader("cache-control", "no-cache, no-transform")
      res.setHeader("connection", "keep-alive")
      res.setHeader("x-accel-buffering", "no")
      res.write(`data: ${JSON.stringify({ type: "hello", version: 1 })}\n\n`)
      listeners.add(res)
      const keep = setInterval(() => {
        try {
          res.write(": keepalive\n\n")
        } catch {
          clearInterval(keep)
          listeners.delete(res)
        }
      }, 20_000)
      const close = () => {
        clearInterval(keep)
        listeners.delete(res)
      }
      req.on("close", close)
      req.on("error", close)
      return
    }

    if (path === `${ROUTE}/status`) {
      return sendJson(res, 200, { ok: true, plugin: name, version: 1, methods: [...allowed].length })
    }

    if (path !== `${ROUTE}/api`) return sendJson(res, 404, { error: "Not found." })
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only." })
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) return sendJson(res, 415, { error: "Content-Type must be application/json." })

    let body: { method?: unknown; params?: unknown }
    try {
      body = JSON.parse(await readBody(req)) as typeof body
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "Invalid JSON." })
    }
    const method = typeof body.method === "string" ? body.method : ""
    if (!allowed.has(method)) return sendJson(res, 404, { error: `Unknown method "${method}".` })
    const params = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? (body.params as Record<string, unknown>) : {}
    try {
      const value = await api[method]?.(params)
      return sendJson(res, 200, { ok: true, value } satisfies ApiResponse)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log("warn", `${method} failed`, { error: message })
      return sendJson(res, 200, { ok: false, error: message } satisfies ApiResponse)
    }
  }

  ctx.effect(() => ctx.webServer.register({ kind: "prefix", path: ROUTE, handler }), "gitlab-multi-repo: API route")
  ctx.effect(() => {
    const stop = agent.start()
    return () => {
      stop()
      for (const response of listeners) {
        try {
          response.end()
        } catch {
          // The connection is already gone.
        }
      }
      listeners.clear()
    }
  }, "gitlab-multi-repo: agent tools")

  log("info", "loaded", { route: ROUTE, state: store.file })
}

export default { name, inject, apply }
