import type { StoResult, StoScanSummary } from '../api/stoScan';

export interface StoSelection { planExecutionId: string; requestId: number; }
export type StoSelectionResult = StoSelection & { result: StoResult };

type SelectionState = StoSelection & {
  terminal: boolean;
  done: boolean;
  lastStarted: number;
  inFlight?: AbortController;
  finalRefresh?: ReturnType<typeof setTimeout>;
};

/** Refresh from detail updates, with at most one request batch in flight and
 * one final read when a running execution becomes terminal. */
export class ExecutionStoLoader {
  private selection?: SelectionState;

  constructor(
    private readonly fetch: (executionId: string, signal: AbortSignal) => Promise<StoScanSummary>,
    private readonly publish: (message: StoSelectionResult) => void,
    private readonly logFailure: (error: unknown) => void,
    private readonly intervalMs = 30_000,
    private readonly timeoutMs = 15_000,
  ) {}

  update(key: StoSelection, terminal: boolean): void {
    if (this.selection?.requestId !== key.requestId || this.selection?.planExecutionId !== key.planExecutionId) {
      this.clear();
      this.selection = { ...key, terminal, done: false, lastStarted: -Infinity };
    }
    const selection = this.selection;
    selection.terminal ||= terminal;
    if (selection.done || selection.inFlight || selection.finalRefresh) return;
    const delay = selection.lastStarted + this.intervalMs - Date.now();
    if (delay <= 0) {
      void this.load(selection);
    } else if (selection.terminal) {
      selection.finalRefresh = setTimeout(() => {
        selection.finalRefresh = undefined;
        if (this.selection === selection) void this.load(selection);
      }, delay);
    }
  }

  clear(): void {
    const previous = this.selection;
    this.selection = undefined;
    previous?.inFlight?.abort();
    clearTimeout(previous?.finalRefresh);
  }

  private async load(selection: SelectionState): Promise<void> {
    const { planExecutionId, requestId, terminal } = selection;
    const controller = new AbortController();
    selection.inFlight = controller;
    selection.lastStarted = Date.now();
    const deadline = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const summary = await this.fetch(planExecutionId, controller.signal);
      if (this.selection !== selection) return;
      selection.done = terminal;
      this.publish({ planExecutionId, requestId, result: { state: 'loaded', summary } });
    } catch (error) {
      if (this.selection !== selection) return;
      selection.done = true;
      this.logFailure(error);
      this.publish({ planExecutionId, requestId, result: { state: 'unavailable' } });
    } finally {
      clearTimeout(deadline);
      // A failed required request must not leave its sibling requests running.
      controller.abort();
      selection.inFlight = undefined;
      if (this.selection === selection && selection.terminal && !selection.done) {
        this.update(selection, true);
      }
    }
  }
}
