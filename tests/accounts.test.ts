import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GLOBAL_REF, hostRef, normalizeHost } from "../src/host/account-refs.ts"
import { parseRemote } from "../src/shared/core.ts"
import { createGitLab } from "../src/host/gitlab.ts"
import { createGitHub } from "../src/host/github.ts"

const dir = join(tmpdir(), `dsh-accounts-test-${process.pid}`)

before(async () => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "config.yml"), [
    "hosts:",
    "  gitlab.example.com:",
    "    token: glab-host-token",
    "  gitlab.other.example:",
    "    token: glab-other-token",
    ""].join("\n"))
  process.env.GLAB_CONFIG_DIR = dir
})

after(async () => {
  delete process.env.GLAB_CONFIG_DIR
  await rm(dir, { recursive: true, force: true })
})

function gitlabWith(creds: Record<string, string>) {
  return createGitLab({
    log: () => {},
    config: {},
    readCredential: async (name) => creds[name],
    reasonOf: () => undefined,
    setReason: () => {},
    itemChanged: () => {},
    runChanged: () => {},
    inboxChanged: () => {},
  })
}

function githubWith(creds: Record<string, string>) {
  return createGitHub({
    log: () => {},
    config: {},
    readCredential: async (name) => creds[name],
    reasonOf: () => undefined,
    setReason: () => {},
    itemChanged: () => {},
    runChanged: () => {},
    inboxChanged: () => {},
  })
}

async function tokenSeenByGitLab(adapter: ReturnType<typeof createGitLab>, url: string): Promise<string> {
  const remote = parseRemote("origin", url)
  assert.ok(remote)
  let seen = ""
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: any, init: any) => {
    seen = String(init?.headers?.["PRIVATE-TOKEN"] ?? "")
    return new Response(JSON.stringify({ id: 1, username: "yang", name: "Yang" }), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  try {
    await adapter.viewer(remote)
  } finally {
    globalThis.fetch = original
  }
  return seen
}

async function tokenSeenByGitHub(adapter: ReturnType<typeof createGitHub>, url: string): Promise<string> {
  const remote = parseRemote("origin", url)
  assert.ok(remote)
  let seen = ""
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: any, init: any) => {
    const headers = init?.headers ?? {}
    seen = String(headers.Authorization ?? headers.authorization ?? "")
    return new Response(JSON.stringify({ id: 1, login: "octo", name: "Octo" }), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  try {
    await adapter.viewer(remote)
  } finally {
    globalThis.fetch = original
  }
  return seen
}

test("host-derived credential references follow the host, not the repository", () => {
  assert.equal(hostRef("gitlab", "gitlab.hzlinks.net"), "GITLAB_TOKEN_GITLAB_HZLINKS_NET")
  assert.equal(hostRef("gitlab", "gitlab.com"), "GITLAB_TOKEN_GITLAB_COM")
  assert.equal(hostRef("github", "github.com"), "GITHUB_TOKEN")
  assert.equal(hostRef("github", "ghe.example.com"), "GITHUB_TOKEN_GHE_EXAMPLE_COM")
  assert.equal(hostRef("gitlab", "https://GitLab.Example.com/group/repo"), "GITLAB_TOKEN_GITLAB_EXAMPLE_COM")
  assert.equal(normalizeHost("not a host"), null)
  assert.equal(normalizeHost("https://ghe.example.com/acme/app"), "ghe.example.com")
  assert.equal(GLOBAL_REF.gitlab, "GITLAB_TOKEN")
})

test("a GitLab host's own stored token wins over its glab login and the global fallback", async () => {
  const gl = gitlabWith({ GITLAB_TOKEN_GITLAB_EXAMPLE_COM: "host-token", GITLAB_TOKEN: "global-token" })
  assert.equal(await tokenSeenByGitLab(gl, "https://gitlab.example.com/team/app.git"), "host-token")
})

test("a glab login for the host beats the global GITLAB_TOKEN fallback", async () => {
  const gl = gitlabWith({ GITLAB_TOKEN: "global-token" })
  assert.equal(await tokenSeenByGitLab(gl, "https://gitlab.example.com/team/app.git"), "glab-host-token")
})

test("the global GITLAB_TOKEN still serves hosts with no own credential", async () => {
  const gl = gitlabWith({ GITLAB_TOKEN: "global-token" })
  assert.equal(await tokenSeenByGitLab(gl, "https://gitlab.unseen.example/team/app.git"), "global-token")
})

test("a GitHub Enterprise host reads its own reference before GITHUB_TOKEN", async () => {
  const gh = githubWith({ GITHUB_TOKEN_GHE_EXAMPLE_COM: "ghe-token", GITHUB_TOKEN: "global-token" })
  assert.equal(await tokenSeenByGitHub(gh, "https://ghe.example.com/acme/app.git"), "Bearer ghe-token")
})

test("github.com keeps using the conventional GITHUB_TOKEN reference", async () => {
  const gh = githubWith({ GITHUB_TOKEN: "global-token" })
  assert.equal(await tokenSeenByGitHub(gh, "https://github.com/acme/app.git"), "Bearer global-token")
})
