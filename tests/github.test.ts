import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { deflateRawSync } from "node:zlib"
import { parseRemote } from "../src/shared/core.ts"
import { createGitHub } from "../src/host/github.ts"
import { createForge } from "../src/host/forge.ts"
import type { Remote } from "../src/shared/types.ts"

const HEAD = "sha1234567890"
const PR = {
  number: 7,
  title: "Add GitHub support",
  state: "open",
  draft: false,
  merged_at: null,
  html_url: "https://github.com/acme/app/pull/7",
  head: { ref: "feature/github", sha: HEAD, repo: { full_name: "acme/app" } },
  base: { ref: "main", sha: "base000", repo: { full_name: "acme/app" } },
  user: { login: "alice" },
  requested_reviewers: [{ login: "tester" }],
  additions: 12,
  deletions: 3,
  changed_files: 1,
  mergeable: true,
  mergeable_state: "clean",
  labels: [{ name: "enhancement", color: "4b5bd7" }],
  node_id: "PR_node7",
  created_at: "2026-12-19T09:00:00Z",
  updated_at: "2026-12-20T10:00:00Z",
}
const COMMENT = {
  id: 501,
  user: { login: "bob" },
  body: "Nit: rename this",
  created_at: "2026-12-20T10:01:00Z",
  path: "src/app.ts",
  line: 10,
  original_line: 10,
  side: "RIGHT",
  in_reply_to_id: null as number | null,
  diff_hunk: "@@ -1,2 +1,2 @@\n-old\n+new",
  commit_id: HEAD,
  original_commit_id: HEAD,
}
const RUN = {
  id: 100,
  name: "CI",
  display_title: "Fix build",
  status: "completed",
  conclusion: "failure",
  head_branch: "main",
  event: "push",
  head_sha: HEAD,
  created_at: "2026-12-20T09:00:00Z",
  html_url: "https://github.com/acme/app/actions/runs/100",
  run_attempt: 1,
}

const requests: { method: string; path: string; query: string; body: any; auth: string }[] = []

function makeZip(text: string) {
  const name = Buffer.from("1_build.txt")
  const data = Buffer.from(text)
  const compressed = deflateRawSync(data)
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4)
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(8, 10)
  central.writeUInt32LE(compressed.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(name.length, 28)
  central.writeUInt32LE(0, 42)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(46 + name.length, 12)
  end.writeUInt32LE(30 + name.length + compressed.length, 16)
  return Buffer.concat([local, name, compressed, central, name, end])
}
const ZIP = makeZip("build log line 1\nbuild failed here\n")

