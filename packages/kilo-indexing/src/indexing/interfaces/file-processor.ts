import type { PointStruct } from "./vector-store"
import type { Disposable, Emitter } from "../runtime"
import type { IndexingTelemetryMode } from "./telemetry"
import type { WorktreeOverlay } from "../worktree-overlay"

export interface ICodeParser {
  parseFile(
    filePath: string,
    options?: {
      minBlockLines?: number
      maxBlockLines?: number
      content?: string
      fileHash?: string
    },
  ): Promise<CodeBlock[]>
}

export type ScanDirectoryOptions = {
  /** Resume an interrupted partial scan (deletes potential orphan chunks for uncached files). */
  resume?: boolean
  /** Collection was freshly created or cleared before this scan. */
  fresh?: boolean
  /** Called while the scan waits for a free worker-wide scan slot; `ahead` is how many scans are in front. */
  onQueued?: (ahead: number) => void
}

export interface DirectoryScanResult {
  stats: {
    processed: number
    skipped: number
  }
  totalBlockCount: number
  /** Number of distinct files whose embedding/upsert batch failed (entry.failed); excludes read/parse failures and 0-block files. */
  failedEmbeddingFiles?: number
  /** Sanitized first batch failure message (<=300 chars, credentials stripped). */
  firstEmbeddingError?: string
}

export interface IDirectoryScanner {
  scanDirectory(
    directory: string,
    onError?: (error: Error) => void,
    onFilesIndexed?: (indexedCount: number) => void,
    onFileParsed?: () => void,
    mode?: IndexingTelemetryMode,
    options?: ScanDirectoryOptions,
  ): Promise<DirectoryScanResult>

  updateBatchSegmentThreshold(newThreshold: number): void
}

export interface IFileWatcher extends Disposable {
  initialize(): Promise<void>
  updateBatchSegmentThreshold(newThreshold: number): void
  setCollecting(collecting: boolean): void
  setOverlay?(overlay?: WorktreeOverlay): void
  shutdown?(): Promise<void>

  readonly onDidStartBatchProcessing: Emitter<string[]>
  readonly onBatchProgressUpdate: Emitter<{
    processedInBatch: number
    totalInBatch: number
    currentFile?: string
  }>
  readonly onDidFinishBatchProcessing: Emitter<BatchProcessingSummary>

  processFile(filePath: string): Promise<FileProcessingResult>
}

export interface BatchProcessingSummary {
  processedFiles: FileProcessingResult[]
  batchError?: Error
}

export interface FileProcessingResult {
  path: string
  status: "success" | "skipped" | "error" | "processed_for_batching" | "local_error"
  error?: Error
  reason?: string
  newHash?: string
  pointsToUpsert?: PointStruct[]
}

export interface CodeBlock {
  file_path: string
  identifier: string | null
  type: string
  start_line: number
  end_line: number
  content: string
  fileHash: string
  segmentHash: string
}
