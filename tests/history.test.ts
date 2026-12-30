import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGit } from "../src/host/git.ts"

const runGit = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

test("local-scope history ignores stale upstream refs instead of returning an empty history", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-history-test-"))
  const repo = join(root, "repo")
  const bare = join(root, "origin.git")
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    execFileSync("git", ["init", "--bare", bare], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "history-test@example.com"])
    runGit(repo, ["config", "user.name", "History Test"])
    writeFileSync(join(repo, "file.txt"), "one\n")
    runGit(repo, ["add", "file.txt"])
    runGit(repo, ["commit", "-m", "first"])
    const first = runGit(repo, ["rev-parse", "HEAD"])

    runGit(repo, ["remote", "add", "origin", bare])
    runGit(repo, ["push", "-u", "origin", "main"])

    // A branch with a configured upstream whose remote-tracking ref is gone:
    // exactly the shape that made `git log ... --branches @upstream` fail.
    runGit(repo, ["checkout", "-b", "orphan-upstream"])
    writeFileSync(join(repo, "file.txt"), "orphan\n")
    runGit(repo, ["commit", "-am", "orphan commit"])
    runGit(repo, ["config", "branch.orphan-upstream.remote", "origin"])
    runGit(repo, ["config", "branch.orphan-upstream.merge", "refs/heads/deleted-branch"])
    runGit(repo, ["checkout", "main"])

    const git = createGit({ log: () => {}, emitChanged: () => {} })
    const history = await git.log({ cwd: repo, limit: 50, scope: "local" })
    assert.equal(history.length, 2)
    assert.ok(history.some((commit) => commit.hash === first), "main commit is in local history")
    assert.ok(history.some((commit) => commit.subject === "orphan commit"), "unpushed branch commit is in local history")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("a commit file diff compares against the commit's parent, not the working tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-commit-diff-test-"))
  const repo = join(root, "repo")
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "diff-test@example.com"])
    runGit(repo, ["config", "user.name", "Diff Test"])
    writeFileSync(join(repo, "note.txt"), "before\n")
    runGit(repo, ["add", "note.txt"])
    runGit(repo, ["commit", "-m", "first"])
    const parent = runGit(repo, ["rev-parse", "HEAD"])

    writeFileSync(join(repo, "note.txt"), "after\n")
    runGit(repo, ["commit", "-am", "second"])
    const commit = runGit(repo, ["rev-parse", "HEAD"])
    // Later working-tree change must not affect the committed diff.
    writeFileSync(join(repo, "note.txt"), "working\n")

    const git = createGit({ log: () => {}, emitChanged: () => {} })
    const patch = await git.diff({ cwd: repo, path: "note.txt", staged: false, untracked: false, commit })
    assert.match(patch, /-before/)
    assert.match(patch, /\+after/)
    assert.doesNotMatch(patch, /working/)

    // Root commit: every file is shown as added.
    const first = await git.diff({ cwd: repo, path: "note.txt", staged: false, untracked: false, commit: parent })
    assert.match(first, /\+before/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("an untracked directory is listed file by file in the overview", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-untracked-test-"))
  const repo = join(root, "repo")
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "untracked-test@example.com"])
    runGit(repo, ["config", "user.name", "Untracked Test"])
    writeFileSync(join(repo, "tracked.txt"), "one\n")
    runGit(repo, ["add", "tracked.txt"])
    runGit(repo, ["commit", "-m", "first"])

    mkdirSync(join(repo, "docs", "stories"), { recursive: true })
    writeFileSync(join(repo, "docs", "stories", "a.feature"), "Feature: A\n")
    writeFileSync(join(repo, "docs", "stories", "b.feature"), "Feature: B\n")
    writeFileSync(join(repo, "docs", "stories", "c.feature"), "Feature: C\n")

    const git = createGit({ log: () => {}, emitChanged: () => {} })
    const overview = await git.overview({ cwd: repo })
    const untracked = overview.files.filter((file) => file.untracked).map((file) => file.path)
    assert.deepEqual(untracked.sort(), ["docs/stories/a.feature", "docs/stories/b.feature", "docs/stories/c.feature"])

    const patch = await git.diff({ cwd: repo, path: "docs/stories/b.feature", staged: false, untracked: true })
    assert.match(patch, /Feature: B/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
