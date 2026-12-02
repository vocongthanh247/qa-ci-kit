import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  loadAutomationConfig,
  resolvePlaneCredentials,
  resolveSurfacesForTask,
} from './config.js';
import {
  inspectSurfaceConfigKeys,
  loadGapStore,
  upsertAutomationGap,
  type AutomationGapEntry,
  type GapCategory,
  type GapSeverity,
  type GapStatus,
} from './gaps.js';
import { PlaneClient } from './plane-client.js';
import { redactSensitiveText } from './redaction.js';
import { sendTelegramNotification } from './telegram.js';
import { ingestRunsIntoTriage, loadTriageStore, updateTriageEntryStatus } from './triage.js';
import type {
  CanonicalFailure,
  CanonicalTestRun,
  PlaneCycle,
  PlaneModule,
  PlaneState,
  PlaneSyncOptions,
  PlaneSyncSummary,
  PlaneWorkItem,
  SurfaceConfig,
  TriageEntry,
  TriageIngestSummary,
  TriageStatus,
  WorkItemFilter,
} from './types.js';

export interface AutomationGenerationPolicy {
  requiredCategories: readonly string[];
  fliStepAndLocatorStandards: readonly string[];
  crossSystemPatterns: readonly string[];
  missingContextProtocol: readonly string[];
  mcpContinuousImprovementRule: string;
  nonAutomatableProtocol: {
    prohibitedActions: readonly string[];
    blockerClassifications: readonly string[];
    requiredEscalationSteps: readonly string[];
  };
}