let base = ""
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost")
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const text = Buffer.concat(chunks).toString("utf8")
  let body: any
  try { body = text ? JSON.parse(text) : undefined } catch { body = undefined }
  requests.push({ method: req.method ?? "", path: url.pathname, query: url.search, body, auth: req.headers.authorization ?? "" })

  const send = (status: number, data: any, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers })
    res.end(typeof data === "string" ? data : JSON.stringify(data))
  }
  const page = url.searchParams.get("page")
  const p = url.pathname
  const q = url.searchParams.get("q") ?? ""
  const method = req.method ?? "GET"

  if (p === "/user") return send(200, { id: 1, login: "tester", name: "Test User" })
  if (p === "/graphql") {
    if (String(body?.query ?? "").includes("resolveReviewThread")) return send(200, { data: { resolveReviewThread: { thread: { id: "PRRT_1", isResolved: true } } } })
    if (String(body?.query ?? "").includes("reviewThreads")) {
      return send(200, { data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: "PRRT_1", isResolved: true, isOutdated: false, comments: { nodes: [{ databaseId: 501 }] } }] } } } } })
    }
    return send(200, { data: {} })
  }
  if (p === "/repos/acme/app" && method === "GET") return send(200, { full_name: "acme/app" })
  if (p === "/repos/acme/app/pulls" && method === "GET") return send(200, page && page !== "1" ? [] : [PR])
  if (p === "/repos/acme/app/pulls" && method === "POST") return send(201, { number: 9, html_url: "https://github.com/acme/app/pull/9" })
  if (p === "/repos/acme/app/pulls/7" && method === "GET") return send(200, PR)
  if (p === "/repos/acme/app/pulls/7" && method === "PATCH") return send(200, {})
  if (p === "/repos/acme/app/pulls/7/files") return send(200, [{ filename: "src/app.ts", previous_filename: null, status: "modified", additions: 4, deletions: 2, patch: "@@ -1,2 +1,2 @@\n-old\n+new" }])
  if (p === "/repos/acme/app/pulls/7/reviews" && method === "GET") return send(200, [{ id: 31, user: { login: "tester" }, state: "APPROVED", body: "LGTM", submitted_at: "2026-12-20T10:02:00Z" }])
  if (p === "/repos/acme/app/pulls/7/reviews" && method === "POST") return send(200, { id: 33, html_url: "https://github.com/acme/app/pull/7#pullrequestreview-33" })
  if (p === "/repos/acme/app/pulls/7/comments" && method === "GET") return send(200, [COMMENT, { ...COMMENT, id: 502, in_reply_to_id: 501, body: "Done" }])
  if (p === "/repos/acme/app/pulls/7/comments" && method === "POST") return send(201, { id: 601 })
  if (p === "/repos/acme/app/pulls/7/reviews" && method === "POST") return send(200, { id: 33 })
  if (p === "/repos/acme/app/pulls/7/merge" && method === "PUT") return send(200, { merged: true })
  if (p === "/repos/acme/app/issues/7/comments" && method === "GET") return send(200, [{ id: 900, user: { login: "bob" }, body: "Looks good", created_at: "2026-12-20T10:05:00Z" }])
  if (p === "/repos/acme/app/issues/7/comments" && method === "POST") return send(201, { id: 901, html_url: "https://github.com/acme/app/issues/7#issuecomment-901" })
  if (p === "/repos/acme/app/issues/7" && method === "GET") return send(200, PR)
  if (p === "/repos/acme/app/issues/7" && method === "PATCH") return send(200, {})
  if (p === "/repos/acme/app/issues" && method === "POST") return send(201, { id: 88, html_url: "https://github.com/acme/app/issues/88" })
  if (p === `/repos/acme/app/commits/${HEAD}/check-runs`) return send(200, { total_count: 1, check_runs: [{ id: 7001, name: "build", status: "completed", conclusion: "success", details_url: "https://github.com/acme/app/actions/runs/100" }] })
  if (p === `/repos/acme/app/commits/${HEAD}/status`) return send(200, { state: "success", statuses: [] })
  if (p === "/repos/acme/app/commits/abc1234") return send(200, { sha: "abc1234", html_url: "https://github.com/acme/app/commit/abc1234", commit: { message: "Fix build", author: { name: "Alice", date: "2026-12-20T09:00:00Z" } }, parents: [{ sha: "base000" }], files: [{ filename: "src/app.ts", status: "modified", additions: 4, deletions: 2, patch: "@@ -1 +1 @@" }] })
  if (p === "/repos/acme/app/labels") return send(200, [{ name: "bug", color: "e5484d", description: "Something broke" }])
  if (p === "/repos/acme/app/assignees") return send(200, [{ login: "tester" }])
  if (p === "/repos/acme/app/milestones") return send(200, page && page !== "1" ? [] : [{ number: 1, title: "v1.0" }])
  if (p === "/search/issues") {
    const list = q.includes("is:issue")
      ? [{ number: 3, title: "Crash on start", state: "closed", html_url: "https://github.com/acme/app/issues/3", user: { login: "carol" }, labels: [{ name: "bug", color: "e5484d" }], comments: 1, created_at: "2026-12-18T09:00:00Z", updated_at: "2026-12-19T09:00:00Z", assignees: [] }]
      : [{ number: 7, title: "Add GitHub support", state: "open", draft: false, html_url: "https://github.com/acme/app/pull/7", user: { login: "alice" }, labels: [{ name: "enhancement", color: "4b5bd7" }], comments: 2, created_at: "2026-12-19T09:00:00Z", updated_at: "2026-12-20T10:00:00Z", assignees: [{ login: "tester" }], pull_request: { merged_at: null, head: { ref: "feature/github" }, base: { ref: "main" } } }]
    return send(200, { total_count: list.length, incomplete_results: false, items: list })
  }
  if (p === "/repos/acme/app/actions/runs" && method === "GET") return send(200, { workflow_runs: [RUN] })
  if (p === "/repos/acme/app/actions/runs/100" && method === "GET") return send(200, RUN)
  if (p === "/repos/acme/app/actions/runs/100/jobs") return send(200, { jobs: [{ id: 200, name: "build", status: "completed", conclusion: "failure", started_at: "2026-12-20T09:00:00Z", completed_at: "2026-12-20T09:01:00Z", steps: [{ number: 1, name: "npm test", status: "completed", conclusion: "failure" }], html_url: "https://github.com/acme/app/actions/runs/100/job/200" }] })
  if (p === "/repos/acme/app/actions/jobs/200/logs") {
    res.writeHead(200, { "content-type": "application/zip" })
    return res.end(ZIP)
  }
  if (p === "/repos/acme/app/actions/runs/100/rerun" && method === "POST") { res.writeHead(201); return res.end() }
  if (p === "/repos/acme/app/actions/runs/100/cancel" && method === "POST") { res.writeHead(202); return res.end() }
  if (p === "/repos/acme/app/actions/jobs/200/rerun" && method === "POST") { res.writeHead(201); return res.end() }
  if (p === "/notifications") return send(200, [{ id: 555, repository: { full_name: "acme/app", html_url: "https://github.com/acme/app" }, subject: { title: "Add GitHub support", type: "PullRequest", url: "https://api.github.com/repos/acme/app/pulls/7" }, reason: "review_requested", updated_at: "2026-12-20T10:00:00Z", unread: true }])
  return send(404, { message: "Not found" })
})

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
after(() => new Promise<void>((resolve) => {
  server.closeAllConnections()
  server.close(() => resolve())
}))

