import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_CONFIG_FILENAME,
  loadAutomationConfig,
  resolvePlaneCredentials,
  resolveSurfacesForLabels,
} from '../src/config.js';

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-plane-cfg-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('loadAutomationConfig validates multi-surface config and routes labels', () => {
  withTempDir((dir) => {
    const configPath = path.join(dir, DEFAULT_CONFIG_FILENAME);
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc-workspace',
          projectIdentifier: 'AUTO',
          labelRouting: {
            api: ['api-suite'],
            web: ['web-suite'],
            mobile: ['mobile-suite'],
            fullstack: ['api-suite', 'web-suite', 'mobile-suite'],
          },
          defaultSurfaces: ['api-suite'],
          autoCreateBugs: true,
        },
        surfaces: {
          'api-suite': {
            type: 'api',
            framework: 'framework-api',
            root: 'api',
            rules: ['.agents/rules/api-testing-standards.md'],
            verifyCmd: './mvnw -B -ntp test-compile',
            runCmd: './mvnw -B -ntp test -Dgroups={tag}',
            reportFormat: 'junit-xml',
            reportPath: 'target/surefire-reports',
          },
          'web-suite': {
            type: 'web',
            framework: 'playwright-ts',
            root: 'web',
            rules: ['.agents/rules/ui-mobile-testing-standards.md'],
            verifyCmd: 'npm run typecheck && npm run lint',
            runCmd: 'npx playwright test --grep {tag}',
            reportFormat: 'playwright-json',
            reportPath: 'test-results/results.json',
          },
          'mobile-suite': {
            type: 'mobile',
            framework: 'mobilewright-ts',
            root: 'mobile',
            rules: ['.agents/rules/ui-mobile-testing-standards.md'],
            verifyCmd: 'npm run typecheck && npm run lint',
            runCmd: 'npx playwright test --grep {tag}',
            reportFormat: 'playwright-json',
            reportPath: 'test-results/results.json',
          },
        },
      }),
    );

    const loaded = loadAutomationConfig(dir);
    assert.equal(loaded.config.plane.projectIdentifier, 'AUTO');

    const fullstack = resolveSurfacesForLabels(loaded.config, ['Fullstack']);
    assert.deepEqual(
      fullstack.map((item) => item.key),
      ['api-suite', 'web-suite', 'mobile-suite'],
    );

    const fallback = resolveSurfacesForLabels(loaded.config, ['unrelated-label']);
    assert.deepEqual(
      fallback.map((item) => item.key),
      ['api-suite'],
    );
  });
});

test('loadAutomationConfig fails fast on unknown surface in labelRouting', () => {
  withTempDir((dir) => {
    fs.writeFileSync(
      path.join(dir, DEFAULT_CONFIG_FILENAME),
      JSON.stringify({
        plane: {
          workspaceSlug: 'qc',
          projectIdentifier: 'AUTO',
          labelRouting: { mobile: ['non-existent-surface'] },
          defaultSurfaces: [],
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
            reportPath: 'target/surefire-reports',
          },
        },
      }),
    );

    assert.throws(() => loadAutomationConfig(dir), /Unknown surface "non-existent-surface"/);
  });
});

test('resolvePlaneCredentials fails fast on placeholder or embedded credentials', () => {
  assert.throws(
    () =>
      resolvePlaneCredentials({
        PLANE_BASE_URL: 'REPLACE_ME_URL',
        PLANE_API_KEY: 'valid-key',
      }),
    /Missing or placeholder/,
  );

  assert.throws(
    () =>
      resolvePlaneCredentials({
        PLANE_BASE_URL: 'https://user:pass@plane.example.invalid',
        PLANE_API_KEY: 'valid-key',
      }),
    /must not contain embedded credentials/,
  );

  const creds = resolvePlaneCredentials({
    PLANE_BASE_URL: 'https://plane.example.invalid/',
    PLANE_API_KEY: 'plane_api_test_key',
  });
  assert.equal(creds.baseUrl, 'https://plane.example.invalid');
  assert.equal(creds.apiKey, 'plane_api_test_key');
});
