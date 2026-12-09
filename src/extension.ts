import * as vscode from 'vscode';
import { SecretStore } from './auth/secretStore';
import { runOnboardingIfNeeded, runOnboarding, runWorkspaceSetup, runWorkspaceOverride, runEnvVarOnboarding } from './auth/onboarding';
import { ConfigManager, HarnessConfig } from './config/configManager';
import { readEnvCredentials } from './auth/envCredentials';
import { HarnessApiError, HarnessClient } from './api/harnessClient';
import { getExecutionSto } from './api/stoService';
import { ExecutionStoLoader } from './pipeline/executionStoLoader';
import { PipelinePoller } from './pipeline/pipelinePoller';
import { SidebarProvider } from './ui/sidebarProvider';
import { WebviewBridge } from './ui/webviewBridge';
import { StatusBarItem } from './ui/statusBar';
import { DiagnosticsManager } from './features/diagnosticsManager';
import { TiCodeActionProvider } from './features/tiAnnotations';
import { registerFfDecorations } from './features/ffDecorations';
import { approvalBack, createApprovalRunner } from './api/approvalService';
import type { ApproverInputField } from './api/approvalInstances';
import { rerunPipeline } from './api/rerunService';
import { abortExecution, InterruptType } from './api/abortService';
import { dispatchModules } from './pipeline/executionDispatcher';
import { resolveLogUnits, type GraphNodeLike, type LogUnit } from './pipeline/executionModel';
import { initFmeClient, destroyFmeClient, getLogViewerVariation } from './fme/fmeClient';
import { LogContentProvider, LOG_SCHEME } from './logs/logContentProvider';
import { openLogAsEditorTab, formatContent as formatLogContent, stepKey as logStepKey, type StepLogInfo } from './logs/logEditorTab';
import { displayStatus } from './logs/logFormat';
import { openAgentChatTab, isAgentLog } from './logs/agentChatTab';
import { ActiveLogStreams } from './logs/activeLogStreams';
import { openAidaChatPanel, registerAidaChatPanelSerializer, updateActiveChatContext, updateActiveChatTheme, type IntelligenceChatContext } from './ai/aidaChatPanel';
import { AidaAvailability } from './ai/aidaAvailability';
import { detectAITools } from './ai/detector';
import { configureMCP, configureCopilotMCP, configureKiroMCP } from './ai/mcpConfigurer';
import { buildClaudeTerminalPrompt, buildPrompt } from './ai/promptBuilder';
import { launchAI } from './ai/launcher';
import { migrateAiSettings, readAiDestination, readPreferredExternalToolId, setAiDestination, setPreferredExternalTool } from './ai/aiSettings';
import { logger } from './utils/logger';
import { configureProxy, registerProxyConfigWatcher } from './utils/proxy';

function showApprovalQuickInput<T>(
  input: vscode.QuickInput & Pick<vscode.InputBox, 'buttons' | 'onDidAccept' | 'onDidTriggerButton'>,
  canGoBack: boolean,
  accept: () => T | undefined,
): Promise<T | typeof approvalBack | undefined> {
  input.ignoreFocusOut = true;
  input.buttons = canGoBack ? [vscode.QuickInputButtons.Back] : [];
  return new Promise<T | typeof approvalBack | undefined>(resolve => {
    input.onDidHide(() => resolve(undefined));
    input.onDidTriggerButton(button => {
      if (button === vscode.QuickInputButtons.Back) resolve(approvalBack);
    });
    input.onDidAccept(() => {
      const result = accept();
      if (result !== undefined) resolve(result);
    });
    input.show();
  }).finally(() => input.dispose());
}

function promptForApprovalInput(field: ApproverInputField, step: number, total: number, previousValue: string | undefined, canGoBack: boolean) {
  const title = `Harness Approve (${step} of ${total}): ${field.name}`;
  const hint = [field.required ? 'Required' : 'Optional', field.description].filter(Boolean).join(' — ');
  if (field.choices.length) {
    const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { value: string }>();
    const items = field.choices.map(value => ({ label: value, value, description: value === field.defaultValue ? 'Default' : undefined }));
    const defaultIndex = items.findIndex(item => item.value === field.defaultValue);
    if (defaultIndex > 0) items.unshift(...items.splice(defaultIndex, 1));
    if (!field.required) items.push({ label: 'Leave blank', value: '', description: 'Empty value' });
    picker.title = title;
    picker.placeholder = hint;
    picker.items = items;
    const previous = items.find(item => item.value === previousValue);
    if (previous) picker.activeItems = [previous];
    return showApprovalQuickInput(picker, canGoBack, () => picker.selectedItems[0]?.value);
  }
  const input = vscode.window.createInputBox();
  input.title = title;
  input.prompt = hint;
  input.value = previousValue ?? field.defaultValue ?? '';
  input.onDidChangeValue(() => { input.validationMessage = undefined; });
  return showApprovalQuickInput(input, canGoBack, () => {
    if (field.required && !input.value.trim()) {
      input.validationMessage = 'Enter a value to continue.';
      return undefined;
    }
    return input.value;
  });
}

function reviewApprovalInputs(values: readonly { name: string; value: string }[]) {
  const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { action?: number | 'approve' }>();
  picker.title = 'Harness: Review and Approve';
  picker.placeholder = 'Select a field to edit it, or choose Approve and Submit.';
  picker.items = [
    ...values.map(({ name, value }, index) => ({
      label: name,
      description: value === '' ? 'Blank — no value' : undefined,
      detail: value || undefined,
      action: index,
    })),
    { label: 'Action', kind: vscode.QuickPickItemKind.Separator },
    { label: '$(check) Approve and Submit', action: 'approve' },
  ];
  return showApprovalQuickInput(picker, true, () => picker.selectedItems[0]?.action);
}

// Live log tailing (phase 2). One tail per step node; the extension does not
// keep a stream open indefinitely — see reconcileLogStreams() and ACTIVE_LOG_STATUSES.
const activeLogStreams = new ActiveLogStreams();
const liveEditorLogs = new Map<string, { info: Omit<StepLogInfo, 'logLines'>; lines: string[]; keyWithExt: string }>();
// The same status arrives as `AsyncWaiting`, `ASYNCWAITING` or `ASYNC_WAITING`.
const normalizeStatus = (status?: string) => (status ?? '').toUpperCase().replace(/[^A-Z]/g, '');
const ACTIVE_LOG_STATUSES = new Set(['RUNNING', 'ASYNCWAITING', 'TASKWAITING']);
const TERMINAL_LOG_STATUSES = new Set(['SUCCESS', 'FAILED', 'ABORTED', 'EXPIRED', 'IGNOREFAILED', 'SKIPPED', 'POLICYEVALUATIONFAILURE', 'ERRORED']);
const LOG_STREAM_DRAIN_MS = 5000;
const logStreamDrainTimers = new Map<string, ReturnType<typeof setTimeout>>();

function stopLogStream(nodeId: string): void {
  const timer = logStreamDrainTimers.get(nodeId);
  if (timer) { clearTimeout(timer); logStreamDrainTimers.delete(nodeId); }
  activeLogStreams.stop(nodeId);
  liveEditorLogs.delete(nodeId);
}

function stopAllLogStreams(): void {
  for (const timer of logStreamDrainTimers.values()) clearTimeout(timer);
  logStreamDrainTimers.clear();
  activeLogStreams.stopAll();
  liveEditorLogs.clear();
}

/**
 * Called on every EXECUTION_UPDATE / HISTORY_DETAIL the host sends. A step
 * that is streaming and has gone terminal gets a short drain (its tail may
 * still be flushing) before the connection is closed.
 */
