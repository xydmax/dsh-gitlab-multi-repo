import { homedir } from "node:os"
import { inflateRawSync } from "node:zlib"
import { parseSearchQuery } from "../shared/core.ts"
import type {
  ChangedFile,
  Check,
  CheckState,
  CloseReason,
  Inbox,
  InboxEntry,
  Item,
  ItemKind,
  Job,
  Label,
  MergeRequest,
  MergeRequests,
  RemoteCommit,
  Remote,
  RepoMeta,
  Reviews,
  Run,
  RunDetails,
  SearchItem,
  SearchPage,
  Thread,
} from "../shared/types"
import { run, type Log } from "./exec.ts"
import { hostRef } from "./account-refs.ts"

type Json = Record<string, any>
type Viewer = { id: number; username: string; name: string }

const META_TTL = 5 * 60_000
const INBOX_TTL = 60_000
const LOG_LIMIT = 400_000

export interface GitHubDeps {
  log: Log
  config: { token?: string; tokenEnv?: string }
  /** Resolve a credential reference: the DSH credential store first, then the launch environment. */
  readCredential?: (name: string) => Promise<string | undefined>
  reasonOf: (repo: string, number: number) => CloseReason | undefined
  setReason: (repo: string, number: number, reason: CloseReason | undefined) => void
  itemChanged: (repo: string, number: number) => void
  runChanged: (repo: string, id: number) => void
  inboxChanged: () => void
}

const enc = (value: string) => encodeURIComponent(value)
const repoPath = (remote: Remote) => remote.path.split("/").map(enc).join("/")
const apiBaseOf = (remote: Remote) => (remote.apiBase || "https://api.github.com").replace(/\/$/, "")
const loginOf = (user: Json | null | undefined) => String(user?.login ?? "ghost")
const labelsOf = (raw: Json | null | undefined): Label[] =>
  (Array.isArray(raw) ? raw : []).map((label: Json) => ({
    name: String(label.name ?? ""),
    color: String(label.color ?? "888888").replace(/^#/, ""),
    ...(label.description ? { description: String(label.description) } : {}),
  }))

const isRateLimited = (response: Response, detail: string) =>
  response.status === 429 ||
  (response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || /rate limit|abuse/i.test(detail)))

function retryAfterOf(headers: Headers): number | undefined {
  const after = headers.get("retry-after")
  if (after) {
    const seconds = Number(after)
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds)
    const at = Date.parse(after)
    if (Number.isFinite(at)) return Math.max(1, Math.ceil((at - Date.now()) / 1000))
  }
  const reset = Number(headers.get("x-ratelimit-reset"))
  if (Number.isFinite(reset) && reset > 0) return Math.max(1, Math.ceil(reset - Date.now() / 1000))
  return undefined
}

function githubError(path: string, status: number, statusText: string, text: string, headers: Headers) {
  let detail = text
  try {
    const parsed = JSON.parse(text) as { message?: unknown; errors?: unknown }
    detail = typeof parsed.message === "string" ? parsed.message : text
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const more = parsed.errors.map((entry: any) => typeof entry === "string" ? entry : entry?.message ?? "").filter(Boolean).join("; ")
      if (more) detail = `${detail} (${more})`
    }
  } catch {
    // Plain-text response.
  }
  if (status === 401) return "GitHub rejected the token. Add a token in Settings → Git Multi-Repo Workbench, or set GITHUB_TOKEN (or GH_TOKEN) or run `gh auth login`."
  const limited = isRateLimited({ status, headers } as Response, detail)
  const retry = limited ? retryAfterOf(headers) : undefined
  if (limited) return `GitHub API rate limit exceeded. Add a token in Settings → Git Multi-Repo Workbench, or set GITHUB_TOKEN (or GH_TOKEN) or run \`gh auth login\`${retry === undefined ? "" : ` retry-after: ${retry}`}`
  return `GitHub: ${detail.slice(0, 500) || statusText} (HTTP ${status})${retry === undefined ? "" : ` retry-after: ${retry}`}`
}

const valueOrNull = <T>(value: T | undefined): T | null => value === undefined ? null : value

function normalizeConclusion(value: unknown): string {
  switch (String(value ?? "").toLowerCase()) {
    case "success": return "success"
    case "neutral": return "success"
    case "skipped": return "skipped"
    case "failure":
    case "failed":
    case "timed_out":
    case "startup_failure":
    case "action_required":
      return "failed"
    case "cancelled":
    case "canceled":
    case "stale":
      return "canceled"
    default:
      return String(value ?? "").toLowerCase()
  }
}

function pendingStatus(value: unknown): string {
  switch (String(value ?? "").toLowerCase()) {
    case "in_progress":
    case "running": return "running"
    case "queued":
    case "waiting":
    case "requested":
    case "pending":
      return "pending"
    case "completed": return "success"
    default: return String(value ?? "").toLowerCase()
  }
}

function checkStateOf(raw: Json): Check["state"] {
  if (String(raw.status ?? "").toLowerCase() !== "completed") return "pending"
  switch (String(raw.conclusion ?? "").toLowerCase()) {
    case "success":
    case "neutral": return "success"
    case "skipped": return "skipped"
    case "failure":
    case "timed_out":
    case "cancelled":
    case "canceled":
    case "startup_failure":
    case "action_required":
      return "failure"
    default: return "pending"
  }
}

function aggregateChecks(checks: readonly Check[]): CheckState {
  if (checks.length === 0) return "none"
  if (checks.some((check) => check.state === "failure")) return "failure"
  if (checks.some((check) => check.state === "pending")) return "pending"
  if (checks.some((check) => check.state === "success")) return "success"
  return "none"
}

function mergeableOf(raw: Json): string {
  if (raw.draft) return "draft_status"
  switch (String(raw.mergeable_state ?? "")) {
    case "clean": return "mergeable"
    case "dirty": return "cannot_be_merged"
    case "blocked": return "blocked_status"
    case "behind": return "out_of_date"
    case "unstable": return "ci_must_pass"
    case "draft": return "draft_status"
    case "unknown": return "checking"
    case "has_hooks": return "mergeable"
    default:
      if (raw.mergeable === false) return "cannot_be_merged"
      return raw.mergeable === true ? "mergeable" : "checking"
  }
}

function summarizeReviews(raw: Json[]): { approvedBy: string[]; review: string | null } {
  const latest = new Map<string, string>()
  for (const review of raw) {
    const state = String(review.state ?? "").toUpperCase()
    if (!state || state === "PENDING" || state === "COMMENTED") continue
    if (state === "DISMISSED") {
      const user = loginOf(review.user)
      if (latest.get(user) === "APPROVED") latest.delete(user)
      continue
    }
    latest.set(loginOf(review.user), state)
  }
  const approvedBy = [...latest.entries()].filter(([, state]) => state === "APPROVED").map(([user]) => user)
  const review = [...latest.values()].includes("CHANGES_REQUESTED") ? "REVIEW_REQUIRED" : approvedBy.length > 0 ? "APPROVED" : null
  return { approvedBy, review }
}

