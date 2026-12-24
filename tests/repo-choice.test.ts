import { test } from "node:test"
import assert from "node:assert/strict"
import { rememberRepoChoice, repoChoiceFor } from "../src/client/repo-choice.ts"

function withStorage(run: () => void) {
  const backing = new Map<string, string>()
  const previous = (globalThis as Record<string, unknown>).localStorage
  ;(globalThis as Record<string, unknown>).localStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => backing.clear(),
    key: () => null,
    length: 0,
  }
  try {
    run()
  } finally {
    if (previous === undefined) delete (globalThis as Record<string, unknown>).localStorage
    else (globalThis as Record<string, unknown>).localStorage = previous
  }
}

test("repo choice is remembered per session-in-a-folder", () => {
  withStorage(() => {
    // Two sessions in the same multi-repo folder each keep their own choice.
    const sessionA = JSON.stringify(["session-a", "D:/work"])
    const sessionB = JSON.stringify(["session-b", "D:/work"])
    rememberRepoChoice(sessionA, "D:/work/repo-a")
    rememberRepoChoice(sessionB, "D:/work/repo-b")
    assert.equal(repoChoiceFor(sessionA), "D:/work/repo-a")
    assert.equal(repoChoiceFor(sessionB), "D:/work/repo-b")
    // A later selection replaces, not accumulates.
    rememberRepoChoice(sessionA, "D:/work/repo-c")
    assert.equal(repoChoiceFor(sessionA), "D:/work/repo-c")
    assert.equal(repoChoiceFor(sessionB), "D:/work/repo-b")
    // An untouched scope has no choice yet.
    assert.equal(repoChoiceFor(JSON.stringify(["session-c", "D:/work"])), undefined)
  })
})

test("an explicit reset forgets the remembered choice", () => {
  withStorage(() => {
    const scope = JSON.stringify(["session-a", "D:/work"])
    rememberRepoChoice(scope, "D:/work/repo-a")
    rememberRepoChoice(scope, undefined)
    assert.equal(repoChoiceFor(scope), undefined)
  })
})

test("corrupt storage reads fall back to no choice", () => {
  withStorage(() => {
    ;(globalThis as unknown as { localStorage: Storage }).localStorage.setItem("dsh-gitlab-multi-repo.repo-choice.v1", "not json")
    assert.equal(repoChoiceFor("any"), undefined)
  })
})