export const DEFAULT_AUTOMATION_POLICY: AutomationGenerationPolicy = {
  requiredCategories: [
    'Happy path (core acceptance criteria)',
    'Validation & boundary inputs (empty, invalid format, max length, duplicate)',
    'Authentication & RBAC negative access (401/403, cross-role/cross-tenant denial)',
    'State mutation Before-Action-After & List-to-Detail consistency + cleanup',
    'Cross-screen / cross-module relational data mapping (Source Screen/API A <-> Consumer Dropdown/Filter/Scope/KPI/Audit B: 1-1 active set equality, inactive/locked/deleted gating + IN_USE guard, RBAC/direction subsetting, and config/permission live effect across screens)',
    'Cross-system propagation & state machine transitions (beyond isolated CRUD)',
  ],
  fliStepAndLocatorStandards: [
    'Vietnamese Step Comments (API + Web + Mobile): Every logical step inside every test/spec/@Test body MUST have a Vietnamese step comment right above it: // step N — "<mô tả hành động hoặc kỳ vọng tiếng Việt>".',
    'Mandatory Reporter Steps (this.step): Every public action method in BasePage, BaseComponent, BaseScreen, and BaseMobileComponent MUST wrap its body in this.step("<hành động tiếng Việt>", ...) so HTML reports and traces read as a clear Vietnamese narrative.',
    'Language Split: Identifiers (classes, methods, variables, types, constants) MUST be English; test.describe/test titles (with Case ID/AC prefix), file-level docblocks (scope, test-data strategy, known RED bugs), this.step(...), and comments MUST be Vietnamese.',
    'FLI 4-Tier Locator Ladder & Zero Inline Selectors: Keep all locators inside Page/Screen/Component classes (never raw page.locator/getBy* in specs). Resolve strictly from live DOM/UI tree (1: data-testid/accessibilityId -> 2: ARIA role/label/placeholder -> 3: stable semantic id/attr -> 4: visible text/structural CSS/XPath ONLY with Vietnamese rationale comment; NEVER anchor on personal email/name). Use LOCATOR-TBD, TESTID-ĐỀ-NGHỊ, DATA-TBD, ENDPOINT-TBD markers when blocked.',
    'Record Ownership & In-App Click Navigation: Update/Delete/Mutate tests MUST create their own unique record BEFORE step 1 (never mutate shared positional firstRow or admin accounts) and clean up idempotently in finally. Navigate inside the app via real UI clicks after initial entry.',
    'Exhaustive A-Z Completion: Never stop at partial smoke coverage when asked to automate a module or application — complete all tabs, KPI cards, filters, modals, row actions, validations, RBAC boundaries, and List <-> Detail consistency checks.',
  ],
  crossSystemPatterns: [
    'Pattern 1 (A -> B -> C via API): Execute multi-system backend chains end-to-end via API workflows with bounded polling (never fixed sleep), idempotency checks, and teardown cleanup.',
    'Pattern 2 (Hybrid A [API] -> B [UI] -> A [API]): Seed/trigger upstream System A via API, assert real user-facing UI on System B, then verify reverse/downstream sync back on System A via API.',
  ],
  missingContextProtocol: [
    'Step 1: ALWAYS inspect availableConfigKeys (returned per surface) and businessFlows.seedRef in .plane-automation.json FIRST before asking the human anything.',
    'Step 2: If still unlisted, perform at most ONE bounded search in workflows/ and check Plane parent/relations.',
    'Step 3: Classify any unmet requirement/blocker by severity BEFORE acting: if severity=critical (blocks the core A-Z happy path), record via qa_record_gap (severity: critical) and STOP immediately to ask the human (max 3 concise questions). If severity=non_critical (secondary branch, edge case, or partial hook that does NOT block the core A-Z happy path), record via qa_record_gap (severity: non_critical) and CONTINUE the full automation -> verify -> CI/CD pipeline, reporting the gap post-run via Bug Triage Hub + Telegram. NEVER loop-search or fabricate endpoints/mocks.',
    'Step 4: Once clarified and implemented, register the new flow + seedRef in .plane-automation.json so future tasks never ask twice.',
  ],
  mcpContinuousImprovementRule:
    'If using qa-plane-bridge reveals a missing Plane field/filter, pagination limit, unsupported report format, or repeated manual workaround, proactively report the gap and propose/implement a product-neutral upgrade to qa-plane-bridge with unit tests. After upgrading any framework or qa-plane-bridge, run hygiene/checks, sync rules to consumers, and commit+push to GitHub/GitLab/Mac Mini (with user confirmation) so all environments stay continuously up-to-date.',
  nonAutomatableProtocol: {
    prohibitedActions: [
      'Never bypass CAPTCHA, anti-bot, or security controls',
      'Never write dummy passing tests (e.g. expect(true).toBe(true)) or weaken assertions to force green',
      'Never silently drop an acceptance criterion without documenting why it cannot be automated',
    ],
    blockerClassifications: [
      'MANUAL_ONLY: CAPTCHA, hardware biometrics (FaceID/TouchID), physical camera/GPS sensors, real SMS/bank OTP without test hook, visual/subjective polish',
      'NEEDS_TESTABILITY_HOOK: missing data-testid/accessibilityId, no staging OTP bypass, missing seed/cleanup API',
      'BLOCKED_BY_SPEC: ambiguous or contradictory AC, missing API schema/contract',
    ],
    requiredEscalationSteps: [
      'Classify each non-automatable case by category (MANUAL_ONLY, NEEDS_TESTABILITY_HOOK, or BLOCKED_BY_SPEC) AND severity (critical vs non_critical)',
      'If severity=critical (blocks core A-Z happy path): record via qa_record_gap and STOP immediately to ask Human before proceeding',
      'If severity=non_critical (secondary branch/edge case/partial hook not blocking A-Z happy path): record via qa_record_gap, continue full automation -> verify -> CI/CD, and report post-run via Bug Triage Hub + Telegram',
      'Document manual verification steps and exact blocker reason (never fabricate pass)',
      'If NEEDS_TESTABILITY_HOOK or BLOCKED_BY_SPEC, list the concrete Dev/BA request needed to unblock automation',
      'Return a clear split summary to QC: Automated Cases vs Manual/Blocked Cases (Critical vs Non-Critical)',
    ],
  },
};

export interface TaskContextResult {
  workItem: PlaneWorkItem;
  configPath: string;
  matchedSurfaces: Array<{
    key: string;
    config: SurfaceConfig;
    absoluteRoot: string;
    existingRules: string[];
    missingRules: string[];
    inspectedConfigFiles: string[];
    availableConfigKeys: string[];
  }>;
  businessFlows: Array<{
    key: string;
    upstream: string;
    downstream: string;
    seedRef: string;
    absoluteSeedRef: string;
    seedExists: boolean;
    states: string[];
    notes?: string;
  }>;
  openGaps: AutomationGapEntry[];
  comments: Array<{ id: string; commentStripped: string; createdAt?: string }>;
  links: Array<{ id: string; title: string; url: string }>;
  subIssues: Array<{ identifier: string; name: string; stateName?: string; priority?: string }>;
  automationPolicy: AutomationGenerationPolicy;
}

/**
 * Xác định đường dẫn lưu kho Gaps tập trung (`automation-gaps.json` + `.md`).
 */
