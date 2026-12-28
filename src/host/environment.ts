/**
 * Resolve the directories of the session workspace's environment, for the
 * repository inventory. DSH 0.4 workspaces own an environment that may list
 * several directories; earlier versions have none, so this reads the registry
 * only when it exists and every missing piece or failure falls back to `null`,
 * which leaves the inventory at the session directory alone.
 */
export function environmentDirectories(ctx: unknown, sessionId: unknown): string[] | null {
  if (typeof sessionId !== "string" || !sessionId) return null
  try {
    const context = ctx as any
    // Optional service access: `ctx.get(name)` is available without a hard
    // inject, while the `ctx.name` property exists only for declared
    // dependencies. Try both so either registry spelling resolves.
    const registry = context?.get?.("workspaceRegistry") ?? context?.workspaceRegistry
    if (!registry?.resolveBySession || !registry?.environments?.require) return null
    const workspace = registry.resolveBySession(sessionId)
    if (!workspace?.defaultEnvironmentId) return null
    const environment = registry.environments.require(workspace.defaultEnvironmentId)
    const paths = (environment?.resources ?? [])
      .map((resource: any) => resource?.path)
      .filter((path: unknown): path is string => typeof path === "string" && !!path)
    return paths.length ? paths : null
  } catch {
    return null
  }
}
