import fs from 'node:fs';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import {
  computeFailureClusterKey,
  computeFailureFingerprint,
  extractWorkItemIds,
  redactSensitiveText,
} from '../redaction.js';
import type { CanonicalFailure, CanonicalTestRun, SurfaceConfig } from '../types.js';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  parseTagValue: false,
  trimValues: true,
  processEntities: {
    enabled: true,
    maxTotalExpansions: 100_000,
  },
});

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function collectXmlFiles(reportPath: string): string[] {
  if (!fs.existsSync(reportPath)) {
    throw new Error(`JUnit XML report path does not exist: ${reportPath}`);
  }
  const stat = fs.statSync(reportPath);
  if (stat.isFile()) {
    return [reportPath];
  }
  return fs
    .readdirSync(reportPath)
    .filter((name) => name.toLowerCase().endsWith('.xml'))
    .sort()
    .map((name) => path.join(reportPath, name));
}

/**
 * Chuyển đổi báo cáo JUnit / Maven Surefire XML (dùng cho Java API, Appium, Cucumber)
 * sang định dạng CanonicalTestRun thống nhất.
 */
export function parseJunitXmlReport(
  surfaceKey: string,
  surface: SurfaceConfig,
  absoluteReportPath: string,
): CanonicalTestRun {
  const xmlFiles = collectXmlFiles(absoluteReportPath);
  let total = 0;
  let failed = 0;
  let skipped = 0;
  let durationMs = 0;
  const failures: CanonicalFailure[] = [];

  for (const file of xmlFiles) {
    const content = fs.readFileSync(file, 'utf-8');
    const parsed = xmlParser.parse(content) as Record<string, unknown>;
    const suites: Array<Record<string, unknown>> = [];

    if (parsed.testsuites && typeof parsed.testsuites === 'object') {
      const container = parsed.testsuites as Record<string, unknown>;
      suites.push(...toArray(container.testsuite as Record<string, unknown> | Array<Record<string, unknown>>));
    } else if (parsed.testsuite && typeof parsed.testsuite === 'object') {
      suites.push(...toArray(parsed.testsuite as Record<string, unknown> | Array<Record<string, unknown>>));
    }

    for (const suite of suites) {
      const suiteTimeSec = Number(suite['@_time'] ?? 0);
      if (Number.isFinite(suiteTimeSec)) {
        durationMs += Math.round(suiteTimeSec * 1000);
      }

      const testcases = toArray(
        suite.testcase as Record<string, unknown> | Array<Record<string, unknown>>,
      );
      for (const tc of testcases) {
        total += 1;
        const className = String(tc['@_classname'] ?? 'UnknownSuite');
        const name = String(tc['@_name'] ?? 'unnamed');
        const testId = `${className}#${name}`;

        if (tc.skipped !== undefined) {
          skipped += 1;
          continue;
        }

        const failureNode = tc.failure ?? tc.error;
        if (failureNode !== undefined) {
          failed += 1;
          const failureObj =
            typeof failureNode === 'object' && failureNode !== null
              ? (failureNode as Record<string, unknown>)
              : { '#text': String(failureNode) };
          const rawMessage = String(failureObj['@_message'] ?? failureObj['@_type'] ?? 'Test failed');
          const rawDetails = String(failureObj['#text'] ?? rawMessage);
          const workItemIds = extractWorkItemIds(className, name);
          failures.push({
            testId,
            title: `${className.split('.').pop() ?? className}: ${name}`,
            message: redactSensitiveText(rawMessage, 500),
            details: redactSensitiveText(rawDetails, 2500),
            fingerprint: computeFailureFingerprint(surfaceKey, testId, rawMessage),
            clusterKey: computeFailureClusterKey(rawMessage),
            workItemIds: workItemIds.length > 0 ? workItemIds : undefined,
          });
        }
      }
    }
  }

  return {
    surfaceKey,
    surfaceType: surface.type,
    framework: surface.framework,
    total,
    passed: Math.max(0, total - failed - skipped),
    failed,
    skipped,
    durationMs,
    failures,
  };
}
