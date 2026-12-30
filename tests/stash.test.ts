import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGit } from "../src/host/git.ts"

const runGit = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
const write = (cwd: string, name: string, text: string) => writeFileSync(join(cwd, name), text)

test("stash list, show, apply, drop and pop describe and manage the stash stack", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-stash-test-"))
  const repo = join(root, "repo")
  try {
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "stash-test@example.com"])
    runGit(repo, ["config", "user.name", "Stash Test"])
    write(repo, "tracked.txt", "one\n")
    runGit(repo, ["add", "tracked.txt"])
    runGit(repo, ["commit", "-m", "first"])

    const git = createGit({ log: () => {}, emitChanged: () => {} })

    // Stash with a message: tracked edit plus an untracked file.
    write(repo, "tracked.txt", "wip one\n")
    write(repo, "untracked.txt", "extra\n")
    await git.stash({ cwd: repo, message: "wip one" })

    const first = await git.stashList({ cwd: repo })
    assert.equal(first.length, 1)
    assert.equal(first[0].ref, "stash@{0}")
    assert.equal(first[0].branch, "main")
    assert.equal(first[0].message, "wip one")
    assert.ok(first[0].hash.length >= 7)
    assert.ok(first[0].date > 0)

    const overviewAfterStash = await git.overview({ cwd: repo })
    assert.equal(overviewAfterStash?.stashes, 1)
    assert.equal(overviewAfterStash?.files.length, 0)

    const patch = await git.stashShow({ cwd: repo, ref: "stash@{0}" })
    assert.match(patch, /wip one/)
    assert.match(patch, /extra/)

    // A second stash lands on top of the first.
    write(repo, "tracked.txt", "wip two\n")
    await git.stash({ cwd: repo, message: "wip two" })
    const second = await git.stashList({ cwd: repo })
    assert.equal(second.length, 2)
    assert.equal(second[0].ref, "stash@{0}")
    assert.equal(second[0].message, "wip two")
    assert.equal(second[1].ref, "stash@{1}")
    assert.equal(second[1].message, "wip one")

    // Apply keeps the stash in the stack while restoring the files.
    await git.stashApply({ cwd: repo, ref: "stash@{1}" })
    assert.equal((await git.stashList({ cwd: repo })).length, 2)
    const applied = (await git.overview({ cwd: repo }))?.files.map((file) => file.path)
    assert.ok(applied?.includes("tracked.txt"))
    runGit(repo, ["checkout", "--", "tracked.txt"])
    rmSync(join(repo, "untracked.txt"), { force: true })

    // Drop removes only the named entry.
    await git.stashDrop({ cwd: repo, ref: "stash@{1}" })
    const afterDrop = await git.stashList({ cwd: repo })
    assert.equal(afterDrop.length, 1)
    assert.equal(afterDrop[0].message, "wip two")

    // Pop without a ref still restores the newest entry (older callers rely on this).
    await git.stashPop({ cwd: repo })
    const afterPop = await git.stashList({ cwd: repo })
    assert.equal(afterPop.length, 0)
    assert.equal((await git.overview({ cwd: repo }))?.stashes, 0)
    assert.match((await git.overview({ cwd: repo }))?.files.map((file) => file.path).join("\n") ?? "", /tracked\.txt/)

    // A stash with no message keeps git's default "WIP on" subject and is still parsed.
    write(repo, "tracked.txt", "wip three\n")
    await git.stash({ cwd: repo })
    const defaults = await git.stashList({ cwd: repo })
    assert.equal(defaults.length, 1)
    assert.equal(defaults[0].branch, "main")
    assert.ok(defaults[0].message.length > 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("stash commands reject anything that is not a stash@{N} reference", async () => {
  const root = mkdtempSync(join(tmpdir(), "dsh-stash-ref-"))
  const repo = join(root, "repo")
  try {
    mkdirSync(repo)
    execFileSync("git", ["init", "-b", "main", repo], { stdio: "ignore" })
    runGit(repo, ["config", "user.email", "stash-test@example.com"])
    runGit(repo, ["config", "user.name", "Stash Test"])
    write(repo, "file.txt", "one\n")
    runGit(repo, ["add", "file.txt"])
    runGit(repo, ["commit", "-m", "first"])
    write(repo, "file.txt", "dirty\n")
    await createGit({ log: () => {}, emitChanged: () => {} }).stash({ cwd: repo })

    const git = createGit({ log: () => {}, emitChanged: () => {} })
    await assert.rejects(() => git.stashPop({ cwd: repo, ref: "stash@{x}" }), /not a stash reference/)
    await assert.rejects(() => git.stashDrop({ cwd: repo, ref: "HEAD" }), /not a stash reference/)
    await assert.rejects(() => git.stashApply({ cwd: repo, ref: "refs/heads/main" }), /not a stash reference/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
