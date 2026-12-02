import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG_FILENAME } from '../src/config.js';
import { createQaPlaneMcpServer } from '../src/mcp.js';
import {
  getProjectOverview,
  getTaskContext,
  listFilteredWorkItems,
  syncRunsToPlane,
  updateWorkItemState,
} from '../src/orchestrator.js';
import { PlaneClient } from '../src/plane-client.js';
import type { CanonicalTestRun } from '../src/types.js';

interface MockPlaneState {
  items: Array<{
    id: string;
    project: string;
    sequence_id: number;
    name: string;
    description_html: string;
    description_stripped: string;
    state: string;
    priority: string;
    labels: string[];
  }>;
  comments: Array<{ workItemId: string; comment_html: string }>;
  links: Array<{ workItemId: string; title: string; url: string }>;
  worklogs: Array<{ workItemId: string; duration: number; description: string }>;
}

function startMockPlaneServer(state: MockPlaneState): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const url = (req.url ?? '').split('?')[0] ?? '';
      const method = req.method ?? 'GET';
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf-8');
        const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        res.setHeader('Content-Type', 'application/json');

        if (method === 'GET' && url === '/api/v1/workspaces/qc/projects/') {
          res.end(JSON.stringify({ results: [{ id: 'proj-1', identifier: 'AUTO', name: 'Automation' }] }));
          return;
        }
        if (method === 'GET' && url === '/api/v1/workspaces/qc/projects/proj-1/states/') {
          res.end(
            JSON.stringify({
              results: [
                { id: 'st-todo', name: 'Todo', group: 'unstarted' },
                { id: 'st-progress', name: 'In Progress', group: 'started' },
                { id: 'st-review', name: 'In Review', group: 'started' },
                { id: 'st-done', name: 'Done', group: 'completed' },
              ],
            }),
          );
          return;
        }
        if (method === 'GET' && url === '/api/v1/workspaces/qc/projects/proj-1/cycles/') {
          res.end(JSON.stringify({ results: [{ id: 'cyc-1', name: 'Sprint 12' }] }));
          return;
        }
        if (method === 'GET' && url === '/api/v1/workspaces/qc/projects/proj-1/modules/') {
          res.end(JSON.stringify({ results: [{ id: 'mod-1', name: 'Checkout', status: 'in-progress' }] }));
          return;
        }
        if (method === 'GET' && url === '/api/v1/workspaces/qc/projects/proj-1/labels/') {
          res.end(
            JSON.stringify({
              results: [
                { id: 'lbl-api', name: 'api' },
                { id: 'lbl-mobile', name: 'mobile' },
                { id: 'lbl-bug', name: 'auto-bug' },
              ],
            }),
          );
          return;
        }
        if (
          method === 'GET' &&
          (url === '/api/v1/workspaces/qc/projects/proj-1/work-items/' ||
            url === '/api/v1/workspaces/qc/projects/proj-1/cycles/cyc-1/cycle-issues/' ||
            url === '/api/v1/workspaces/qc/projects/proj-1/modules/mod-1/module-issues/')
        ) {
          res.end(JSON.stringify({ results: state.items }));
          return;
        }
        if (method === 'POST' && url === '/api/v1/workspaces/qc/projects/proj-1/work-items/') {
          const created = {
            id: `bug-${state.items.length + 1}`,
            project: 'proj-1',
            sequence_id: 200 + state.items.length,
            name: String(body.name ?? ''),
            description_html: String(body.description_html ?? ''),
            description_stripped: String(body.description_html ?? ''),
            state: 'st-todo',
            priority: String(body.priority ?? 'high'),
            labels: (body.labels as string[]) ?? [],
          };
          state.items.push(created);
          res.statusCode = 201;
          res.end(JSON.stringify(created));
          return;
        }

        const patchMatch = /^\/api\/v1\/workspaces\/qc\/projects\/proj-1\/work-items\/([^/]+)\/$/.exec(url);
        if (method === 'PATCH' && patchMatch) {
          const target = state.items.find((i) => i.id === patchMatch[1]);
          if (target && typeof body.state === 'string') {
            target.state = body.state;
          }
          res.end(JSON.stringify(target ?? {}));
          return;
        }

        const commentMatch = /^\/api\/v1\/workspaces\/qc\/projects\/proj-1\/work-items\/([^/]+)\/comments\/$/.exec(url);
        if (method === 'POST' && commentMatch) {
          state.comments.push({
            workItemId: commentMatch[1]!,
            comment_html: String(body.comment_html ?? ''),
          });
          res.statusCode = 201;
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        const linkMatch = /^\/api\/v1\/workspaces\/qc\/projects\/proj-1\/work-items\/([^/]+)\/links\/$/.exec(url);
        if (method === 'POST' && linkMatch) {
          state.links.push({
            workItemId: linkMatch[1]!,
            title: String(body.title ?? ''),
            url: String(body.url ?? ''),
          });
          res.statusCode = 201;
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        const worklogMatch = /^\/api\/v1\/workspaces\/qc\/projects\/proj-1\/work-items\/([^/]+)\/worklogs\/$/.exec(url);
        if (method === 'POST' && worklogMatch) {
          state.worklogs.push({
            workItemId: worklogMatch[1]!,
            duration: Number(body.duration ?? 0),
            description: String(body.description ?? ''),
          });
          res.statusCode = 201;
          res.end(JSON.stringify({ ok: true }));
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: `Unhandled ${method} ${url}` }));
      });
    });

    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Failed to bind mock server');
      }
      resolve({ server, baseUrl: `http://127.0.0.1:${address.port}` });
    });
  });
}

