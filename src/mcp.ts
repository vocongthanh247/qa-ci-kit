#!/usr/bin/env node
/**
 * Standard MCP Server (stdio) dùng chung cho mọi AI coding assistant
 * (Antigravity, Claude Code, Cursor, Codex, Windsurf, Gemini CLI...).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadAutomationConfig } from './config.js';
import {
  getProjectOverview,
  getTaskContext,
  listAutomationGaps,
  listFilteredWorkItems,
  listReadyForQaWorkItems,
  markTriageBug,
  recordAutomationGap,
  runSurfaceCommand,
  runTriageAndNotify,
  syncRunsToPlane,
  updateWorkItemState,
} from './orchestrator.js';
import { parseSurfaceReport } from './parsers/index.js';

export function createQaPlaneMcpServer(): McpServer {
  const server = new McpServer({
    name: 'qa-plane-bridge',
    version: '1.0.0',
  });

  server.tool(
    'qa_get_task_context',
    'Fetch a Plane work item and resolve matching API/Web/Mobile automation surfaces and required coding rules from .plane-automation.json.',
    {
      workItemId: z.string().min(1).describe('Plane work item identifier, e.g. AUTO-123'),
      configPath: z
        .string()
        .optional()
        .describe('Workspace directory or path to .plane-automation.json'),
    },
    async ({ workItemId, configPath }) => {
      const result = await getTaskContext(configPath ?? process.cwd(), workItemId);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_list_workitems',
    'List and filter Plane work items by state, stateGroup, priority, label, cycle, module, search text, or PQL.',
    {
      configPath: z.string().optional(),
      state: z.string().optional().describe('State name or UUID, e.g. "In Progress"'),
      stateGroup: z
        .enum(['backlog', 'unstarted', 'started', 'completed', 'cancelled'])
        .optional(),
      priority: z.enum(['urgent', 'high', 'medium', 'low', 'none']).optional(),
      label: z.string().optional().describe('Label name, e.g. "api", "web", "mobile"'),
      cycle: z.string().optional().describe('Cycle (sprint) name or UUID'),
      module: z.string().optional().describe('Module (feature group) name or UUID'),
      search: z.string().optional().describe('Keyword search across title, description, identifier'),
      pql: z.string().optional().describe('Optional raw Plane Query Language expression'),
      orderBy: z.string().optional().describe('Order by priority, sequence_id, or -sequence_id'),
      limit: z.number().int().positive().optional(),
    },
    async ({ configPath, ...filter }) => {
      const items = await listFilteredWorkItems(configPath ?? process.cwd(), filter);
      return {
        content: [{ type: 'text', text: JSON.stringify(items, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_project_overview',
    'Read-only overview of Plane project states, cycles, modules, and work item counts grouped by state and priority.',
    {
      configPath: z.string().optional(),
    },
    async ({ configPath }) => {
      const overview = await getProjectOverview(configPath ?? process.cwd());
      return {
        content: [{ type: 'text', text: JSON.stringify(overview, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_update_workitem_state',
    'Transition a Plane work item to a target state by state name or UUID.',
    {
      workItemId: z.string().min(1),
      state: z.string().min(1).describe('Target state name or UUID, e.g. "In Review"'),
      configPath: z.string().optional(),
    },
    async ({ workItemId, state, configPath }) => {
      const updated = await updateWorkItemState(configPath ?? process.cwd(), workItemId, state);
      return {
        content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_verify_surface',
    'Run the configured verifyCmd (compile/lint/typecheck) for an API, Web, or Mobile surface.',
    {
      surfaceKey: z.string().min(1).describe('Surface key defined in .plane-automation.json'),
      configPath: z.string().optional(),
    },
    async ({ surfaceKey, configPath }) => {
      const result = runSurfaceCommand(configPath ?? process.cwd(), surfaceKey, 'verify');
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        isError: result.exitCode !== 0,
      };
    },
  );

  server.tool(
    'qa_parse_report',
    'Parse JUnit XML (Java API/Appium) or Playwright JSON (Web/Mobilewright) test output into canonical redacted JSON.',
    {
      surfaceKey: z.string().min(1),
      reportPath: z.string().optional().describe('Optional override path to report file/dir'),
      configPath: z.string().optional(),
    },
    async ({ surfaceKey, reportPath, configPath }) => {
      const loaded = loadAutomationConfig(configPath ?? process.cwd());
      const surface = loaded.config.surfaces[surfaceKey];
      if (!surface) {
        throw new Error(`Unknown surface "${surfaceKey}".`);
      }
      const parsed = parseSurfaceReport(surfaceKey, surface, loaded.baseDir, reportPath);
      return {
        content: [{ type: 'text', text: JSON.stringify(parsed, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_sync_plane',
    'Publish multi-surface QA test results to Plane: post summary comment, attach CI pipeline link, optionally transition state, create/update deduplicated redacted Bugs, and log work.',
    {
      workItemId: z.string().min(1),
      surfaces: z
        .array(
          z.object({
            key: z.string().min(1),
            reportPath: z.string().optional(),
          }),
        )
        .min(1),
      configPath: z.string().optional(),
      pipelineUrl: z.string().optional(),
      commitSha: z.string().optional(),
      branch: z.string().optional(),
      logMinutes: z.number().int().positive().optional(),
      autoCreateBugs: z.boolean().optional(),
      transitionState: z.boolean().optional(),
      dryRun: z.boolean().optional(),
    },
    async ({
      workItemId,
      surfaces,
      configPath,
      pipelineUrl,
      commitSha,
      branch,
      logMinutes,
      autoCreateBugs,
      transitionState,
      dryRun,
    }) => {
      const targetConfig = configPath ?? process.cwd();
      const loaded = loadAutomationConfig(targetConfig);
      const runs = surfaces.map(({ key, reportPath }) => {
        const surface = loaded.config.surfaces[key];
        if (!surface) {
          throw new Error(`Unknown surface "${key}".`);
        }
        return parseSurfaceReport(key, surface, loaded.baseDir, reportPath);
      });

      const summary = await syncRunsToPlane(targetConfig, workItemId, runs, {
        pipelineUrl,
        commitSha,
        branch,
        logMinutes,
        autoCreateBugs,
        transitionState,
        dryRun,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_list_ready_for_qa',
    'List Plane work items currently in the single-source readyForQaState configured in .plane-automation.json (e.g. "Deploy QC" or "Deploy STG").',
    {
      module: z.string().optional().describe('Optional Plane module name or UUID to narrow results'),
      configPath: z.string().optional(),
    },
    async ({ module, configPath }) => {
      const result = await listReadyForQaWorkItems(configPath ?? process.cwd(), module);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_triage_ingest',
    'Ingest test reports into the persistent Bug Triage Hub: separates NEW failures from already [x] LOGGED failures and generates bug-triage/index.html.',
    {
      surfaces: z
        .array(z.object({ key: z.string().min(1), reportPath: z.string().optional() }))
        .min(1),
      workItemId: z.string().optional(),
      branch: z.string().optional(),
      commitSha: z.string().optional(),
      pipelineUrl: z.string().optional(),
      notifyTelegram: z.boolean().optional(),
      configPath: z.string().optional(),
    },
    async ({ surfaces, workItemId, branch, commitSha, pipelineUrl, notifyTelegram, configPath }) => {
      const targetConfig = configPath ?? process.cwd();
      const loaded = loadAutomationConfig(targetConfig);
      const runs = surfaces.map(({ key, reportPath }) => {
        const surface = loaded.config.surfaces[key];
        if (!surface) throw new Error(`Unknown surface "${key}".`);
        return parseSurfaceReport(key, surface, loaded.baseDir, reportPath);
      });
      const result = await runTriageAndNotify(targetConfig, runs, {
        workItemId,
        branch,
        commitSha,
        pipelineUrl,
        notifyTelegram,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_mark_triage_bug',
    'Mark a failure fingerprint in Bug Triage Hub as [x] logged (with optional Plane Bug ID), ignored, resolved, or new so future CI runs skip re-reviewing logged bugs.',
    {
      fingerprint: z.string().min(1),
      status: z.enum(['new', 'logged', 'ignored', 'resolved']),
      planeBugId: z.string().optional().describe('Plane Bug ID after manual logging, e.g. AUTO-205'),
      note: z.string().optional(),
      configPath: z.string().optional(),
    },
    async ({ fingerprint, status, planeBugId, note, configPath }) => {
      const updated = markTriageBug(
        configPath ?? process.cwd(),
        fingerprint,
        status,
        planeBugId,
        note,
      );
      return {
        content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_record_gap',
    'Record an unmet or non-automatable AC/requirement into the central automation-gaps.json + automation-gaps.md tracker so nothing is lost in chat.',
    {
      workItemId: z.string().min(1),
      acId: z.string().min(1).describe('Acceptance criterion ID, e.g. AC-01'),
      surfaceKey: z.string().min(1),
      category: z.enum(['MANUAL_ONLY', 'NEEDS_TESTABILITY_HOOK', 'BLOCKED_BY_SPEC']),
      severity: z
        .enum(['critical', 'non_critical'])
        .optional()
        .describe(
          'critical = blocks core A-Z happy path (stop & ask Human immediately); non_critical = secondary/edge case (record gap & continue full CI/CD flow). Defaults to non_critical.',
        ),
      summary: z.string().min(1),
      reason: z.string().min(1),
      manualSteps: z.string().optional(),
      unblockRequest: z.string().optional(),
      status: z.enum(['open', 'resolved']).optional(),
      configPath: z.string().optional(),
    },
    async ({ configPath, ...input }) => {
      const result = recordAutomationGap(configPath ?? process.cwd(), input);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'qa_list_gaps',
    'List recorded automation gaps (manual-only, missing testability hooks, or spec blockers) across tasks or for a specific Plane work item.',
    {
      workItemId: z.string().optional(),
      status: z.enum(['open', 'resolved']).optional(),
      severity: z.enum(['critical', 'non_critical']).optional(),
      configPath: z.string().optional(),
    },
    async ({ workItemId, status, severity, configPath }) => {
      const gaps = listAutomationGaps(configPath ?? process.cwd(), { workItemId, status, severity });
      return {
        content: [{ type: 'text', text: JSON.stringify(gaps, null, 2) }],
      };
    },
  );

  return server;
}

const isDirectRun =
  process.argv[1]?.endsWith('mcp.js') || process.argv[1]?.endsWith('qa-plane-mcp');

if (isDirectRun) {
  const server = createQaPlaneMcpServer();
  const transport = new StdioServerTransport();
  server.connect(transport).catch((error) => {
    console.error('Failed to start qa-plane-bridge MCP server:', error);
    process.exit(1);
  });
}
