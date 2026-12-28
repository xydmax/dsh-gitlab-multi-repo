import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import { createGit } from "../src/host/git.ts"
import { environmentDirectories } from "../src/host/environment.ts"

const git = createGit({ log: () => {}, emitChanged: () => {} })

const initRepo = (dir: string) => {
  execFileSync("git", ["init", "--quiet"], { cwd: dir, stdio: "ignore" })
}

// `mkdtempSync` may return an 8.3 short-name spelling that `git rev-parse`
// does not repeat, so canonicalize the root before comparing paths.
const tempRoot = (prefix: string) => realpathSync.native(mkdtempSync(join(tmpdir(), prefix)))

test("without extra directories the inventory stays the session directory's own", async () => {
  const root = tempRoot("glp-env-none-")
  try {
    const main = join(root, "main")
    const other = join(root, "other")
    mkdirSync(join(main, "alpha"), { recursive: true })
    mkdirSync(join(other, "beta"), { recursive: true })
    initRepo(join(main, "alpha"))
    initRepo(join(other, "beta"))

    const choices = await git.repositories(main)
    assert.deepEqual(
      choices.map((choice) => [choice.name, choice.kind]),
      [["main", "workspace"], ["alpha", "child"]],
    )
    // 0.3 has no environment directories, so no entry carries an origin and the
    // menu keeps its single group and the original captions.
    assert.ok(choices.every((choice) => choice.origin === undefined))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an extra environment directory contributes its direct subfolder repositories", async () => {
  const root = tempRoot("glp-env-folder-")
  try {
    const main = join(root, "main")
    const extra = join(root, "extra")
    mkdirSync(join(main, "alpha"), { recursive: true })
    mkdirSync(join(extra, "beta"), { recursive: true })
    initRepo(join(main, "alpha"))
    initRepo(join(extra, "beta"))

    const choices = await git.repositories(main, [extra])
    const beta = choices.find((choice) => choice.name === "beta")
    assert.equal(beta?.origin, "environment")
    assert.equal(choices.find((choice) => choice.name === "main")?.origin, undefined)
    assert.deepEqual(
      choices.map((choice) => [choice.name, choice.kind]),
      [["main", "workspace"], ["alpha", "child"], ["extra", "workspace"], ["beta", "child"]],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an extra environment directory that is itself a checkout contributes that repository", async () => {
  const root = tempRoot("glp-env-repo-")
  try {
    const main = join(root, "main")
    const extra = join(root, "extra-repo")
    mkdirSync(join(main, "alpha"), { recursive: true })
    mkdirSync(extra, { recursive: true })
    initRepo(join(main, "alpha"))
    initRepo(extra)

    const choices = await git.repositories(main, [extra])
    assert.equal(choices.find((choice) => choice.name === "extra-repo")?.origin, "environment")
    assert.equal(choices.find((choice) => choice.name === "alpha")?.origin, undefined)
    assert.deepEqual(
      choices.map((choice) => [choice.name, choice.kind]),
      [["main", "workspace"], ["alpha", "child"], ["extra-repo", "child"]],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("repeated and missing environment directories produce no duplicates or phantom entries", async () => {
  const root = tempRoot("glp-env-dup-")
  try {
    const main = join(root, "main")
    const extra = join(root, "extra")
    mkdirSync(join(main, "alpha"), { recursive: true })
    mkdirSync(join(extra, "beta"), { recursive: true })
    initRepo(join(main, "alpha"))
    initRepo(join(extra, "beta"))

    const choices = await git.repositories(main, [main, extra, extra, join(root, "absent")])
    const cwds = choices.map((choice) => choice.cwd)
    assert.equal(new Set(cwds).size, cwds.length)
    assert.deepEqual(
      choices.map((choice) => [choice.name, choice.kind]),
      [["main", "workspace"], ["alpha", "child"], ["extra", "workspace"], ["beta", "child"]],
    )
    assert.ok(!choices.some((choice) => choice.name === "absent"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("environment directories resolve through a 0.4-style workspace registry", () => {
  const registry = {
    resolveBySession: (sessionId: string) =>
      sessionId === "session-1" ? { defaultEnvironmentId: "env-1" } : undefined,
    environments: {
      require: (id: string) =>
        id === "env-1"
          ? { id, resources: [{ kind: "dir", path: "D:/main" }, { kind: "dir", path: "D:/extra" }] }
          : undefined,
    },
  }
  // The optional service access form a plugin without a hard inject receives.
  const getCtx = { get: (name: string) => (name === "workspaceRegistry" ? registry : undefined) }
  assert.deepEqual(environmentDirectories(getCtx, "session-1"), ["D:/main", "D:/extra"])
  // The property form a declared dependency receives.
  assert.deepEqual(environmentDirectories({ workspaceRegistry: registry }, "session-1"), ["D:/main", "D:/extra"])
})

test("environment resolution falls back to null without an environment service", () => {
  // 0.3 has no workspaceRegistry at all, in either spelling.
  assert.equal(environmentDirectories({}, "session-1"), null)
  assert.equal(environmentDirectories(undefined, "session-1"), null)
  assert.equal(environmentDirectories({ get: () => undefined }, "session-1"), null)
  assert.equal(environmentDirectories({ get: () => { throw new Error("boom") } }, "session-1"), null)
  // A registry without the 0.4 environment surface, an unknown session, a
  // broken service and a missing session id all fall back the same way.
  assert.equal(environmentDirectories({ workspaceRegistry: {} }, "session-1"), null)
  const ctx = {
    workspaceRegistry: {
      resolveBySession: () => ({ defaultEnvironmentId: "env-1" }),
      environments: { require: () => undefined },
    },
  }
  assert.equal(environmentDirectories(ctx, "session-1"), null)
  assert.equal(environmentDirectories({ workspaceRegistry: { resolveBySession: () => { throw new Error("boom") }, environments: {} } }, "session-1"), null)
  assert.equal(environmentDirectories(ctx, ""), null)
  assert.equal(environmentDirectories(ctx, undefined), null)
  assert.equal(environmentDirectories(ctx, 42), null)
})