function reconcileLogStreams(
  executionGraph: { nodeMap?: Record<string, { status?: string; startTs?: number | null; endTs?: number | null }> } | null | undefined,
  logProvider: LogContentProvider,
): void {
  if (!executionGraph?.nodeMap) return;
  for (const nodeId of [...logStreamDrainTimers.keys()]) {
    if (!executionGraph.nodeMap[nodeId]) stopLogStream(nodeId); // node dropped off the graph entirely
  }
  for (const nodeId of activeLogStreams.activeNodeIds()) {
    const node = executionGraph.nodeMap[nodeId];
    const status = normalizeStatus(node?.status);
    if (TERMINAL_LOG_STATUSES.has(status) && !logStreamDrainTimers.has(nodeId)) {
      const entry = liveEditorLogs.get(nodeId);
      if (entry && node) {
        const durationMs = node.startTs && node.endTs && node.endTs >= node.startTs
          ? node.endTs - node.startTs
          : entry.info.durationMs;
        entry.info = { ...entry.info, status: displayStatus(node.status), durationMs, live: false };
        logProvider.setLog(entry.keyWithExt, formatLogContent({ ...entry.info, logLines: entry.lines }), { follow: true });
      }
      logStreamDrainTimers.set(nodeId, setTimeout(() => {
        logStreamDrainTimers.delete(nodeId);
        stopLogStream(nodeId);
      }, LOG_STREAM_DRAIN_MS));
    }
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const secretStore    = new SecretStore(context.secrets);
  const configManager  = new ConfigManager(secretStore);
  const diagnostics    = new DiagnosticsManager();
  const bridge         = new WebviewBridge();
  const statusBar      = new StatusBarItem();
  const outputChannel  = vscode.window.createOutputChannel('Harness');

  // Initialize logger with OutputChannel
  logger.initialize(outputChannel);

  // Wire proxy support before anything makes a network call.
  configureProxy();
  registerProxyConfigWatcher(context);

  context.subscriptions.push(diagnostics, statusBar, outputChannel);

  // ── Harness AI admin gate ─────────────────────────
  // The `aida` project setting lets an admin turn off the native "Ask Harness AI"
  // chat. External tools (Claude Code, Cursor, Copilot, Kiro) are unaffected.
  // Fails closed: only an explicit "true" enables it; lookups retry in the background.
  const AIDA_DISABLED_MESSAGE = 'Harness AI is disabled. Contact your administrator.';
  const setAidaContext = (enabled: boolean) =>
    vscode.commands.executeCommand('setContext', 'harness.aidaEnabled', enabled);
  void setAidaContext(false);
  const aida = new AidaAvailability(status => {
    logger.info('Extension', `Harness AI status: ${status}`);
    void setAidaContext(status === 'enabled');
    bridge.send({ type: 'AIDA_STATUS', status });
  });
  context.subscriptions.push({ dispose: () => aida.dispose() });

  /**
   * Fresh admin check right before opening the chat. Returns true when the chat may
   * open. Shows the administrator notice otherwise. No config → defer to the
   * caller's existing "configure Harness first" handling.
   */
  const ensureAidaEnabled = async (cfg: HarnessConfig | null): Promise<boolean> => {
    if (!cfg) return true;
    const enabled = await aida.refresh(cfg);
    if (!enabled) {
      vscode.window.showWarningMessage(AIDA_DISABLED_MESSAGE);
    }
    return enabled;
  };

  registerAidaChatPanelSerializer(context, configManager, async () => {
    const cfg = await configManager.getConfig();
    return cfg ? aida.refresh(cfg) : true;
  });

  // External tool preference and footer destination live in settings (Harness › AI Tools).
  const getAIToolPreference = (): string | undefined => readPreferredExternalToolId();
  const getAIDestination = (): 'harness' | 'external' => readAiDestination();

  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('harness.ai')) return;
    detectAITools(getAIToolPreference()).then(detection => {
      bridge.send({
        type: 'STATE_UPDATE',
        aiDetection: detection,
        aiDestination: getAIDestination(),
      });
    }).catch(err => {
      logger.error('AI', 'Detection failed after settings change:', err);
    });
  }));

  // ── Log Content Provider (for editor tab logs) ────
  const logProvider = new LogContentProvider();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(LOG_SCHEME, logProvider),
    logProvider
  );

  // ── TI Code Actions ───────────────────────────────
  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider('*', new TiCodeActionProvider(), {
      providedCodeActionKinds: TiCodeActionProvider.providedCodeActionKinds,
    })
  );

  // ── Poller state ──────────────────────────────────
  let poller: PipelinePoller | undefined;
  let currentClient: HarnessClient | null = null;
  let currentConfig = await configManager.getConfig();
  let detailFetchGeneration = 0;
  const executionSto = new ExecutionStoLoader(
    (id, signal) => {
      if (!currentClient || !currentConfig) throw new Error('STO client not configured');
      return getExecutionSto(currentClient, currentConfig, id, signal);
    },
    result => bridge.send({ type: 'STO_SCAN', ...result }),
    error => logger.warn('STO', 'Execution security results unavailable',
      error instanceof HarnessApiError ? { status: error.status } : {}),
  );
  context.subscriptions.push({ dispose: () => executionSto.clear() });

  // ── FME Client (Feature Management) ───────────────
  // Initialize BEFORE sidebar so theme variation is ready when webview loads
  // Priority: VS Code settings > environment variable > default embedded key
  // Default key enables feature flags for all end users (client SDK keys are public)
  const userSdkKey = vscode.workspace.getConfiguration('harness').get<string>('fmeSdkKey', '');
  const envSdkKey = process.env.HARNESS_FME_SDK_KEY;
  const fmeSdkKey = userSdkKey || envSdkKey || undefined; // undefined = use default in fmeClient

  if (currentConfig) {
    // FME must never block extension activation — sidebar/poller start immediately.
    void initFmeClient(fmeSdkKey, currentConfig, context, () => {
        // Callback when FME flags update - send new GIT_CONTEXT to webview
        // Run in background to avoid blocking poller or creating race conditions
        (async () => {
          logger.debug('FME', 'Flags updated, sending new GIT_CONTEXT to webview');
          const ctx = await gitCtx.getGitContext();
          const config = await configManager.getConfig();
          if (config) {
            const defaultView = vscode.workspace.getConfiguration('harness').get<string>('defaultView', 'pipelines');
            const { getLogViewerVariation, getWebviewThemeVariation, getAiChatEnabled } = await import('./fme/fmeClient');
            const logViewerVariation = await getLogViewerVariation();
            const webviewTheme = getWebviewThemeVariation();
            const aiChatEnabled = getAiChatEnabled();
            const ideThemeKind = vscode.window.activeColorTheme.kind;
            bridge.send({
              type: 'GIT_CONTEXT',
              ctx,
              org: config.orgIdentifier,
              project: config.projectIdentifier,
              defaultView,
              logViewerVariation,
              webviewTheme,
              ideThemeKind,
              aiChatEnabled,
            });
          }
        })().catch(err => {
          logger.warn('FME', 'Failed to send updated GIT_CONTEXT:', err);
        });
      }).catch(err => {
        logger.warn('FME', 'Failed to initialize:', err);
      });
  }

  // ── Sidebar ───────────────────────────────────────
  // Registered AFTER FME init so theme variation is available immediately
  const sidebarProvider = new SidebarProvider(context.extensionUri, bridge);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('harness.sidebar', sidebarProvider, {
      webviewOptions: { retainContextWhenHidden: true },
    })
  );

  // Wire up visibility tracking to pause/resume polling
  sidebarProvider.onVisibilityChange((visible) => {
    logger.debug('Extension', `Sidebar visibility changed: ${visible}`);
    poller?.setSidebarVisible(visible);
  });

  // ── Environment variable detection ─────────────────
  // Read Harness credentials from env once at activation and send to webview
  const envCreds = readEnvCredentials();
  const initialAuthSource = vscode.workspace.getConfiguration('harness').get<string>('authSource', 'pat');
  bridge.send({
    type: 'envDetection',
    envDetection: envCreds,
    authSource: initialAuthSource,
  } as any);

  // Wire up window focus tracking to pause/resume polling
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((state) => {
      logger.debug('Extension', `Window focus changed: ${state.focused}`);
      poller?.setWindowFocused(state.focused);
    })
  );

  async function startPoller(): Promise<void> {
    executionSto.clear();
    detailFetchGeneration++;
    poller?.dispose();
    poller = undefined;
    currentClient = null;

    const config = await configManager.getConfig();
    if (!config) {
      statusBar.setNotConfigured();
      bridge.send({ type: 'AUTH_ERROR' });
      return;
    }

    currentConfig = config;
    currentClient = new HarnessClient(config);

    // Look up the admin `aida` setting in the background (not awaited — never delays startup).
    aida.start(config);

    // Send GIT_CONTEXT to webview so it knows org/project and can render configured state
    const cfg = vscode.workspace.getConfiguration('harness');
    const defaultView = cfg.get<string>('defaultView', 'pipelines');
    const authSource = cfg.get<string>('authSource', 'pat');
    const { getLogViewerVariation, getWebviewThemeVariation, getAiChatEnabled } = await import('./fme/fmeClient');
    const logViewerVariation = await getLogViewerVariation();
    const webviewTheme = getWebviewThemeVariation();
    const aiChatEnabled = getAiChatEnabled();
    const ideThemeKind = vscode.window.activeColorTheme.kind;

    bridge.send({
      type: 'GIT_CONTEXT',
      ctx: null, // Will be populated by poller when git context is available
      org: config.orgIdentifier,
      project: config.projectIdentifier,
      authSource,
      defaultView,
      logViewerVariation,
      webviewTheme,
      ideThemeKind,
      aiChatEnabled,
    });

    poller = new PipelinePoller(currentClient, config, diagnostics, bridge, outputChannel);
    poller.start();

    // Initialize poller with current window focus + sidebar visibility state.
    // Visibility events only fire on change, so a poller created after an
    // org/project switch would otherwise assume the sidebar is hidden and
    // skip every tick (defaults to isSidebarVisible=false).
    poller.setWindowFocused(vscode.window.state.focused);
    poller.setSidebarVisible(sidebarProvider.isVisible());
  }

  // Route webview messages back to VS Code commands
  const runApproval = createApprovalRunner();
  bridge.onMessage(async (msg: unknown) => {
    const m = msg as { type: string; command?: string; url?: string; approvalInstanceId?: string; nodeId?: string; action?: string; comments?: string; page?: number; filter?: string; pageSize?: number; range?: string; planExecutionId?: string; pipelineIdentifier?: string; firstStageId?: string; pipelineId?: string; pinnedPipelines?: string[]; interruptType?: string };

    logger.debug('Extension', 'Bridge received message:', m.type);

    if (m.type === 'command') {
      if (m.command === 'harness.openUrl' && m.url) {
        vscode.env.openExternal(vscode.Uri.parse(m.url));
      } else if (m.command) {
        vscode.commands.executeCommand(m.command);
      }
    } else if (m.type === 'approval' && m.planExecutionId && currentConfig) {
      const { planExecutionId, nodeId, approvalInstanceId, comments } = m;
      const action = m.action === 'REJECT' ? 'REJECT' : 'APPROVE';
      const retry = () => bridge.send({ type: 'APPROVAL_RETRY', planExecutionId, nodeId });
      try {
        const outcome = await runApproval(currentConfig, planExecutionId, action, {
          comments,
          nodeExecutionId: nodeId,
          approvalInstanceId,
          promptForInput: promptForApprovalInput,
          reviewInputs: reviewApprovalInputs,
        });
        if (outcome === 'submitted') {
          const actionPastTense = action === 'REJECT' ? 'rejected' : 'approved';
          vscode.window.showInformationMessage(`Harness: Approval ${actionPastTense} successfully.`);
          poller?.refresh();
        } else {
          // Do not re-enable the active step before its own action finishes.
          if (outcome !== 'step-busy') retry();
          if (outcome !== 'cancelled') {
            vscode.window.showInformationMessage('Harness: Finish or cancel the current approval action before starting another.');
          }
        }
      } catch (e: unknown) {
        retry();
        const msg = e instanceof Error ? e.message : String(e);
        vscode.window.showErrorMessage(`Harness: Failed to ${action.toLowerCase()} — ${msg}`);
      }
    } else if (m.type === 'rerunPipeline' && m.planExecutionId && m.pipelineIdentifier && currentConfig) {
      const planExecutionId = m.planExecutionId;
      const pipelineIdentifier = m.pipelineIdentifier;
      const firstStageId = m.firstStageId;

      // Show confirmation dialog
      const confirmation = await vscode.window.showWarningMessage(
        `Re-run pipeline "${pipelineIdentifier}"?`,
        { modal: true, detail: 'This will trigger a new execution with the same inputs from the original run.' },
        'Yes',
        'No'
      );

      if (confirmation !== 'Yes') {
        bridge.send({ type: 'RERUN_CANCELLED' });
        return;
      }

      try {
        const result = await rerunPipeline(currentConfig, pipelineIdentifier, planExecutionId, firstStageId);
        const newPlanExecutionId = result.planExecutionId;
        vscode.window.showInformationMessage(`Harness: Pipeline re-run triggered successfully.`);

        bridge.send({ type: 'RERUN_SUCCESS', newPlanExecutionId });

        if (poller) {
          poller.setDetailExecution(newPlanExecutionId);
          // Trigger immediate refresh to start polling the new execution
          poller.refresh();
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        vscode.window.showErrorMessage(`Harness: Failed to re-run pipeline — ${msg}`);
        bridge.send({ type: 'RERUN_ERROR' });
      }
    } else if (m.type === 'abortPipeline' && m.planExecutionId && currentConfig) {
      const planExecutionId = m.planExecutionId;

      // Confirmation dialog doubles as the interrupt-type picker
      const choice = await vscode.window.showWarningMessage(
        'Abort this pipeline execution?',
        {
          modal: true,
          detail: '"Abort All" stops the entire pipeline execution. "Mark as Failed" marks the execution as failed by the user.',
        },
        'Abort All',
        'Mark as Failed'
      );

      if (choice !== 'Abort All' && choice !== 'Mark as Failed') {
        bridge.send({ type: 'ABORT_CANCELLED' });
        return;
      }

      const interruptType: InterruptType = choice === 'Mark as Failed' ? 'UserMarkedFailure' : 'AbortAll';

      try {
        await abortExecution(currentConfig, planExecutionId, interruptType);
        vscode.window.showInformationMessage('Harness: Pipeline abort requested.');

        bridge.send({ type: 'ABORT_SUCCESS', planExecutionId });

        // Refresh so the poller picks up the new (ABORTED/terminal) status,
        // which swaps the abort button back to the re-run button.
        poller?.refresh();
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        vscode.window.showErrorMessage(`Harness: Failed to abort pipeline — ${msg}`);
        bridge.send({ type: 'ABORT_ERROR' });
      }
    } else if (m.type === 'fetchHistory') {
      logger.debug('Extension', 'fetchHistory message received', { page: m.page, filter: m.filter, pageSize: m.pageSize, pipelineId: m.pipelineId, hasConfig: !!currentConfig });
      if (!currentConfig) {
        // Silent return - empty state in webview will handle unconfigured state
        return;
      }
      await fetchExecutionHistory(currentConfig, bridge, m.page ?? 0, m.filter ?? 'all', m.pageSize ?? 15, m.pipelineId, m.range ?? 'LAST_24_HOURS');
    } else if (m.type === 'loadExecutionSto') {
      const request = msg as { requestId?: number; terminal?: boolean };
      if (m.planExecutionId && typeof request.requestId === 'number') {
        executionSto.update({ planExecutionId: m.planExecutionId, requestId: request.requestId }, request.terminal === true);
      }
    } else if (m.type === 'clearExecutionSto') {
      executionSto.clear();
    } else if (m.type === 'fetchExecutionDetail') {
      logger.debug('Extension', 'fetchExecutionDetail message received', { planExecutionId: m.planExecutionId, hasConfig: !!currentConfig });
      if (!currentConfig || !m.planExecutionId) {
        vscode.window.showErrorMessage('Harness: Cannot fetch execution detail');
        return;
      }
      stopAllLogStreams(); // switching detail executions invalidates any step tails from the previous one
      const generation = ++detailFetchGeneration;
      await fetchExecutionDetail(currentConfig, bridge, diagnostics, m.planExecutionId);
      // A slower, older selection must not take over refreshes for the current one.
      if (generation === detailFetchGeneration) {
        poller?.setDetailExecution(m.planExecutionId);
      }
    } else if (m.type === 'fetchStepLogs') {
      if (!currentConfig) {
        return;
      }
      const msg = m as any;
      if (msg.logBaseKey && msg.nodeId) {
        if (msg.isAgent) {
          // Agent step: open chat viewer panel instead of log editor tab
          openAgentChatTabForStep(currentConfig, msg.logBaseKey, msg.stepName, msg.stageName, msg.pipelineName, msg.planExecutionId, msg.status, msg.durationMs, bridge, msg.nodeId);
        } else {
          const node = currentViewedExecution?.executionGraph?.nodeMap?.[msg.nodeId] as GraphNodeLike | undefined;
          const units = node ? resolveLogUnits(node) : [];
          const endTs = typeof node?.endTs === 'number' ? node.endTs : undefined;
          // Run log fetch in background - don't block message handler or poller
          fetchStepLogsOnDemand(currentConfig, bridge, logProvider, msg.logBaseKey, msg.nodeId, msg.stepName, msg.stageName, msg.pipelineName, msg.planExecutionId, msg.status, msg.durationMs, { units, endTs });
        }
      }
    } else if (m.type === 'setDefaultView') {
      const msg = m as any;
      await vscode.workspace.getConfiguration('harness').update(
        'defaultView',
        msg.view,
        vscode.ConfigurationTarget.Global
      );
      bridge.send({
        type: 'DEFAULT_VIEW_SAVED',
        view: msg.view
      });
    } else if (m.type === 'clearExecution') {
      detailFetchGeneration++;
      // Clear tracked execution when user navigates away from execution detail
      logger.debug('Extension', 'Clearing tracked execution (user navigated away)');
      currentViewedExecution = null;
      stopAllLogStreams();
      // Stop polling the detail execution
      if (poller) {
        poller.clearDetailExecution();
      }
    } else if (m.type === 'openSettings') {
      const msg = m as any;
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        msg.key
      );
    } else if (m.type === 'fetchPipelines') {
      logger.debug('Extension', 'fetchPipelines message received', { hasConfig: !!currentConfig });
      if (!currentConfig) {
        // Silent return - empty state in webview will handle unconfigured state
        return;
      }
      try {
        const { getPipelineList } = await import('./api/pipelineService');
        const client = new (await import('./api/harnessClient')).HarnessClient(currentConfig);
        const pipelines = await getPipelineList(client, currentConfig);

        // Load pinned pipelines from globalState
        const key = `${currentConfig.orgIdentifier}.${currentConfig.projectIdentifier}.pinnedPipelines`;
        const pinnedPipelines = context.globalState.get<string[]>(key, []);

        logger.debug('Extension', 'Fetched pipelines:', { count: pipelines.length, pinnedCount: pinnedPipelines.length });
        bridge.send({ type: 'PIPELINE_LIST', pipelines, pinnedPipelines });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.error('Extension', 'Failed to fetch pipelines:', msg);
        vscode.window.showErrorMessage(`Harness: Failed to fetch pipelines — ${msg}`);
        bridge.send({ type: 'PIPELINE_LIST', pipelines: [] });
      }
    } else if (m.type === 'setPinnedPipelines') {
      const pipelines = m.pinnedPipelines ?? [];
      const key = `${currentConfig?.orgIdentifier}.${currentConfig?.projectIdentifier}.pinnedPipelines`;
      await context.globalState.update(key, pipelines);
      logger.debug('Extension', 'Saved pinned pipelines:', { count: pipelines.length, key });
    } else if (m.type === 'AI_SEND_MESSAGE') {
      // Handle AI question from webview
      logger.debug('Extension', 'AI_SEND_MESSAGE received!', msg);
      const aiMsg = m as any;

      if (!aiMsg.question) {
        logger.debug('Extension', 'No question in message, returning early');
        return;
      }

      logger.info('AI', 'Sending question to AI tool:', { question: aiMsg.question.substring(0, 50) + '...' });
      logger.debug('AI', 'Execution context from webview:', aiMsg.executionContext);

      try {
        // Build execution context for prompt building (minimal - let MCP fetch details)
        // Use the execution context sent from the webview (includes planExecutionId)
        let executionContext: any = undefined;

        if (aiMsg.executionContext?.planExecutionId) {
          // Webview sent execution context - use it!
          logger.debug('AI', 'Using execution context from webview message');
          executionContext = {
            pipelineIdentifier: aiMsg.executionContext.pipelineIdentifier || aiMsg.executionContext.pipelineName?.replace(/\s+/g, '_'),
            planExecutionId: aiMsg.executionContext.planExecutionId,
            accountId: currentConfig?.accountIdentifier,
            org: currentConfig?.orgIdentifier,
            project: currentConfig?.projectIdentifier,
            baseUrl: currentConfig?.baseUrl,
          };
        } else if (currentViewedExecution) {
          // Fallback to tracked execution
          logger.debug('AI', 'Using tracked execution (fallback)');
          const ex = currentViewedExecution.execution;
          executionContext = {
            pipelineIdentifier: ex?.pipelineIdentifier,
            planExecutionId: ex?.planExecutionId,
            accountId: currentConfig?.accountIdentifier,
            org: currentConfig?.orgIdentifier,
            project: currentConfig?.projectIdentifier,
            baseUrl: currentConfig?.baseUrl,
          };
        }

        // Detect which tool to use (with user preference)
        const detection = await detectAITools(getAIToolPreference());
        if (!detection.activeTool) {
          bridge.send({
            type: 'AI_ERROR',
            message: 'No AI tool detected. Please install Claude Code.',
          });
          return;
        }

        const prompt = detection.activeTool === 'claudecode-cli'
          ? buildClaudeTerminalPrompt(aiMsg.question, executionContext)
          : buildPrompt(aiMsg.question, executionContext);

        // Debug: Log the actual prompt being sent
        logger.debug('AI', 'Generated prompt:', prompt);
        logger.debug('AI', 'Execution context:', executionContext);

        // Cursor-specific handling - simplified for compatibility
        const tool = detection.tools.find(t => t.id === detection.activeTool);
        if (tool && tool.id === 'cursor') {
          logger.info('AI', 'Cursor tool detected, launching...');
          // Just launch - Cursor will handle plugin/OAuth prompts automatically
          // Don't check cursorMcpMode or cursorOAuthReady - let Cursor handle it
        }

        // Workspace folder is the Claude terminal cwd, so Claude discovers project MCP config on startup.
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        const result = await launchAI({
          prompt,
          toolId: detection.activeTool as any,
          cwd: workspaceFolder,
        });

        if (result.type === 'response') {
          bridge.send({
            type: 'AI_RESPONSE',
            content: result.content || '',
            toolCalls: result.toolCalls,
            durationMs: result.durationMs,
          });
        } else if (result.type === 'launched') {
          bridge.send({
            type: 'AI_LAUNCHED',
            tool: detection.activeTool,
          });
        } else {
          bridge.send({
            type: 'AI_ERROR',
            message: result.error || 'Unknown error',
          });
        }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error('AI', 'Failed to process question:', msg);
        bridge.send({
          type: 'AI_ERROR',
          message: msg,
        });
      }
    } else if (m.type === 'OPEN_INTELLIGENCE_CHAT') {
      const cfg = await configManager.getConfig();
      if (!cfg) {
        vscode.window.showWarningMessage('Please configure Harness before opening Intelligence Chat.', 'Configure').then(sel => {
          if (sel === 'Configure') vscode.commands.executeCommand('harness.configureApiKey');
        });
        return;
      }
      if (!(await ensureAidaEnabled(cfg))) return;
      let chatContext: import('./ai/aidaChatPanel').IntelligenceChatContext | undefined;
      if (currentViewedExecution?.execution) {
        const ex = currentViewedExecution.execution;
        const mi = ex.moduleInfo ?? {};
        const module = mi.sto ? 'sto' : mi.ci ? 'ci' : mi.cd ? 'cd' : 'ai-agents';
        const currentUrl = `${cfg.baseUrl}/ng/account/${cfg.accountIdentifier}/all/orgs/${cfg.orgIdentifier}/projects/${cfg.projectIdentifier}/pipelines/${ex.pipelineIdentifier}/deployments/${ex.planExecutionId}/pipeline`;
        chatContext = { currentUrl, module, pipelineName: ex.name ?? ex.pipelineIdentifier, planExecutionId: ex.planExecutionId };
      } else {
        chatContext = {
          currentUrl: `${cfg.baseUrl}/ng/account/${cfg.accountIdentifier}/module/ai-agents/orgs/${cfg.orgIdentifier}/projects/${cfg.projectIdentifier}/worker-agents`,
          module: 'ai-agents',
        };
      }
      await openAidaChatPanel(context, configManager, chatContext);
    } else if (m.type === 'AI_CONFIGURE_MCP') {
      // Configure Harness MCP server
      const aiMsg = m as { type: 'AI_CONFIGURE_MCP'; scope?: 'project' | 'global' };
      const scope: 'project' | 'global' = aiMsg.scope ?? 'project';   // default to project

      logger.info('AI', `Configuring MCP (${scope} scope)...`);

      // Cursor uses the Harness Plugin — never show the MCP configure panel for Cursor
      const detection = await detectAITools(getAIToolPreference());
      const tool = detection.tools.find(t => t.id === detection.activeTool);
      if (tool && tool.id === 'cursor') {
        logger.debug('AI', 'Skipping MCP configuration for Cursor (uses plugin)');
        return;
      }

      if (!currentConfig) {
        bridge.send({
          type: 'AI_ERROR',
          message: 'Extension not configured. Please configure Harness first.',
        });
        return;
      }

      try {
        // Check auth source
        const authSource = vscode.workspace.getConfiguration('harness').get<string>('authSource', 'pat');
        const credentialSource = authSource as 'env' | 'pat';

        // Get API key from environment variables or secret store
        const envCreds = readEnvCredentials();
        const apiKey = envCreds.apiKey || await secretStore.getApiKey();

        if (!apiKey) {
          bridge.send({
            type: 'AI_ERROR',
            message: 'No API key found. Please configure Harness API key first or set HARNESS_API_KEY environment variable.',
          });
          return;
        }

        // Choose the right configurer based on active tool
        const configOptions = {
          apiKey,
          baseUrl: currentConfig.baseUrl,
          accountId: currentConfig.accountIdentifier,
          orgId: currentConfig.orgIdentifier,
          projectId: currentConfig.projectIdentifier,
          scope,
          credentialSource,  // Pass auth source so MCP config uses env vars when appropriate
        };

        const result =
          tool?.id === 'copilot' ? await configureCopilotMCP(configOptions) :
          tool?.id === 'kiro' ? await configureKiroMCP(configOptions) :
          await configureMCP(configOptions);

        // Get active tool to send back in confirmation
        const updatedDetection = await detectAITools(getAIToolPreference());
        const activeTool = updatedDetection.activeTool || 'claudecode-cli';

        logger.info('AI', `MCP configured successfully at ${result.path}`);
        if (result.gitignoreAdded?.length) {
          vscode.window.showInformationMessage(
            `Harness: Added ${result.gitignoreAdded.join(' and ')} to .gitignore — the MCP config contains your API key.`,
          );
        }
        bridge.send({
          type: 'AI_CONFIG_DONE',
          tool: activeTool,
          scope: result.scope,                            // NEW — webview shows path in toast
          path: result.path,                              // NEW
        });

        // Re-detect to update MCP readiness state
        setTimeout(async () => {
          const updated = await detectAITools(getAIToolPreference());
          bridge.send({
            type: 'STATE_UPDATE',
            aiDetection: updated,
          });
        }, 500);
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error('AI', 'MCP configuration failed:', msg);
        bridge.send({
          type: 'AI_ERROR',
          message: `Failed to configure MCP: ${msg}`,
        });
      }
    } else if (m.type === 'AI_OPEN_MCP_CONFIG') {
      const aiMsg = m as { type: 'AI_OPEN_MCP_CONFIG'; scope: 'project' | 'global' };
      const { detectMCPScope } = await import('./ai/detector');
      const detection = detectMCPScope();
      const target = aiMsg.scope === 'project' ? detection.project : detection.global;
      if (!target) return;
      const uri = vscode.Uri.file(target.path);
      await vscode.commands.executeCommand('vscode.open', uri);
    } else if (m.type === 'AI_SET_DESTINATION') {
      // Persist the AI footer destination (e.g. user switched back to Harness AI).
      const aiMsg = m as { type: 'AI_SET_DESTINATION'; destination: 'harness' | 'external' };
      if (aiMsg.destination === 'harness' || aiMsg.destination === 'external') {
        await setAiDestination(aiMsg.destination);
      }
    } else if (m.type === 'AI_SWITCH_TOOL') {
      // Switch active AI tool
      const aiMsg = m as any;
      if (!aiMsg.toolId) return;

      logger.debug('AI', 'Switching to tool:', aiMsg.toolId);

      // Save preference (tool + destination: picking a tool opts into external)
      await setPreferredExternalTool(aiMsg.toolId);
      await setAiDestination('external');

      // Re-detect with new preference
      const detection = await detectAITools(aiMsg.toolId);

      if (detection.activeTool === aiMsg.toolId) {
        logger.debug('AI', 'Tool preference saved:', aiMsg.toolId);
        bridge.send({
          type: 'STATE_UPDATE',
          aiDetection: detection,
        });
      } else {
        logger.warn('AI', 'Selected tool not available:', aiMsg.toolId);
      }
    } else if (m.type === 'AI_CURSOR_INSTALL_PLUGIN') {
      // Open Cursor Marketplace for plugin installation
      logger.debug('AI', 'Opening Cursor Marketplace for Harness Plugin');
      await vscode.env.openExternal(
        vscode.Uri.parse('https://cursor.com/marketplace/harness')
      );
    } else if (m.type === 'AI_CURSOR_CONNECT_OAUTH') {
      // Send prompt to Cursor to help user with authentication
      logger.info('AI', 'Sending authentication help prompt to Cursor');

      try {
        const prompt = 'Authenticate to the Harness MCP server';

        const result = await launchAI({
          prompt,
          toolId: 'cursor',
          config: currentConfig || undefined,
        });

        if (result.type === 'launched') {
          bridge.send({
            type: 'AI_LAUNCHED',
            tool: 'cursor',
          });
        } else if (result.type === 'error') {
          bridge.send({
            type: 'AI_ERROR',
            message: result.error || 'Failed to open Cursor',
          });
        }
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : String(error);
        logger.error('AI', 'Failed to launch Cursor for authentication help:', msg);
        bridge.send({
          type: 'AI_ERROR',
          message: msg,
        });
      }
    } else if (m.type === 'startEnvVarOnboarding') {
      // Delegate to the existing command handler
      vscode.commands.executeCommand('harness.startEnvVarOnboarding');
    }
  });

  // When sidebar becomes visible, trigger a fresh poll so data appears immediately
  bridge.onReady(() => {
    if (poller) {
      poller.refresh();
    }
    // Re-sync the admin gate: the sidebar webview may have been recreated since the last change.
    bridge.send({ type: 'AIDA_STATUS', status: aida.getStatus() });
  });

  // Listen for VS Code theme changes and notify webview
  context.subscriptions.push(
    vscode.window.onDidChangeActiveColorTheme(async (theme) => {
      logger.debug('Extension', 'IDE theme changed:', {
        kind: theme.kind,
        kindName: theme.kind === 1 ? 'Light' : theme.kind === 2 ? 'Dark' : theme.kind === 3 ? 'HighContrast' : 'HighContrastLight'
      });
      const { getWebviewThemeVariation } = await import('./fme/fmeClient');
      const webviewTheme = getWebviewThemeVariation();
      const ideThemeKind = vscode.window.activeColorTheme.kind;
      updateActiveChatTheme(ideThemeKind);
      // Send updated theme to webview via GIT_CONTEXT message
      const gitCtx = await import('./git/gitContext');
      const ctx = await gitCtx.getGitContext();
      const config = await configManager.getConfig();
      if (config) {
        const defaultView = vscode.workspace.getConfiguration('harness').get<string>('defaultView', 'pipelines');
        const { getLogViewerVariation, getAiChatEnabled } = await import('./fme/fmeClient');
        const logViewerVariation = await getLogViewerVariation();
        const aiChatEnabled = getAiChatEnabled();
        logger.debug('Extension', 'Sending theme update to webview:', { webviewTheme, ideThemeKind });
        bridge.send({
          type: 'GIT_CONTEXT',
          ctx,
          org: config.orgIdentifier,
          project: config.projectIdentifier,
          defaultView,
          logViewerVariation,
          webviewTheme,
          ideThemeKind,
          aiChatEnabled,
        });
      }
    })
  );

  // Track currently viewed execution for export
  let currentViewedExecution: { execution: any; executionGraph?: any; source: 'live' | 'history' } | null = null;

  // Build the chat context (pipeline URL + label) from the currently viewed
  // execution, or a general ai-agents context when nothing is open. Shared by
  // both the open-chat command and the auto-follow hook so they never diverge.
  const buildChatContext = (
    cfg: { baseUrl: string; accountIdentifier: string; orgIdentifier: string; projectIdentifier: string },
  ): IntelligenceChatContext => {
    const { baseUrl, accountIdentifier, orgIdentifier, projectIdentifier } = cfg;
    if (currentViewedExecution?.execution) {
      const ex = currentViewedExecution.execution;
      const mi = ex.moduleInfo ?? {};
      const module = mi.sto ? 'sto' : mi.ci ? 'ci' : mi.cd ? 'cd' : 'ai-agents';
      return {
        currentUrl: `${baseUrl}/ng/account/${accountIdentifier}/all/orgs/${orgIdentifier}/projects/${projectIdentifier}/pipelines/${ex.pipelineIdentifier}/deployments/${ex.planExecutionId}/pipeline`,
        module,
        pipelineName: ex.name ?? ex.pipelineIdentifier,
        planExecutionId: ex.planExecutionId,
      };
    }
    return {
      currentUrl: `${baseUrl}/ng/account/${accountIdentifier}/module/ai-agents/orgs/${orgIdentifier}/projects/${projectIdentifier}/worker-agents`,
      module: 'ai-agents',
    };
  };

  // Auto-follow: whenever the viewed execution changes, keep an open chat's
  // context in sync (no-op if the chat panel isn't open).
  // Only push context to the chat when the viewed execution's identity changes
  // (EXECUTION_UPDATE fires on every poll tick — we don't want to spam/re-highlight).
  let lastSyncedContextKey: string | undefined;
  const syncChatContext = () => {
    if (!currentConfig) { return; }
    const key = currentViewedExecution?.execution?.planExecutionId ?? '__none__';
    if (key === lastSyncedContextKey) { return; }
    lastSyncedContextKey = key;
    updateActiveChatContext(buildChatContext(currentConfig));
  };

  // Update status bar from execution messages + track current execution
  const origSend = bridge.send.bind(bridge);
  bridge.send = (message) => {
    // Debug: Log all messages to see what's being sent
    logger.debug('Bridge', 'Sending message:', message.type);

    origSend(message);
    // Process HISTORY_DETAIL first - it should take precedence over EXECUTION_UPDATE
    if (message.type === 'HISTORY_DETAIL') {
      // Track execution when viewing from history
      currentViewedExecution = {
        execution: message.execution,
        executionGraph: message.executionGraph,
        source: 'history',
      };
      logger.debug('Extension', 'Tracked HISTORY_DETAIL:', {
        name: message.execution.name,
        planExecutionId: message.execution.planExecutionId,
        hasGraph: !!message.executionGraph,
      });
      syncChatContext();
      reconcileLogStreams(message.executionGraph, logProvider);
    } else if (message.type === 'EXECUTION_UPDATE') {
      const ex = message.execution;
      statusBar.updateFromStatus(ex.status, ex.name ?? ex.pipelineIdentifier ?? 'Pipeline');
      reconcileLogStreams(message.executionGraph, logProvider);
      // Track execution being viewed from live mode
      // Don't overwrite history detail executions
      if (currentViewedExecution?.source !== 'history') {
        currentViewedExecution = {
          execution: ex,
          executionGraph: message.executionGraph,
          source: 'live',
        };
        logger.debug('Extension', 'Tracked EXECUTION_UPDATE:', {
          name: ex.name,
          planExecutionId: ex.planExecutionId,
          hasGraph: !!message.executionGraph,
        });
        syncChatContext();
      } else {
        // Update the execution data but keep source as 'history'
        currentViewedExecution.execution = ex;
        currentViewedExecution.executionGraph = message.executionGraph;
        logger.debug('Extension', 'Updated EXECUTION_UPDATE (keeping history source):', {
          name: ex.name,
          planExecutionId: ex.planExecutionId,
        });
      }
    } else if (message.type === 'NO_EXECUTION') {
      statusBar.setIdle();
      // Only clear tracked execution if it's from live mode
      // History detail executions should persist even when live poller sends NO_EXECUTION
      logger.debug('Extension', 'NO_EXECUTION received, currentViewedExecution:', currentViewedExecution?.source || 'null');
      if (currentViewedExecution?.source === 'live') {
        currentViewedExecution = null;
        logger.debug('Extension', 'Cleared live execution (NO_EXECUTION)');
        syncChatContext();
      } else {
        logger.debug('Extension', 'Keeping execution (not from live mode)');
      }
    } else if (message.type === 'AUTH_ERROR') {
      statusBar.setNotConfigured();
    }
  };

  // ── Commands ──────────────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('harness.configureApiKey', async () => {
      const success = await runOnboarding(secretStore, configManager);
      if (success) {
        await startPoller();
        // Force webview to re-render by sending a refresh signal
        const ctx = await (await import('./git/gitContext')).getGitContext();
        const config = await configManager.getConfig();
        if (config) {
          const cfg = vscode.workspace.getConfiguration('harness');
          const defaultView = cfg.get<string>('defaultView', 'pipelines');
          const authSource = cfg.get<string>('authSource', 'pat');
          const { getLogViewerVariation, getWebviewThemeVariation, getAiChatEnabled } = await import('./fme/fmeClient');
          const logViewerVariation = await getLogViewerVariation();
          const webviewTheme = getWebviewThemeVariation();
          const aiChatEnabled = getAiChatEnabled();
          const ideThemeKind = vscode.window.activeColorTheme.kind;
          bridge.send({
            type: 'GIT_CONTEXT',
            ctx,
            org: config.orgIdentifier,
            project: config.projectIdentifier,
            authSource,
            defaultView,
            logViewerVariation,
            webviewTheme,
            ideThemeKind,
            aiChatEnabled,
          });
        }
      }
    }),

    vscode.commands.registerCommand('harness.selectProject', async () => {
      const ok = await runWorkspaceSetup(secretStore);
      if (ok) {
        // Restart poller with new org/project - this will fetch fresh data
        await startPoller();
      }
    }),

    vscode.commands.registerCommand('harness.switchProject', async () => {
      const ok = await runWorkspaceOverride(secretStore);
      if (ok) {
        // Restart poller with new org/project - this will fetch fresh data
        await startPoller();
      }
    }),

    vscode.commands.registerCommand('harness.startEnvVarOnboarding', async () => {
      const creds = readEnvCredentials();
      if (!creds.allPresent) {
        vscode.window.showWarningMessage(
          'Harness: Environment variables are no longer set. Try reloading the window.'
        );
        return;
      }
      const ok = await runEnvVarOnboarding(creds, configManager);
      logger.info('Extension', 'Env var onboarding result:', ok);
      if (ok) {
        // Refresh with new org/project - mark as configured
        const newConfig = await configManager.getConfig();
        logger.info('Extension', 'New config after env onboarding:', { org: newConfig?.orgIdentifier, project: newConfig?.projectIdentifier });
        if (newConfig) {
          const cfg = vscode.workspace.getConfiguration('harness');
          const defaultView = cfg.get<string>('defaultView', 'pipelines');
          const authSource = cfg.get<string>('authSource', 'pat');
          const { getLogViewerVariation, getWebviewThemeVariation, getAiChatEnabled } = await import('./fme/fmeClient');
          const logViewerVariation = await getLogViewerVariation();
          const webviewTheme = getWebviewThemeVariation();
          const aiChatEnabled = getAiChatEnabled();
          const ideThemeKind = vscode.window.activeColorTheme.kind;
          logger.info('Extension', 'Sending STATE_UPDATE and GIT_CONTEXT to webview');
          bridge.send({
            type: 'STATE_UPDATE',
            configured: true,
          } as any);
          bridge.send({
            type: 'GIT_CONTEXT',
            ctx: null,
            org: newConfig.orgIdentifier,
            project: newConfig.projectIdentifier,
            authSource,
            defaultView,
            logViewerVariation,
            webviewTheme,
            ideThemeKind,
            aiChatEnabled,
          });
          logger.info('Extension', 'Messages sent, starting poller');
        }
        await startPoller();
      }
    }),

    vscode.commands.registerCommand('harness.resetConfiguration', async () => {
      const confirm = await vscode.window.showWarningMessage(
        'Reset all Harness configuration? This will clear your API key, account settings, and org/project selection.',
        { modal: true },
        'Reset Configuration'
      );
      if (confirm !== 'Reset Configuration') return;

      // Clear secret storage
      await secretStore.deleteApiKey();

      // Clear all settings
      const cfg = vscode.workspace.getConfiguration('harness');
      await cfg.update('baseUrl', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('accountIdentifier', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('orgIdentifier', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('projectIdentifier', undefined, vscode.ConfigurationTarget.Global);
      await cfg.update('authSource', 'pat', vscode.ConfigurationTarget.Global);

      // Clear workspace overrides if a workspace is open
      if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
        await cfg.update('baseUrl', undefined, vscode.ConfigurationTarget.Workspace);
        await cfg.update('accountIdentifier', undefined, vscode.ConfigurationTarget.Workspace);
        await cfg.update('orgIdentifier', undefined, vscode.ConfigurationTarget.Workspace);
        await cfg.update('projectIdentifier', undefined, vscode.ConfigurationTarget.Workspace);
      }

      // Stop poller and reset UI
      poller?.dispose();
      poller = undefined;
      statusBar.setNotConfigured();
      bridge.send({ type: 'AUTH_ERROR' });

      vscode.window.showInformationMessage('Harness: Configuration reset. You can now reconfigure from scratch.');
    }),

    vscode.commands.registerCommand('harness.refreshNow', () => {
      // If a poller exists, do a lightweight single tick refresh
      // otherwise restart the full poller
      if (poller) {
        poller.refresh();
      } else {
        startPoller();
      }
    }),

    vscode.commands.registerCommand('harness.openInHarness', () => {
      // Opens the execution in browser using base URL
      if (currentConfig) {
        vscode.env.openExternal(vscode.Uri.parse(
          `${currentConfig.baseUrl}/ng/account/${currentConfig.accountIdentifier}/pipelines`
        ));
      }
    }),

    vscode.commands.registerCommand('harness.rerunStage', () => {
      vscode.window.showInformationMessage('Harness: Re-run stage — open the execution in Harness to trigger a re-run.');
    }),

    vscode.commands.registerCommand('harness.rerunTest', () => {
      vscode.window.showInformationMessage('Harness: Re-run test — open the execution in Harness to trigger a re-run.');
    }),

    vscode.commands.registerCommand('harness.exportLastExecution', async () => {
      // Export the currently viewed execution (from live mode or history detail)
      logger.debug('Extension', 'Export command triggered.');
      logger.debug('Extension', 'Current execution:', currentViewedExecution ? {
        hasExecution: !!currentViewedExecution.execution,
        hasGraph: !!currentViewedExecution.executionGraph,
        planExecutionId: currentViewedExecution.execution?.planExecutionId,
        name: currentViewedExecution.execution?.name
      } : 'null');

      const executionData = currentViewedExecution;
      if (!executionData) {
        logger.debug('Extension', 'No execution data available for export');
        vscode.window.showWarningMessage('Harness: No execution is currently being viewed. Open a pipeline execution first.');
        return;
      }

      const pipelineName = executionData.execution.name || executionData.execution.pipelineIdentifier || 'execution';
      const fileName = `${pipelineName.replace(/[^a-z0-9]/gi, '-').toLowerCase()}.json`;

      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(fileName),
        filters: { 'JSON Files': ['json'] },
      });

      if (uri) {
        await vscode.workspace.fs.writeFile(uri, Buffer.from(JSON.stringify(executionData, null, 2)));
        vscode.window.showInformationMessage(`Harness: Execution data exported to ${uri.fsPath}`);
        await vscode.commands.executeCommand('vscode.open', uri);
      }
    }),

    vscode.commands.registerCommand('harness.showDebugOutput', () => {
      outputChannel.show();
    }),

    vscode.commands.registerCommand('harness.debugFmeFlags', async () => {
      const { refreshFmeClient } = await import('./fme/fmeClient');
      refreshFmeClient();
      vscode.window.showInformationMessage('FME: Flag states logged to Output panel (View → Output → Harness). Set logLevel=debug for details.');
    }),

    vscode.commands.registerCommand('harness.openIntelligenceChat', async () => {
      const cfg = await configManager.getConfig();
      if (!cfg) {
        vscode.window.showWarningMessage('Harness: Please configure your API key before using Intelligence Chat.');
        vscode.commands.executeCommand('harness.configureApiKey');
        return;
      }
      if (!(await ensureAidaEnabled(cfg))) return;

      // Build context from currently viewed execution (if any)
      let chatContext: import('./ai/aidaChatPanel').IntelligenceChatContext | undefined;

      if (currentViewedExecution?.execution) {
        const ex = currentViewedExecution.execution;
        const { baseUrl, accountIdentifier, orgIdentifier, projectIdentifier } = cfg;

        // Determine module from execution moduleInfo keys
        const mi = ex.moduleInfo ?? {};
        const module = mi.sto ? 'sto' : mi.ci ? 'ci' : mi.cd ? 'cd' : 'ai-agents';

        // Build the execution URL — this is what AIDA uses to pull context server-side
        const currentUrl = `${baseUrl}/ng/account/${accountIdentifier}/all/orgs/${orgIdentifier}/projects/${projectIdentifier}/pipelines/${ex.pipelineIdentifier}/deployments/${ex.planExecutionId}/pipeline`;

        chatContext = {
          currentUrl,
          module,
          pipelineName: ex.name ?? ex.pipelineIdentifier,
          planExecutionId: ex.planExecutionId,
        };
      } else if (cfg) {
        // No execution open — use the worker-agents page as context (general ai-agents)
        const { baseUrl, accountIdentifier, orgIdentifier, projectIdentifier } = cfg;
        chatContext = {
          currentUrl: `${baseUrl}/ng/account/${accountIdentifier}/module/ai-agents/orgs/${orgIdentifier}/projects/${projectIdentifier}/worker-agents`,
          module: 'ai-agents',
        };
      }

      await openAidaChatPanel(context, configManager, chatContext);
    }),
  );

  // ── Config / secret change listeners ─────────────
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('harness')) {
        startPoller();
      }
    }),

    secretStore.onDidChange(() => {
      startPoller();
    })
  );

  // ── FF Decorations (passive) ──────────────────────
  registerFfDecorations(
    context,
    () => currentClient,
    () => currentConfig
  );

  // ── Initial start ─────────────────────────────────
  // Validate auth source and check if configured
  const authSource = vscode.workspace.getConfiguration('harness').get<string>('authSource', 'pat');

  if (authSource === 'env') {
    // Validate env vars are still present
    const envCreds = readEnvCredentials();
    if (!envCreds.allPresent) {
      // Env vars were removed - clear authSource and show error
      logger.warn('Extension', 'authSource=env but env vars not found - clearing authSource');
      await vscode.workspace.getConfiguration('harness').update('authSource', 'pat', vscode.ConfigurationTarget.Global);
      statusBar.setNotConfigured();
      bridge.send({ type: 'AUTH_ERROR' });
      vscode.window.showWarningMessage(
        'Harness: Environment variables (HARNESS_API_KEY, HARNESS_BASE_URL, HARNESS_ACCOUNT_ID) are no longer set. Please reload the window after setting them, or reconfigure with a Personal Access Token.',
        'Reload Window',
        'Configure PAT'
      ).then(action => {
        if (action === 'Reload Window') {
          vscode.commands.executeCommand('workbench.action.reloadWindow');
        } else if (action === 'Configure PAT') {
          vscode.commands.executeCommand('harness.configureApiKey');
        }
      });
      return;
    }
  }

  const configured = await configManager.isConfigured();
  if (configured) {
    await startPoller();
  } else {
    statusBar.setNotConfigured();
    bridge.send({ type: 'AUTH_ERROR' });
  }

  // ── AI Tool Detection (non-blocking) ──────────────
  // Detect Claude Code CLI/Extension and check MCP readiness.
  // Settings migration and PATH lookup stay off the activation path.
  migrateAiSettings(context).catch(err => {
    logger.error('AI', 'Failed to migrate AI settings:', err);
  }).then(() => detectAITools(getAIToolPreference())).then(detection => {
    logger.debug('AI', 'Detection complete:', { tools: detection.tools.map(t => `${t.id} (MCP: ${t.mcpReady})`).join(', '), activeTool: detection.activeTool });
    bridge.send({
      type: 'STATE_UPDATE',
      aiDetection: detection,
      aiDestination: getAIDestination(),
    });
  }).catch(err => {
    logger.error('AI', 'Detection failed:', err);
    // Send empty detection result on error
    const { detectMCPScope } = require('./ai/detector');
    const scope = detectMCPScope();
    bridge.send({
      type: 'STATE_UPDATE',
      aiDetection: { tools: [], activeTool: null, mcpConfigPath: null, mcpScope: scope },
    });
  });
}