function remote(): Remote {
  const parsed = parseRemote("origin", "https://github.com/acme/app.git", { apiBase: base })
  assert.ok(parsed, "GitHub remote should parse")
  return parsed
}

function adapter() {
  return createGitHub({
    log: () => {},
    config: { token: "mock-token" },
    reasonOf: () => undefined,
    setReason: () => {},
    itemChanged: () => {},
    runChanged: () => {},
    inboxChanged: () => {},
  })
}

test("GitHub adapter reads PRs, search, items, files, reviews and Actions", async () => {
  const gh = adapter()
  const r = remote()
  gh.rememberRemote(r)
  assert.equal((await gh.viewer(r)).username, "tester")

  const mrs = await gh.mrs({ cwd: "", fresh: false, branch: "feature/github" }, r)
  assert.equal(mrs.error, null)
  assert.equal(mrs.items[0]?.number, 7)
  assert.equal(mrs.items[0]?.state, "OPEN")
  assert.equal(mrs.items[0]?.head, "feature/github")

  const search = await gh.search({ repo: "acme/app", kind: "mr", query: "is:open reviewer:@me sort:updated-desc", cursor: null })
  assert.equal(search.items[0]?.number, 7)
  assert.equal(search.items[0]?.kind, "mr")
  const issueSearch = await gh.search({ repo: "acme/app", kind: "issue", query: "is:closed", cursor: null })
  assert.equal(issueSearch.items[0]?.state, "CLOSED")
  const searchRequest = requests.find((entry) => entry.path === "/search/issues" && entry.query.includes("review-requested"))
  assert.ok(searchRequest, "GitHub reviewer qualifier should be translated to review-requested")
  assert.match(searchRequest.query, /is%3Apr/)
  assert.match(searchRequest.query, /review-requested%3A%40me/)

  const item = await gh.item({ repo: "acme/app", number: 7 })
  assert.equal(item.kind, "mr")
  assert.equal(item.state, "OPEN")
  assert.equal(item.author, "alice")
  assert.equal(item.pr?.head, "feature/github")
  assert.equal(item.pr?.review, "APPROVED")
  assert.equal(item.pr?.checks[0]?.name, "build")
  assert.equal(item.pr?.checks[0]?.state, "success")
  assert.equal(item.comments[0]?.body, "Looks good")

  const files = await gh.files({ repo: "acme/app", number: 7, head: HEAD })
  assert.equal(files[0]?.path, "src/app.ts")
  assert.equal(files[0]?.additions, 4)
  assert.match(files[0]?.patch ?? "", /\+new/)

  const reviews = await gh.reviews({ repo: "acme/app", number: 7 })
  assert.equal(reviews.mine, false)
  assert.equal(reviews.reviews[0]?.state, "APPROVED")
  assert.equal(reviews.threads.length, 1)
  assert.equal(reviews.threads[0]?.resolved, true)
  assert.equal(reviews.threads[0]?.comments.length, 2)
  assert.equal(reviews.threads[0]?.comments[1]?.body, "Done")

  const runs = await gh.runs({ repo: "acme/app", branch: "main", fresh: false })
  assert.equal(runs[0]?.status, "failed")
  assert.equal(runs[0]?.conclusion, "failed")
  const run = await gh.run({ repo: "acme/app", id: 100 })
  assert.equal(run.jobs[0]?.status, "failed")
  assert.equal(run.jobs[0]?.conclusion, "failed")
  assert.equal(run.jobs[0]?.steps[0]?.name, "npm test")
  assert.match(await gh.jobLog({ repo: "acme/app", job: 200 }), /build failed here/)

  const commit = await gh.remoteCommit({ repo: "acme/app", sha: "abc1234" })
  assert.equal(commit.author, "Alice")
  assert.equal(commit.files[0]?.path, "src/app.ts")
  const meta = await gh.repoMeta({ repo: "acme/app" })
  assert.deepEqual(meta.labels.map((label) => label.name), ["bug"])
  assert.deepEqual(meta.people, ["tester"])
  assert.deepEqual(meta.milestones, ["v1.0"])
})

