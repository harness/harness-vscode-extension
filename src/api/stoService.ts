import { HarnessClient } from './harnessClient';
import { StoFinding } from './types';
import type { HarnessConfig } from '../config/configManager';
import { mapStoResults, type StoIssueCounts, type StoScanRecord, type StoScanSummary, type StoStepRecord } from './stoScan';

export async function getStoFindings(
  client: HarnessClient,
  planExecutionId: string
): Promise<StoFinding[]> {
  const data = await client.get<{ data?: { content?: StoFinding[] } }>(
    '/sto/api/v1/issues',
    { executionId: planExecutionId }
  );
  return data?.data?.content ?? [];
}

const STO = '/gateway/sto/api/v2';
type StoScope = Pick<HarnessConfig, 'accountIdentifier' | 'orgIdentifier' | 'projectIdentifier'>;
interface ScanPage {
  results?: StoScanRecord[];
  pagination?: { totalPages?: number };
}

/** Reads only execution counts and scanner metadata. Never forwards issue rows. */
export async function getExecutionSto(
  client: Pick<HarnessClient, 'get'>, config: StoScope, executionId: string, signal: AbortSignal,
): Promise<StoScanSummary> {
  const scope = {
    accountId: config.accountIdentifier,
    orgId: config.orgIdentifier,
    projectId: config.projectIdentifier,
    executionId,
  };
  const options = { signal, retryRateLimit: false, allowEmptyBody: true };
  const readScans = async () => {
    const params = { accountId: scope.accountId, executionId, pageSize: '100' };
    const first = await client.get<ScanPage | null>(`${STO}/scans`, params, options);
    const scans = [...(first?.results ?? [])];
    const pages = first?.pagination?.totalPages ?? 1;
    for (let page = 1; page < pages; page++) {
      const next = await client.get<ScanPage | null>(`${STO}/scans`, { ...params, page: String(page) }, options);
      scans.push(...(next?.results ?? []));
    }
    return scans;
  };
  const [issues, steps, scans] = await Promise.all([
    client.get<{ counts?: StoIssueCounts } | null>(`${STO}/frontend/pipeline-security/v2/issues`, { ...scope, pageSize: '1' }, options),
    client.get<{ steps?: StoStepRecord[] } | null>(`${STO}/frontend/pipeline-security/steps`, scope, options),
    readScans(),
  ]);
  return mapStoResults(issues?.counts, steps?.steps ?? [], scans);
}
