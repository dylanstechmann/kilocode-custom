import { Component, Show, createEffect, on, onCleanup } from "solid-js"
import { Icon } from "@kilocode/kilo-ui/icon"
import { IconButton } from "@kilocode/kilo-ui/icon-button"
import { useLanguage } from "../../context/language"
import { useConfig } from "../../context/config"
import { ShortcutKeys } from "../shared/ShortcutKeys"

export interface SettingsSearchProps {
  query: string
  /** Increments when the host or a shortcut asks to focus the search box. */
  focusRequest: number
  listId: string
  activeId?: string
  onInput: (value: string) => void
  onClear: () => void
  onMove: (delta: number) => void
  onChoose: () => void
  onDismiss: () => void
}

function macHost(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent)
}

const SettingsSearch: Component<SettingsSearchProps> = (props) => {
  const language = useLanguage()
  const { shortcuts } = useConfig()
  let inputRef: HTMLInputElement | undefined

  // Prefer the shared keybinding source so the hint matches the real shortcut;
  // fall back to the default when the host has not forwarded it yet.
  const binding = () => shortcuts().bindings.settingsSearch ?? (macHost() ? "⌘F" : "Ctrl+F")

  createEffect(
    on(
      () => props.focusRequest,
      (request) => {
        if (!request) return
        // Kobalte focus handling and the VS Code panel reveal can steal focus
        // shortly after the shortcut fires, so retry like the chat search does.
        let cancelled = false
        let raf1: number | undefined
        let raf2: number | undefined
        let t0: ReturnType<typeof setTimeout> | undefined
        let t50: ReturnType<typeof setTimeout> | undefined
        const focus = () => {
          if (!cancelled) inputRef?.focus({ preventScroll: true })
        }
        focus()
        queueMicrotask(focus)
        raf1 = requestAnimationFrame(() => {
          focus()
          raf2 = requestAnimationFrame(focus)
          t0 = setTimeout(focus, 0)
          t50 = setTimeout(focus, 50)
        })
        onCleanup(() => {
          cancelled = true
          if (raf1 !== undefined) cancelAnimationFrame(raf1)
          if (raf2 !== undefined) cancelAnimationFrame(raf2)
          if (t0 !== undefined) clearTimeout(t0)
          if (t50 !== undefined) clearTimeout(t50)
        })
      },
    ),
  )

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault()
      event.stopPropagation()
      props.onMove(1)
      return
    }
    if (event.key === "ArrowUp") {
      event.preventDefault()
      event.stopPropagation()
      props.onMove(-1)
      return
    }
    if (event.key === "Enter") {
      event.preventDefault()
      event.stopPropagation()
      const hasActive = Boolean(props.activeId)
      props.onChoose()
      if (hasActive) inputRef?.blur()
      return
    }
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      props.onDismiss()
      inputRef?.blur()
    }
  }

  return (
    <div data-component="settings-search" data-open={props.query.length > 0}>
      <div
        data-slot="settings-search-box"
        title={language.t("settings.search.placeholder")}
        onClick={() => inputRef?.focus()}
      >
        <Icon name="magnifying-glass" size="small" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          aria-expanded={props.query.trim().length > 0}
          aria-controls={props.listId}
          aria-activedescendant={props.activeId}
          aria-label={language.t("settings.search.placeholder")}
          placeholder={language.t("settings.search.placeholder")}
          value={props.query}
          onInput={(event) => props.onInput(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <Show
          when={props.query.length > 0}
          fallback={
            <span data-slot="settings-search-shortcut">
              <ShortcutKeys binding={binding()} />
            </span>
          }
        >
          <IconButton
            icon="close"
            size="small"
            variant="ghost"
            aria-label={language.t("settings.search.clear")}
            onClick={() => {
              props.onClear()
              inputRef?.focus()
            }}
          />
        </Show>
      </div>
    </div>
  )
}

export default SettingsSearch