export function createGitHub(deps: GitHubDeps) {
  const tokenCache = new Map<string, { at: number; value: Promise<string | null> }>()
  const viewerCache = new Map<string, Promise<Viewer>>()
  const metaCache = new Map<string, { at: number; value: Promise<RepoMeta> }>()
  const inboxCache: { at: number; value: Promise<Inbox> } = { at: 0, value: Promise.resolve(emptyInbox()) }
  const writes = new Map<string, Promise<unknown>>()
  const remoteCache = new Map<string, Remote>()
  const currentRemoteCache: { value?: Remote } = {}

  const readCredential = deps.readCredential ?? (async (name: string) => process.env[name])

  const resolveToken = (host?: string): Promise<string | null> => {
    const key = host ?? ""
    const cached = tokenCache.get(key)
    if (cached && Date.now() - cached.at < 30 * 60_000) return cached.value
    const value = (async () => {
      if (deps.config.token) return deps.config.token
      if (deps.config.tokenEnv) {
        const named = await readCredential(deps.config.tokenEnv)
        if (named) return named
      }
      const target = host || "github.com"
      // Host-specific account first (github.com's own reference is the conventional GITHUB_TOKEN).
      const own = await readCredential(hostRef("github", target))
      if (own) return own
      const global = await readCredential("GITHUB_TOKEN")
      if (global) return global
      if (process.env.GH_TOKEN) return process.env.GH_TOKEN
      // gh stores its credential in the OS keychain; asking the CLI avoids reading or copying that file ourselves.
      const out = await run("gh", ["auth", "token", "--hostname", target], homedir(), { quiet: true, timeout: 8_000 }).catch(() => "")
      return out.trim() || null
    })()
    tokenCache.set(key, { at: Date.now(), value })
    return value
  }

  const headersFor = (token: string | null) => ({
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "dsh-gitlab-multi-repo",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  })

  const requestPage = async (remote: Remote, path: string, init: { method?: string; body?: unknown; query?: Record<string, string | undefined>; signal?: AbortSignal } = {}) => {
    const query = Object.entries(init.query ?? {})
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${enc(key)}=${enc(String(value))}`)
      .join("&")
    const url = `${apiBaseOf(remote)}${path}${query ? `${path.includes("?") ? "&" : "?"}${query}` : ""}`
    const token = await resolveToken(remote.host)
    const response = await fetch(url, {
      method: init.method ?? "GET",
      headers: {
        ...headersFor(token),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: init.signal,
    })
    if (response.status === 401) tokenCache.delete(remote.host)
    const text = await response.text()
    if (!response.ok) throw new Error(githubError(path, response.status, response.statusText, text, response.headers))
    let data: any = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`GitHub returned invalid JSON for ${path}.`)
      }
    }
    return { data, headers: response.headers }
  }

  const request = async <T = any>(remote: Remote, path: string, init: { method?: string; body?: unknown; query?: Record<string, string | undefined>; signal?: AbortSignal } = {}): Promise<T> =>
    (await requestPage(remote, path, init)).data as T

  const nextPageNumber = (headers: Headers): number | null => {
    const link = headers.get("link") ?? ""
    const match = /<([^>]+)>;\s*rel="next"/i.exec(link)
    if (!match?.[1]) return null
    try {
      const page = new URL(match[1]).searchParams.get("page")
      return page ? Number(page) : null
    } catch {
      return null
    }
  }

  const allPages = async <T = Json>(remote: Remote, path: string, query: Record<string, string | undefined> = {}, signal?: AbortSignal): Promise<T[]> => {
    const output: T[] = []
    for (let page = 1; page <= 10; page++) {
      const result = await requestPage(remote, path, { query: { ...query, per_page: "100", page: String(page) }, signal })
      const data = Array.isArray(result.data) ? result.data as T[] : []
      output.push(...data)
      if (!nextPageNumber(result.headers)) break
    }
    return output
  }

  const isNotFound = (error: unknown) => /\(HTTP 404\)/.test(error instanceof Error ? error.message : String(error))

  const viewer = (remote: Remote): Promise<Viewer> => {
    const key = `${apiBaseOf(remote)}/${remote.path}`
    const known = viewerCache.get(key)
    if (known) return known
    const value = (async () => {
      const token = await resolveToken(remote.host)
      if (!token) {
        // Public repositories work anonymously. Checking the repository here keeps a wrong remote an error instead of
        // showing an empty hosted panel as if it were connected.
        await request(remote, `/repos/${repoPath(remote)}`)
        return { id: 0, username: "", name: "Anonymous" }
      }
      const raw = await request<Json>(remote, "/user")
      return { id: Number(raw.id ?? 0), username: String(raw.login ?? ""), name: String(raw.name ?? raw.login ?? "") }
    })()
    viewerCache.set(key, value)
    value.catch(() => viewerCache.delete(key))
    return value
  }

  const graphql = async (remote: Remote, query: string, variables: Record<string, unknown>): Promise<Json> => {
    const token = await resolveToken(remote.host)
    if (!token) throw new Error("GitHub review threads need a token: add one in Settings → Git Multi-Repo Workbench, or set GITHUB_TOKEN (or GH_TOKEN) or run `gh auth login`.")
    const base = apiBaseOf(remote)
    const endpoint = base === "https://api.github.com"
      ? `${base}/graphql`
      : base.endsWith("/api/v3")
        ? `${base.slice(0, -"/api/v3".length)}/api/graphql`
        : `${base}/graphql`
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...headersFor(token), "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(githubError("/graphql", response.status, response.statusText, text, response.headers))
    const parsed = JSON.parse(text) as Json
    if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      throw new Error(`GitHub GraphQL: ${parsed.errors.map((entry: Json) => entry.message ?? "").filter(Boolean).join("; ")}`)
    }
    return parsed.data as Json
  }

  interface ThreadMeta { id: string; resolved: boolean; outdated: boolean }

  const reviewThreadMeta = async (remote: Remote, number: number): Promise<Map<number, ThreadMeta>> => {
    const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated comments(first:1){nodes{databaseId}}}}}}}"
    const data = await graphql(remote, query, { owner: remote.owner, name: remote.repo, number })
    const nodes: Json[] = data?.repository?.pullRequest?.reviewThreads?.nodes ?? []
    const map = new Map<number, ThreadMeta>()
    for (const node of nodes) {
      const id = Number(node.comments?.nodes?.[0]?.databaseId)
      if (id) map.set(id, { id: String(node.id), resolved: !!node.isResolved, outdated: !!node.isOutdated })
    }
    return map
  }

  const checksFor = async (remote: Remote, sha: string): Promise<Check[]> => {
    if (!sha) return []
    const list: Check[] = []
    try {
      const data = await request<Json>(remote, `/repos/${repoPath(remote)}/commits/${enc(sha)}/check-runs`, { query: { per_page: "100", filter: "latest" } })
      for (const raw of (data?.check_runs ?? []) as Json[]) {
        list.push({ id: Number(raw.id), name: String(raw.name ?? ""), state: checkStateOf(raw), url: raw.details_url ?? raw.html_url ?? null })
      }
    } catch {
      // Some repositories/commits expose only commit statuses; those are handled below.
    }
    try {
      const status = await request<Json>(remote, `/repos/${repoPath(remote)}/commits/${enc(sha)}/status`, { query: { per_page: "100" } })
      for (const raw of (status?.statuses ?? []) as Json[]) {
        if (list.some((check) => check.name === raw.context)) continue
        const state = String(raw.state ?? "").toLowerCase()
        list.push({
          name: String(raw.context ?? "status"),
          state: state === "success" ? "success" : state === "failure" || state === "error" ? "failure" : "pending",
          url: raw.target_url ?? raw.url ?? null,
        })
      }
    } catch {
      // No statuses is a normal state for a commit.
    }
    return list
  }

  const toMr = (remote: Remote, raw: Json): MergeRequest => {
    const state = raw.merged_at ? "MERGED" : String(raw.state ?? "") === "closed" ? "CLOSED" : "OPEN"
    return {
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ""),
      state,
      draft: !!raw.draft,
      url: String(raw.html_url ?? `${remote.web}/pull/${raw.number}`),
      head: String(raw.head?.ref ?? ""),
      cross: !!raw.head?.repo?.full_name && raw.head.repo.full_name !== raw.base?.repo?.full_name,
      base: String(raw.base?.ref ?? ""),
      author: loginOf(raw.user),
      review: null,
      checks: "none",
      updated: String(raw.updated_at ?? raw.created_at ?? new Date().toISOString()),
      sha: raw.head?.sha,
      sourceProject: raw.head?.repo?.full_name,
      targetProject: raw.base?.repo?.full_name ?? remote.path,
    }
  }

  const toSearchItem = (remote: Remote, raw: Json, kind: ItemKind): SearchItem => {
    const state = raw.pull_request?.merged_at ? "MERGED" : String(raw.state ?? "") === "closed" ? "CLOSED" : "OPEN"
    return {
      kind,
      repo: remote.path,
      number: Number(raw.number ?? 0),
      title: String(raw.title ?? ""),
      state,
      draft: !!raw.draft,
      url: String(raw.html_url ?? `${remote.web}/${kind === "mr" ? "pull" : "issues"}/${raw.number}`),
      author: loginOf(raw.user),
      labels: labelsOf(raw.labels),
      comments: Number(raw.comments ?? 0),
      created: String(raw.created_at ?? ""),
      updated: String(raw.updated_at ?? raw.created_at ?? ""),
      head: kind === "mr" ? String(raw.pull_request?.head?.ref ?? "") || null : null,
      base: kind === "mr" ? String(raw.pull_request?.base?.ref ?? "") || null : null,
      review: null,
      checks: "none",
      assignees: (raw.assignees ?? []).map(loginOf).filter((name: string) => name !== "ghost"),
    }
  }

  const currentRemote = (): Remote => {
    const remote = currentRemoteCache.value
    if (!remote) throw new Error("No GitHub project is selected.")
    return remote
  }

  const rememberRemote = (remote: Remote) => {
    if (remote.provider !== "github") return
    currentRemoteCache.value = remote
    remoteCache.set(remote.path, remote)
  }

  const remoteFor = (repo: string): Remote => {
    const known = remoteCache.get(repo)
    if (known) return known
    const current = currentRemoteCache.value
    if (current && current.path === repo) return current
    if (current && /^[\w.-]+\/[\w.-]+$/.test(repo)) {
      const [owner, name] = repo.split("/")
      return { ...current, path: repo, owner: owner ?? "", repo: name ?? "", web: `${current.scheme}://${current.host}/${repo}` }
    }
    throw new Error(`No GitHub remote is known for ${repo}. Open the panel in that repository first.`)
  }

  const meta = (remote: Remote): Promise<RepoMeta> => {
    const key = `${apiBaseOf(remote)}/${remote.path}`
    const cached = metaCache.get(key)
    if (cached && Date.now() - cached.at < META_TTL) return cached.value
    const rp = repoPath(remote)
    const value = Promise.all([
      allPages<Json>(remote, `/repos/${rp}/labels`).catch(() => []),
      allPages<Json>(remote, `/repos/${rp}/assignees`).catch(() => []),
      allPages<Json>(remote, `/repos/${rp}/milestones`, { state: "open" }).catch(() => []),
    ]).then(([labels, people, milestones]) => ({
      labels: labelsOf(labels),
      people: people.map(loginOf).filter((name) => name !== "ghost"),
      milestones: milestones.map((entry) => String(entry.title ?? "")).filter(Boolean),
    }))
    metaCache.set(key, { at: Date.now(), value })
    return value
  }

  const changes = async (remote: Remote, number: number, _head?: string): Promise<ChangedFile[]> => {
    const data = await allPages<Json>(remote, `/repos/${repoPath(remote)}/pulls/${number}/files`)
    return data.map((entry): ChangedFile => ({
      path: String(entry.filename ?? ""),
      previous: entry.previous_filename ? String(entry.previous_filename) : null,
      status: String(entry.status ?? "modified"),
      additions: Number(entry.additions ?? 0),
      deletions: Number(entry.deletions ?? 0),
      patch: entry.patch ? String(entry.patch) : null,
    }))
  }

  const searchAny = async (remote: Remote, kind: ItemKind, query: string, cursor: string | null = null, limit = 30): Promise<SearchPage> => {
    const parsed = parseSearchQuery(query, kind)
    const p = parsed.params
    const parts: string[] = [`repo:${remote.path}`, kind === "mr" ? "is:pr" : "is:issue"]
    if (p.state === "opened") parts.push("is:open")
    else if (p.state === "closed") parts.push("is:closed")
    else if (p.state === "merged") parts.push("is:merged")
    if (kind === "mr" && p.wip === "yes") parts.push("draft:true")
    if (kind === "mr" && p.wip === "no") parts.push("draft:false")
    const quoted = (value: string) => /\s|"/.test(value) ? `"${value.replaceAll("\"", "\\\"")}"` : value
    if (p.labels === "None") parts.push("no:label")
    else if (p.labels) for (const label of p.labels.split(",").filter(Boolean)) parts.push(`label:${quoted(label)}`)
    if (p["not[labels]"]) for (const label of p["not[labels]"].split(",").filter(Boolean)) parts.push(`-label:${quoted(label)}`)
    if (p.author_username) parts.push(`author:${quoted(p.author_username)}`)
    if (p.assignee_id === "None" || p.assignee_username === "None") parts.push("no:assignee")
    else if (p.assignee_username) parts.push(`assignee:${quoted(p.assignee_username)}`)
    if (p.reviewer_username) parts.push(`review-requested:${quoted(p.reviewer_username)}`)
    if (p.milestone === "None") parts.push("no:milestone")
    else if (p.milestone) parts.push(`milestone:${quoted(p.milestone)}`)
    if (p["not[milestone]"]) parts.push(`-milestone:${quoted(p["not[milestone]"])}`)
    if (p.created_after) parts.push(`created:>=${p.created_after}`)
    if (p.updated_after) parts.push(`updated:>=${p.updated_after}`)
    if (parsed.search) parts.push(parsed.search)
    let sort: string | undefined
    let order: string | undefined
    const sortMatch = /^(created|updated|merged|closed|priority|popularity)-(.+)$/.exec(parsed.sort ?? "")
    if (sortMatch) {
      if (sortMatch[1] === "created") sort = "created"
      else if (["updated", "merged", "closed"].includes(sortMatch[1] ?? "")) sort = "updated"
      if (sort) order = sortMatch[2] === "asc" ? "asc" : "desc"
    }
    const page = Number(cursor ?? "1") || 1
    const perPage = Math.min(100, Math.max(1, Math.floor(limit) || 30))
    const result = await requestPage(remote, "/search/issues", {
      query: { q: parts.join(" "), per_page: String(perPage), page: String(page), ...(sort ? { sort, order } : {}) },
    })
    const data: Json[] = Array.isArray(result.data?.items) ? result.data.items : []
    return {
      total: Number(result.data?.total_count ?? data.length),
      items: data.map((raw) => toSearchItem(remote, raw, kind)),
      cursor: nextPageNumber(result.headers) ? String(nextPageNumber(result.headers)) : null,
    }
  }

  const resolveItem = async (remote: Remote, number: number, kind?: ItemKind): Promise<{ kind: "issue" | "mr"; raw: Json }> => {
    const rp = repoPath(remote)
    if (kind !== "issue") {
      try {
        return { kind: "mr", raw: await request<Json>(remote, `/repos/${rp}/pulls/${number}`) }
      } catch (error) {
        if (kind === "mr" || !isNotFound(error)) throw error
      }
    }
    const raw = await request<Json>(remote, `/repos/${rp}/issues/${number}`)
    if (raw.pull_request) {
      return { kind: "mr", raw: await request<Json>(remote, `/repos/${rp}/pulls/${number}`) }
    }
    return { kind: "issue", raw }
  }

  const item = async ({ repo, number, kind }: { repo: string; number: number; kind?: ItemKind }): Promise<Item> => {
    const remote = remoteFor(repo)
    const resolved = await resolveItem(remote, number, kind)
    const isMr = resolved.kind === "mr"
    const raw = resolved.raw
    const rp = repoPath(remote)
    const [commentData, reviewData] = await Promise.all([
      allPages<Json>(remote, `/repos/${rp}/issues/${number}/comments`).catch(() => []),
      isMr ? allPages<Json>(remote, `/repos/${rp}/pulls/${number}/reviews`).catch(() => []) : Promise.resolve([]),
    ])
    const comments = commentData.map((comment) => ({
      id: Number(comment.id),
      author: loginOf(comment.user),
      body: String(comment.body ?? ""),
      created: String(comment.created_at ?? ""),
    }))
    let pr: Item["pr"] = null
    if (isMr) {
      const sha = String(raw.head?.sha ?? "")
      const [checks, summary] = await Promise.all([checksFor(remote, sha), Promise.resolve(summarizeReviews(reviewData))])
      pr = {
        head: String(raw.head?.ref ?? ""),
        sha,
        requested: (raw.requested_reviewers ?? []).map(loginOf).filter((name: string) => name !== "ghost"),
        base: String(raw.base?.ref ?? ""),
        cross: !!raw.head?.repo?.full_name && raw.head.repo.full_name !== raw.base?.repo?.full_name,
        additions: Number(raw.additions ?? 0),
        deletions: Number(raw.deletions ?? 0),
        files: Number(raw.changed_files ?? 0),
        review: summary.review,
        mergeable: mergeableOf(raw),
        checks,
        approvedBy: summary.approvedBy,
        targetProject: raw.base?.repo?.full_name ?? remote.path,
        sourceProject: raw.head?.repo?.full_name ?? undefined,
        mergeStatus: raw.mergeable_state ?? undefined,
      }
    }
    const state = isMr
      ? raw.merged_at ? "MERGED" : raw.state === "closed" ? "CLOSED" : "OPEN"
      : raw.state === "closed" ? "CLOSED" : "OPEN"
    const reason = state === "CLOSED" && !isMr
      ? (["completed", "not_planned", "duplicate"].includes(String(raw.state_reason)) ? raw.state_reason as CloseReason : deps.reasonOf(remote.path, number))
      : undefined
    return {
      kind: isMr ? "mr" : "issue",
      provider: "github",
      repo: remote.path,
      number: Number(raw.number ?? number),
      title: String(raw.title ?? ""),
      state,
      ...(reason ? { reason } : {}),
      draft: isMr ? !!raw.draft : false,
      url: String(raw.html_url ?? `${remote.web}/${isMr ? "pull" : "issues"}/${number}`),
      author: loginOf(raw.user),
      body: String(raw.body ?? ""),
      labels: labelsOf(raw.labels),
      assignees: (raw.assignees ?? []).map(loginOf).filter((name: string) => name !== "ghost"),
      milestone: raw.milestone?.title ?? null,
      created: String(raw.created_at ?? ""),
      updated: String(raw.updated_at ?? raw.created_at ?? ""),
      comments,
      pr,
      links: [],
    }
  }

  const reviews = async ({ repo, number }: { repo: string; number: number }): Promise<Reviews> => {
    const remote = remoteFor(repo)
    const rp = repoPath(remote)
    const [pull, comments, rawReviews, me] = await Promise.all([
      request<Json>(remote, `/repos/${rp}/pulls/${number}`),
      allPages<Json>(remote, `/repos/${rp}/pulls/${number}/comments`).catch(() => []),
      allPages<Json>(remote, `/repos/${rp}/pulls/${number}/reviews`).catch(() => []),
      viewer(remote).catch(() => null),
    ])
    const head = String(pull.head?.sha ?? "")
    let meta: Map<number, ThreadMeta> | undefined
    try {
      if (await resolveToken(remote.host)) meta = await reviewThreadMeta(remote, number)
    } catch {
      // GraphQL is optional for reading; REST still provides the comments, just not resolved state.
    }
    const byId = new Map<number, Json>()
    for (const comment of comments) byId.set(Number(comment.id), comment)
    const rootOf = (comment: Json): number => {
      let id = Number(comment.id)
      for (let depth = 0; depth < 20; depth++) {
        const parent = byId.get(id)?.in_reply_to_id
        if (!parent) break
        id = Number(parent)
      }
      return id
    }
    const groups = new Map<number, Json[]>()
    for (const comment of comments) {
      const root = rootOf(comment)
      const list = groups.get(root) ?? []
      list.push(comment)
      groups.set(root, list)
    }
    const threads: Thread[] = [...groups.entries()].flatMap(([rootId, list]): Thread[] => {
      const root = byId.get(rootId) ?? list[0]
      if (!root) return []
      const extra = meta?.get(rootId)
      return [{
        id: String(rootId),
        resolved: extra?.resolved ?? false,
        outdated: extra?.outdated ?? ((root.line === null || root.line === undefined) && (root.original_line !== undefined || root.position === null)),
        path: String(root.path ?? ""),
        line: root.line ?? root.original_line ?? null,
        side: String(root.side ?? "RIGHT"),
        comments: list.map((comment) => ({
          id: String(comment.id),
          author: loginOf(comment.user),
          body: String(comment.body ?? ""),
          created: String(comment.created_at ?? ""),
          hunk: String(comment.diff_hunk ?? ""),
        })),
      }]
    })
    return {
      reviews: rawReviews.map((review) => ({
        id: String(review.id),
        author: loginOf(review.user),
        state: String(review.state ?? ""),
        body: String(review.body ?? ""),
        submitted: review.submitted_at ?? null,
      })),
      threads,
      mine: !!me?.username && me.username === loginOf(pull.user),
    }
  }

  const remoteCommit = async (repo: Remote, sha: string): Promise<RemoteCommit> => {
    const raw = await request<Json>(repo, `/repos/${repoPath(repo)}/commits/${enc(sha)}`)
    return {
      repo: repo.path,
      sha: String(raw.sha ?? sha),
      message: String(raw.commit?.message ?? raw.message ?? ""),
      author: String(raw.commit?.author?.name ?? raw.author?.login ?? ""),
      date: String(raw.commit?.author?.date ?? raw.commit?.committer?.date ?? ""),
      url: String(raw.html_url ?? `${repo.web}/commit/${sha}`),
      parents: (raw.parents ?? []).map((entry: Json) => String(entry.sha ?? "")).filter(Boolean),
      files: ((raw.files ?? []) as Json[]).map((entry) => ({
        path: String(entry.filename ?? ""),
        previous: entry.previous_filename ? String(entry.previous_filename) : null,
        status: String(entry.status ?? "modified"),
        additions: Number(entry.additions ?? 0),
        deletions: Number(entry.deletions ?? 0),
        patch: entry.patch ? String(entry.patch) : null,
      })),
    }
  }

  const change = async <T>(repo: string, number: number, work: () => Promise<T>): Promise<T> => {
    const key = `${repo}#${number}`
    const queued = writes.get(key) ?? Promise.resolve()
    const next = queued.then(work, work)
    writes.set(key, next.catch(() => undefined))
    try {
      return await next
    } finally {
      deps.itemChanged(repo, number)
    }
  }

  const commentUrl = (remote: Remote, number: number, kind: ItemKind, id: number) =>
    `${remote.web}/${kind === "mr" ? "pull" : "issues"}/${number}#issuecomment-${id}`

  const postIssueComment = (remote: Remote, number: number, body: string) =>
    request<Json>(remote, `/repos/${repoPath(remote)}/issues/${number}/comments`, { method: "POST", body: { body } })

  const addComment = async (repo: string, number: number, body: string, kind?: ItemKind) => {
    const remote = remoteFor(repo)
    return change(repo, number, async () => {
      const raw = await postIssueComment(remote, number, body)
      return { id: Number(raw.id), url: String(raw.html_url ?? commentUrl(remote, number, kind ?? "issue", Number(raw.id))) }
    })
  }

  const deleteComment = async (repo: string, number: number, id: number, _kind?: ItemKind) => {
    const remote = remoteFor(repo)
    await change(repo, number, () => request(remote, `/repos/${repoPath(remote)}/issues/comments/${id}`, { method: "DELETE" }))
  }

  const getRaw = async (remote: Remote, number: number, kind: ItemKind): Promise<Json> => {
    const rp = repoPath(remote)
    return request<Json>(remote, `/repos/${rp}/${kind === "issue" ? "issues" : "pulls"}/${number}`)
  }

  const itemPath = (remote: Remote, number: number, kind: ItemKind) => `/repos/${repoPath(remote)}/${kind === "issue" ? "issues" : "pulls"}/${number}`

  const updateLabels = async (remote: Remote, number: number, kind: ItemKind, add: readonly string[], remove: readonly string[]) => {
    const raw = await getRaw(remote, number, kind)
    const current = labelsOf(raw.labels).map((label) => label.name)
    const labels = [...new Set([...current.filter((label) => !remove.includes(label)), ...add])]
    // Pull requests are edited through the issues endpoint for labels and assignees.
    await request(remote, `/repos/${repoPath(remote)}/issues/${number}`, { method: "PATCH", body: { labels } })
  }

  const updateAssignees = async (remote: Remote, number: number, kind: ItemKind, add: readonly string[], remove: readonly string[]) => {
    const raw = await getRaw(remote, number, kind)
    const current: string[] = (raw.assignees ?? []).map(loginOf)
    const names = [...new Set([...current.filter((name) => !remove.includes(name)), ...add.map((name) => name.replace(/^@/, ""))])]
    await request(remote, `/repos/${repoPath(remote)}/issues/${number}`, { method: "PATCH", body: { assignees: names } })
  }

  const milestoneNumber = async (remote: Remote, title: string) => {
    const list = await allPages<Json>(remote, `/repos/${repoPath(remote)}/milestones`, { state: "all" })
    const found = list.find((entry) => String(entry.title) === title)
    if (!found) throw new Error(`This repository has no milestone "${title}".`)
    return Number(found.number)
  }

  const githubMethods = {
    rememberRemote,
    remoteOf: (repo: string) => remoteCache.get(repo) ?? (currentRemoteCache.value?.path === repo ? currentRemoteCache.value : undefined),
    viewer,
    meta,
    changes,
    searchAny,
    raw: {},
    /** Drop token-derived caches after a credential change so the next request uses the new token. */
    resetAuth: () => {
      tokenCache.clear()
      viewerCache.clear()
    },
    /** What the plugin itself can resolve a token from, without exposing values. */
    authSources: async (hosts: string[] = ["github.com"]) => {
      const cliHosts: string[] = []
      for (const host of hosts) {
        const out = await run("gh", ["auth", "token", "--hostname", host], homedir(), { quiet: true, timeout: 8_000 }).catch(() => "")
        if (out.trim()) cliHosts.push(host)
      }
      return {
        config: !!deps.config.token,
        tokenEnv: deps.config.tokenEnv ?? null,
        tokenEnvSet: deps.config.tokenEnv ? !!(await readCredential(deps.config.tokenEnv)) : false,
        env: process.env.GH_TOKEN ? ["GH_TOKEN"] : [],
        cliHosts,
      }
    },

    search: async ({ repo, kind, query, cursor }: { repo: string; kind: ItemKind; query: string; cursor: string | null }): Promise<SearchPage> => {
      const remote = remoteFor(repo)
      rememberRemote(remote)
      return searchAny(remote, kind, query, cursor)
    },

    mrs: async ({ cwd: _cwd, branch }: { cwd: string; fresh: boolean; branch?: string | null }, remote: Remote | null): Promise<MergeRequests> => {
      if (!remote) return { error: "No GitHub remote found for this repository.", items: [] }
      rememberRemote(remote)
      try {
        const rp = repoPath(remote)
        const me = await viewer(remote).catch(() => null)
        const open = await request<Json[]>(remote, `/repos/${rp}/pulls`, { query: { state: "open", per_page: "100", sort: "updated", direction: "desc" } })
        const branchList = branch
          ? await request<Json[]>(remote, `/repos/${rp}/pulls`, { query: { state: "all", head: `${remote.owner}:${branch}`, per_page: "20", sort: "updated", direction: "desc" } })
          : []
        const seen = new Set<number>()
        const all = [...open, ...branchList, ...(me?.username ? open.filter((raw) => loginOf(raw.user) === me.username) : [])]
        const items = all.filter((raw) => {
          const number = Number(raw.number)
          if (seen.has(number)) return false
          seen.add(number)
          return true
        }).map((raw) => toMr(remote, raw)).sort((a, b) => Number(b.state === "OPEN") - Number(a.state === "OPEN") || b.updated.localeCompare(a.updated))
        return { error: null, items }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), items: [] }
      }
    },

    branchMrs: async ({ names }: { names: readonly string[] }, remote: Remote | null): Promise<MergeRequests> => {
      if (!remote) return { error: "No GitHub remote found for this repository.", items: [] }
      const wanted = new Set(names.filter(Boolean))
      if (wanted.size === 0) return { error: null, items: [] }
      rememberRemote(remote)
      try {
        const rp = repoPath(remote)
        const all: Json[] = []
        for (let page = 1; page <= 2; page++) {
          all.push(...await request<Json[]>(remote, `/repos/${rp}/pulls`, { query: { state: "open", per_page: "100", page: String(page), sort: "updated", direction: "desc" } }))
        }
        return { error: null, items: all.filter((raw) => wanted.has(String(raw.head?.ref ?? ""))).map((raw) => toMr(remote, raw)) }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error), items: [] }
      }
    },

    item,

    comment: async ({ repo, number, kind, body }: { repo: string; number: number; kind: ItemKind; body: string }) => {
      await addComment(repo, number, body, kind)
      return ""
    },

    setState: async (input: { repo: string; number: number; kind: ItemKind; open: boolean; reason?: CloseReason; duplicateOf?: number; comment?: string }) => {
      const remote = remoteFor(input.repo)
      await change(input.repo, input.number, async () => {
        const note = input.comment?.trim()
        if (!input.open) {
          if (note) await postIssueComment(remote, input.number, note)
          if (input.kind === "issue" && input.reason === "duplicate" && input.duplicateOf) {
            await postIssueComment(remote, input.number, `Duplicate of #${input.duplicateOf}`)
          }
          const body: Json = { state: "closed" }
          if (input.kind === "issue") body.state_reason = input.reason === "not_planned" ? "not_planned" : input.reason === "duplicate" ? "duplicate" : "completed"
          await request(remote, itemPath(remote, input.number, input.kind), { method: "PATCH", body })
        } else {
          await request(remote, itemPath(remote, input.number, input.kind), { method: "PATCH", body: { state: "open" } })
          if (note) await postIssueComment(remote, input.number, note)
        }
      })
      if (input.kind === "issue" && !input.open) deps.setReason(input.repo, input.number, input.reason ?? "completed")
      if (input.kind === "issue" && input.open) deps.setReason(input.repo, input.number, undefined)
      return ""
    },

    edit: async (input: {
      repo: string
      number: number
      kind: ItemKind
      title?: string
      body?: string
      addLabels: string[]
      removeLabels: string[]
      addAssignees: string[]
      removeAssignees: string[]
      addReviewers: string[]
      removeReviewers: string[]
      milestone?: string | null
    }) => {
      const remote = remoteFor(input.repo)
      await change(input.repo, input.number, async () => {
        const path = itemPath(remote, input.number, input.kind)
        const raw = await getRaw(remote, input.number, input.kind)
        const fields: Json = {}
        if (input.title !== undefined) fields.title = input.title
        if (input.body !== undefined) fields.body = input.body
        if (input.addLabels.length > 0 || input.removeLabels.length > 0) {
          const current = labelsOf(raw.labels).map((label) => label.name)
          fields.labels = [...new Set([...current.filter((label) => !input.removeLabels.includes(label)), ...input.addLabels])]
        }
        if (input.addAssignees.length > 0 || input.removeAssignees.length > 0) {
          const current: string[] = (raw.assignees ?? []).map(loginOf)
          fields.assignees = [...new Set([...current.filter((name) => !input.removeAssignees.includes(name)), ...input.addAssignees.map((name) => name.replace(/^@/, ""))])]
        }
        if (input.kind === "mr") {
          if (input.addReviewers.length > 0) {
            await request(remote, `${path}/requested_reviewers`, { method: "POST", body: { reviewers: input.addReviewers.map((name) => name.replace(/^@/, "")) } })
          }
          if (input.removeReviewers.length > 0) {
            await request(remote, `${path}/requested_reviewers`, { method: "DELETE", body: { reviewers: input.removeReviewers.map((name) => name.replace(/^@/, "")) } })
          }
        }
        if (input.milestone !== undefined) fields.milestone = input.milestone === null ? null : await milestoneNumber(remote, input.milestone)
        if (input.kind === "mr") {
          const { labels, assignees, milestone, ...pullFields } = fields
          if (Object.keys(pullFields).length > 0) await request(remote, path, { method: "PATCH", body: pullFields })
          const issueFields: Json = {}
          if (labels !== undefined) issueFields.labels = labels
          if (assignees !== undefined) issueFields.assignees = assignees
          if (milestone !== undefined) issueFields.milestone = milestone
          if (Object.keys(issueFields).length > 0) await request(remote, `/repos/${repoPath(remote)}/issues/${input.number}`, { method: "PATCH", body: issueFields })
        } else if (Object.keys(fields).length > 0) {
          await request(remote, path, { method: "PATCH", body: fields })
        }
      })
      return ""
    },

    setDraft: async ({ repo, number, draft }: { repo: string; number: number; draft: boolean }) => {
      const remote = remoteFor(repo)
      await change(repo, number, async () => {
        const raw = await request<Json>(remote, `/repos/${repoPath(remote)}/pulls/${number}`)
        const mutation = draft
          ? "mutation($id:ID!){convertPullRequestToDraft(input:{pullRequestId:$id}){pullRequest{id isDraft}}}"
          : "mutation($id:ID!){markPullRequestReadyForReview(input:{pullRequestId:$id}){pullRequest{id isDraft}}}"
        await graphql(remote, mutation, { id: raw.node_id })
      })
      return ""
    },

    repoMeta: async ({ repo }: { repo: string }) => meta(remoteFor(repo)),
    remoteCommit: async ({ repo, sha }: { repo: string; sha: string }) => remoteCommit(remoteFor(repo), sha),
    files: async ({ repo, number }: { repo: string; number: number; head?: string }) => changes(remoteFor(repo), number),
    reviews,
    submitReview: async ({ repo, number, event, body }: { repo: string; number: number; event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string }) => {
      const remote = remoteFor(repo)
      await change(repo, number, () => request(remote, `/repos/${repoPath(remote)}/pulls/${number}/reviews`, { method: "POST", body: { event, body } }))
      return ""
    },
    replyThread: async ({ repo, number, thread, body }: { repo: string; number: number; thread: string; body: string }) => {
      const remote = remoteFor(repo)
      await change(repo, number, () => request(remote, `/repos/${repoPath(remote)}/pulls/${number}/comments`, { method: "POST", body: { body, in_reply_to: Number(thread) } }))
      return ""
    },
    resolveThread: async ({ repo, number, thread, resolved }: { repo: string; number: number; thread: string; resolved: boolean }) => {
      const remote = remoteFor(repo)
      await change(repo, number, async () => {
        const metaThreads = await reviewThreadMeta(remote, number)
        const id = metaThreads.get(Number(thread))?.id ?? (/^PRRT_/.test(thread) ? thread : undefined)
        if (!id) throw new Error("GitHub did not return this review thread. Refresh the pull request and try again.")
        const mutation = resolved
          ? "mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}"
          : "mutation($id:ID!){unresolveReviewThread(input:{threadId:$id}){thread{id isResolved}}}"
        await graphql(remote, mutation, { id })
      })
      return ""
    },
    lineComment: async (input: { repo: string; number: number; sha: string; path: string; line: number; side: "LEFT" | "RIGHT"; body: string }) => {
      const remote = remoteFor(input.repo)
      await change(input.repo, input.number, () => request(remote, `/repos/${repoPath(remote)}/pulls/${input.number}/comments`, {
        method: "POST",
        body: { body: input.body, commit_id: input.sha, path: input.path, line: input.line, side: input.side },
      }))
      return ""
    },
    createReview: async (input: { repo: string; number: number; sha: string; event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string; comments: { path: string; line: number; side: "LEFT" | "RIGHT"; startLine: number | null; body: string }[] }) => {
      const remote = remoteFor(input.repo)
      return change(input.repo, input.number, async () => {
        const raw = await request<Json>(remote, `/repos/${repoPath(remote)}/pulls/${input.number}/reviews`, {
          method: "POST",
          body: {
            commit_id: input.sha,
            event: input.event,
            body: input.body,
            comments: input.comments.map((comment) => ({
              path: comment.path,
              line: comment.line,
              side: comment.side,
              body: comment.body,
              ...(comment.startLine !== null ? { start_line: comment.startLine, start_side: comment.side } : {}),
            })),
          },
        })
        return String(raw?.html_url ?? `${remote.web}/pull/${input.number}`)
      })
    },

    runs: async ({ repo, branch }: { repo: string; branch: string | null; fresh: boolean }) => {
      const remote = remoteFor(repo)
      const raw = await request<Json>(remote, `/repos/${repoPath(remote)}/actions/runs`, { query: { per_page: "30", ...(branch ? { branch } : {}) } })
      return ((raw?.workflow_runs ?? []) as Json[]).map((entry) => toRun(remote, entry))
    },
    run: async ({ repo, id }: { repo: string; id: number }): Promise<RunDetails> => {
      const remote = remoteFor(repo)
      const rp = repoPath(remote)
      const [raw, jobs] = await Promise.all([
        request<Json>(remote, `/repos/${rp}/actions/runs/${id}`),
        request<Json>(remote, `/repos/${rp}/actions/runs/${id}/jobs`, { query: { per_page: "100", filter: "latest" } }),
      ])
      return { run: toRun(remote, raw), jobs: ((jobs?.jobs ?? []) as Json[]).map((entry) => toJob(remote, entry)) }
    },
    jobLog: async ({ repo, job }: { repo: string; job: number }) => {
      const remote = remoteFor(repo)
      const token = await resolveToken(remote.host)
      const response = await fetch(`${apiBaseOf(remote)}/repos/${repoPath(remote)}/actions/jobs/${job}/logs`, { headers: headersFor(token) })
      if (!response.ok) {
        const text = await response.text()
        throw new Error(githubError(`actions/jobs/${job}/logs`, response.status, response.statusText, text, response.headers))
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      const output = (buffer[0] === 0x50 && buffer[1] === 0x4b ? unzipText(buffer) : buffer.toString("utf8"))
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n")
        .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
      return output.length > LOG_LIMIT ? `… (${Math.round((output.length - LOG_LIMIT) / 1024)} KB earlier output omitted)\n${output.slice(-LOG_LIMIT)}` : output
    },
    rerun: async ({ repo, id }: { repo: string; id: number }) => {
      const remote = remoteFor(repo)
      try {
        await request(remote, `/repos/${repoPath(remote)}/actions/runs/${id}/rerun`, { method: "POST", body: {} })
        return ""
      } finally {
        deps.runChanged(remote.path, id)
      }
    },
    cancelRun: async ({ repo, id }: { repo: string; id: number }) => {
      const remote = remoteFor(repo)
      try {
        await request(remote, `/repos/${repoPath(remote)}/actions/runs/${id}/cancel`, { method: "POST", body: {} })
        return ""
      } finally {
        deps.runChanged(remote.path, id)
      }
    },
    retryJob: async ({ repo, job }: { repo: string; job: number }) => {
      const remote = remoteFor(repo)
      await request(remote, `/repos/${repoPath(remote)}/actions/jobs/${job}/rerun`, { method: "POST", body: {} })
      return ""
    },
    cancelJob: async ({ repo }: { repo: string; job: number }) => {
      remoteFor(repo)
      throw new Error("GitHub can cancel a whole workflow run, but not one job. Cancel the workflow run instead.")
    },

    inbox: async ({ fresh }: { fresh: boolean }) => {
      if (!fresh && inboxCache.value && Date.now() - inboxCache.at < INBOX_TTL) return inboxCache.value
      const value = readInbox()
      inboxCache.value = value
      inboxCache.at = Date.now()
      return value
    },
    markRead: async ({ thread }: { thread: number | null }) => {
      const remote = currentRemote()
      try {
        if (thread) await request(remote, `/notifications/threads/${thread}`, { method: "PUT" })
        else await request(remote, "/notifications", { method: "PUT", body: { last_read_at: new Date().toISOString() } })
        return ""
      } finally {
        inboxCache.at = 0
        deps.inboxChanged()
      }
    },

    createIssue: async ({ remote, title, body }: { remote: Remote; title: string; body: string }) => {
      const raw = await request<Json>(remote, `/repos/${repoPath(remote)}/issues`, { method: "POST", body: { title, body } })
      return String(raw.html_url ?? "")
    },
    createMergeRequest: async ({ repo, source, title, body, base, draft }: { repo: string; source: string; title: string; body: string; base: string; draft: boolean; removeSource: boolean }) => {
      const remote = remoteFor(repo)
      const raw = await request<Json>(remote, `/repos/${repoPath(remote)}/pulls`, {
        method: "POST",
        body: { head: source, base, title, body, draft },
      })
      return String(raw.html_url ?? `${remote.web}/pull/${raw.number}`)
    },
    mergeMr: async ({ repo, number, squash, deleteBranch }: { repo: string; number: number; squash: boolean; deleteBranch: boolean }) => {
      const remote = remoteFor(repo)
      await change(repo, number, async () => {
        const rp = repoPath(remote)
        const pull = await request<Json>(remote, `/repos/${rp}/pulls/${number}`)
        if (pull.merged_at) return
        await request(remote, `/repos/${rp}/pulls/${number}/merge`, {
          method: "PUT",
          body: { merge_method: squash ? "squash" : "merge" },
        })
        if (deleteBranch) {
          const branch = String(pull.head?.ref ?? "")
          const targetRepo = String(pull.head?.repo?.full_name ?? remote.path)
          if (branch && targetRepo === remote.path) {
            const branchPath = branch.split("/").map(enc).join("/")
            await request(remote, `/repos/${rp}/git/refs/heads/${branchPath}`, { method: "DELETE" }).catch((error: unknown) => {
              deps.log("warn", "pull request merged but its source branch could not be deleted", { error: error instanceof Error ? error.message : String(error) })
            })
          }
        }
      })
      return ""
    },

    addComment,
    deleteComment,
    itemsInfo: async (repo: string, numbers: readonly number[], kind?: "issue" | "mr") => {
      const remote = remoteFor(repo)
      const output = new Map<number, { item: "issue" | "mr"; title: string; state: "OPEN" | "CLOSED" | "MERGED"; reason: CloseReason | null; labels: string[]; assignees: string[] }>()
      await Promise.all([...new Set(numbers)].filter((number) => Number.isSafeInteger(number) && number > 0).map(async (number) => {
        let found: { kind: "issue" | "mr"; raw: Json }
        try {
          found = await resolveItem(remote, number, kind)
        } catch {
          return
        }
        const isMr = found.kind === "mr"
        const state = isMr
          ? found.raw.merged_at ? "MERGED" : found.raw.state === "closed" ? "CLOSED" : "OPEN"
          : found.raw.state === "closed" ? "CLOSED" : "OPEN"
        output.set(number, {
          item: isMr ? "mr" : "issue",
          title: String(found.raw.title ?? ""),
          state,
          reason: isMr ? null : deps.reasonOf(remote.path, number) ?? null,
          labels: labelsOf(found.raw.labels).map((label) => label.name),
          assignees: (found.raw.assignees ?? []).map(loginOf).filter((name: string) => name !== "ghost"),
        })
      }))
      return output
    },
    editPeople: async (repo: string, number: number, kind: "labels" | "assignees", add: readonly string[], remove: readonly string[], itemKind?: ItemKind) => {
      const remote = remoteFor(repo)
      await change(repo, number, async () => {
        if (kind === "labels") await updateLabels(remote, number, itemKind ?? "mr", add, remove)
        else await updateAssignees(remote, number, itemKind ?? "mr", add, remove)
      })
    },
    closeItem: async (repo: string, number: number, kind: ItemKind, reason: CloseReason, duplicateOf?: number) => {
      const remote = remoteFor(repo)
      return change(repo, number, async () => {
        let commentId: number | undefined
        if (kind === "issue" && reason === "duplicate" && duplicateOf) {
          const note = await request<Json>(remote, `/repos/${repoPath(remote)}/issues/${number}/comments`, { method: "POST", body: { body: `Duplicate of #${duplicateOf}` } })
          commentId = Number(note.id)
        }
        const body: Json = { state: "closed" }
        if (kind === "issue") body.state_reason = reason === "not_planned" ? "not_planned" : reason === "duplicate" ? "duplicate" : "completed"
        await request(remote, itemPath(remote, number, kind), { method: "PATCH", body })
        if (kind === "issue") deps.setReason(repo, number, reason)
        return commentId ? { commentId, url: commentUrl(remote, number, kind, commentId) } : {}
      })
    },
    reopenItem: async (repo: string, number: number, kind: ItemKind) => {
      const remote = remoteFor(repo)
      return change(repo, number, async () => {
        await request(remote, itemPath(remote, number, kind), { method: "PATCH", body: { state: "open" } })
        if (kind === "issue") deps.setReason(repo, number, undefined)
        return {}
      })
    },
    viewerName: async (repo: string) => {
      const remote = remoteFor(repo)
      const me = await viewer(remote)
      if (!me.username) throw new Error("GitHub is not signed in. Add a token in Settings → Git Multi-Repo Workbench, or set GITHUB_TOKEN (or GH_TOKEN) or run `gh auth login` to resolve @me.")
      return me.username
    },
    checkin: async () => {
      const remote = currentRemoteCache.value
      if (!remote) return "No GitHub project selected."
      await viewer(remote)
      return ""
    },
  }

  const readInbox = async (): Promise<Inbox> => {
    const remote = currentRemoteCache.value
    if (!remote) return emptyInbox()
    const token = await resolveToken(remote.host)
    if (!token) return emptyInbox()
    const [notifications, reviews, assigned, authored] = await Promise.allSettled([
      allPages<Json>(remote, "/notifications", { all: "false", participating: "false" }),
      searchAny(remote, "mr", "is:open reviewer:@me sort:updated-desc"),
      searchAny(remote, "issue", "is:open assignee:@me sort:updated-desc"),
      searchAny(remote, "mr", "is:open author:@me sort:updated-desc"),
    ])
    const notificationEntries: InboxEntry[] = notifications.status === "fulfilled"
      ? notifications.value.filter((entry) => String(entry.repository?.full_name ?? "") === remote.path).map((entry) => {
          const subject = entry.subject ?? {}
          const kind: InboxEntry["kind"] = subject.type === "PullRequest" ? "mr" : subject.type === "Issue" ? "issue" : "other"
          const match = /\/repos\/([^/]+\/[^/]+)\/(?:pulls|issues)\/(\d+)/.exec(String(subject.url ?? ""))
          const number = match?.[2] ? Number(match[2]) : null
          const htmlBase = String(entry.repository?.html_url ?? `${remote.scheme}://${remote.host}/${remote.path}`)
          const id = Number(entry.id)
          return {
            thread: Number.isSafeInteger(id) ? id : null,
            repo: remote.path,
            number,
            kind,
            title: String(subject.title ?? ""),
            reason: String(entry.reason ?? "notification").replace(/_/g, " "),
            updated: String(entry.updated_at ?? ""),
            unread: !!entry.unread,
            url: number ? `${htmlBase}/${kind === "mr" ? "pull" : "issues"}/${number}` : htmlBase,
          }
        })
      : []
    const items = (result: PromiseSettledResult<SearchPage>, reason: string): InboxEntry[] =>
      result.status === "fulfilled"
        ? result.value.items.map((entry) => ({
            thread: null,
            repo: entry.repo,
            number: entry.number,
            kind: entry.kind,
            title: entry.title,
            reason,
            updated: entry.updated,
            unread: false,
            url: entry.url,
          }))
        : []
    const all = [notifications, reviews, assigned, authored]
    return {
      error: all.every((entry) => entry.status === "rejected") ? errorMessage((all[0] as PromiseRejectedResult)?.reason) : notifications.status === "rejected" && /authentication|token/i.test(errorMessage(notifications.reason)) ? errorMessage(notifications.reason) : null,
      notifications: notificationEntries,
      reviews: items(reviews, "review requested"),
      assigned: items(assigned, "assigned"),
      authored: items(authored, "authored"),
    }
  }

  return githubMethods
}

