import { ExecutionGraph } from './types';

// STO scanner step-type IDs → display names. Source: handoff/sto_steps.md.
// (Trimmed to the common set; extend from the doc's tables as needed.)
const STO_STEP_TYPES: Record<string, string> = {
  // Container
  Anchore: 'Anchore', AquaSecurity: 'Aqua Security', AquaTrivy: 'Aqua Trivy', AWSECR: 'AWS ECR Scan',
  Clair: 'Clair', Grype: 'Grype', JfrogXray: 'Jfrog Xray', PrismaCloud: 'Prisma Cloud', Sysdig: 'Sysdig',
  HarnessSCA: 'Harness Container',
  // SAST
  Bandit: 'Bandit', BlackDuck: 'Black Duck', Brakeman: 'Brakeman', Checkmarx: 'Checkmarx',
  CheckmarxOne: 'CheckmarxOne', CodeQL: 'CodeQL', Coverity: 'Coverity', Fossa: 'Fossa', Mend: 'Mend',
  Semgrep: 'Semgrep', Snyk: 'Snyk', Sonarqube: 'Sonarqube', Veracode: 'Veracode', Wiz: 'Wiz',
  HarnessSAST: 'Harness Code', GitHubAdvancedSecurity: 'GitHub Advanced Security',
  // SCA
  OsvScanner: 'OSV Scanner', Owasp: 'Owasp', NexusIQ: 'NexusIQ',
  // Secrets / DAST / IaC / AWS
  Gitleaks: 'Gitleaks', Burp: 'Burp Suite', Nikto: 'Nikto', Nmap: 'Nmap', Traceable: 'API DAST', Zap: 'Zap',
  Checkov: 'Checkov', AWSSecurityHub: 'AWS Security Hub',
  // Generic
  CustomIngest: 'Custom Ingest', Security: 'Custom Scan',
};

export const STO_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
type Severity = typeof STO_SEVERITIES[number];

export type StoSeverityCounts = Partial<Record<Severity | 'active' | 'ignored', number>>;
export interface StoIssueCounts {
  totalActive?: number;
  totalRemediated?: number;
  totalExempted?: number;
  totalPending?: number;
  totalPartiallyExempted?: number;
  totalRejected?: number;
  new?: StoSeverityCounts;
  existing?: StoSeverityCounts;
  remediated?: StoSeverityCounts;
}
export interface StoStepRecord { scanId: string; scanToolName?: string; scanTool?: string; }
export interface StoScanRecord {
  id: string;
  status?: string;
  productPrettyName?: string;
  productName?: string;
  metadata?: { scannerConsoleUrl?: string };
}
export interface StoScanner {
  scanId?: string;
  name: string;
  status?: string;
  total?: number;
  new?: number;
  consoleUrl?: string;
}
export interface StoScanSummary {
  counts?: StoIssueCounts;
  scanners: StoScanner[];
  recorded: boolean;
}
export type StoResult = { state: 'loaded'; summary: StoScanSummary } | { state: 'unavailable' };

export const knownCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

export function addKnownCounts(a?: number, b?: number): number | undefined {
  const left = knownCount(a), right = knownCount(b);
  return left === undefined || right === undefined ? undefined : knownCount(left + right);
}

export function severityCounts(counts: StoIssueCounts | undefined, severity: Severity | 'exempted') {
  if (severity === 'exempted') {
    return { total: knownCount(counts?.totalExempted), new: knownCount(counts?.new?.ignored) };
  }
  const added = knownCount(counts?.new?.[severity]);
  return { total: addKnownCounts(added, counts?.existing?.[severity]), new: added };
}

export function executionCounts(counts: StoIssueCounts | undefined) {
  const active = knownCount(counts?.totalActive);
  const newActive = knownCount(counts?.new?.active);
  return {
    active,
    total: addKnownCounts(active, counts?.totalExempted),
    newActive,
    newTotal: addKnownCounts(newActive, counts?.new?.ignored),
    newCriticalHigh: addKnownCounts(counts?.new?.critical, counts?.new?.high),
  };
}

export function mapStoResults(
  counts: StoIssueCounts | undefined, steps: StoStepRecord[], scans: StoScanRecord[],
): StoScanSummary {
  const stepsById = new Map(steps.filter(s => s?.scanId).map(s => [s.scanId, s]));
  const scansById = new Map(scans.filter(s => s?.id).map(s => [s.id, s]));
  const ids = new Set([...stepsById.keys(), ...scansById.keys()]);
  const scanners = [...ids].map(scanId => {
    const step = stepsById.get(scanId), scan = scansById.get(scanId);
    return {
      scanId,
      name: step?.scanToolName || step?.scanTool || scan?.productPrettyName || scan?.productName || '',
      status: scan?.status,
      consoleUrl: scan?.metadata?.scannerConsoleUrl,
    };
  });
  const hasFindings = [counts?.totalActive, counts?.totalExempted, counts?.totalRemediated,
    ...[counts?.new, counts?.existing, counts?.remediated].flatMap(bucket => Object.values(bucket ?? {}))]
    .some(value => (knownCount(value) ?? 0) > 0);
  // Empty executions can return a counts object filled with zeros. A scan
  // record (or actual findings) is what distinguishes that from a zero scan.
  return { counts, scanners, recorded: ids.size > 0 || hasFindings };
}

function graphCount(vars: Record<string, string> | undefined, prefix: string): number | undefined {
  return STO_SEVERITIES.reduce<number | undefined>((total, severity) => {
    const value = vars?.[`${prefix}${severity.toUpperCase()}`];
    return addKnownCounts(total, value?.trim() ? Number(value) : undefined);
  }, 0);
}

/** The API doesn't supply legacy per-scanner counts or pre-ingestion step
 * statuses. Preserve explicit graph evidence, never using it for rollups. */
export function scannerDetails(summary: StoScanSummary, graph: Pick<ExecutionGraph, 'nodeMap'> | null | undefined) {
  const apiScanners = new Map(summary.scanners.map(s => [s.scanId, s]));
  const legacy: StoScanner[] = [];
  for (const node of Object.values(graph?.nodeMap ?? {})) {
    const vars = node.outcomes?.output?.outputVariables;
    const scanId = vars?.JOB_ID || undefined;
    const api = scanId ? apiScanners.get(scanId) : undefined;
    const graphName = node.stepType && Object.prototype.hasOwnProperty.call(STO_STEP_TYPES, node.stepType)
      ? STO_STEP_TYPES[node.stepType] : undefined;
    if (!api && !graphName) continue;
    const details: StoScanner = {
      scanId,
      name: api?.name || graphName || '',
      status: api?.status || node.status,
      total: graphCount(vars, ''),
      new: graphCount(vars, 'NEW_'),
      consoleUrl: api?.consoleUrl || vars?.SCANNER_CONSOLE_URL || undefined,
    };
    if (api && scanId) apiScanners.set(scanId, details);
    else legacy.push(details);
  }
  const scanners = [...apiScanners.values(), ...legacy];
  const running = scanners.some(s => ['RUNNING', 'ASYNC_WAITING'].includes(s.status?.toUpperCase() ?? ''));
  const skipped = scanners.length > 0 && scanners.every(s => s.status?.toUpperCase() === 'SKIPPED');
  return { scanners, running, skipped };
}
