import { Tag } from "@kilocode/kilo-ui/tag"
import { Component, JSX, Show, createEffect, createUniqueId } from "solid-js"

const SettingsRow: Component<{
  title: string
  description?: string
  titleId?: string
  descriptionId?: string
  tag?: () => string | undefined
  last?: boolean
  children: JSX.Element
}> = (props) => {
  const generatedTitleId = createUniqueId()
  const resolvedTitleId = () => props.titleId ?? generatedTitleId
  let inputSlotRef: HTMLDivElement | undefined

  // Give any unlabeled native/custom form control inside this row a programmatic
  // accessible name pointing to the row title.
  createEffect(() => {
    const id = resolvedTitleId()
    const slot = inputSlotRef
    if (!slot) return
    const controls = slot.querySelectorAll<HTMLElement>(
      'input:not([type="hidden"]), select, textarea, button[role="combobox"], [data-slot="select-select-trigger"]',
    )
    for (const control of controls) {
      if (control.getAttribute("aria-label") || control.getAttribute("aria-labelledby")) continue
      const controlId = control.id
      if (controlId) {
        const escaped =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(controlId)
            : controlId.replace(/["\\]/g, "\\$&")
        if (slot.querySelector(`label[for="${escaped}"]`)) continue
      }
      control.setAttribute("aria-labelledby", id)
    }
  })

  return (
    <div
      data-slot="settings-row"
      data-search-label={props.title}
      style={{
        "margin-bottom": props.last ? "0" : "8px",
        "padding-bottom": props.last ? "0" : "8px",
        "border-bottom": props.last ? "none" : "1px solid var(--border-weak-base)",
        ...(props.description === null || props.description === undefined ? { "align-items": "center" } : {}),
      }}
    >
      <div data-slot="settings-row-label">
        <div
          id={resolvedTitleId()}
          data-slot="settings-row-label-title"
          style={{
            display: "flex",
            "align-items": "center",
            gap: "6px",
            "flex-wrap": "wrap",
            ...(props.description === null || props.description === undefined ? { "margin-bottom": "0" } : {}),
          }}
        >
          <span>{props.title}</span>
          <Show when={props.tag?.()}>{(tag) => <Tag>{tag()}</Tag>}</Show>
        </div>
        {props.description !== null && props.description !== undefined && (
          <div id={props.descriptionId} data-slot="settings-row-label-subtitle">
            {props.description}
          </div>
        )}
      </div>
      <div ref={inputSlotRef} data-slot="settings-row-input">
        {props.children}
      </div>
    </div>
  )
}

export default SettingsRow
