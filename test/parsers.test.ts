import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseJunitXmlReport } from '../src/parsers/junit-xml.js';
import { parsePlaywrightJsonReport } from '../src/parsers/playwright-json.js';
import { computeFailureFingerprint, redactSensitiveText } from '../src/redaction.js';
import type { SurfaceConfig } from '../src/types.js';

const apiSurface: SurfaceConfig = {
  type: 'api',
  framework: 'framework-api',
  root: '.',
  rules: [],
  verifyCmd: 'echo ok',
  runCmd: 'echo ok',
  reportFormat: 'junit-xml',
  reportPath: 'reports',
};

const webSurface: SurfaceConfig = {
  type: 'web',
  framework: 'playwright-ts',
  root: '.',
  rules: [],
  verifyCmd: 'echo ok',
  runCmd: 'echo ok',
  reportFormat: 'playwright-json',
  reportPath: 'results.json',
};

test('redactSensitiveText masks tokens, passwords, and credential URIs', () => {
  const raw =
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secret "password":"mySecret123" mongodb://admin:pw123@db.internal:27017/app';
  const redacted = redactSensitiveText(raw);
  assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1NiJ9/);
  assert.doesNotMatch(redacted, /mySecret123/);
  assert.doesNotMatch(redacted, /admin:pw123/);
  assert.match(redacted, /Bearer <redacted>/);
});

test('computeFailureFingerprint stays stable across dynamic UUIDs and timestamps', () => {
  const fp1 = computeFailureFingerprint(
    'api-suite',
    'OrderTest#shouldCreate',
    'Expected 200 for order 550e8400-e29b-41d4-a716-446655440000 at 2026-11-29T10:00:00Z',
  );
  const fp2 = computeFailureFingerprint(
    'api-suite',
    'OrderTest#shouldCreate',
    'Expected 200 for order 123e4567-e89b-12d3-a456-426614174000 at 2026-11-29T11:30:45Z',
  );
  assert.equal(fp1, fp2);
  assert.equal(fp1.length, 16);
});

test('parseJunitXmlReport parses Surefire XML and redacts failure traces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-junit-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'TEST-AuthApiTest.xml'),
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="AuthApiTest" tests="3" failures="1" errors="0" skipped="1" time="1.25">
  <testcase classname="vn.ots.qc.AuthApiTest" name="shouldLogin" time="0.5"/>
  <testcase classname="vn.ots.qc.AuthApiTest" name="shouldRejectExpiredToken" time="0.75">
    <failure message="Expected 401 with Bearer secretTokenValue999" type="AssertionError">
      AssertionError: Authorization: Bearer secretTokenValue999
    </failure>
  </testcase>
  <testcase classname="vn.ots.qc.AuthApiTest" name="pendingCase" time="0.0">
    <skipped/>
  </testcase>
</testsuite>`,
    );

    const run = parseJunitXmlReport('api-suite', apiSurface, dir);
    assert.equal(run.total, 3);
    assert.equal(run.passed, 1);
    assert.equal(run.failed, 1);
    assert.equal(run.skipped, 1);
    assert.equal(run.durationMs, 1250);
    assert.equal(run.failures.length, 1);
    assert.doesNotMatch(run.failures[0]!.message, /secretTokenValue999/);
    assert.doesNotMatch(run.failures[0]!.details, /secretTokenValue999/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parsePlaywrightJsonReport parses Playwright and Mobilewright JSON reports', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-pw-'));
  try {
    const reportFile = path.join(dir, 'results.json');
    fs.writeFileSync(
      reportFile,
      JSON.stringify({
        stats: { duration: 4200 },
        suites: [
          {
            title: 'Login flow',
            file: 'tests/auth/login.spec.ts',
            specs: [
              {
                title: 'renders dashboard',
                tests: [{ projectName: 'chromium', status: 'expected', results: [{ duration: 1200 }] }],
              },
              {
                title: 'blocks invalid password @DAAG-1547',
                tags: ['@DAAG-1548'],
                tests: [
                  {
                    projectName: 'chromium',
                    status: 'unexpected',
                    results: [
                      {
                        duration: 3000,
                        error: {
                          message: 'Expected error banner with token=secret12345',
                          stack: 'Error: token=secret12345 at login.spec.ts:22',
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const run = parsePlaywrightJsonReport('web-suite', webSurface, reportFile);
    assert.equal(run.total, 2);
    assert.equal(run.passed, 1);
    assert.equal(run.failed, 1);
    assert.equal(run.durationMs, 4200);
    assert.equal(run.failures.length, 1);
    assert.doesNotMatch(run.failures[0]!.message, /secret12345/);
    assert.deepEqual(run.failures[0]!.workItemIds, ['DAAG-1547', 'DAAG-1548']);
    assert.ok(run.failures[0]!.clusterKey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
