import fs from 'node:fs';
import {
  computeFailureClusterKey,
  computeFailureFingerprint,
  extractWorkItemIds,
  redactSensitiveText,
} from '../redaction.js';
import type { CanonicalFailure, CanonicalTestRun, SurfaceConfig } from '../types.js';

interface PlaywrightResultItem {
  status?: string;
  duration?: number;
  error?: { message?: string; stack?: string };
  errors?: Array<{ message?: string; stack?: string }>;
}

interface PlaywrightTestEntry {
  projectName?: string;
  status?: string;
  results?: PlaywrightResultItem[];
}

interface PlaywrightSpec {
  title?: string;
  file?: string;
  tags?: string[];
  tests?: PlaywrightTestEntry[];
}

interface PlaywrightSuite {
  title?: string;
  file?: string;
  specs?: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
}

interface PlaywrightJsonReport {
  suites?: PlaywrightSuite[];
  stats?: { duration?: number };
}

/**
 * Chuyển đổi báo cáo JSON của Playwright / Mobilewright (`reporter: 'json'`)
 * sang định dạng CanonicalTestRun thống nhất.
 */
export function parsePlaywrightJsonReport(
  surfaceKey: string,
  surface: SurfaceConfig,
  absoluteReportPath: string,
): CanonicalTestRun {
  if (!fs.existsSync(absoluteReportPath)) {
    throw new Error(`Playwright JSON report does not exist: ${absoluteReportPath}`);
  }
  const report = JSON.parse(fs.readFileSync(absoluteReportPath, 'utf-8')) as PlaywrightJsonReport;

  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let computedDurationMs = 0;
  const failures: CanonicalFailure[] = [];

  function walkSuite(suite: PlaywrightSuite, trail: string[]): void {
    const nextTrail = suite.title ? [...trail, suite.title] : trail;
    for (const spec of suite.specs ?? []) {
      const specFile = spec.file ?? suite.file ?? 'unknown.spec.ts';
      const specTitle = spec.title ?? 'unnamed spec';
      for (const testEntry of spec.tests ?? []) {
        total += 1;
        const results = testEntry.results ?? [];
        const lastResult = results[results.length - 1];
        computedDurationMs += lastResult?.duration ?? 0;

        const status = testEntry.status ?? lastResult?.status ?? 'unknown';
        if (status === 'expected' || status === 'passed' || status === 'flaky') {
          passed += 1;
          continue;
        }
        if (status === 'skipped') {
          skipped += 1;
          continue;
        }

        failed += 1;
        const firstError = lastResult?.error ?? lastResult?.errors?.[0];
        const rawMessage = firstError?.message ?? `Test failed with status "${status}"`;
        const rawDetails = firstError?.stack ?? rawMessage;
        const projectSuffix = testEntry.projectName ? ` [${testEntry.projectName}]` : '';
        const fullTitle = [...nextTrail, specTitle].join(' > ') + projectSuffix;
        const testId = `${specFile}::${fullTitle}`;
        const workItemIds = extractWorkItemIds(specFile, fullTitle, ...(spec.tags ?? []));

        failures.push({
          testId,
          title: fullTitle,
          message: redactSensitiveText(rawMessage, 500),
          details: redactSensitiveText(rawDetails, 2500),
          fingerprint: computeFailureFingerprint(surfaceKey, testId, rawMessage),
          clusterKey: computeFailureClusterKey(rawMessage),
          workItemIds: workItemIds.length > 0 ? workItemIds : undefined,
        });
      }
    }

    for (const child of suite.suites ?? []) {
      walkSuite(child, nextTrail);
    }
  }

  for (const suite of report.suites ?? []) {
    walkSuite(suite, []);
  }

  return {
    surfaceKey,
    surfaceType: surface.type,
    framework: surface.framework,
    total,
    passed,
    failed,
    skipped,
    durationMs: report.stats?.duration ?? computedDurationMs,
    failures,
  };
}
