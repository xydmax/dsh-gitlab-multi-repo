import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGitLab } from "../src/host/gitlab.ts"

const dir = join(tmpdir(), `dsh-glab-config-test-${process.pid}`)

before(async () => {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, "config.yml"), [
    "# glab auth login writes one block per host (its YAML is indented by four spaces)",
    "gitlab:",
    "    host: gitlab.example.com",
    "hosts:",
    "    gitlab.example.com:",
    "        api_protocol: https",
    "        token: example-token",
    "    gitlab.com:",
    "        api_protocol: https",
    "        token:",
    "        # an empty token key is not a login",
    "    gitlab.other.example:",
    "        token: other-token",
    ""].join("\n"))
  process.env.GLAB_CONFIG_DIR = dir
})

after(async () => {
  delete process.env.GLAB_CONFIG_DIR
  await rm(dir, { recursive: true, force: true })
})

function adapter() {
  return createGitLab({
    log: () => {},
    config: {},
    reasonOf: () => undefined,
    setReason: () => {},
    itemChanged: () => {},
    runChanged: () => {},
    inboxChanged: () => {},
  })
}

test("glab CLI logins surface as account sources, per host, without token values", async () => {
  const gl = adapter()
  const sources = await gl.authSources()
  assert.deepEqual([...sources.cliHosts].sort(), ["gitlab.example.com", "gitlab.other.example"])
  assert.equal(sources.config, false)
  assert.equal(sources.tokenEnv, null)
  assert.deepEqual(sources.env, [])
})

test("a host-specific glab token resolves without shelling out to glab", async () => {
  const gl = adapter()
  const remote = {
    name: "origin",
    provider: "gitlab" as const,
    host: "gitlab.example.com",
    path: "team/app",
    owner: "team",
    repo: "app",
    web: "https://gitlab.example.com/team/app",
    apiBase: "https://gitlab.example.com/api/v4",
    scheme: "https" as const,
  }
  // The viewer request carries the token from the fixture config, not from glab or the environment.
  let seen = ""
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (url: any, init: any) => {
    seen = String(init?.headers?.["PRIVATE-TOKEN"] ?? "")
    return new Response(JSON.stringify({ id: 1, username: "yang", name: "Yang" }), { status: 200, headers: { "content-type": "application/json" } })
  }) as typeof fetch
  try {
    const viewer = await gl.viewer(remote)
    assert.equal(viewer.username, "yang")
    assert.equal(seen, "example-token")
  } finally {
    globalThis.fetch = originalFetch
  }
})
