#!/usr/bin/env node
/**
 * CLI độc lập `qa-plane` dùng trong GitLab CI (Mac Mini Runner), GitHub Actions hoặc terminal cục bộ.
 */
import process from 'node:process';
import { loadAutomationConfig } from './config.js';
import {
  getProjectOverview,
  getTaskContext,
  listFilteredWorkItems,
  listReadyForQaWorkItems,
  markTriageBug,
  resolveTriagePaths,
  runSurfaceCommand,
  runTriageAndNotify,
  syncRunsToPlane,
  updateWorkItemState,
} from './orchestrator.js';
import { parseSurfaceReport } from './parsers/index.js';
import { startTriageServer } from './triage.js';
import type { CanonicalTestRun, PlanePriority, PlaneStateGroup, TriageStatus } from './types.js';

function printUsage(): void {
  console.log(`Usage:
  qa-plane ready [--module <name>] [--config <path>]
  qa-plane overview [--config <path>]
  qa-plane list [--state <name>] [--state-group <group>] [--priority <p>] [--label <name>] [--cycle <name>] [--module <name>] [--search <text>] [--limit <n>] [--config <path>]
  qa-plane context <WORK_ITEM_ID> [--config <path>]
  qa-plane transition <WORK_ITEM_ID> <STATE_NAME_OR_ID> [--config <path>]
  qa-plane verify <SURFACE_KEY> [--config <path>]
  qa-plane parse <SURFACE_KEY> [--report <path>] [--config <path>]
  qa-plane triage --surface <KEY[:REPORT_PATH]>... [--work-item <ID>] [--notify-telegram] [--pipeline-url <url>] [--commit <sha>] [--branch <name>] [--config <path>]
  qa-plane mark <FINGERPRINT> <new|logged|ignored|resolved> [--bug <PLANE_ID>] [--note <text>] [--config <path>]
  qa-plane serve [--port <8090>] [--host <0.0.0.0>] [--config <path>]
  qa-plane sync <WORK_ITEM_ID> --surface <KEY[:REPORT_PATH]>... [--pipeline-url <url>] [--commit <sha>] [--branch <name>] [--log-minutes <n>] [--no-bugs] [--no-transition] [--dry-run]`);
}

function getOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

function getRepeatedOption(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      const value = args[i + 1];
      if (value) values.push(value);
    }
  }
  return values;
}

