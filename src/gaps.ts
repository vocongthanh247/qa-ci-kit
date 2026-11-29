import fs from 'node:fs';
import path from 'node:path';
import { withFileLockSync } from './file-lock.js';

export type GapCategory = 'MANUAL_ONLY' | 'NEEDS_TESTABILITY_HOOK' | 'BLOCKED_BY_SPEC';
export type GapSeverity = 'critical' | 'non_critical';
export type GapStatus = 'open' | 'resolved';

export interface AutomationGapEntry {
  id: string;
  workItemId: string;
  acId: string;
  surfaceKey: string;
  category: GapCategory;
  severity: GapSeverity;
  summary: string;
  reason: string;
  manualSteps?: string;
  unblockRequest?: string;
  status: GapStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AutomationGapStore {
  version: 1;
  updatedAt: string;
  gaps: Record<string, AutomationGapEntry>;
}

const CONFIG_FILENAMES = [
  'config',
  'config-local',
  'config-local.example',
  'config.properties',
  'config-local.properties',
  'config-local.properties.example',
  'src/test/resources/config.properties',
  'src/test/resources/config/application.properties',
];

/**
 * Quét danh sách TÊN KEY cấu hình hiện có trong surface (tuyệt đối KHÔNG đọc hay trả về value)
 * để AI biết ngay repo đã có sẵn tài khoản/endpoint nào trước khi hỏi người dùng.
 */
export function inspectSurfaceConfigKeys(surfaceRoot: string): {
  inspectedFiles: string[];
  availableKeys: string[];
} {
  const inspectedFiles: string[] = [];
  const keys = new Set<string>();

  for (const rel of CONFIG_FILENAMES) {
    const full = path.join(surfaceRoot, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      continue;
    }
    inspectedFiles.push(rel);
    const lines = fs.readFileSync(full, 'utf-8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('//')) {
        continue;
      }
      const sep = line.indexOf('=');
      if (sep <= 0) {
        continue;
      }
      const key = line.slice(0, sep).trim();
      const val = line.slice(sep + 1).trim();
      // Chỉ ghi nhận key có giá trị thực hoặc key tồn tại ở file example (đánh dấu bằng tên key)
      if (key && /^[A-Za-z0-9._-]+$/.test(key) && val !== undefined) {
        keys.add(key);
      }
    }
  }

  return {
    inspectedFiles,
    availableKeys: Array.from(keys).sort(),
  };
}

export function loadGapStore(storePath: string): AutomationGapStore {
  if (!fs.existsSync(storePath)) {
    return { version: 1, updatedAt: new Date().toISOString(), gaps: {} };
  }
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as Partial<AutomationGapStore>;
  return {
    version: 1,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    gaps: raw.gaps ?? {},
  };
}

function saveGapStoreAtomically(storePath: string, store: AutomationGapStore): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
  fs.renameSync(tmpPath, storePath);
}

/**
 * Xuất file Markdown tổng hợp toàn bộ case chưa thể automation (Manual / Blocked / Needs Hook)
 * để QC xem tập trung tại 1 chỗ duy nhất mà không bị trôi trong lịch sử chat.
 */
export function renderGapsMarkdown(store: AutomationGapStore): string {
  const items = Object.values(store.gaps).sort((a, b) => {
    if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const openCount = items.filter((g) => g.status === 'open').length;
  const lines = [
    '# QA Automation Gaps & Manual Checklist',
    '',
    `> Updated: ${store.updatedAt} · Open gaps: **${openCount}** / Total: **${items.length}**`,
    '',
    '| Status | Severity | Task / AC | Surface | Category | Summary & Blocker | Unblock / Manual Action |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const g of items) {
    const statusIcon = g.status === 'open' ? '🟡 OPEN' : '✅ RESOLVED';
    const sev = (g.severity ?? 'non_critical') === 'critical' ? '🔴 CRITICAL' : '🟠 NON-CRITICAL';
    const action = [
      g.unblockRequest ? `**Unblock:** ${g.unblockRequest}` : '',
      g.manualSteps ? `**Manual:** ${g.manualSteps}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(
      `| ${statusIcon} | ${sev} | \`${g.workItemId}\` · ${g.acId} | \`${g.surfaceKey}\` | \`${g.category}\` | **${g.summary}** — ${g.reason} | ${action || '—'} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Ghi nhận (hoặc cập nhật) 1 case chưa thể automation vào kho tập trung (`automation-gaps.json` + `.md`).
 */
export function upsertAutomationGap(
  storePath: string,
  markdownPath: string,
  input: {
    workItemId: string;
    acId: string;
    surfaceKey: string;
    category: GapCategory;
    severity?: GapSeverity;
    summary: string;
    reason: string;
    manualSteps?: string;
    unblockRequest?: string;
    status?: GapStatus;
  },
): AutomationGapEntry {
  return withFileLockSync(storePath, () => {
    const now = new Date().toISOString();
    const store = loadGapStore(storePath);
    const id = `${input.workItemId.trim().toUpperCase()}::${input.acId.trim().toUpperCase()}::${input.surfaceKey.trim()}`;
    const existing = store.gaps[id];

    const entry: AutomationGapEntry = {
      id,
      workItemId: input.workItemId.trim().toUpperCase(),
      acId: input.acId.trim().toUpperCase(),
      surfaceKey: input.surfaceKey.trim(),
      category: input.category,
      severity: input.severity ?? existing?.severity ?? 'non_critical',
      summary: input.summary.trim(),
      reason: input.reason.trim(),
      manualSteps: input.manualSteps?.trim() || existing?.manualSteps,
      unblockRequest: input.unblockRequest?.trim() || existing?.unblockRequest,
      status: input.status ?? existing?.status ?? 'open',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    store.gaps[id] = entry;
    store.updatedAt = now;
    saveGapStoreAtomically(storePath, store);

    fs.mkdirSync(path.dirname(markdownPath), { recursive: true });
    fs.writeFileSync(markdownPath, renderGapsMarkdown(store), 'utf-8');

    return entry;
  });
}
