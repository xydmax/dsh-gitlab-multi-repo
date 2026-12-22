import { test } from "node:test"
import assert from "node:assert/strict"
import { repositoryCheckout, resolveRepositoryChoice } from "../src/shared/repository.ts"
import type { RepositoryChoice } from "../src/shared/types.ts"

const root: RepositoryChoice = { cwd: "D:/repo", name: "repo", root: "D:/repo", kind: "root" }
const submodule: RepositoryChoice = { cwd: "D:\\repo\\apps\\web", name: "apps/web", root: "D:\\repo\\apps\\web", kind: "submodule" }
const workspace: RepositoryChoice = { cwd: "D:\\work", name: "work", root: "D:\\work", kind: "workspace" }
const child: RepositoryChoice = { cwd: "D:\\work\\app", name: "app", root: "D:\\work\\app", kind: "child" }
const missing: RepositoryChoice = { ...submodule, cwd: "D:\\repo\\missing", name: "missing", root: "D:\\repo\\missing", missing: true }
const unavailable: RepositoryChoice = { ...submodule, cwd: "D:\\repo\\linked", name: "linked", root: "D:\\repo\\linked", unavailable: "No runnable gitfile" }

test("repository chooser starts at the root repository even when it is not the session cwd spelling", () => {
  assert.equal(resolveRepositoryChoice([submodule, root], undefined), root)
  assert.equal(resolveRepositoryChoice([root, submodule], undefined), root)
})

test("a listed submodule becomes current across Windows path spellings", () => {
  assert.equal(resolveRepositoryChoice([root, submodule], "d:/REPO/apps/web/"), submodule)
})

test("only listed selectable checkouts can become current", () => {
  assert.equal(resolveRepositoryChoice([root, submodule], "D:\\repo\\other"), undefined)
  assert.equal(resolveRepositoryChoice([root, missing], missing.cwd), undefined)
  assert.equal(resolveRepositoryChoice([root, unavailable], unavailable.cwd), undefined)
})

test("no repository inventory cannot produce a current checkout", () => {
  assert.equal(resolveRepositoryChoice(undefined, undefined), undefined)
  assert.equal(resolveRepositoryChoice([], undefined), undefined)
})

test("a folder of Git repositories selects the first child checkout by default and can switch back", () => {
  assert.equal(resolveRepositoryChoice([child, workspace], undefined), child)
  assert.equal(resolveRepositoryChoice([workspace, child], undefined), child)
  assert.equal(resolveRepositoryChoice([workspace, child], workspace.cwd), workspace)
  assert.equal(resolveRepositoryChoice([workspace, child], child.cwd), child)
  assert.equal(resolveRepositoryChoice([workspace, child], "D:\\work\\missing"), undefined)
})

test("a non-Git folder with no nested Git repositories stays on the folder so it can show the empty state", () => {
  assert.equal(resolveRepositoryChoice([workspace], undefined), workspace)
})

test("the workspace folder is a display-only choice, while Git checkouts can be selected", () => {
  assert.equal(repositoryCheckout(workspace), undefined)
  assert.equal(repositoryCheckout(child), child.cwd)
  assert.equal(repositoryCheckout(root), root.cwd)
})