function toRun(remote: Remote, raw: Json): Run {
  const status = raw.status === "completed" ? normalizeConclusion(raw.conclusion) : pendingStatus(raw.status)
  return {
    id: Number(raw.id),
    provider: "github",
    title: String(raw.display_title ?? raw.name ?? `Run ${raw.id}`),
    workflow: String(raw.name ?? raw.path ?? "Workflow"),
    status,
    conclusion: raw.conclusion ? normalizeConclusion(raw.conclusion) : "",
    branch: String(raw.head_branch ?? ""),
    event: String(raw.event ?? ""),
    sha: String(raw.head_sha ?? ""),
    created: String(raw.created_at ?? ""),
    url: String(raw.html_url ?? `${remote.web}/actions/runs/${raw.id}`),
    attempt: Number(raw.run_attempt ?? 1),
  }
}

function toJob(remote: Remote, raw: Json): Job {
  const completed = raw.status === "completed"
  const state = completed ? normalizeConclusion(raw.conclusion) : pendingStatus(raw.status)
  return {
    id: Number(raw.id),
    name: String(raw.name ?? ""),
    status: state,
    conclusion: state,
    started: valueOrNull(raw.started_at ?? undefined),
    completed: valueOrNull(raw.completed_at ?? undefined),
    steps: ((raw.steps ?? []) as Json[]).map((step, index) => ({
      number: Number(step.number ?? index + 1),
      name: String(step.name ?? ""),
      status: String(step.status ?? ""),
      conclusion: normalizeConclusion(step.conclusion),
    })),
    stage: "",
    allowFailure: false,
    webUrl: String(raw.html_url ?? `${remote.web}/actions/runs/${raw.run_id ?? ""}`),
  }
}

