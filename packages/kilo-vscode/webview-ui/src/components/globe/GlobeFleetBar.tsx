import { For, Show, createMemo, createSignal, createUniqueId, type Component } from "solid-js"
import { Button } from "@kilocode/kilo-ui/button"
import { TextField } from "@kilocode/kilo-ui/text-field"
import { Tooltip } from "@kilocode/kilo-ui/tooltip"
import type {
  FleetDatabaseActionInput,
  FleetJobSnapshot,
  MaintenanceQueueSnapshot,
  VectorDatabaseEntry,
} from "../../types/messages"
import { formatDiskBytesTitle } from "./globe-helpers"
import {
  diskTotalsLine,
  dismissJobId,
  finishedJobBanner,
  fleetCleanAllInput,
  fleetIndexAllInput,
  fleetIndexMissingInput,
  jobProfileText,
  jobView,
  maintenanceSummary,
  missingOrPartialFolderPaths,
  resolvePriorityInput,
  visibleFinishedJobs,
  type FleetProfileFilter,
} from "./globe-fleet"

interface Props {
  databases: () => VectorDatabaseEntry[]
  subfolders: () => string[]
  subfoldersLoaded: () => boolean
  profile: () => FleetProfileFilter | undefined
  tabIncludePaths: () => string[]
  fleet: () => FleetJobSnapshot[]
  maintenance: () => MaintenanceQueueSnapshot
  activeMaintenanceCount: () => number
  totals: () => {
    totalDiskBytes: number
    workspaceDiskBytes?: number
    snapshotDiskBytes?: number
    externalDiskBytes?: number
    reclaimableBytes?: number
  }
  busy: () => boolean
  onFleetAction: (input: FleetDatabaseActionInput) => void
  onNotice: (text: string) => void
}

