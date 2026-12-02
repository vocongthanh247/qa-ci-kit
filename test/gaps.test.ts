import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CONFIG_FILENAME } from '../src/config.js';
import { inspectSurfaceConfigKeys } from '../src/gaps.js';
import { listAutomationGaps, recordAutomationGap } from '../src/orchestrator.js';

test('inspectSurfaceConfigKeys returns only key names and never leaks secret values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-keys-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'config-local.properties'),
      `# local overrides
chatbox.sso.username=qc_user
chatbox.sso.password=SUPER_SECRET_PASSWORD_123
ttch.baseUrl=https://internal.example.invalid
`,
    );

    const inventory = inspectSurfaceConfigKeys(dir);
    assert.deepEqual(inventory.inspectedFiles, ['config-local.properties']);
    assert.deepEqual(inventory.availableKeys, [
      'chatbox.sso.password',
      'chatbox.sso.username',
      'ttch.baseUrl',
    ]);
    assert.doesNotMatch(JSON.stringify(inventory), /SUPER_SECRET_PASSWORD_123/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordAutomationGap persists central gaps JSON and Markdown checklist', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-gaps-'));
  try {
    fs.writeFileSync(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc',
          projectIdentifier: 'DAAG',
          readyForQaState: 'Deployed QC',
          moduleRouting: {},
          labelRouting: {},
          defaultSurfaces: ['api-suite'],
          autoCreateBugs: false,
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

    const saved = recordAutomationGap(dir, {
      workItemId: 'DAAG-1547',
      acId: 'AC-01',
      surfaceKey: 'api-suite',
      category: 'NEEDS_TESTABILITY_HOOK',
      summary: 'New Enterprise user SSO first-time login',
      reason: 'No staging API available to provision a brand-new Enterprise user cleanly.',
      unblockRequest: 'Ask Dev for staging user-provisioning endpoint or dedicated resettable test account.',
      manualSteps: 'Create fresh account in TTCH admin, login ChatbotAI via SSO, verify default group.',
    });

    assert.equal(saved.entry.status, 'open');
    assert.equal(saved.entry.severity, 'non_critical');
    assert.ok(fs.existsSync(saved.gapStorePath));
    assert.ok(fs.existsSync(saved.gapMarkdownPath));
    const md = fs.readFileSync(saved.gapMarkdownPath, 'utf-8');
    assert.match(md, /DAAG-1547/);
    assert.match(md, /NEEDS_TESTABILITY_HOOK/);
    assert.match(md, /NON-CRITICAL/);

    const criticalSaved = recordAutomationGap(dir, {
      workItemId: 'DAAG-1547',
      acId: 'AC-02',
      surfaceKey: 'api-suite',
      category: 'BLOCKED_BY_SPEC',
      severity: 'critical',
      summary: 'Core SSO happy path blocked by missing client_id',
      reason: 'Missing SSO client_id for staging environment.',
    });
    assert.equal(criticalSaved.entry.severity, 'critical');
    const mdAfterCritical = fs.readFileSync(saved.gapMarkdownPath, 'utf-8');
    assert.match(mdAfterCritical, /CRITICAL/);

    const listed = listAutomationGaps(dir, { workItemId: 'DAAG-1547', status: 'open' });
    assert.equal(listed.length, 2);
    assert.equal(listAutomationGaps(dir, { workItemId: 'DAAG-1547', severity: 'critical' }).length, 1);
    assert.equal(listAutomationGaps(dir, { workItemId: 'DAAG-1547', severity: 'non_critical' }).length, 1);

    // Resolve the gap once Dev adds the hook
    recordAutomationGap(dir, {
      workItemId: 'DAAG-1547',
      acId: 'AC-01',
      surfaceKey: 'api-suite',
      category: 'NEEDS_TESTABILITY_HOOK',
      summary: 'New Enterprise user SSO first-time login',
      reason: 'Staging account provisioning API added.',
      status: 'resolved',
    });
    assert.equal(listAutomationGaps(dir, { workItemId: 'DAAG-1547', status: 'open' }).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