function emptyInbox(): Inbox {
  return { error: null, notifications: [], reviews: [], assigned: [], authored: [] }
}

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason ?? "")
}

/** Read the first text file from a ZIP archive, which is how GitHub serves Actions job logs. */
function unzipText(buffer: Buffer): string {
  let end = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65_557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0) throw new Error("GitHub returned an unexpected job log archive.")
  const count = buffer.readUInt16LE(end + 10)
  let offset = buffer.readUInt32LE(end + 16)
  const output: string[] = []
  for (let index = 0; index < count && offset + 46 <= buffer.length; index++) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break
    const method = buffer.readUInt16LE(offset + 10)
    const compressed = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const local = buffer.readUInt32LE(offset + 42)
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength)
    offset += 46 + nameLength + extraLength + commentLength
    if (name.endsWith("/")) continue
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) continue
    const localName = buffer.readUInt16LE(local + 26)
    const localExtra = buffer.readUInt16LE(local + 28)
    const start = local + 30 + localName + localExtra
    const data = buffer.subarray(start, start + compressed)
    if (method === 0) output.push(data.toString("utf8"))
    else if (method === 8) output.push(inflateRawSync(data).toString("utf8"))
  }
  if (output.length === 0) throw new Error("GitHub returned an empty job log archive.")
  return output.join("\n")
}