// ── History fetch helpers ──────────────────────────────────────────────────

async function fetchExecutionHistory(
  config: { baseUrl: string; accountIdentifier: string; orgIdentifier: string; projectIdentifier: string; apiKey: string },
  bridge: WebviewBridge,
  page: number,
  filter: string,
  pageSize: number,
  pipelineId?: string,
  range: string = 'LAST_24_HOURS'
): Promise<void> {
  logger.debug('Extension', 'fetchExecutionHistory called', { page, filter, pageSize, pipelineId, range, org: config.orgIdentifier, project: config.projectIdentifier });
  try {
    const client = new HarnessClient(config);

    // Build the time window as an explicit rolling startTime/endTime for EVERY
    // range. Verified: the named enums (LAST_3_MONTHS etc.) are *calendar-period*
    // filters — LAST_3_MONTHS returns the 3 whole months BEFORE the current one,
    // so the newest row is 30+ days old even sorted DESC. Explicit windows give a
    // true "last N up to now", newest-first. 'ALL' omits the filter entirely.
    const DAY = 86_400_000;
    const RANGE_DAYS: Record<string, number> = {
      LAST_24_HOURS: 1,
      LAST_7_DAYS: 7,
      LAST_30_DAYS: 30,
      LAST_3_MONTHS: 90,
      LAST_12_MONTHS: 365,
    };
    const requestBody: any = { filterType: 'PipelineExecution' };
    if (range !== 'ALL') {
      const now = Date.now();
      const days = RANGE_DAYS[range] ?? 1;
      requestBody.timeRange = { startTime: now - days * DAY, endTime: now };
    }

    // Push status + pipeline filters server-side so counts and paging are real.
    const STATUS_MAP: Record<string, string[]> = {
      failed:  ['Failed', 'Aborted', 'Expired', 'IgnoreFailed'],
      success: ['Success'],
      waiting: ['ApprovalWaiting', 'InterventionWaiting', 'ResourceWaiting'],
    };
    if (STATUS_MAP[filter]) { requestBody.status = STATUS_MAP[filter]; }
    if (pipelineId) { requestBody.pipelineIdentifiers = [pipelineId]; }

    logger.debug('Extension', 'fetchExecutionHistory request', { page, filter, range, body: requestBody });

    // Fetch a larger page size to have enough data for client-side filtering
    const response = await client.post<{
      data?: {
        content?: Array<{
          planExecutionId: string;
          pipelineIdentifier: string;
          name: string;
          status: string;
          startTs: number;
          endTs?: number;
          moduleInfo?: Record<string, unknown>;
          executionTriggerInfo?: {
            triggeredBy?: { identifier?: string; email?: string };
          };
        }>;
        totalElements?: number;
      };
    }>(
      '/pipeline/api/pipelines/execution/summary',
      requestBody,
      {
        accountIdentifier: config.accountIdentifier,
        orgIdentifier: config.orgIdentifier,
        projectIdentifier: config.projectIdentifier,
        page: String(page),        // real server-side page
        size: String(pageSize),    // real page size
        sort: 'startTs,DESC',
      }
    );

    // Status + pipeline filters and pagination are now server-side, so the
    // returned content is exactly the requested page and totalElements is real.
    const paginatedExecutions = response.data?.content ?? [];
    const total = response.data?.totalElements ?? paginatedExecutions.length;

    logger.debug('Extension', 'Received executions from API', {
      count: paginatedExecutions.length,
      total,
      page,
      filter,
    });

    // Get current git context to mark current commit
    const { getGitContext, extractTriggerShas, shaMatch } = await import('./git/gitContext');
    const gitCtx = await getGitContext();

    const enhancedExecutions = paginatedExecutions.map(ex => {
      // Extract git info
      const shas = extractTriggerShas(ex);
      const gitSha = shas[0];
      const mi = ex.moduleInfo as any;

      // Try multiple possible branch locations in the response
      let gitBranch = mi?.ci?.branch;
      if (!gitBranch && mi?.ci?.ciExecutionInfoDTO?.branch) {
        // Could be object with name property or string
        gitBranch = typeof mi.ci.ciExecutionInfoDTO.branch === 'string'
          ? mi.ci.ciExecutionInfoDTO.branch
          : mi.ci.ciExecutionInfoDTO.branch.name;
      }

      const isCurrentCommit = gitCtx ? shas.some(sha => shaMatch(gitCtx.commitSha, sha)) : false;

      return {
        planExecutionId: ex.planExecutionId,
        pipelineIdentifier: ex.pipelineIdentifier,
        name: ex.name,
        status: ex.status,
        startTs: ex.startTs,
        endTs: ex.endTs,
        moduleInfo: ex.moduleInfo,
        // Stage-level module map — lets the row detect security (STO) even when
        // it runs as steps inside a CI/other stage (top-level moduleInfo misses it).
        layoutNodeMap: (ex as any).layoutNodeMap,
        triggerInfo: ex.executionTriggerInfo,
        gitSha,
        gitBranch,
        isCurrentCommit,
      };
    });

    logger.debug('Extension', 'Sending HISTORY_LIST', { count: enhancedExecutions.length, total, page });
    bridge.send({
      type: 'HISTORY_LIST',
      executions: enhancedExecutions as any,
      total,
      page,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('Extension', 'fetchExecutionHistory error', error);
    vscode.window.showErrorMessage(`Harness: Failed to fetch execution history — ${msg}`);
    // Send empty list to clear loading state
    bridge.send({
      type: 'HISTORY_LIST',
      executions: [],
      total: 0,
      page: 0,
    });
  }
}

async function fetchExecutionDetail(
  config: { baseUrl: string; accountIdentifier: string; orgIdentifier: string; projectIdentifier: string; apiKey: string },
  bridge: WebviewBridge,
  diagnostics: DiagnosticsManager,
  planExecutionId: string
): Promise<void> {
  try {
    const client = new HarnessClient(config);

    const response = await client.get<{
      data?: {
        pipelineExecutionSummary?: any;
        executionGraph?: any;
      };
    }>(
      `/pipeline/api/pipelines/execution/v2/${planExecutionId}`,
      {
        accountIdentifier: config.accountIdentifier,
        orgIdentifier: config.orgIdentifier,
        projectIdentifier: config.projectIdentifier,
        renderFullBottomGraph: 'true',
      }
    );

    const execution = response.data?.pipelineExecutionSummary;
    const executionGraph = response.data?.executionGraph;

    if (!execution) {
      vscode.window.showErrorMessage('Harness: Execution not found');
      return;
    }

    // Build Harness URL
    const harnessUrl = `${config.baseUrl}/ng/account/${config.accountIdentifier}/all/orgs/${config.orgIdentifier}/projects/${config.projectIdentifier}/pipelines/${execution.pipelineIdentifier}/executions/${planExecutionId}/pipeline`;

    // Build commit URL from execution data (not local git context)
    const { extractTriggerShas, buildCommitUrl } = await import('./git/gitContext');
    const shas = extractTriggerShas(execution);
    const commitSha = shas[0];
    let commitWebUrl: string | undefined;

    if (commitSha) {
      const ci = execution.moduleInfo?.ci as any;

      // Try to get repo URL from execution data first
      let repoUrl = ci?.repoUrl;

      // If not in ci.repoUrl, check if we can extract from logBaseKey or other fields
      // logBaseKey format: accountId:X/orgId:Y/projectId:Z/pipelineId:P/...
      if (!repoUrl && ci?.repoName) {
        // Strip scope prefixes from repo name (Harness uses these internally)
        // Examples: "org.MyRepo" → "MyRepo", "_project_MyRepo" → "MyRepo"
        let cleanRepoName = ci.repoName;
        if (cleanRepoName.startsWith('org.')) {
          cleanRepoName = cleanRepoName.substring(4);
        } else if (cleanRepoName.startsWith('_project_')) {
          cleanRepoName = cleanRepoName.substring(9);
        } else if (cleanRepoName.startsWith('account.')) {
          cleanRepoName = cleanRepoName.substring(8);
        }

        // For Harness Code repos, we need to construct the git URL
        // Try to extract org/project from the execution's own context
        const logBaseKey = Object.values(executionGraph?.nodeMap ?? {}).find((n: any) => n.logBaseKey)?.logBaseKey as string | undefined;
        if (logBaseKey) {
          const orgMatch = logBaseKey.match(/orgId:([^/]+)/);
          const projectMatch = logBaseKey.match(/projectId:([^/]+)/);

          if (orgMatch) {
            const execOrg = orgMatch[1];

            // Check if repo is org-level or project-level
            // If repoName starts with "org.", it's an org-level repo
            if (ci.repoName.startsWith('org.')) {
              // Org-level repo: git.harness.io/{account}/{org}/{repo}
              repoUrl = `https://git.harness.io/${config.accountIdentifier}/${execOrg}/${cleanRepoName}`;
            } else if (projectMatch) {
              // Project-level repo: git.harness.io/{account}/{org}/{project}/{repo}
              const execProject = projectMatch[1];
              repoUrl = `https://git.harness.io/${config.accountIdentifier}/${execOrg}/${execProject}/${cleanRepoName}`;
            }
          }
        }

        // Fallback: use current config (might be wrong if user switched)
        if (!repoUrl) {
          repoUrl = `https://git.harness.io/${config.accountIdentifier}/${config.orgIdentifier}/${config.projectIdentifier}/${cleanRepoName}`;
        }
      }

      if (repoUrl) {
        commitWebUrl = buildCommitUrl(repoUrl, commitSha, config.baseUrl);
      }
    }

    logger.debug('Extension', 'Dispatching modules for history detail:', {
      planExecutionId,
      status: execution.status,
      hasGraph: !!executionGraph
    });

    // Dispatch modules to detect approvals, TI, etc.
    await dispatchModules(
      execution,
      executionGraph ?? null,
      client,
      config,
      diagnostics,
      bridge,
      undefined, // no git context for history view
      harnessUrl
    );

    // Send execution detail (logs will be fetched on-demand when user clicks steps)
    bridge.send({
      type: 'HISTORY_DETAIL',
      execution,
      executionGraph: executionGraph ?? null,
      harnessUrl,
      commitWebUrl,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('Extension', 'fetchExecutionDetail error', error);
    vscode.window.showErrorMessage(`Harness: Failed to fetch execution detail — ${msg}`);
    // Clear loading state in webview
    bridge.send({
      type: 'EXECUTION_ERROR',
      message: msg,
    });
  }
}

async function openAgentChatTabForStep(
  config: { baseUrl: string; accountIdentifier: string; orgIdentifier: string; projectIdentifier: string; apiKey: string },
  logBaseKey: string,
  stepName?: string,
  stageName?: string,
  pipelineName?: string,
  planExecutionId?: string,
  status?: string,
  durationMs?: number,
  bridge?: typeof import('./ui/webviewBridge').WebviewBridge.prototype,
  nodeId?: string
): Promise<void> {
  if (nodeId && bridge) {
    bridge.send({ type: 'STEP_LOGS_LOADING', nodeId });
  }
  try {
    await openAgentChatTab({
      stepName: stepName || 'Agent',
      stageName: stageName || '',
      pipelineName: pipelineName || 'Pipeline',
      planExecutionId: planExecutionId || '',
      logBaseKey,
      status: (status?.toUpperCase() as any) || 'SUCCESS',
      durationMs,
      config,
    });
    if (nodeId && bridge) {
      bridge.send({ type: 'STEP_LOGS_OPENED_IN_TAB', nodeId });
    }
  } catch (err) {
    logger.error('Extension', 'Failed to open agent chat tab:', err);
    // Fall back to normal log fetch
    if (nodeId && bridge) {
      const { fetchStepLogs } = await import('./api/logService');
      const lines = await fetchStepLogs(config as any, logBaseKey).catch(() => [] as string[]);
      if (lines.length > 0) {
        bridge.send({ type: 'LOG_CHUNK', nodeId, lines, autoExpand: false });
      } else {
        bridge.send({ type: 'STEP_LOGS_EMPTY', nodeId });
      }
    }
  }
}

async function fetchStepLogsOnDemand(
  config: { baseUrl: string; accountIdentifier: string; orgIdentifier: string; projectIdentifier: string; apiKey: string },
  bridge: WebviewBridge,
  logProvider: LogContentProvider,
  logBaseKey: string,
  nodeId: string,
  stepName?: string,
  stageName?: string,
  pipelineName?: string,
  planExecutionId?: string,
  status?: string,
  durationMs?: number,
  logOptions?: { units?: LogUnit[]; endTs?: number | null },
): Promise<void> {
  const startTime = Date.now();
  try {
    logger.debug('Extension', 'Fetching logs on-demand', { logBaseKey, nodeId, units: logOptions?.units?.length ?? 0 });

    // Send loading state
    bridge.send({
      type: 'STEP_LOGS_LOADING',
      nodeId,
    });

    const { fetchStepLogs } = await import('./api/logService');
    let lines: string[] = [];
    try {
      lines = await fetchStepLogs(config as any, logBaseKey, logOptions);
      logger.debug('Extension', `Fetched ${lines.length} lines`, {
        nodeId,
        elapsed: `${((Date.now() - startTime) / 1000).toFixed(1)}s`,
      });
    } catch (err) {
      logger.error('Extension', 'Log fetch error:', err);
    }

    const variation = await getLogViewerVariation();
    const isLiveStep = ACTIVE_LOG_STATUSES.has(normalizeStatus(status));

    if (lines.length > 0) {
      // Agent log detection fallback: if logs look like a Harness AI agent run,
      // open the chat viewer even if the webview didn't set isAgent on the step
      if (isAgentLog(lines) && stepName && stageName) {
        logger.debug('Extension', 'Detected agent log content — opening chat tab', { stepName, nodeId });
        await openAgentChatTab({
          stepName,
          stageName,
          pipelineName: pipelineName || 'Pipeline',
          planExecutionId: planExecutionId || '',
          logBaseKey,
          status: (status?.toUpperCase() as any) || 'SUCCESS',
          durationMs,
          config,
        });
        bridge.send({ type: 'STEP_LOGS_OPENED_IN_TAB', nodeId });
        return;
      }

      logger.debug('Extension', `Log viewer variation: ${variation}`, { nodeId });

      if (variation === 'expanded' && stepName && stageName) {
        // Open logs in editor tab
        logger.debug('Extension', 'Opening logs in editor tab', {
          stepName,
          stageName,
          pipelineName,
          planExecutionId,
          status,
          linesCount: lines.length,
          firstLine: lines[0]?.substring(0, 50),
        });
        await openLogAsEditorTab(
          {
            stepName: stepName,
            stageName: stageName,
            pipelineName: pipelineName || 'Pipeline',
            planExecutionId: planExecutionId || '',
            status: status || 'SUCCESS',
            durationMs: durationMs,
            logLines: lines,
            live: isLiveStep,
          },
          logProvider,
          { follow: isLiveStep },
        );
        // Notify webview that logs were opened in editor tab
        bridge.send({
          type: 'STEP_LOGS_OPENED_IN_TAB',
          nodeId,
        });
      } else {
        // Inline mode (control) - send logs to webview
        logger.debug('Extension', `✓ Sending ${lines.length} log lines to webview`, { nodeId });
        bridge.send({
          type: 'LOG_CHUNK',
          nodeId,
          lines,
          replace: true,
          autoExpand: false, // Don't auto-expand in detail view - let user click to expand
        });
        logger.debug('Extension', '✓ LOG_CHUNK message sent', { nodeId });
      }
    } else {
      logger.debug('Extension', `✗ No logs found (${((Date.now() - startTime) / 1000).toFixed(1)}s)`, {
        nodeId,
        logBaseKey
      });
      bridge.send({
        type: 'STEP_LOGS_EMPTY',
        nodeId,
      });
    }

    // Phase 2: tail a running step's log key so new lines show up without a
    // manual retry. Bounded by reconcileLogStreams() — closed shortly after
    // the step goes terminal, or immediately if the user leaves this execution.
    if (isLiveStep) {
      const streamKey = logOptions?.units?.[0]?.key ?? logBaseKey;
      if (variation === 'expanded' && stepName && stageName) {
        const keyWithExt = `${logStepKey({
          stepName, stageName,
          pipelineName: pipelineName || 'Pipeline',
          planExecutionId: planExecutionId || '',
          status: 'RUNNING', logLines: [],
        })}.log`;
        liveEditorLogs.set(nodeId, {
          info: { stepName, stageName, pipelineName: pipelineName || 'Pipeline', planExecutionId: planExecutionId || '', status: 'RUNNING', durationMs, live: true },
          lines: [...lines],
          keyWithExt,
        });
        // The stream replays the step from its first line, so its first batch
        // replaces the snapshot instead of duplicating it.
        let replaced = false;
        activeLogStreams.start(nodeId, config, streamKey, (batch) => {
          const entry = liveEditorLogs.get(nodeId);
          if (!entry) return;
          if (!replaced) { entry.lines = []; replaced = true; }
          entry.lines.push(...batch);
          logProvider.setLog(entry.keyWithExt, formatLogContent({ ...entry.info, logLines: entry.lines }), { follow: true });
        });
      } else {
        let replaced = false;
        activeLogStreams.start(nodeId, config, streamKey, (batch) => {
          bridge.send({ type: 'LOG_CHUNK', nodeId, lines: batch, replace: !replaced });
          replaced = true;
        });
      }
    }
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error('Extension', 'Fatal error fetching step logs:', { error: msg, nodeId, logBaseKey });
    bridge.send({
      type: 'STEP_LOGS_ERROR',
      nodeId,
      error: msg,
    });
  }
}

export function deactivate(): void {
  // Cleanup FME client
  destroyFmeClient();
  stopAllLogStreams();
  // All disposables are registered in context.subscriptions — nothing to do here
}
