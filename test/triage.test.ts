import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG_FILENAME } from '../src/config.js';
import { markTriageBug, resolveTriagePaths, runTriageAndNotify } from '../src/orchestrator.js';
import { buildTelegramMessageHtml } from '../src/telegram.js';
import { loadTriageStore, startTriageServer } from '../src/triage.js';
import type { CanonicalTestRun } from '../src/types.js';

test('Bug Triage Hub remembers [x] logged bugs across runs and flags fixed candidates', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-triage-'));
  try {
    fs.writeFileSync(
      path.join(tempDir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc',
          projectIdentifier: 'AUTO',
          readyForQaState: 'Deploy QC',
          moduleRouting: { 'G-Connect': ['api-suite', 'web-suite'] },
          labelRouting: {},
          defaultSurfaces: ['api-suite'],
          autoCreateBugs: false,
        },
        triage: {
          storePath: 'bug-triage/triage-store.json',
          htmlOutputPath: 'bug-triage/index.html',
          publicUrl: 'https://triage.example.invalid/',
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
          'web-suite': {
            type: 'web',
            framework: 'playwright-ts',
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

    const failingRun: CanonicalTestRun = {
      surfaceKey: 'api-suite',
      surfaceType: 'api',
      framework: 'framework-api',
      total: 4,
      passed: 3,
      failed: 1,
      skipped: 0,
      durationMs: 1100,
      failures: [
        {
          testId: 'RouteApiTest#shouldCreateRoute',
          title: 'RouteApiTest: shouldCreateRoute',
          message: 'Expected 201 but got 500',
          details: 'AssertionError: HTTP 500',
          fingerprint: 'deadbeef12345678',
        },
      ],
    };

    const customPaths = resolveTriagePaths(tempDir, {
      QA_TRIAGE_STORE_PATH: path.join(tempDir, 'shared-mac-mini', 'triage-store.json'),
    });
    assert.ok(customPaths.storePath.endsWith(path.join('shared-mac-mini', 'triage-store.json')));

    // Run 1: failure is NEW
    const run1 = await runTriageAndNotify(tempDir, [failingRun], {
      branch: 'feature/AUTO-99',
      commitSha: '1111111',
      pipelineUrl: 'https://ci.example.invalid/pipelines/1',
    });
    assert.equal(run1.triage.newFailures.length, 1);
    assert.equal(run1.triage.alreadyLoggedFailures.length, 0);
    assert.ok(fs.existsSync(run1.triage.htmlPath));

    // QC checks & marks [x] logged with Plane Bug ID AUTO-205
    const marked = markTriageBug(tempDir, 'deadbeef12345678', 'logged', 'AUTO-205', 'Confirmed backend 500');
    assert.equal(marked.status, 'logged');
    assert.equal(marked.planeBugId, 'AUTO-205');

    // Run 2: same failure appears again -> automatically recognized as Already Logged [x], NOT new!
    const run2 = await runTriageAndNotify(tempDir, [failingRun], {
      branch: 'feature/AUTO-99',
      commitSha: '2222222',
    });
    assert.equal(run2.triage.newFailures.length, 0);
    assert.equal(run2.triage.alreadyLoggedFailures.length, 1);
    assert.equal(run2.triage.alreadyLoggedFailures[0]!.seenCount, 2);
    assert.equal(run2.triage.alreadyLoggedFailures[0]!.planeBugId, 'AUTO-205');

    const tgHtml = buildTelegramMessageHtml([failingRun], run2.triage, {
      project: 'AUTO',
      branch: 'feature/AUTO-99',
      commitSha: '2222222',
      triageUrl: 'https://triage.example.invalid/',
    });
    assert.match(tgHtml, /New: <b>0<\/b>/);
    assert.match(tgHtml, /Already logged \[x\]: <b>1<\/b>/);

    // Run 3: suite passes 100% -> previously logged bug flagged as Fixed Candidate!
    const passingRun: CanonicalTestRun = {
      ...failingRun,
      passed: 4,
      failed: 0,
      failures: [],
    };
    const run3 = await runTriageAndNotify(tempDir, [passingRun], {
      branch: 'feature/AUTO-99',
      commitSha: '3333333',
    });
    assert.equal(run3.triage.fixedCandidates.length, 1);
    assert.equal(run3.triage.fixedCandidates[0]!.planeBugId, 'AUTO-205');

    // Interactive Mac Mini triage server with QA_TRIAGE_SECRET enforces X-Triage-Secret on POST
    const { server, url } = await startTriageServer(run3.triage.storePath, 0, '127.0.0.1', 'pin-9999');
    try {
      const htmlRes = await fetch(`${url}/`);
      assert.equal(htmlRes.status, 200);
      const htmlBody = await htmlRes.text();
      assert.match(htmlBody, /QA Bug Triage Hub/);
      assert.match(htmlBody, /Manual \/ Gaps/);
      assert.match(htmlBody, /triage-secret/);

      const unauthorized = await fetch(`${url}/api/triage/deadbeef12345678`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'resolved', planeBugId: 'AUTO-205' }),
      });
      assert.equal(unauthorized.status, 401);

      const postRes = await fetch(`${url}/api/triage/deadbeef12345678`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Triage-Secret': 'pin-9999' },
        body: JSON.stringify({ status: 'resolved', planeBugId: 'AUTO-205' }),
      });
      assert.equal(postRes.status, 200);
      const reloaded = loadTriageStore(run3.triage.storePath);
      assert.equal(reloaded.entries.deadbeef12345678?.status, 'resolved');
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Bug Triage Hub clusters shared root-cause failures and renders work item chips', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-cluster-'));
  try {
    fs.writeFileSync(
      path.join(tempDir, '.plane-automation.json'),
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc',
          projectIdentifier: 'DAAG',
          readyForQaState: 'Deploy QC',
          moduleRouting: {},
          labelRouting: {},
          defaultSurfaces: ['api-suite'],
          autoCreateBugs: false,
        },
        triage: {
          storePath: 'triage/store.json',
          htmlOutputPath: 'triage/index.html',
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
        },
      }),
    );

    const clusteredRun = {
      surfaceKey: 'api-suite',
      surfaceType: 'api' as const,
      framework: 'framework-api',
      total: 2,
      passed: 0,
      failed: 2,
      skipped: 0,
      durationMs: 200,
      failures: [
        {
          testId: 'SsoTest#testA',
          title: 'testA',
          message: '502 Bad Gateway from upstream SSO',
          details: '502 Bad Gateway',
          fingerprint: 'aaaa1111bbbb2222',
          clusterKey: '502 Bad Gateway from upstream SSO',
          workItemIds: ['DAAG-1547'],
        },
        {
          testId: 'ChatTest#testB',
          title: 'testB',
          message: '502 Bad Gateway from upstream SSO',
          details: '502 Bad Gateway',
          fingerprint: 'cccc3333dddd4444',
          clusterKey: '502 Bad Gateway from upstream SSO',
          workItemIds: ['DAAG-1548'],
        },
      ],
    };

    const res = await runTriageAndNotify(tempDir, [clusteredRun], {});
    const html = fs.readFileSync(res.triage.htmlPath, 'utf-8');
    assert.match(html, /Cluster · 2x/);
    assert.match(html, /DAAG-1547/);
    assert.match(html, /DAAG-1548/);
    assert.match(html, /load-more-btn/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('startTriageServer serves per-portal Allure HTML under /reports/ and blocks path traversal', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-triage-reports-'));
  const storePath = path.join(tempDir, 'triage-store.json');
  const reportDir = path.join(tempDir, 'reports', 'ui-ag270', 'ui-chatbox', '130720');
  fs.mkdirSync(reportDir, { recursive: true });
  fs.writeFileSync(path.join(reportDir, 'index.html'), '<html><body>Allure OK</body></html>');
  fs.writeFileSync(storePath, JSON.stringify({ entries: {} }));

  const { server, url } = await startTriageServer(storePath, 0, '127.0.0.1');
  try {
    const okRes = await fetch(`${url}/reports/ui-ag270/ui-chatbox/130720/`);
    assert.equal(okRes.status, 200);
    assert.match(okRes.headers.get('content-type') ?? '', /text\/html/);
    assert.match(await okRes.text(), /Allure OK/);

    const traversalRes = await fetch(`${url}/reports/..%2Ftriage-store.json`);
    assert.equal(traversalRes.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