test("GitHub adapter writes issues, comments, reviews, merges and workflow actions through GitHub endpoints", async () => {
  const gh = adapter()
  const r = remote()
  gh.rememberRemote(r)
  assert.match(await gh.createIssue({ remote: r, title: "New issue", body: "Details" }), /issues\/88$/)
  assert.equal(await gh.comment({ repo: "acme/app", number: 7, kind: "mr", body: "Please fix" }), "")
  const comment = await gh.addComment("acme/app", 7, "Agent note", "mr")
  assert.equal(comment.id, 901)
  assert.match(comment.url, /issuecomment-901/)
  await gh.edit({ repo: "acme/app", number: 7, kind: "mr", title: "Renamed", addLabels: ["bug"], removeLabels: [], addAssignees: ["tester"], removeAssignees: [], addReviewers: [], removeReviewers: [] })
  await gh.setState({ repo: "acme/app", number: 7, kind: "issue", open: false, reason: "not_planned", comment: "Closing" })
  await gh.submitReview({ repo: "acme/app", number: 7, event: "REQUEST_CHANGES", body: "Needs a test" })
  const reviewUrl = await gh.createReview({ repo: "acme/app", number: 7, sha: HEAD, event: "APPROVE", body: "LGTM", comments: [{ path: "src/app.ts", line: 10, side: "RIGHT", startLine: null, body: "Nit" }] })
  assert.match(reviewUrl, /pullrequestreview-33/)
  assert.equal(await gh.replyThread({ repo: "acme/app", number: 7, thread: "501", body: "Done" }), "")
  assert.equal(await gh.resolveThread({ repo: "acme/app", number: 7, thread: "501", resolved: true }), "")
  assert.match(await gh.createMergeRequest({ repo: "acme/app", source: "feature/github", base: "main", title: "PR", body: "Body", draft: true, removeSource: false }), /pull\/9$/)
  await gh.mergeMr({ repo: "acme/app", number: 7, squash: true, deleteBranch: false })
  await gh.rerun({ repo: "acme/app", id: 100 })
  await gh.cancelRun({ repo: "acme/app", id: 100 })
  await gh.retryJob({ repo: "acme/app", job: 200 })

  const find = (method: string, path: string) => requests.find((entry) => entry.method === method && entry.path === path)
  assert.equal(find("POST", "/repos/acme/app/issues")?.body.title, "New issue")
  assert.equal(find("POST", "/repos/acme/app/issues/7/comments")?.body.body, "Please fix")
  assert.equal(find("PATCH", "/repos/acme/app/pulls/7")?.body.title, "Renamed")
  const labelsPatch = requests.find((entry) => entry.method === "PATCH" && entry.path === "/repos/acme/app/issues/7" && Array.isArray(entry.body?.labels))
  assert.deepEqual(labelsPatch?.body.labels, ["enhancement", "bug"])
  const review = requests.find((entry) => entry.method === "POST" && entry.path === "/repos/acme/app/pulls/7/reviews" && entry.body?.event === "REQUEST_CHANGES")
  assert.equal(review?.body.body, "Needs a test")
  const batch = requests.find((entry) => entry.method === "POST" && entry.path === "/repos/acme/app/pulls/7/reviews" && entry.body?.event === "APPROVE")
  assert.equal(batch?.body.comments[0]?.path, "src/app.ts")
  const reply = requests.find((entry) => entry.method === "POST" && entry.path === "/repos/acme/app/pulls/7/comments" && entry.body?.in_reply_to === 501)
  assert.equal(reply?.body.body, "Done")
  const merge = find("PUT", "/repos/acme/app/pulls/7/merge")
  assert.equal(merge?.body.merge_method, "squash")
  assert.equal(find("POST", "/repos/acme/app/pulls")?.body.draft, true)
  assert.ok(find("POST", "/repos/acme/app/actions/runs/100/rerun"))
  assert.ok(find("POST", "/repos/acme/app/actions/runs/100/cancel"))
  assert.ok(find("POST", "/repos/acme/app/actions/jobs/200/rerun"))
  await assert.rejects(() => gh.cancelJob({ repo: "acme/app", job: 200 }), /cancel a whole workflow run/)
})