const GlobeFleetBar: Component<Props> = (props) => {
  const bodyId = createUniqueId()
  const [open, setOpen] = createSignal(true)
  const [priorityDraft, setPriorityDraft] = createSignal<string | undefined>(undefined)
  const [dismissedIds, setDismissedIds] = createSignal<ReadonlySet<string>>(new Set<string>())

  const priority = createMemo(() => resolvePriorityInput(priorityDraft(), props.tabIncludePaths()))
  const priorityError = createMemo(() => {
    const p = priority()
    return p.ok ? undefined : p.error
  })
  const priorityPaths = createMemo(() => {
    const p = priority()
    return p.ok ? p.priorityPaths : undefined
  })
  const missingCount = createMemo(
    () => missingOrPartialFolderPaths(props.databases(), props.subfolders(), props.profile()).length,
  )
  const runningJobs = createMemo(() => props.fleet().filter((job) => job.state === "running"))
  const finishedJobs = createMemo(() => visibleFinishedJobs(props.fleet(), dismissedIds()))
  const maintText = createMemo(() => maintenanceSummary(props.maintenance(), props.activeMaintenanceCount()))
  const totalsLine = createMemo(() => diskTotalsLine(props.totals()))
  const headerMeta = createMemo(() => {
    const running = runningJobs().length
    const maint = props.maintenance().running + props.maintenance().queued
    if (running === 0 && maint === 0) return "Idle"
    return `${running} fleet running · ${maint} maintenance active`
  })
  const indexMissingTip = createMemo(() => {
    if (!props.subfoldersLoaded()) return "Loading workspace folders…"
    return missingCount() === 0
      ? "All known workspace folders are complete with no error folders and no missing folder databases."
      : `Queues incremental index for ${missingCount()} missing, partial, or error folder(s) only, without scanning the root fallback database. Uses the active workspace embedding profile.`
  })

  const submitIndexMissing = () => {
    if (!props.subfoldersLoaded()) {
      props.onNotice("Loading workspace folders…")
      return
    }
    const pri = priority()
    if (!pri.ok) {
      props.onNotice(pri.error)
      return
    }
    const input = fleetIndexMissingInput(props.databases(), props.subfolders(), pri.priorityPaths, props.profile())
    if (!input) {
      props.onNotice("No missing or partial folders to index.")
      return
    }
    props.onFleetAction(input)
  }

  const submitIndexAll = () => {
    const pri = priority()
    if (!pri.ok) {
      props.onNotice(pri.error)
      return
    }
    props.onFleetAction(fleetIndexAllInput(pri.priorityPaths, props.profile()))
  }

  const submitCleanAll = () => {
    props.onFleetAction(fleetCleanAllInput(props.profile()))
  }

  const submitCancelAll = () => {
    props.onFleetAction({ action: "cancel" })
  }

  return (
    <section class="globe-fleet-bar" aria-label="Workspace fleet indexing">
      <div class="globe-fleet-header">
        <Button
          size="small"
          variant="ghost"
          class="globe-fleet-toggle"
          aria-expanded={open()}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
        >
          <span class="globe-fleet-caret" aria-hidden="true">
            {open() ? "▾" : "▸"}
          </span>
          <span>Fleet Controls</span>
        </Button>
        <span class="globe-fleet-header-meta">{headerMeta()}</span>
      </div>

      <div id={bodyId} class="globe-fleet-body" hidden={!open()}>
        <div class="globe-fleet-totals" title={formatDiskBytesTitle(props.totals().totalDiskBytes)}>
          {totalsLine()}
        </div>

        <div class="globe-fleet-priority">
          <TextField
            label="Priority folders (comma-separated)"
            value={priorityDraft() ?? props.tabIncludePaths().join(", ")}
            description="Workspace-relative folders prioritized by Index buttons. Defaults to active tab scope; leave blank for none."
            placeholder="e.g. packages/opencode, packages/kilo-vscode"
            error={priorityError()}
            validationState={priorityError() ? "invalid" : "valid"}
            onInput={(e: InputEvent) => setPriorityDraft((e.currentTarget as HTMLInputElement).value)}
          />
          <Show when={priorityDraft() !== undefined}>
            <div class="globe-fleet-priority-reset">
              <Button size="small" variant="ghost" onClick={() => setPriorityDraft(undefined)}>
                Reset to Tab Folders
              </Button>
            </div>
          </Show>
        </div>

        <div class="globe-fleet-actions">
          <Tooltip value={indexMissingTip()} placement="top">
            <Button
              size="small"
              variant="primary"
              disabled={!props.subfoldersLoaded() || props.busy() || Boolean(priorityError()) || missingCount() === 0}
              onClick={submitIndexMissing}
            >
              Index Missing & Partial
            </Button>
          </Tooltip>

          <Tooltip
            value="Queues incremental index for all workspace folders (folder databases only, without scanning or rebuilding the root fallback database). Uses the active workspace embedding profile."
            placement="top"
          >
            <Button
              size="small"
              variant="secondary"
              disabled={props.busy() || Boolean(priorityError())}
              onClick={submitIndexAll}
            >
              Index All Folders
            </Button>
          </Tooltip>

          <Tooltip
            value="Prune stale entries and compact without deleting databases (non-retiring; workers stay live). Applies to existing non-root folder databases matching the active embedding profile; root database is not touched."
            placement="top"
          >
            <Button size="small" variant="secondary" disabled={props.busy()} onClick={submitCleanAll}>
              Clean & Compact All
            </Button>
          </Tooltip>

          <Tooltip
            value="Cancel all running and queued fleet indexing and maintenance jobs for this workspace (aborts active items via cancellation signal; databases are kept)."
            placement="top"
          >
            <Button size="small" variant="secondary" onClick={submitCancelAll}>
              Cancel Queue
            </Button>
          </Tooltip>
        </div>

        <Show when={maintText()}>
          {(text) => (
            <div class="globe-fleet-maint" role="status">
              Maintenance: {text()}
            </div>
          )}
        </Show>

        <For each={runningJobs()}>
          {(job) => {
            const view = createMemo(() => jobView(job))
            return (
              <div class="globe-fleet-job" data-job-id={job.id}>
                <div class="globe-fleet-job-head">
                  <div class="globe-fleet-job-title">
                    <strong>{view().actionLabel}</strong>
                    <span class="globe-fleet-counts">{view().countsText}</span>
                  </div>
                  <Button
                    size="small"
                    variant="secondary"
                    title="Cancel this fleet job (stops its running and queued folders)."
                    onClick={() => props.onFleetAction({ action: "cancel", jobId: job.id })}
                  >
                    Cancel
                  </Button>
                </div>
                <div
                  class="globe-progress"
                  role="progressbar"
                  aria-label={`Fleet progress: ${view().actionLabel}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={view().percent}
                >
                  <div class="globe-progress-bar" style={{ width: `${view().percent}%` }} />
                </div>
                <div class="globe-fleet-job-lines">
                  <div class="globe-fleet-line">Active: {view().activeText}</div>
                  <div class="globe-fleet-line">Queue: {view().queueText}</div>
                  <div class="globe-fleet-line globe-fleet-profile">{jobProfileText(job)}</div>
                  <Show when={view().rootFallbackText || view().reclaimedText || view().failedText}>
                    <div class="globe-fleet-chips">
                      <Show when={view().rootFallbackText}>
                        {(text) => <span class="globe-fleet-pill globe-fleet-pill--root">{text()}</span>}
                      </Show>
                      <Show when={view().reclaimedText}>
                        {(text) => <span class="globe-fleet-pill globe-fleet-pill--reclaim">{text()}</span>}
                      </Show>
                      <Show when={view().failedText}>
                        {(text) => <span class="globe-fleet-pill globe-fleet-pill--error">{text()}</span>}
                      </Show>
                    </div>
                  </Show>
                </div>
                <Show when={view().errors.length > 0}>
                  <div class="globe-fleet-errors">
                    <For each={view().errors}>
                      {(err) => (
                        <div class="globe-fleet-error-line">
                          {err.label}: {err.message}
                        </div>
                      )}
                    </For>
                    <Show when={view().errorsMoreText}>{(more) => <div class="globe-fleet-hint">{more()}</div>}</Show>
                  </div>
                </Show>
              </div>
            )
          }}
        </For>

        <For each={finishedJobs()}>
          {(job) => {
            const banner = createMemo(() => finishedJobBanner(job))
            return (
              <div
                class={`globe-fleet-finished globe-fleet-finished--${banner().tone}`}
                role="status"
                data-job-id={job.id}
              >
                <div class="globe-fleet-finished-text">
                  <strong>{banner().heading}</strong>
                  <span>{banner().detail}</span>
                </div>
                <Button
                  size="small"
                  variant="ghost"
                  aria-label={`Dismiss ${banner().heading} summary`}
                  onClick={() => setDismissedIds((prev) => dismissJobId(prev, job.id))}
                >
                  Dismiss
                </Button>
              </div>
            )
          }}
        </For>
      </div>
    </section>
  )
}

export default GlobeFleetBar