function parseSurfaceSpecs(configPath: string, specs: string[]): CanonicalTestRun[] {
  const loaded = loadAutomationConfig(configPath);
  return specs.map((spec) => {
    const colonIdx = spec.indexOf(':');
    const key = colonIdx === -1 ? spec : spec.slice(0, colonIdx);
    const overridePath = colonIdx === -1 ? undefined : spec.slice(colonIdx + 1);
    const surface = loaded.config.surfaces[key];
    if (!surface) {
      throw new Error(`Unknown surface "${key}".`);
    }
    return parseSurfaceReport(key, surface, loaded.baseDir, overridePath);
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (!command || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  const configPath = getOption(args, '--config') ?? process.cwd();

  if (command === 'ready') {
    const result = await listReadyForQaWorkItems(configPath, getOption(args, '--module'));
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'overview') {
    const overview = await getProjectOverview(configPath);
    console.log(JSON.stringify(overview, null, 2));
    return;
  }

  if (command === 'list') {
    const limitRaw = getOption(args, '--limit');
    const items = await listFilteredWorkItems(configPath, {
      state: getOption(args, '--state'),
      stateGroup: getOption(args, '--state-group') as PlaneStateGroup | undefined,
      priority: getOption(args, '--priority') as PlanePriority | undefined,
      label: getOption(args, '--label'),
      cycle: getOption(args, '--cycle'),
      module: getOption(args, '--module'),
      search: getOption(args, '--search'),
      pql: getOption(args, '--pql'),
      orderBy: getOption(args, '--order-by'),
      limit: limitRaw ? Number(limitRaw) : undefined,
    });
    console.log(JSON.stringify(items, null, 2));
    return;
  }

  if (command === 'context') {
    const workItemId = args[1];
    if (!workItemId) throw new Error('Missing <WORK_ITEM_ID>.');
    const context = await getTaskContext(configPath, workItemId);
    console.log(JSON.stringify(context, null, 2));
    return;
  }

  if (command === 'transition') {
    const workItemId = args[1];
    const targetState = args[2];
    if (!workItemId || !targetState) {
      throw new Error('Usage: qa-plane transition <WORK_ITEM_ID> <STATE_NAME_OR_ID>');
    }
    const result = await updateWorkItemState(configPath, workItemId, targetState);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'verify') {
    const surfaceKey = args[1];
    if (!surfaceKey) throw new Error('Missing <SURFACE_KEY>.');
    const result = runSurfaceCommand(configPath, surfaceKey, 'verify');
    console.log(JSON.stringify(result, null, 2));
    if (result.exitCode !== 0) {
      process.exitCode = result.exitCode;
    }
    return;
  }

  if (command === 'parse') {
    const surfaceKey = args[1];
    if (!surfaceKey) throw new Error('Missing <SURFACE_KEY>.');
    const loaded = loadAutomationConfig(configPath);
    const surface = loaded.config.surfaces[surfaceKey];
    if (!surface) throw new Error(`Unknown surface "${surfaceKey}".`);
    const reportOverride = getOption(args, '--report');
    const run = parseSurfaceReport(surfaceKey, surface, loaded.baseDir, reportOverride);
    console.log(JSON.stringify(run, null, 2));
    return;
  }

  if (command === 'triage') {
    const surfaceSpecs = getRepeatedOption(args, '--surface');
    if (surfaceSpecs.length === 0) {
      throw new Error('At least one --surface <KEY[:REPORT_PATH]> is required.');
    }
    const runs = parseSurfaceSpecs(configPath, surfaceSpecs);
    const result = await runTriageAndNotify(configPath, runs, {
      workItemId: getOption(args, '--work-item'),
      pipelineUrl: getOption(args, '--pipeline-url') ?? process.env.CI_PIPELINE_URL,
      commitSha: getOption(args, '--commit') ?? process.env.CI_COMMIT_SHA ?? process.env.GITHUB_SHA,
      commitTitle: process.env.CI_COMMIT_TITLE,
      author: process.env.GITLAB_USER_LOGIN ?? process.env.GITHUB_ACTOR,
      branch:
        getOption(args, '--branch') ??
        process.env.CI_COMMIT_REF_NAME ??
        process.env.GITHUB_REF_NAME,
      notifyTelegram: args.includes('--notify-telegram'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'mark') {
    const fingerprint = args[1];
    const status = args[2] as TriageStatus | undefined;
    if (!fingerprint || !status || !['new', 'logged', 'ignored', 'resolved'].includes(status)) {
      throw new Error('Usage: qa-plane mark <FINGERPRINT> <new|logged|ignored|resolved> [--bug ID]');
    }
    const updated = markTriageBug(
      configPath,
      fingerprint,
      status,
      getOption(args, '--bug'),
      getOption(args, '--note'),
    );
    console.log(JSON.stringify(updated, null, 2));
    return;
  }

  if (command === 'serve') {
    const { storePath } = resolveTriagePaths(configPath);
    const port = Number(getOption(args, '--port') ?? 8090);
    const host = getOption(args, '--host') ?? '0.0.0.0';
    const secret = process.env.QA_TRIAGE_SECRET;
    const { url } = await startTriageServer(storePath, port, host, secret);
    console.log(
      `QA Bug Triage Hub listening on ${url} (store: ${storePath}, auth: ${secret ? 'QA_TRIAGE_SECRET enabled' : 'open LAN'})`,
    );
    return;
  }

  if (command === 'sync') {
    const workItemId = args[1];
    if (!workItemId) throw new Error('Missing <WORK_ITEM_ID>.');
    const surfaceSpecs = getRepeatedOption(args, '--surface');
    if (surfaceSpecs.length === 0) {
      throw new Error('At least one --surface <KEY[:REPORT_PATH]> is required.');
    }
    const runs = parseSurfaceSpecs(configPath, surfaceSpecs);
    const logMinutesRaw = getOption(args, '--log-minutes');
    const summary = await syncRunsToPlane(configPath, workItemId, runs, {
      pipelineUrl: getOption(args, '--pipeline-url') ?? process.env.CI_PIPELINE_URL,
      commitSha: getOption(args, '--commit') ?? process.env.CI_COMMIT_SHA ?? process.env.GITHUB_SHA,
      branch:
        getOption(args, '--branch') ??
        process.env.CI_COMMIT_REF_NAME ??
        process.env.GITHUB_REF_NAME,
      logMinutes: logMinutesRaw ? Number(logMinutesRaw) : undefined,
      autoCreateBugs: args.includes('--no-bugs') ? false : undefined,
      transitionState: args.includes('--no-transition') ? false : undefined,
      dryRun: args.includes('--dry-run'),
    });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