test("forge routes by the remembered remote and never sends GitHub calls to the GitLab adapter", async () => {
  const calls: string[] = []
  const gitlab: any = {
    rememberRemote: () => calls.push("gitlab:remember"),
    remoteOf: () => undefined,
    viewer: async () => { calls.push("gitlab:viewer"); return { id: 1, username: "gl", name: "GL" } },
    search: async () => { calls.push("gitlab:search"); return { total: 0, items: [], cursor: null } },
    mrs: async () => { calls.push("gitlab:mrs"); return { error: null, items: [] } },
  }
  const github: any = {
    rememberRemote: () => calls.push("github:remember"),
    remoteOf: () => undefined,
    viewer: async () => { calls.push("github:viewer"); return { id: 1, username: "gh", name: "GH" } },
    search: async () => { calls.push("github:search"); return { total: 1, items: [], cursor: null } },
    mrs: async () => { calls.push("github:mrs"); return { error: null, items: [] } },
  }
  const forge = createForge(gitlab, github)
  const gh = parseRemote("origin", "https://github.com/acme/app.git")
  const gl = parseRemote("origin", "https://gitlab.com/group/app.git")
  assert.ok(gh && gl)
  forge.rememberRemote(gl)
  assert.equal((await forge.viewer(gl)).username, "gl")
  forge.rememberRemote(gh)
  assert.equal((await forge.viewer(gh)).username, "gh")
  assert.equal((await forge.search({ repo: "acme/app", kind: "mr", query: "is:open", cursor: null })).total, 1)
  await forge.mrs({ cwd: "", fresh: false }, gh)
  assert.ok(calls.includes("github:search"))
  assert.ok(!calls.includes("gitlab:search"))
  assert.ok(calls.includes("github:mrs"))
  assert.ok(!calls.includes("gitlab:mrs"))
})

test("GitHub rate-limit errors explain the token requirement and retry-after", async () => {
  const originalFetch = globalThis.fetch
  const r = remote()
  const gh = adapter()
  gh.rememberRemote(r)
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    if (calls === 1) {
      return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
        status: 403,
        headers: {
          "content-type": "application/json",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 2000),
        },
      })
    }
    return new Response(JSON.stringify({ number: 9, html_url: "https://github.com/acme/app/pull/9" }), {
      status: 201,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
  try {
    await assert.rejects(
      () => gh.createMergeRequest({ repo: "acme/app", source: "feature/github", base: "main", title: "PR", body: "Body", draft: true, removeSource: false }),
      /GitHub API rate limit exceeded.*GITHUB_TOKEN.*retry-after: (?:199\d|200\d)/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("a credential-store token is used for GitHub requests, and resetAuth picks up a new one", async () => {
  let token = "store-token-1"
  const gh = createGitHub({
    log: () => {},
    config: {},
    readCredential: async (name) => (name === "GITHUB_TOKEN" ? token : undefined),
    reasonOf: () => undefined,
    setReason: () => {},
    itemChanged: () => {},
    runChanged: () => {},
    inboxChanged: () => {},
  })
  const r = remote()
  gh.rememberRemote(r)
  await gh.viewer(r)
  assert.equal(requests.at(-1)?.auth, "Bearer store-token-1")
  token = "store-token-2"
  gh.resetAuth()
  await gh.viewer(r)
  assert.equal(requests.at(-1)?.auth, "Bearer store-token-2")
})