test('full closed-loop sync: filters, overview, state transitions, links, bug dedupe, and work log', async () => {
  const state: MockPlaneState = {
    items: [
      {
        id: 'wi-42',
        project: 'proj-1',
        sequence_id: 42,
        name: 'Verify checkout across API and Mobile',
        description_html: '<p>Check API and Mobile checkout</p>',
        description_stripped: 'Check API and Mobile checkout',
        state: 'st-progress',
        priority: 'high',
        labels: ['lbl-api', 'lbl-mobile'],
      },
    ],
    comments: [],
    links: [],
    worklogs: [],
  };

  const { server, baseUrl } = await startMockPlaneServer(state);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-sync-'));

  try {
    fs.writeFileSync(
      path.join(tempDir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc',
          projectIdentifier: 'AUTO',
          labelRouting: {
            api: ['api-suite'],
            mobile: ['mobile-suite'],
          },
          defaultSurfaces: ['api-suite'],
          autoCreateBugs: true,
          bugLabel: 'auto-bug',
          stateOnPass: 'In Review',
          stateOnFail: 'In Progress',
        },
        surfaces: {
          'api-suite': {
            type: 'api',
            framework: 'framework-api',
            root: '.',
            rules: [],
            verifyCmd: 'echo ok',
            runCmd: 'echo ok',
            reportFormat: 'junit-xml',
            reportPath: 'reports',
          },
          'mobile-suite': {
            type: 'mobile',
            framework: 'mobilewright-ts',
            root: '.',
            rules: [],
            verifyCmd: 'echo ok',
            runCmd: 'echo ok',
            reportFormat: 'playwright-json',
            reportPath: 'results.json',
          },
        },
      }),
    );

    const client = new PlaneClient({ baseUrl, apiKey: 'mock-key' });

    // Filter by cycle, state, priority, and label
    const filtered = await listFilteredWorkItems(
      tempDir,
      { cycle: 'Sprint 12', state: 'In Progress', priority: 'high', label: 'mobile', search: 'checkout' },
      client,
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.identifier, 'AUTO-42');

    // Read-only overview
    const overview = await getProjectOverview(tempDir, client);
    assert.equal(overview.totalWorkItems, 1);
    assert.equal(overview.countsByState['In Progress'], 1);
    assert.equal(overview.cycles[0]!.name, 'Sprint 12');

    const ctx = await getTaskContext(tempDir, 'AUTO-42', client);
    assert.deepEqual(ctx.workItem.modules, ['Checkout']);
    assert.deepEqual(
      ctx.matchedSurfaces.map((s) => s.key),
      ['api-suite', 'mobile-suite'],
    );
    assert.ok(ctx.automationPolicy.requiredCategories.length >= 4);
    assert.ok(ctx.automationPolicy.fliStepAndLocatorStandards.length >= 5);
    assert.ok(ctx.automationPolicy.nonAutomatableProtocol.blockerClassifications.length >= 3);

    const failingRuns: CanonicalTestRun[] = [
      {
        surfaceKey: 'api-suite',
        surfaceType: 'api',
        framework: 'framework-api',
        total: 5,
        passed: 5,
        failed: 0,
        skipped: 0,
        durationMs: 900,
        failures: [],
      },
      {
        surfaceKey: 'mobile-suite',
        surfaceType: 'mobile',
        framework: 'mobilewright-ts',
        total: 3,
        passed: 2,
        failed: 1,
        skipped: 0,
        durationMs: 4200,
        failures: [
          {
            testId: 'checkout.spec.ts::pay button',
            title: 'pay button submits order',
            message: 'Expected toast to be visible',
            details: 'Timeout waiting for toast',
            fingerprint: 'abc123def4567890',
          },
        ],
      },
    ];

    // First failing run creates 1 bug + comment + pipeline link + worklog + keeps In Progress
    const first = await syncRunsToPlane(
      tempDir,
      'AUTO-42',
      failingRuns,
      {
        branch: 'develop',
        commitSha: '1234567890',
        pipelineUrl: 'https://ci.example.invalid/pipelines/100',
        logMinutes: 15,
      },
      client,
    );
    assert.equal(first.commentPosted, true);
    assert.equal(first.linkAttached, true);
    assert.equal(first.stateTransitionedTo, 'In Progress');
    assert.equal(first.bugsCreated, 1);
    assert.equal(first.bugsUpdated, 0);
    assert.equal(first.workLogCreated, true);
    assert.equal(state.links.length, 1);
    assert.equal(state.worklogs.length, 1);

    // Second failing run updates existing bug (no duplicate!)
    const second = await syncRunsToPlane(
      tempDir,
      'AUTO-42',
      failingRuns,
      { branch: 'develop', commitSha: 'abcdef1234' },
      client,
    );
    assert.equal(second.bugsCreated, 0);
    assert.equal(second.bugsUpdated, 1);
    assert.equal(state.items.length, 2);

    // Passing run auto-transitions to In Review
    const passing = await syncRunsToPlane(
      tempDir,
      'AUTO-42',
      [failingRuns[0]!],
      { branch: 'develop', commitSha: '9999999' },
      client,
    );
    assert.equal(passing.stateTransitionedTo, 'In Review');

    // Explicit state transition
    const manual = await updateWorkItemState(tempDir, 'AUTO-42', 'Done', client);
    assert.equal(manual.stateName, 'Done');
  } finally {
    server.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('createQaPlaneMcpServer initializes cleanly', () => {
  const mcpServer = createQaPlaneMcpServer();
  assert.ok(mcpServer);
});
