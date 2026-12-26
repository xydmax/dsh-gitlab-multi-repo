import { useSyncExternalStore } from "react"
import { Button, Modal } from "./ui"
import { t } from "./i18n"

export interface ConfirmRequest {
  title: string
  description?: string
  confirm?: string
  danger?: boolean
}

interface PendingConfirm extends ConfirmRequest {
  resolve: (ok: boolean) => void
}

let pending: PendingConfirm | undefined
const listeners = new Set<() => void>()

function set(next: PendingConfirm | undefined) {
  pending = next
  listeners.forEach((listener) => listener())
}

/**
 * Promise-based replacement for `window.confirm`: the request renders in the panel's own
 * modal design language through `<ConfirmHost />`, which index.tsx mounts once next to the
 * toast host so it is available on every page. With no host mounted — in unit tests, or if
 * the panel is not installed — it falls back to `window.confirm` with the plain text.
 */
export function confirmDialog(request: ConfirmRequest): Promise<boolean> {
  if (listeners.size === 0) {
    const text = [request.title, request.description].filter(Boolean).join("\n")
    return Promise.resolve(window.confirm(text))
  }
  return new Promise((resolve) => set({ ...request, resolve }))
}

function settle(ok: boolean) {
  const current = pending
  set(undefined)
  current?.resolve(ok)
}

export function usePendingConfirm(): PendingConfirm | undefined {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => pending,
    () => pending,
  )
}

/** Renders the pending confirmDialog() request; mount once per plugin, beside the toasts. */
export function ConfirmHost() {
  const current = usePendingConfirm()
  return (
    <Modal open={!!current} title={current?.title ?? ""} onClose={() => settle(false)} footer={
      <>
        <Button variant="ghost" onClick={() => settle(false)}>{t("Cancel")}</Button>
        <Button variant={current?.danger ? "danger" : "primary"} onClick={() => settle(true)}>
          {current?.confirm ?? t("Confirm")}
        </Button>
      </>
    }>
      {current?.description ? <div className="glp-dim glp-wrap">{current.description}</div> : null}
    </Modal>
  )
}
