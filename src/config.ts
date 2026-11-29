import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { PlaneAutomationConfig, SurfaceConfig } from './types.js';

export const DEFAULT_CONFIG_FILENAME = '.plane-automation.json';

const PLACEHOLDER_RE = /^(REPLACE_ME|CHANGE_ME|YOUR_|<[^>]+>)/i;

const surfaceSchema = z.object({
  type: z.enum(['api', 'web', 'mobile']),
  framework: z.string().min(1),
  root: z.string().min(1),
  rules: z.array(z.string().min(1)).default([]),
  verifyCmd: z.string().min(1),
  runCmd: z.string().min(1),
  reportFormat: z.enum(['junit-xml', 'playwright-json']),
  reportPath: z.string().min(1),
});

const triageSchema = z
  .object({
    storePath: z.string().min(1).default('bug-triage/triage-store.json'),
    htmlOutputPath: z.string().min(1).default('bug-triage/index.html'),
    publicUrl: z.string().url().optional(),
  })
  .default({});

const businessFlowSchema = z.object({
  upstream: z.string().min(1),
  downstream: z.string().min(1),
  seedRef: z.string().min(1),
  states: z.array(z.string().min(1)).default([]),
  surfaces: z.array(z.string().min(1)).optional(),
  notes: z.string().optional(),
});

const configSchema = z
  .object({
    plane: z.object({
      workspaceSlug: z.string().min(1),
      projectId: z.string().min(1).optional(),
      projectIdentifier: z.string().regex(/^[A-Z][A-Z0-9_-]*$/, 'Project identifier must be uppercase'),
      readyForQaState: z.string().min(1).default('Deploy QC'),
      moduleRouting: z.record(z.string(), z.array(z.string().min(1))).default({}),
      labelRouting: z.record(z.string(), z.array(z.string().min(1))).default({}),
      defaultSurfaces: z.array(z.string().min(1)).default([]),
      autoCreateBugs: z.boolean().default(false),
      bugLabel: z.string().min(1).optional(),
      stateOnPass: z.string().min(1).optional(),
      stateOnFail: z.string().min(1).optional(),
    }),
    triage: triageSchema,
    flows: z.record(z.string().min(1), businessFlowSchema).default({}),
    surfaces: z.record(z.string().min(1), surfaceSchema).refine(
      (surfaces) => Object.keys(surfaces).length > 0,
      'At least one automation surface must be configured',
    ),
  })
  .superRefine((cfg, ctx) => {
    const validKeys = new Set(Object.keys(cfg.surfaces));
    for (const [moduleName, targets] of Object.entries(cfg.plane.moduleRouting)) {
      for (const target of targets) {
        if (!validKeys.has(target)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['plane', 'moduleRouting', moduleName],
            message: `Unknown surface "${target}" referenced in moduleRouting["${moduleName}"]`,
          });
        }
      }
    }
    for (const [label, targets] of Object.entries(cfg.plane.labelRouting)) {
      for (const target of targets) {
        if (!validKeys.has(target)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['plane', 'labelRouting', label],
            message: `Unknown surface "${target}" referenced in labelRouting["${label}"]`,
          });
        }
      }
    }
    for (const target of cfg.plane.defaultSurfaces) {
      if (!validKeys.has(target)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['plane', 'defaultSurfaces'],
          message: `Unknown surface "${target}" referenced in defaultSurfaces`,
        });
      }
    }
  });

export interface LoadedAutomationConfig {
  configPath: string;
  baseDir: string;
  config: PlaneAutomationConfig;
}

/**
 * Tìm và nạp file .plane-automation.json theo nguyên tắc fail-fast:
 * toàn bộ state (ví dụ readyForQaState), moduleRouting và surface đều tập trung tại 1 file duy nhất.
 */