export function resolveGapPaths(
  configStartPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { gapStorePath: string; gapMarkdownPath: string } {
  const { storePath } = resolveTriagePaths(configStartPath, env);
  const envGap = env.QA_GAPS_PATH?.trim();
  const gapStorePath = envGap
    ? path.resolve(envGap)
    : path.join(path.dirname(storePath), 'automation-gaps.json');
  const gapMarkdownPath = path.join(path.dirname(gapStorePath), 'automation-gaps.md');
  return { gapStorePath, gapMarkdownPath };
}

/**
 * Xác định đường dẫn triage-store.json và index.html:
 * ưu tiên biến môi trường QA_TRIAGE_STORE_PATH / QA_TRIAGE_HTML_PATH (dùng để chia sẻ
 * file bền vững trên Mac Mini giữa GitLab Runner và web server `qa-plane serve`).
 */
export function resolveTriagePaths(
  configStartPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { storePath: string; htmlPath: string; publicUrl?: string } {
  const loaded = loadAutomationConfig(configStartPath);
  const envStore = env.QA_TRIAGE_STORE_PATH?.trim();
  const envHtml = env.QA_TRIAGE_HTML_PATH?.trim();
  return {
    storePath: envStore
      ? path.resolve(envStore)
      : path.resolve(loaded.baseDir, loaded.config.triage.storePath),
    htmlPath: envHtml
      ? path.resolve(envHtml)
      : path.resolve(loaded.baseDir, loaded.config.triage.htmlOutputPath),
    publicUrl: loaded.config.triage.publicUrl,
  };
}

export interface ProjectOverviewResult {
  workspaceSlug: string;
  projectIdentifier: string;
  projectId: string;
  states: PlaneState[];
  cycles: PlaneCycle[];
  modules: PlaneModule[];
  countsByState: Record<string, number>;
  countsByPriority: Record<string, number>;
  totalWorkItems: number;
}

export interface CommandExecutionResult {
  surfaceKey: string;
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function resolveProjectContext(
  configStartPath: string,
  clientOverride?: PlaneClient,
) {
  const loaded = loadAutomationConfig(configStartPath);
  const client = clientOverride ?? new PlaneClient(resolvePlaneCredentials());
  const { workspaceSlug, projectIdentifier } = loaded.config.plane;
  const projectId =
    loaded.config.plane.projectId ??
    (await client.resolveProjectId(workspaceSlug, projectIdentifier));
  return { loaded, client, workspaceSlug, projectIdentifier, projectId };
}

/**
 * Đọc Work Item từ Plane và ghép tự động với cấu hình các surface (API / Web / Mobile)
 * trong .plane-automation.json để mọi AI agent đều nhận cùng một bộ ngữ cảnh chuẩn.
 */
export async function getTaskContext(
  configStartPath: string,
  workItemIdentifier: string,
  clientOverride?: PlaneClient,
): Promise<TaskContextResult> {
  const { loaded, client, workspaceSlug, projectId } = await resolveProjectContext(
    configStartPath,
    clientOverride,
  );

  const workItem = await client.getWorkItemByIdentifier(
    workspaceSlug,
    projectId,
    workItemIdentifier,
  );
  const routed = resolveSurfacesForTask(
    loaded.config,
    workItem.modules ?? [],
    workItem.labels,
  );

  const matchedSurfaces = routed.map(({ key, surface }) => {
    const absoluteRoot = path.resolve(loaded.baseDir, surface.root);
    const existingRules: string[] = [];
    const missingRules: string[] = [];
    for (const ruleRel of surface.rules) {
      const candidate = path.resolve(loaded.baseDir, ruleRel);
      const rootCandidate = path.resolve(absoluteRoot, ruleRel);
      if (fs.existsSync(candidate)) {
        existingRules.push(candidate);
      } else if (fs.existsSync(rootCandidate)) {
        existingRules.push(rootCandidate);
      } else {
        missingRules.push(ruleRel);
      }
    }
    const configInventory = inspectSurfaceConfigKeys(absoluteRoot);
    return {
      key,
      config: surface,
      absoluteRoot,
      existingRules,
      missingRules,
      inspectedConfigFiles: configInventory.inspectedFiles,
      availableConfigKeys: configInventory.availableKeys,
    };
  });

  const matchedSurfaceKeys = new Set(matchedSurfaces.map((s) => s.key.toLowerCase()));
  const matchedSurfaceRoots = matchedSurfaces.map((s) => s.config.root.replace(/\\/g, '/').toLowerCase());
  const allFlows = Object.entries(loaded.config.flows).map(([key, flow]) => {
    const absoluteSeedRef = path.resolve(loaded.baseDir, flow.seedRef);
    const explicitMatch = flow.surfaces?.some((s) => matchedSurfaceKeys.has(s.toLowerCase())) ?? false;
    const textMatch =
      matchedSurfaces.some(
        (s) =>
          flow.upstream.toLowerCase().includes(s.key.toLowerCase()) ||
          flow.downstream.toLowerCase().includes(s.key.toLowerCase()),
      ) ||
      matchedSurfaceRoots.some((root) => flow.seedRef.replace(/\\/g, '/').toLowerCase().startsWith(root));
    return {
      key,
      upstream: flow.upstream,
      downstream: flow.downstream,
      seedRef: flow.seedRef,
      absoluteSeedRef,
      seedExists: fs.existsSync(absoluteSeedRef),
      states: flow.states,
      notes: flow.notes,
      _relevant: explicitMatch || textMatch,
    };
  });
  const relevantFlows = allFlows.filter((f) => f._relevant);
  const businessFlows = (relevantFlows.length > 0 ? relevantFlows : allFlows).map(
    ({ _relevant: _unused, ...rest }) => rest,
  );

  const { gapStorePath } = resolveGapPaths(configStartPath);
  const openGaps = Object.values(loadGapStore(gapStorePath).gaps).filter(
    (g) => g.status === 'open' && g.workItemId === workItem.identifier,
  );

  const [rawComments, links, subIssues] = await Promise.all([
    client.listWorkItemComments(workspaceSlug, projectId, workItem.id).catch(() => []),
    client.listWorkItemLinks(workspaceSlug, projectId, workItem.id).catch(() => []),
    client
      .listSubWorkItems(workspaceSlug, projectId, loaded.config.plane.projectIdentifier, workItem.id)
      .catch(() => []),
  ]);
  const comments = rawComments.map((c) => ({
    ...c,
    commentStripped: redactSensitiveText(c.commentStripped, 800),
  }));

  return {
    workItem,
    configPath: loaded.configPath,
    matchedSurfaces,
    businessFlows,
    openGaps,
    comments,
    links,
    subIssues,
    automationPolicy: DEFAULT_AUTOMATION_POLICY,
  };
}

/**
 * Liệt kê danh sách Work Item trên Plane kèm bộ lọc đa chiều (state, stateGroup, priority,
 * label, cycle, module, search, PQL, orderBy, limit).
 */
export async function listFilteredWorkItems(
  configStartPath: string,
  filter: WorkItemFilter = {},
  clientOverride?: PlaneClient,
): Promise<PlaneWorkItem[]> {
  const { client, workspaceSlug, projectIdentifier, projectId } = await resolveProjectContext(
    configStartPath,
    clientOverride,
  );
  return client.listWorkItems(workspaceSlug, projectId, projectIdentifier, filter);
}

/**
 * Lấy danh sách các Work Item đang ở trạng thái sẵn sàng QA (đọc từ 1 chỗ duy nhất:
 * `plane.readyForQaState`, ví dụ "Deploy QC" — khi đổi sang "Deploy STG" chỉ sửa 1 dòng trong config).
 */
export async function listReadyForQaWorkItems(
  configStartPath: string,
  moduleFilter?: string,
  clientOverride?: PlaneClient,
): Promise<{ readyState: string; items: PlaneWorkItem[] }> {
  const { loaded, client, workspaceSlug, projectIdentifier, projectId } =
    await resolveProjectContext(configStartPath, clientOverride);
  const readyState = loaded.config.plane.readyForQaState;
  const items = await client.listWorkItems(workspaceSlug, projectId, projectIdentifier, {
    state: readyState,
    module: moduleFilter,
  });
  return { readyState, items };
}

/**
 * Tổng hợp kết quả chạy test vào Bug Triage Hub (tách rõ lỗi MỚI và lỗi ĐÃ LOG [x])
 * và gửi 1 thông báo Telegram duy nhất cho QC vào kiểm tra.
 */
export async function runTriageAndNotify(
  configStartPath: string,
  runs: readonly CanonicalTestRun[],
  options: {
    workItemId?: string;
    branch?: string;
    commitSha?: string;
    commitTitle?: string;
    author?: string;
    pipelineUrl?: string;
    notifyTelegram?: boolean;
  } = {},
): Promise<{ triage: TriageIngestSummary; telegramSent: boolean; telegramPreview: string }> {
  const loaded = loadAutomationConfig(configStartPath);
  const { storePath, htmlPath, publicUrl } = resolveTriagePaths(configStartPath);

  const triage = ingestRunsIntoTriage(storePath, htmlPath, runs, {
    branch: options.branch,
    commitSha: options.commitSha,
    pipelineUrl: options.pipelineUrl,
    workItemId: options.workItemId,
  });

  const openManualGapsCount = listAutomationGaps(configStartPath, {
    workItemId: options.workItemId,
    status: 'open',
  }).length;

  const telegramResult = options.notifyTelegram
    ? await sendTelegramNotification(runs, triage, {
        project: loaded.config.plane.projectIdentifier,
        branch: options.branch,
        commitSha: options.commitSha,
        commitTitle: options.commitTitle,
        author: options.author,
        pipelineUrl: options.pipelineUrl,
        triageUrl: publicUrl,
        workItemId: options.workItemId,
        openManualGapsCount,
      })
    : { sent: false, message: '' };

  return {
    triage,
    telegramSent: telegramResult.sent,
    telegramPreview: telegramResult.message,
  };
}

/**
 * Đánh dấu trạng thái duyệt ([x] logged, ignored, resolved, new) cho một lỗi trong Bug Triage Store.
 */
export function markTriageBug(
  configStartPath: string,
  fingerprint: string,
  status: TriageStatus,
  planeBugId?: string,
  note?: string,
): TriageEntry {
  const { storePath, htmlPath } = resolveTriagePaths(configStartPath);
  return updateTriageEntryStatus(storePath, fingerprint, status, planeBugId, note, htmlPath);
}

/**
 * Ghi nhận một yêu cầu / AC chưa thể automation vào kho tập trung (`automation-gaps.json` + `.md`).
 */
export function recordAutomationGap(
  configStartPath: string,
  input: {
    workItemId: string;
    acId: string;
    surfaceKey: string;
    category: GapCategory;
    severity?: GapSeverity;
    summary: string;
    reason: string;
    manualSteps?: string;
    unblockRequest?: string;
    status?: GapStatus;
  },
): { entry: AutomationGapEntry; gapStorePath: string; gapMarkdownPath: string } {
  const { gapStorePath, gapMarkdownPath } = resolveGapPaths(configStartPath);
  const entry = upsertAutomationGap(gapStorePath, gapMarkdownPath, input);
  return { entry, gapStorePath, gapMarkdownPath };
}

/**
 * Liệt kê danh sách các case chưa đáp ứng automation (có thể lọc theo workItemId, status hoặc severity).
 */
export function listAutomationGaps(
  configStartPath: string,
  filter: { workItemId?: string; status?: GapStatus; severity?: GapSeverity } = {},
): AutomationGapEntry[] {
  const { gapStorePath } = resolveGapPaths(configStartPath);
  return Object.values(loadGapStore(gapStorePath).gaps).filter((g) => {
    if (filter.workItemId && g.workItemId !== filter.workItemId.trim().toUpperCase()) return false;
    if (filter.status && g.status !== filter.status) return false;
    if (filter.severity && (g.severity ?? 'non_critical') !== filter.severity) return false;
    return true;
  });
}

/**
 * Trả về bức tranh tổng quan của Project trên Plane: danh sách state, cycle, module
 * và thống kê số lượng task theo từng state / priority (chỉ đọc, không thay đổi dữ liệu).
 */
export async function getProjectOverview(
  configStartPath: string,
  clientOverride?: PlaneClient,
): Promise<ProjectOverviewResult> {
  const { client, workspaceSlug, projectIdentifier, projectId } = await resolveProjectContext(
    configStartPath,
    clientOverride,
  );
  const [states, cycles, modules, items] = await Promise.all([
    client.listStates(workspaceSlug, projectId).catch(() => [] as PlaneState[]),
    client.listCycles(workspaceSlug, projectId).catch(() => [] as PlaneCycle[]),
    client.listModules(workspaceSlug, projectId).catch(() => [] as PlaneModule[]),
    client.listWorkItems(workspaceSlug, projectId, projectIdentifier),
  ]);

  const countsByState: Record<string, number> = {};
  const countsByPriority: Record<string, number> = {};
  for (const item of items) {
    const stateKey = item.stateName ?? item.stateId ?? 'Unknown';
    countsByState[stateKey] = (countsByState[stateKey] ?? 0) + 1;
    const priorityKey = item.priority ?? 'none';
    countsByPriority[priorityKey] = (countsByPriority[priorityKey] ?? 0) + 1;
  }

  return {
    workspaceSlug,
    projectIdentifier,
    projectId,
    states,
    cycles,
    modules,
    countsByState,
    countsByPriority,
    totalWorkItems: items.length,
  };
}

/**
 * Chuyển trạng thái (state) của một Work Item theo tên trạng thái hoặc UUID.
 */
export async function updateWorkItemState(
  configStartPath: string,
  workItemIdentifier: string,
  targetStateNameOrId: string,
  clientOverride?: PlaneClient,
): Promise<{ workItemIdentifier: string; stateId: string; stateName: string }> {
  const { client, workspaceSlug, projectId } = await resolveProjectContext(
    configStartPath,
    clientOverride,
  );
  const [workItem, states] = await Promise.all([
    client.getWorkItemByIdentifier(workspaceSlug, projectId, workItemIdentifier),
    client.listStates(workspaceSlug, projectId),
  ]);
  const target = targetStateNameOrId.trim().toLowerCase();
  const matched = states.find(
    (s) => s.id.toLowerCase() === target || s.name.toLowerCase() === target,
  );
  if (!matched) {
    throw new Error(
      `Plane state "${targetStateNameOrId}" not found. Available states: ${states.map((s) => s.name).join(', ')}`,
    );
  }
  await client.updateWorkItem(workspaceSlug, projectId, workItem.id, { state: matched.id });
  return {
    workItemIdentifier: workItem.identifier,
    stateId: matched.id,
    stateName: matched.name,
  };
}

/**
 * Chạy lệnh verifyCmd hoặc runCmd cho một surface cụ thể trong đúng thư mục root của nó.
 */
export function runSurfaceCommand(
  configStartPath: string,
  surfaceKey: string,
  mode: 'verify' | 'run',
  tag?: string,
  timeoutMs = 300_000,
): CommandExecutionResult {
  const loaded = loadAutomationConfig(configStartPath);
  const surface = loaded.config.surfaces[surfaceKey];
  if (!surface) {
    throw new Error(
      `Unknown surface "${surfaceKey}". Available: ${Object.keys(loaded.config.surfaces).join(', ')}`,
    );
  }

  const cwd = path.resolve(loaded.baseDir, surface.root);
  if (!fs.existsSync(cwd)) {
    throw new Error(`Surface root directory does not exist: ${cwd}`);
  }

  let command = mode === 'verify' ? surface.verifyCmd : surface.runCmd;
  if (mode === 'run') {
    const safeTag = (tag ?? '').trim();
    if (safeTag && !/^[A-Za-z0-9@._:-]+$/.test(safeTag)) {
      throw new Error(`Unsafe test tag "${safeTag}". Allowed characters: A-Z, a-z, 0-9, @, ., _, :, -`);
    }
    command = command.replace(/\{tag\}/g, safeTag);
  }

  try {
    const stdout = execSync(command, {
      cwd,
      encoding: 'utf-8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      surfaceKey,
      command,
      cwd,
      exitCode: 0,
      stdout: redactSensitiveText(stdout, 4000),
      stderr: '',
    };
  } catch (error) {
    const err = error as { status?: number; stdout?: string; stderr?: string; message?: string };
    return {
      surfaceKey,
      command,
      cwd,
      exitCode: err.status ?? 1,
      stdout: redactSensitiveText(String(err.stdout ?? ''), 4000),
      stderr: redactSensitiveText(String(err.stderr ?? err.message ?? ''), 4000),
    };
  }
}

/**
 * Tạo nội dung HTML tổng hợp kết quả kiểm thử đa bề mặt (API / Web / Mobile) để đăng lên Plane.
 */
export function buildSummaryCommentHtml(
  workItemIdentifier: string,
  runs: readonly CanonicalTestRun[],
  options: PlaneSyncOptions,
): string {
  const totalFailed = runs.reduce((acc, run) => acc + run.failed, 0);
  const headerIcon = totalFailed === 0 ? '✅' : '❌';
  const headerText = totalFailed === 0 ? 'QA Automation Passed' : 'QA Automation Failed';

  const metaParts: string[] = [];
  if (options.branch) metaParts.push(`Branch: <code>${escapeHtml(options.branch)}</code>`);
  if (options.commitSha) metaParts.push(`Commit: <code>${escapeHtml(options.commitSha.slice(0, 7))}</code>`);
  if (options.pipelineUrl) {
    metaParts.push(`<a href="${escapeHtml(options.pipelineUrl)}">View pipeline</a>`);
  }

  const rows = runs
    .map((run) => {
      const icon = run.failed === 0 ? '✅' : '❌';
      return (
        `<li>${icon} <strong>${escapeHtml(run.surfaceKey)}</strong> ` +
        `(${escapeHtml(run.surfaceType.toUpperCase())} · ${escapeHtml(run.framework)}): ` +
        `<strong>${run.passed}/${run.total}</strong> passed, ` +
        `<strong>${run.failed}</strong> failed, ${run.skipped} skipped ` +
        `(${Math.round(run.durationMs)}ms)</li>`
      );
    })
    .join('');

  const failureItems = runs
    .flatMap((run) =>
      run.failures.map(
        (failure) =>
          `<li><code>[${escapeHtml(run.surfaceKey)}]</code> <strong>${escapeHtml(failure.title)}</strong>: ` +
          `${escapeHtml(failure.message)} <em>(fingerprint: ${escapeHtml(failure.fingerprint)})</em></li>`,
      ),
    )
    .join('');

  return [
    `<p>${headerIcon} <strong>${headerText}</strong> — <code>${escapeHtml(workItemIdentifier)}</code></p>`,
    metaParts.length > 0 ? `<p>${metaParts.join(' · ')}</p>` : '',
    `<ul>${rows}</ul>`,
    failureItems ? `<p><strong>Failures (redacted):</strong></p><ul>${failureItems}</ul>` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function buildBugDescriptionHtml(
  parentIdentifier: string,
  run: CanonicalTestRun,
  failure: CanonicalFailure,
  options: PlaneSyncOptions,
): string {
  const pipelineLine = options.pipelineUrl
    ? `<p><strong>Pipeline:</strong> <a href="${escapeHtml(options.pipelineUrl)}">${escapeHtml(options.pipelineUrl)}</a></p>`
    : '';
  return [
    `<p><strong>Source Task:</strong> <code>${escapeHtml(parentIdentifier)}</code></p>`,
    `<p><strong>Surface:</strong> <code>${escapeHtml(run.surfaceKey)}</code> (${escapeHtml(run.surfaceType)} · ${escapeHtml(run.framework)})</p>`,
    `<p><strong>Test ID:</strong> <code>${escapeHtml(failure.testId)}</code></p>`,
    pipelineLine,
    `<p><strong>Failure Summary (redacted):</strong> ${escapeHtml(failure.message)}</p>`,
    `<pre><code>${escapeHtml(failure.details)}</code></pre>`,
    `<p><code>qa-fingerprint:${escapeHtml(failure.fingerprint)}</code></p>`,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Đồng bộ kết quả chạy test đa bề mặt lên Plane:
 * 1) Đăng comment tổng hợp lên Work Item gốc
 * 2) Gắn link CI pipeline vào mục Links của Work Item (nếu có pipelineUrl)
 * 3) Chuyển trạng thái tự động theo stateOnPass / stateOnFail (nếu được cấu hình)
 * 4) Nếu có failure và bật autoCreateBugs, tìm Bug theo fingerprint để comment lại (chống spam trùng) hoặc tạo mới
 * 5) Ghi work log tự động khi có logMinutes > 0
 */
export async function syncRunsToPlane(
  configStartPath: string,
  workItemIdentifier: string,
  runs: readonly CanonicalTestRun[],
  options: PlaneSyncOptions = {},
  clientOverride?: PlaneClient,
): Promise<PlaneSyncSummary> {
  const loaded = loadAutomationConfig(configStartPath);
  const previewComment = buildSummaryCommentHtml(workItemIdentifier, runs, options);

  if (options.dryRun) {
    return {
      workItemIdentifier,
      commentPosted: false,
      linkAttached: false,
      bugsCreated: 0,
      bugsUpdated: 0,
      workLogCreated: false,
      dryRun: true,
      previewComment,
    };
  }

  const client = clientOverride ?? new PlaneClient(resolvePlaneCredentials());
  const { workspaceSlug, projectIdentifier, autoCreateBugs, bugLabel, stateOnPass, stateOnFail } =
    loaded.config.plane;
  const projectId =
    loaded.config.plane.projectId ??
    (await client.resolveProjectId(workspaceSlug, projectIdentifier));

  const workItem = await client.getWorkItemByIdentifier(
    workspaceSlug,
    projectId,
    workItemIdentifier,
  );

  await client.addWorkItemComment(workspaceSlug, projectId, workItem.id, previewComment);

  let linkAttached = false;
  if (options.pipelineUrl) {
    const shortSha = (options.commitSha ?? '').slice(0, 7);
    const linkTitle = shortSha
      ? `CI Pipeline · ${options.branch ?? 'run'} (${shortSha})`
      : `CI Pipeline · ${options.branch ?? 'run'}`;
    await client.addWorkItemLink(workspaceSlug, projectId, workItem.id, linkTitle, options.pipelineUrl);
    linkAttached = true;
  }

  const totalFailed = runs.reduce((acc, run) => acc + run.failed, 0);
  let stateTransitionedTo: string | undefined;
  const shouldTransition = options.transitionState ?? true;
  const targetStateName = totalFailed === 0 ? stateOnPass : stateOnFail;
  if (shouldTransition && targetStateName) {
    const states = await client.listStates(workspaceSlug, projectId).catch(() => [] as PlaneState[]);
    const matchedState = states.find(
      (s) => s.name.toLowerCase() === targetStateName.toLowerCase() || s.id === targetStateName,
    );
    if (matchedState) {
      await client.updateWorkItem(workspaceSlug, projectId, workItem.id, { state: matchedState.id });
      stateTransitionedTo = matchedState.name;
    }
  }

  let bugsCreated = 0;
  let bugsUpdated = 0;
  const shouldManageBugs = options.autoCreateBugs ?? autoCreateBugs;

  if (shouldManageBugs) {
    let bugLabelIds: string[] = [];
    if (bugLabel) {
      const labels = await client.listLabels(workspaceSlug, projectId).catch(() => []);
      const matched = labels.find((item) => item.name.toLowerCase() === bugLabel.toLowerCase());
      if (matched) {
        bugLabelIds = [matched.id];
      }
    }

    const { storePath, htmlPath } = resolveTriagePaths(configStartPath);
    const triageStore = loadTriageStore(storePath);

    for (const run of runs) {
      for (const failure of run.failures) {
        const cachedEntry = triageStore.entries[failure.fingerprint];
        let existingId: string | null = null;
        let existingIdentifier: string | undefined;
        if (cachedEntry?.planeBugId) {
          const foundById = await client
            .getWorkItemByIdentifier(workspaceSlug, projectId, cachedEntry.planeBugId)
            .catch(() => null);
          if (foundById) {
            existingId = foundById.id;
            existingIdentifier = foundById.identifier;
          }
        }
        if (!existingId) {
          const foundByFp = await client.findWorkItemByFingerprint(
            workspaceSlug,
            projectId,
            failure.fingerprint,
          );
          if (foundByFp) {
            existingId = foundByFp.id;
            existingIdentifier = foundByFp.sequence_id
              ? `${projectIdentifier}-${foundByFp.sequence_id}`
              : undefined;
          }
        }
        if (existingId) {
          const rerunComment =
            `<p>🔁 Failure reproduced on <code>${escapeHtml(options.branch ?? 'unknown')}</code> ` +
            `(<code>${escapeHtml((options.commitSha ?? 'unknown').slice(0, 7))}</code>)</p>` +
            `<pre><code>${escapeHtml(failure.message)}</code></pre>`;
          await client.addWorkItemComment(workspaceSlug, projectId, existingId, rerunComment);
          if (cachedEntry && existingIdentifier && cachedEntry.planeBugId !== existingIdentifier) {
            updateTriageEntryStatus(storePath, failure.fingerprint, 'logged', existingIdentifier, undefined, htmlPath);
          }
          bugsUpdated += 1;
        } else {
          const created = await client.createBugWorkItem(workspaceSlug, projectId, {
            name: `[AutoBug][${run.surfaceKey}] ${failure.title}`.slice(0, 200),
            descriptionHtml: buildBugDescriptionHtml(workItem.identifier, run, failure, options),
            priority: 'high',
            labelIds: bugLabelIds,
          });
          const createdIdentifier = created.sequence_id
            ? `${projectIdentifier}-${created.sequence_id}`
            : undefined;
          if (cachedEntry && createdIdentifier) {
            updateTriageEntryStatus(storePath, failure.fingerprint, 'logged', createdIdentifier, undefined, htmlPath);
          }
          bugsCreated += 1;
        }
      }
    }
  }

  let workLogCreated = false;
  if (options.logMinutes && options.logMinutes > 0) {
    const surfaceSummary = runs
      .map((run) => `${run.surfaceKey}:${run.passed}/${run.total}`)
      .join(', ');
    await client.createWorkLog(
      workspaceSlug,
      projectId,
      workItem.id,
      options.logMinutes,
      `Automated QA run (${surfaceSummary})`,
    );
    workLogCreated = true;
  }

  return {
    workItemIdentifier: workItem.identifier,
    commentPosted: true,
    linkAttached,
    stateTransitionedTo,
    bugsCreated,
    bugsUpdated,
    workLogCreated,
    dryRun: false,
    previewComment,
  };
}
