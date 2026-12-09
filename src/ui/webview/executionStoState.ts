import type { StoResult } from '../../api/stoScan';
import type { StoSelection, StoSelectionResult } from '../../pipeline/executionStoLoader';

export function isCurrentStoResult(selection: StoSelection | undefined, message: StoSelectionResult): boolean {
  return !!selection && selection.planExecutionId === message.planExecutionId && selection.requestId === message.requestId;
}

export function securityTabState<T extends string>(activeTab: T, result?: StoResult) {
  const visible = result?.state !== 'unavailable';
  return { visible, activeTab: !visible && activeTab === 'sec' ? 'pipeline' as const : activeTab };
}
