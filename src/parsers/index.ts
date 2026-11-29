import path from 'node:path';
import type { CanonicalTestRun, SurfaceConfig } from '../types.js';
import { parseJunitXmlReport } from './junit-xml.js';
import { parsePlaywrightJsonReport } from './playwright-json.js';

/**
 * Điều phối parser phù hợp theo reportFormat khai báo trong .plane-automation.json.
 */
export function parseSurfaceReport(
  surfaceKey: string,
  surface: SurfaceConfig,
  baseDir: string,
  overrideReportPath?: string,
): CanonicalTestRun {
  const reportPath = overrideReportPath
    ? path.resolve(overrideReportPath)
    : path.resolve(baseDir, surface.root, surface.reportPath);

  switch (surface.reportFormat) {
    case 'junit-xml':
      return parseJunitXmlReport(surfaceKey, surface, reportPath);
    case 'playwright-json':
      return parsePlaywrightJsonReport(surfaceKey, surface, reportPath);
  }
}
