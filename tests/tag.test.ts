import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGit } from "../src/host/git.ts"

const runGit = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

test("createTag creates lightweight and annotated tags, validates input, and can push to the configured remote", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-tag-test-"))
  const repo = join(root, "repo")
  const bare = join(root, "origin.git")
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "tag-test@example.com"])
    runGit(repo, ["config", "user.name", "Tag Test"])
    writeFileSync(join(repo, "file.txt"), "one\n")
    runGit(repo, ["add", "file.txt"])
    runGit(repo, ["commit", "-m", "first"])
    const first = runGit(repo, ["rev-parse", "HEAD"])
    writeFileSync(join(repo, "file.txt"), "two\n")
    runGit(repo, ["commit", "-am", "second"])
    const second = runGit(repo, ["rev-parse", "HEAD"])
    runGit(repo, ["remote", "add", "origin", bare])

    const git = createGit({ log: () => {}, emitChanged: () => {} })

    const annotated = await git.createTag({ cwd: repo, name: "v0.3.0", message: "release notes", target: first, push: false })
    assert.deepEqual(annotated, { name: "v0.3.0", sha: first, pushed: false })
    assert.equal(runGit(repo, ["cat-file", "-t", "refs/tags/v0.3.0"]), "tag")
    assert.equal(runGit(repo, ["rev-list", "-n1", "refs/tags/v0.3.0"]), first)
    assert.match(runGit(repo, ["tag", "-n", "v0.3.0"]), /release notes/)

    const lightweight = await git.createTag({ cwd: repo, name: "v0.3.1", target: "HEAD", push: false })
    assert.deepEqual(lightweight, { name: "v0.3.1", sha: second, pushed: false })
    assert.equal(runGit(repo, ["cat-file", "-t", "refs/tags/v0.3.1"]), "commit")

    const pushed = await git.createTag({ cwd: repo, name: "v0.4.0", message: "published", target: second, push: true })
    assert.deepEqual(pushed, { name: "v0.4.0", sha: second, pushed: true })
    assert.equal(runGit(bare, ["rev-list", "-n1", "refs/tags/v0.4.0"]), second)

    await assert.rejects(() => git.createTag({ cwd: repo, name: "bad name", target: "HEAD" }), /not a valid tag name/)
    await assert.rejects(() => git.createTag({ cwd: repo, name: "v0.3.0", target: "HEAD" }), /already exists/)
    await assert.rejects(() => git.createTag({ cwd: repo, name: "v9.9.9", target: "does-not-exist" }), /not a commit/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
