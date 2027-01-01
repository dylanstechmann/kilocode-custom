import { Show, type Component } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import type { VectorDatabaseEntry } from "../../types/messages"
import { cardActionTooltip, cardButtonDisabled } from "./globe-fleet"

type CardAction = "start" | "pause" | "rescan" | "compact" | "prune" | "clear" | "delete"

interface Props {
  db: VectorDatabaseEntry
  active: () => boolean
  busy: () => boolean
  confirmKey: () => string | null
  onRun: (id: string, action: CardAction) => void
  onUse: (db: VectorDatabaseEntry) => void
  onCancelConfirm: () => void
}

function deleteText(kind: VectorDatabaseEntry["kind"], confirming: boolean): string {
  if (!confirming) return "Delete"
  return kind === "virtual" ? "Confirm Remove?" : "Confirm Delete?"
}

const GlobeCardActions: Component<Props> = (props) => {
  const external = () => props.db.inWorkspace === false
  const disabled = (action: Parameters<typeof cardButtonDisabled>[1]) =>
    cardButtonDisabled(props.db, action, props.busy())
  const clearConfirming = () => !external() && props.confirmKey() === `${props.db.id}:clear`
  const deleteConfirming = () => !external() && props.confirmKey() === `${props.db.id}:delete`
  const pauseVisible = () => props.db.status.state === "In Progress"
  const startVisible = () => props.db.status.state !== "In Progress" && props.db.kind !== "physical"
  const unitControlsVisible = () => props.db.kind !== "physical"

  return (
    <div class="globe-card-actions">
      <Button
        size="small"
        variant={props.active() || external() ? "secondary" : "primary"}
        disabled={disabled("use")}
        title={cardActionTooltip(props.db, "use")}
        onClick={() => props.onUse(props.db)}
      >
        {props.active() ? "Active in This Tab" : "Use in This Tab"}
      </Button>

      <Show when={pauseVisible()}>
        <Button
          size="small"
          variant="secondary"
          disabled={disabled("pause")}
          title={cardActionTooltip(props.db, "pause")}
          onClick={() => props.onRun(props.db.id, "pause")}
        >
          Pause
        </Button>
      </Show>

      <Show when={startVisible()}>
        <Button
          size="small"
          variant="secondary"
          disabled={disabled("start")}
          title={cardActionTooltip(props.db, "start")}
          onClick={() => props.onRun(props.db.id, "start")}
        >
          Start
        </Button>
      </Show>

      <Show when={unitControlsVisible()}>
        <Button
          size="small"
          variant="secondary"
          disabled={disabled("rescan")}
          title={cardActionTooltip(props.db, "rescan")}
          onClick={() => props.onRun(props.db.id, "rescan")}
        >
          Re-scan
        </Button>
      </Show>

      <Button
        size="small"
        variant="secondary"
        disabled={disabled("compact")}
        title={cardActionTooltip(props.db, "compact")}
        onClick={() => props.onRun(props.db.id, "compact")}
      >
        Compact
      </Button>

      <Button
        size="small"
        variant="secondary"
        disabled={disabled("prune")}
        title={cardActionTooltip(props.db, "prune")}
        onClick={() => props.onRun(props.db.id, "prune")}
      >
        Prune
      </Button>

      <Show when={unitControlsVisible()}>
        <Button
          size="small"
          variant="secondary"
          class={clearConfirming() ? "globe-btn-danger" : undefined}
          disabled={disabled("clear")}
          title={cardActionTooltip(props.db, "clear")}
          onClick={() => props.onRun(props.db.id, "clear")}
        >
          {clearConfirming() ? "Confirm Clear?" : "Clear"}
        </Button>
        <Show when={clearConfirming()}>
          <Button size="small" variant="secondary" onClick={() => props.onCancelConfirm()}>
            Cancel
          </Button>
        </Show>
      </Show>

      <Button
        size="small"
        variant="secondary"
        class={deleteConfirming() ? "globe-btn-danger" : undefined}
        disabled={disabled("delete")}
        title={cardActionTooltip(props.db, "delete")}
        onClick={() => props.onRun(props.db.id, "delete")}
      >
        {deleteText(props.db.kind, deleteConfirming())}
      </Button>
      <Show when={external()}>
        <span class="globe-external-note">External database — actions disabled</span>
      </Show>
      <Show when={deleteConfirming()}>
        <Button size="small" variant="secondary" onClick={() => props.onCancelConfirm()}>
          Cancel
        </Button>
      </Show>
    </div>
  )
}

export default GlobeCardActions