export function loadAutomationConfig(startDirOrFile: string): LoadedAutomationConfig {
  const resolved = path.resolve(startDirOrFile);
  let configPath: string;

  if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
    configPath = resolved;
  } else {
    configPath = findConfigUpwards(resolved);
  }

  const rawText = fs.readFileSync(configPath, 'utf-8');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const result = configSchema.safeParse(parsedJson);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid automation config (${configPath}): ${details}`);
  }

  return {
    configPath,
    baseDir: path.dirname(configPath),
    config: result.data,
  };
}

function findConfigUpwards(startDir: string): string {
  let current = startDir;
  while (true) {
    const candidate = path.join(current, DEFAULT_CONFIG_FILENAME);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(
        `Could not locate ${DEFAULT_CONFIG_FILENAME} starting from "${startDir}".`,
      );
    }
    current = parent;
  }
}

/**
 * Định tuyến tự động danh sách surface cần thực thi theo thứ tự ưu tiên:
 * 1) moduleRouting (khớp tên Module trên Plane)
 * 2) labelRouting (khớp tên Label trên Plane)
 * 3) defaultSurfaces (dự phòng)
 */
export function resolveSurfacesForTask(
  config: PlaneAutomationConfig,
  modules: readonly string[],
  labels: readonly string[],
): Array<{ key: string; surface: SurfaceConfig }> {
  const selectedKeys = new Set<string>();

  const moduleMap = new Map<string, string[]>();
  for (const [name, targets] of Object.entries(config.plane.moduleRouting)) {
    moduleMap.set(name.trim().toLowerCase(), targets);
  }
  for (const mod of modules) {
    const matched = moduleMap.get(mod.trim().toLowerCase());
    if (matched) {
      for (const key of matched) selectedKeys.add(key);
    }
  }

  const labelMap = new Map<string, string[]>();
  for (const [name, targets] of Object.entries(config.plane.labelRouting)) {
    labelMap.set(name.trim().toLowerCase(), targets);
  }
  for (const label of labels) {
    const matched = labelMap.get(label.trim().toLowerCase());
    if (matched) {
      for (const key of matched) selectedKeys.add(key);
    }
  }

  if (selectedKeys.size === 0) {
    for (const fallback of config.plane.defaultSurfaces) {
      selectedKeys.add(fallback);
    }
  }

  const resolved: Array<{ key: string; surface: SurfaceConfig }> = [];
  for (const key of selectedKeys) {
    const surface = config.surfaces[key];
    if (surface) {
      resolved.push({ key, surface });
    }
  }
  return resolved;
}

/**
 * Giữ tương thích ngược cho các caller chỉ truyền danh sách label.
 */
export function resolveSurfacesForLabels(
  config: PlaneAutomationConfig,
  labels: readonly string[],
): Array<{ key: string; surface: SurfaceConfig }> {
  return resolveSurfacesForTask(config, [], labels);
}

/**
 * Đọc biến môi trường bắt buộc theo cơ chế fail-fast, chặn cả giá trị rỗng và placeholder mẫu.
 */
export function requireEnv(key: string, env: NodeJS.ProcessEnv = process.env): string {
  const value = env[key]?.trim() ?? '';
  if (!value || PLACEHOLDER_RE.test(value)) {
    throw new Error(`Missing or placeholder required environment variable: ${key}`);
  }
  return value;
}

/**
 * Xác thực và chuẩn hoá thông tin kết nối Plane từ biến môi trường (tuyệt đối không hardcode URL/key).
 */
export function resolvePlaneCredentials(env: NodeJS.ProcessEnv = process.env): {
  baseUrl: string;
  apiKey: string;
} {
  const rawUrl = requireEnv('PLANE_BASE_URL', env);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`PLANE_BASE_URL must be a valid HTTP(S) URL, got "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`PLANE_BASE_URL must use http or https protocol, got "${parsed.protocol}"`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('PLANE_BASE_URL must not contain embedded credentials');
  }

  return {
    baseUrl: parsed.toString().replace(/\/+$/, ''),
    apiKey: requireEnv('PLANE_API_KEY', env),
  };
}
