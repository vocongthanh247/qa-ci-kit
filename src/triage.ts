import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { withFileLockSync } from './file-lock.js';
import {
  loadGapStore,
  renderGapsMarkdown,
  type AutomationGapEntry,
  type GapStatus,
} from './gaps.js';
import type {
  CanonicalTestRun,
  TriageEntry,
  TriageIngestSummary,
  TriageStatus,
  TriageStore,
} from './types.js';

export interface TriageRunMeta {
  branch?: string;
  commitSha?: string;
  pipelineUrl?: string;
  workItemId?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Nạp file triage-store.json lưu lịch sử lỗi và trạng thái [x] đã check/đã log của QC.
 */
export function loadTriageStore(storePath: string): TriageStore {
  if (!fs.existsSync(storePath)) {
    return { version: 1, updatedAt: new Date().toISOString(), entries: {} };
  }
  const raw = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as Partial<TriageStore>;
  return {
    version: 1,
    updatedAt: raw.updatedAt ?? new Date().toISOString(),
    entries: raw.entries ?? {},
  };
}

/**
 * Ghi file triage-store.json theo cơ chế atomic (ghi file tạm rồi rename) để tránh hỏng dữ liệu
 * khi GitLab Runner và web UI cùng truy cập trên Mac Mini.
 */
export function saveTriageStoreAtomically(storePath: string, store: TriageStore): void {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
  fs.renameSync(tmpPath, storePath);
}

const RETENTION_THRESHOLD = 500;
const RETENTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function pruneStaleResolvedEntries(store: TriageStore, nowMs: number): void {
  const entries = Object.values(store.entries);
  if (entries.length <= RETENTION_THRESHOLD) return;
  for (const entry of entries) {
    if (entry.status !== 'resolved' && entry.status !== 'ignored') continue;
    const lastSeenMs = Date.parse(entry.lastSeenAt);
    if (Number.isFinite(lastSeenMs) && nowMs - lastSeenMs > RETENTION_MAX_AGE_MS) {
      delete store.entries[entry.fingerprint];
    }
  }
}

function mergeWorkItemIds(
  existing: readonly string[] | undefined,
  fromFailure: readonly string[] | undefined,
  fromMeta: string | undefined,
): string[] | undefined {
  const merged = new Set<string>(existing ?? []);
  for (const id of fromFailure ?? []) {
    if (id.trim()) merged.add(id.trim().toUpperCase());
  }
  if (fromMeta?.trim()) {
    merged.add(fromMeta.trim().toUpperCase());
  }
  return merged.size > 0 ? Array.from(merged) : undefined;
}

/**
 * Nhập kết quả chạy test mới vào Bug Triage Store:
 * - Tự động đối chiếu fingerprint: lỗi đã được QC đánh dấu [x] logged hoặc ignored sẽ KHÔNG báo là lỗi mới.
 * - Nếu một surface chạy pass và không còn lỗi từng được log -> gắn cờ fixedCandidate=true để nhắc QC đóng bug.
 */
export function ingestRunsIntoTriage(
  storePath: string,
  htmlOutputPath: string,
  runs: readonly CanonicalTestRun[],
  meta: TriageRunMeta = {},
): TriageIngestSummary {
  return withFileLockSync(storePath, () => {
    const now = new Date().toISOString();
    const store = loadTriageStore(storePath);

    const newFailures: TriageEntry[] = [];
    const alreadyLoggedFailures: TriageEntry[] = [];
    const ignoredFailures: TriageEntry[] = [];
    const fixedCandidates: TriageEntry[] = [];

    for (const run of runs) {
      const currentFingerprints = new Set(run.failures.map((f) => f.fingerprint));

      for (const failure of run.failures) {
        const mergedIds = mergeWorkItemIds(
          store.entries[failure.fingerprint]?.workItemIds,
          failure.workItemIds,
          meta.workItemId,
        );
        const primaryWorkItemId = failure.workItemIds?.[0] ?? meta.workItemId;
        const existing = store.entries[failure.fingerprint];
        if (existing) {
          existing.seenCount += 1;
          existing.lastSeenAt = now;
          existing.message = failure.message;
          existing.details = failure.details;
          existing.clusterKey = failure.clusterKey ?? existing.clusterKey;
          existing.workItemIds = mergedIds;
          existing.lastBranch = meta.branch ?? existing.lastBranch;
          existing.lastCommitSha = meta.commitSha ?? existing.lastCommitSha;
          existing.lastPipelineUrl = meta.pipelineUrl ?? existing.lastPipelineUrl;
          existing.lastWorkItemId = primaryWorkItemId ?? existing.lastWorkItemId;
          existing.fixedCandidate = false;
          if (existing.status === 'resolved') {
            existing.status = 'new';
          }
          if (existing.status === 'logged') {
            alreadyLoggedFailures.push(existing);
          } else if (existing.status === 'ignored') {
            ignoredFailures.push(existing);
          } else {
            newFailures.push(existing);
          }
        } else {
          const created: TriageEntry = {
            fingerprint: failure.fingerprint,
            surfaceKey: run.surfaceKey,
            surfaceType: run.surfaceType,
            framework: run.framework,
            testId: failure.testId,
            title: failure.title,
            message: failure.message,
            details: failure.details,
            clusterKey: failure.clusterKey,
            workItemIds: mergedIds,
            status: 'new',
            seenCount: 1,
            firstSeenAt: now,
            lastSeenAt: now,
            lastBranch: meta.branch,
            lastCommitSha: meta.commitSha,
            lastPipelineUrl: meta.pipelineUrl,
            lastWorkItemId: primaryWorkItemId,
            fixedCandidate: false,
          };
          store.entries[failure.fingerprint] = created;
          newFailures.push(created);
        }
      }

      if (run.total > 0) {
        for (const entry of Object.values(store.entries)) {
          if (
            entry.surfaceKey === run.surfaceKey &&
            entry.status === 'logged' &&
            !currentFingerprints.has(entry.fingerprint)
          ) {
            entry.fixedCandidate = true;
            fixedCandidates.push(entry);
          }
        }
      }
    }

    pruneStaleResolvedEntries(store, Date.now());
    store.updatedAt = now;
    saveTriageStoreAtomically(storePath, store);

    fs.mkdirSync(path.dirname(htmlOutputPath), { recursive: true });
    fs.writeFileSync(htmlOutputPath, renderTriageHtml(store, false, false, loadSiblingGaps(storePath)), 'utf-8');

    return {
      newFailures,
      alreadyLoggedFailures,
      ignoredFailures,
      fixedCandidates,
      storePath,
      htmlPath: htmlOutputPath,
    };
  });
}

/**
 * Cập nhật trạng thái duyệt của một lỗi trong triage-store.json (ví dụ đánh dấu [x] logged kèm mã Bug Plane).
 */
export function updateTriageEntryStatus(
  storePath: string,
  fingerprint: string,
  status: TriageStatus,
  planeBugId?: string,
  note?: string,
  htmlOutputPath?: string,
): TriageEntry {
  return withFileLockSync(storePath, () => {
    const store = loadTriageStore(storePath);
    const entry = store.entries[fingerprint];
    if (!entry) {
      throw new Error(`Triage entry with fingerprint "${fingerprint}" not found.`);
    }
    entry.status = status;
    if (planeBugId !== undefined) {
      entry.planeBugId = planeBugId.trim() || undefined;
    }
    if (note !== undefined) {
      entry.note = note.trim() || undefined;
    }
    if (status === 'resolved') {
      entry.fixedCandidate = false;
    }
    store.updatedAt = new Date().toISOString();
    saveTriageStoreAtomically(storePath, store);
    if (htmlOutputPath) {
      fs.mkdirSync(path.dirname(htmlOutputPath), { recursive: true });
      fs.writeFileSync(htmlOutputPath, renderTriageHtml(store, false), 'utf-8');
    }
    return entry;
  });
}

function updateSiblingGapStatus(
  storePath: string,
  gapId: string,
  status: GapStatus,
): AutomationGapEntry {
  const gapStorePath = path.join(path.dirname(storePath), 'automation-gaps.json');
  const gapMdPath = path.join(path.dirname(storePath), 'automation-gaps.md');
  return withFileLockSync(gapStorePath, () => {
    const store = loadGapStore(gapStorePath);
    const entry = store.gaps[gapId];
    if (!entry) {
      throw new Error(`Automation gap "${gapId}" not found.`);
    }
    entry.status = status;
    entry.updatedAt = new Date().toISOString();
    store.updatedAt = entry.updatedAt;
    const tmpPath = `${gapStorePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf-8');
    fs.renameSync(tmpPath, gapStorePath);
    fs.writeFileSync(gapMdPath, renderGapsMarkdown(store), 'utf-8');
    return entry;
  });
}

function loadSiblingGaps(storePath: string): AutomationGapEntry[] {
  const gapPath = path.join(path.dirname(storePath), 'automation-gaps.json');
  if (!fs.existsSync(gapPath)) return [];
  return Object.values(loadGapStore(gapPath).gaps);
}

/**
 * Sinh giao diện Web Bug Triage tập trung (HTML tự chứa theo chuẩn ui_ux_pro_max):
 * - Thiết kế tối giản kiểu công cụ kỹ thuật (Linear/GitHub style), dùng SVG icon thay cho emoji
 * - Có ô tìm kiếm nhanh (phím tắt `/`), lọc theo trạng thái và lọc theo surface
 * - Hỗ trợ toast thông báo mượt thay cho alert(), tách rõ lỗi NEW khỏi lỗi ĐÃ LOG [x] và Manual/Gaps
 */
export function renderTriageHtml(
  store: TriageStore,
  interactive: boolean,
  secretRequired = false,
  gaps: readonly AutomationGapEntry[] = [],
): string {
  const entries = Object.values(store.entries).sort((a, b) => {
    const rank: Record<TriageStatus, number> = { new: 0, logged: 1, ignored: 2, resolved: 3 };
    if (rank[a.status] !== rank[b.status]) return rank[a.status] - rank[b.status];
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });

  const newCount = entries.filter((e) => e.status === 'new').length;
  const loggedCount = entries.filter((e) => e.status === 'logged').length;
  const fixedCount = entries.filter((e) => e.fixedCandidate).length;
  const openGaps = gaps.filter((g) => g.status === 'open');
  const clusterCounts = new Map<string, number>();
  for (const e of entries) {
    if ((e.status === 'new' || e.status === 'logged') && e.clusterKey) {
      clusterCounts.set(e.clusterKey, (clusterCounts.get(e.clusterKey) ?? 0) + 1);
    }
  }
  const surfaceKeys = Array.from(
    new Set([...entries.map((e) => e.surfaceKey), ...openGaps.map((g) => g.surfaceKey)]),
  ).sort();

  const iconCopy =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const iconCheck =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
  const iconSearch =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';
  const iconLock =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>';

  const cards = entries
    .map((e) => {
      const bugTemplate = [
        `[${e.surfaceType.toUpperCase()}][${e.surfaceKey}] ${e.title}`,
        '',
        `- Surface: ${e.surfaceKey} (${e.framework})`,
        `- Test ID: ${e.testId}`,
        `- Branch/Commit: ${e.lastBranch ?? 'n/a'} (${(e.lastCommitSha ?? 'n/a').slice(0, 7)})`,
        e.lastPipelineUrl ? `- Pipeline: ${e.lastPipelineUrl}` : '',
        `- Fingerprint: ${e.fingerprint}`,
        '',
        '### Failure Details (Redacted)',
        '```',
        e.details,
        '```',
      ]
        .filter((line) => line !== undefined)
        .join('\n');

      const badge =
        e.status === 'new'
          ? '<span class="badge new">New</span>'
          : e.status === 'logged'
            ? `<span class="badge logged">Logged${e.planeBugId ? ` · ${escapeHtml(e.planeBugId)}` : ''}</span>`
            : e.status === 'ignored'
              ? '<span class="badge ignored">Ignored</span>'
              : '<span class="badge resolved">Resolved</span>';

      const fixedTag = e.fixedCandidate
        ? '<span class="badge fixed">Passed recently</span>'
        : '';
      const clusterSize = e.clusterKey ? (clusterCounts.get(e.clusterKey) ?? 1) : 1;
      const clusterTag =
        clusterSize > 1
          ? `<span class="badge resolved" title="Same root-cause error across ${clusterSize} tests">Cluster · ${clusterSize}x</span>`
          : '';
      const workItemTags = (e.workItemIds ?? (e.lastWorkItemId ? [e.lastWorkItemId] : []))
        .slice(0, 3)
        .map((id) => `<span class="chip">${escapeHtml(id)}</span>`)
        .join('');

      const interactiveControls = interactive
        ? `<div class="actions">
            <input type="text" id="bug-${escapeHtml(e.fingerprint)}" value="${escapeHtml(e.planeBugId ?? '')}" placeholder="Plane Bug ID (e.g. DAAG-1600)" />
            <button class="btn-primary" onclick="markEntry('${escapeHtml(e.fingerprint)}','logged')">${iconCheck} Mark Logged</button>
            <button class="btn-ghost" onclick="markEntry('${escapeHtml(e.fingerprint)}','ignored')">Ignore</button>
            <button class="btn-ghost" onclick="markEntry('${escapeHtml(e.fingerprint)}','resolved')">Resolve</button>
            <button class="btn-ghost" onclick="markEntry('${escapeHtml(e.fingerprint)}','new')">Reopen</button>
          </div>`
        : '';

      return `<article class="row-card status-${e.status}" data-status="${e.status}" data-surface="${escapeHtml(e.surfaceKey)}" data-fixed="${e.fixedCandidate ? '1' : '0'}" data-search="${escapeHtml(`${e.title} ${e.testId} ${e.message} ${e.surfaceKey} ${e.planeBugId ?? ''} ${e.fingerprint} ${(e.workItemIds ?? []).join(' ')} ${e.clusterKey ?? ''}`.toLowerCase())}">
        <div class="row-top">
          <div class="row-tags">${badge}${fixedTag}${clusterTag}${workItemTags}<span class="chip">${escapeHtml(e.surfaceKey)}</span><span class="chip">${e.seenCount}x</span></div>
          <button class="btn-ghost" data-template="${escapeHtml(bugTemplate)}" onclick="copyTemplate(this)">${iconCopy} Copy for Plane</button>
        </div>
        <h3>${escapeHtml(e.title)}</h3>
        <div class="meta">
          <code>${escapeHtml(e.testId)}</code>
          <span>·</span>
          <span>fp <code>${escapeHtml(e.fingerprint)}</code></span>
          <span>·</span>
          <span>${escapeHtml(e.lastSeenAt.replace('T', ' ').slice(0, 19))}Z</span>
          ${e.lastPipelineUrl ? `<span>·</span><a href="${escapeHtml(e.lastPipelineUrl)}" target="_blank" rel="noreferrer">Pipeline</a>` : ''}
        </div>
        <p class="msg">${escapeHtml(e.message)}</p>
        <details class="trace-box"><summary>View redacted trace</summary><pre>${escapeHtml(e.details)}</pre></details>
        ${interactiveControls}
      </article>`;
    })
    .join('\n');

  const gapsHtml = openGaps
    .map((g) => {
      const sev = (g.severity ?? 'non_critical') === 'critical' ? 'CRITICAL' : 'NON-CRITICAL';
      const sevBadgeClass = sev === 'CRITICAL' ? 'new' : 'ignored';
      return `<article class="row-card status-gap" data-status="gap" data-surface="${escapeHtml(g.surfaceKey)}" data-fixed="0" data-search="${escapeHtml(`${g.workItemId} ${g.acId} ${g.summary} ${g.reason} ${g.surfaceKey} ${g.category} ${sev}`.toLowerCase())}">
        <div class="row-top">
          <div class="row-tags"><span class="badge ${sevBadgeClass}">${sev}</span><span class="badge fixed">${escapeHtml(g.category)}</span><span class="chip">${escapeHtml(g.workItemId)} · ${escapeHtml(g.acId)}</span><span class="chip">${escapeHtml(g.surfaceKey)}</span></div>
          ${interactive ? `<button class="btn-primary" onclick="markGap('${escapeHtml(g.id)}','resolved')">${iconCheck} Mark Manual Done</button>` : ''}
        </div>
        <h3>${escapeHtml(g.summary)}</h3>
        <p class="msg warn">${escapeHtml(g.reason)}</p>
        ${g.unblockRequest ? `<p class="meta"><strong>Unblock request:</strong> ${escapeHtml(g.unblockRequest)}</p>` : ''}
        ${g.manualSteps ? `<p class="meta"><strong>Manual steps:</strong> ${escapeHtml(g.manualSteps)}</p>` : ''}
      </article>`;
    })
    .join('\n');

  const surfaceOptions = surfaceKeys
    .map((key) => `<option value="${escapeHtml(key)}">${escapeHtml(key)}</option>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>QA Bug Triage Hub</title>
  <style>
    :root {
      --bg: #0b0f17;
      --surface: #111827;
      --surface-2: #161f30;
      --border: #1f2937;
      --border-strong: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #22c55e;
      --danger: #ef4444;
      --warn: #f59e0b;
      --info: #38bdf8;
    }
    * { box-sizing: border-box; }
    body { font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); margin: 0; padding: 28px 20px 56px; line-height: 1.5; }
    .wrap { max-width: 1120px; margin: 0 auto; }
    .topbar { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; padding-bottom: 18px; border-bottom: 1px solid var(--border); margin-bottom: 20px; }
    .topbar h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -0.01em; }
    .sub { color: var(--muted); margin: 4px 0 0; font-size: 13px; }
    .secret-box { display: inline-flex; align-items: center; gap: 8px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; padding: 6px 10px; font-size: 12px; color: var(--muted); }
    .secret-box input { background: transparent; border: 0; color: var(--text); outline: none; font-size: 12px; width: 170px; }
    .summary-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; margin-bottom: 16px; }
    .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
    .kpi span { display: block; font-size: 12px; color: var(--muted); }
    .kpi strong { display: block; font-size: 22px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
    .kpi.kpi-new strong { color: #f87171; }
    .kpi.kpi-logged strong { color: #4ade80; }
    .kpi.kpi-gap strong { color: #fbbf24; }
    .toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
    .tabs { display: flex; gap: 6px; flex-wrap: wrap; }
    .tab-btn { background: var(--surface); color: var(--muted); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 500; cursor: pointer; transition: all 150ms ease; }
    .tab-btn:hover { color: var(--text); border-color: var(--border-strong); }
    .tab-btn.active { background: var(--surface-2); color: var(--text); border-color: var(--border-strong); }
    .search-group { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .search-input { display: inline-flex; align-items: center; gap: 8px; background: var(--surface); border: 1px solid var(--border-strong); border-radius: 8px; padding: 6px 10px; color: var(--muted); }
    .search-input input { background: transparent; border: 0; color: var(--text); outline: none; font-size: 13px; width: 210px; }
    select { background: var(--surface); color: var(--text); border: 1px solid var(--border-strong); border-radius: 8px; padding: 7px 10px; font-size: 13px; cursor: pointer; }
    .row-card { background: var(--surface); border: 1px solid var(--border); border-left: 3px solid var(--danger); border-radius: 10px; padding: 14px 16px; margin-bottom: 10px; transition: border-color 150ms ease; }
    .row-card:hover { border-color: var(--border-strong); }
    .row-card.status-logged { border-left-color: var(--accent); opacity: 0.88; }
    .row-card.status-ignored { border-left-color: #64748b; opacity: 0.72; }
    .row-card.status-resolved { border-left-color: var(--info); opacity: 0.72; }
    .row-card.status-gap { border-left-color: var(--warn); }
    .row-top { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
    .row-tags { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .row-card h3 { margin: 8px 0 4px; font-size: 15px; font-weight: 600; color: var(--text); }
    .meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--muted); font-size: 12px; margin: 0 0 8px; }
    .meta a { color: var(--info); text-decoration: none; }
    .meta a:hover { text-decoration: underline; }
    .msg { color: #fca5a5; font-size: 13px; margin: 0 0 8px; }
    .msg.warn { color: #fde68a; }
    .trace-box summary { color: var(--muted); font-size: 12px; cursor: pointer; user-select: none; }
    pre { background: #06090f; border: 1px solid var(--border); padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; color: #cbd5e1; margin: 8px 0 0; }
    .badge { display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .badge.new { background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); }
    .badge.logged { background: rgba(34,197,94,0.15); color: #86efac; border: 1px solid rgba(34,197,94,0.35); }
    .badge.ignored { background: rgba(148,163,184,0.14); color: #cbd5e1; border: 1px solid rgba(148,163,184,0.28); }
    .badge.resolved { background: rgba(56,189,248,0.15); color: #7dd3fc; border: 1px solid rgba(56,189,248,0.35); }
    .badge.fixed { background: rgba(245,158,11,0.16); color: #fcd34d; border: 1px solid rgba(245,158,11,0.35); }
    .chip { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 2px 7px; font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .actions { display: flex; gap: 8px; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border); flex-wrap: wrap; align-items: center; }
    .actions input { background: var(--bg); color: var(--text); border: 1px solid var(--border-strong); border-radius: 6px; padding: 6px 10px; font-size: 12px; min-width: 210px; }
    button { display: inline-flex; align-items: center; gap: 6px; border-radius: 7px; padding: 6px 11px; font-size: 12px; font-weight: 500; cursor: pointer; transition: all 150ms ease; }
    .btn-primary { background: #16a34a; color: #fff; border: 1px solid #22c55e; }
    .btn-primary:hover { background: #15803d; }
    .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border-strong); }
    .btn-ghost:hover { background: #1f2937; }
    .empty { background: var(--surface); border: 1px dashed var(--border-strong); border-radius: 10px; padding: 28px; text-align: center; color: var(--muted); font-size: 13px; }
    .toast { position: fixed; right: 20px; bottom: 20px; background: #1e293b; color: #f8fafc; border: 1px solid var(--border-strong); border-radius: 8px; padding: 10px 14px; font-size: 13px; box-shadow: 0 10px 25px rgba(0,0,0,0.45); opacity: 0; pointer-events: none; transition: opacity 160ms ease; }
    .toast.show { opacity: 1; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="topbar">
      <div>
        <h1>QA Bug Triage Hub</h1>
        <p class="sub">Updated ${escapeHtml(store.updatedAt.replace('T', ' ').slice(0, 19))}Z · ${interactive ? 'Mac Mini Live Workspace' : 'Static CI Snapshot'}</p>
      </div>
      ${interactive && secretRequired ? `<label class="secret-box">${iconLock}<span>Secret</span><input type="password" id="triage-secret" placeholder="Enter QA_TRIAGE_SECRET" oninput="sessionStorage.setItem('qa_triage_secret', this.value)" /></label>` : ''}
    </header>

    <section class="summary-strip" aria-label="Summary">
      <div class="kpi kpi-new"><span>New failures to review</span><strong>${newCount}</strong></div>
      <div class="kpi kpi-logged"><span>Already logged [x]</span><strong>${loggedCount}</strong></div>
      <div class="kpi kpi-gap"><span>Manual / Gaps open</span><strong>${openGaps.length}</strong></div>
      <div class="kpi"><span>Fixed candidates</span><strong>${fixedCount}</strong></div>
    </section>

    <div class="toolbar">
      <div class="tabs" role="tablist">
        <button class="tab-btn active" data-tab="all" onclick="setTab('all', this)">All (${entries.length + openGaps.length})</button>
        <button class="tab-btn" data-tab="new" onclick="setTab('new', this)">New (${newCount})</button>
        <button class="tab-btn" data-tab="logged" onclick="setTab('logged', this)">Logged (${loggedCount})</button>
        <button class="tab-btn" data-tab="gap" onclick="setTab('gap', this)">Manual / Gaps (${openGaps.length})</button>
        <button class="tab-btn" data-tab="fixed" onclick="setTab('fixed', this)">Fixed (${fixedCount})</button>
      </div>
      <div class="search-group">
        <label class="search-input">${iconSearch}<input id="search-box" type="search" placeholder="Filter by test, ID, fp (press /)" oninput="applyFilters()" /></label>
        <select id="surface-select" onchange="applyFilters()">
          <option value="all">All surfaces</option>
          ${surfaceOptions}
        </select>
      </div>
    </div>

    <div id="list">${cards}${gapsHtml}</div>
    <div id="empty-state" class="empty" ${cards || gapsHtml ? 'hidden' : ''}>No matching failures or manual gaps.</div>
    <div style="display:flex;justify-content:center;margin-top:14px;">
      <button id="load-more-btn" class="btn-ghost" hidden onclick="loadMoreRows()">Show more</button>
    </div>
  </div>
  <div id="toast" class="toast" role="status" aria-live="polite"></div>

  <script>
    let activeTab = 'all';
    let pageLimit = 50;
    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      setTimeout(() => el.classList.remove('show'), 2000);
    }
    function setTab(mode, btn) {
      activeTab = mode;
      pageLimit = 50;
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      if (btn) btn.classList.add('active');
      applyFilters();
    }
    function loadMoreRows() {
      pageLimit += 50;
      applyFilters();
    }
    function applyFilters() {
      const q = (document.getElementById('search-box')?.value || '').trim().toLowerCase();
      const surf = document.getElementById('surface-select')?.value || 'all';
      let matched = 0;
      let shown = 0;
      document.querySelectorAll('.row-card').forEach(el => {
        const st = el.getAttribute('data-status');
        const fx = el.getAttribute('data-fixed') === '1';
        const rowSurf = el.getAttribute('data-surface') || '';
        const hay = el.getAttribute('data-search') || '';
        const tabOk = activeTab === 'all' || (activeTab === 'fixed' ? fx : st === activeTab);
        const surfOk = surf === 'all' || rowSurf === surf;
        const queryOk = !q || hay.includes(q);
        const ok = tabOk && surfOk && queryOk;
        if (ok) matched += 1;
        const show = ok && (q ? true : shown < pageLimit);
        el.style.display = show ? '' : 'none';
        if (show) shown += 1;
      });
      const empty = document.getElementById('empty-state');
      if (empty) empty.hidden = matched > 0;
      const moreBtn = document.getElementById('load-more-btn');
      if (moreBtn) {
        const remaining = matched - shown;
        moreBtn.hidden = remaining <= 0;
        if (remaining > 0) moreBtn.textContent = 'Show more (' + remaining + ' remaining)';
      }
    }
    applyFilters();
    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        document.getElementById('search-box')?.focus();
      }
    });
    async function copyTemplate(btn) {
      const text = btn.getAttribute('data-template');
      await navigator.clipboard.writeText(text);
      showToast('Copied bug template for Plane');
    }
    (function restoreSecret() {
      const el = document.getElementById('triage-secret');
      if (el) el.value = sessionStorage.getItem('qa_triage_secret') || '';
    })();
    function getAuthHeaders() {
      const secretEl = document.getElementById('triage-secret');
      const secret = secretEl ? secretEl.value : (sessionStorage.getItem('qa_triage_secret') || '');
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers['X-Triage-Secret'] = secret;
      return headers;
    }
    async function markEntry(fp, status) {
      const input = document.getElementById('bug-' + fp);
      const planeBugId = input ? input.value : '';
      const res = await fetch('/api/triage/' + encodeURIComponent(fp), {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ status, planeBugId })
      });
      if (res.ok) location.reload();
      else if (res.status === 401) showToast('Unauthorized: enter valid QA_TRIAGE_SECRET');
      else showToast('Failed to update bug status');
    }
    async function markGap(gapId, status) {
      const res = await fetch('/api/gaps/' + encodeURIComponent(gapId), {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({ status })
      });
      if (res.ok) location.reload();
      else if (res.status === 401) showToast('Unauthorized: enter valid QA_TRIAGE_SECRET');
      else showToast('Failed to update gap status');
    }
  </script>
</body>
</html>`;
}

function verifySecret(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf-8');
  const b = Buffer.from(provided, 'utf-8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Khởi chạy web server nội bộ cực nhẹ trên Mac Mini để QC xem Bug Triage Hub,
 * đánh dấu [x] đã log kèm mã Bug Plane và lưu thẳng xuống triage-store.json.
 * Nếu cung cấp `secret` (từ QA_TRIAGE_SECRET), mọi thao tác ghi POST bắt buộc gửi header X-Triage-Secret.
 */
const STATIC_REPORT_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function tryServeStaticReport(
  urlPath: string,
  reportsRoot: string,
  res: http.ServerResponse,
): boolean {
  if (!urlPath.startsWith('/reports/')) return false;

  const rawSubPath = decodeURIComponent(urlPath.slice('/reports/'.length));
  const resolvedRoot = path.resolve(reportsRoot);
  const candidate = path.resolve(resolvedRoot, rawSubPath);
  if (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    res.statusCode = 403;
    res.end('Forbidden');
    return true;
  }

  let filePath = candidate;
  if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
    if (!urlPath.endsWith('/')) {
      res.statusCode = 302;
      res.setHeader('Location', `${urlPath}/`);
      res.end();
      return true;
    }
    filePath = path.join(filePath, 'index.html');
  }

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', STATIC_REPORT_MIME[ext] ?? 'application/octet-stream');
  res.end(fs.readFileSync(filePath));
  return true;
}

export function startTriageServer(
  storePath: string,
  port = 8090,
  host = '0.0.0.0',
  secret?: string,
): Promise<{ server: http.Server; url: string }> {
  const trimmedSecret = secret?.trim() || undefined;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      const method = req.method ?? 'GET';

      if (method === 'GET' && urlPath === '/') {
        const store = loadTriageStore(storePath);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(renderTriageHtml(store, true, Boolean(trimmedSecret), loadSiblingGaps(storePath)));
        return;
      }

      if (method === 'GET' && urlPath === '/api/triage') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(loadTriageStore(storePath)));
        return;
      }

      const match = /^\/api\/triage\/([a-f0-9]+)$/i.exec(urlPath);
      if (method === 'POST' && match) {
        if (trimmedSecret) {
          const headerVal = req.headers['x-triage-secret'];
          const provided = Array.isArray(headerVal) ? (headerVal[0] ?? '') : (headerVal ?? '');
          if (!verifySecret(trimmedSecret, provided)) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Invalid or missing X-Triage-Secret header' }));
            return;
          }
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
              status: TriageStatus;
              planeBugId?: string;
              note?: string;
            };
            const updated = updateTriageEntryStatus(
              storePath,
              match[1]!,
              body.status,
              body.planeBugId,
              body.note,
            );
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(updated));
          } catch (error) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
        });
        return;
      }

      const gapMatch = /^\/api\/gaps\/(.+)$/.exec(urlPath);
      if (method === 'POST' && gapMatch) {
        if (trimmedSecret) {
          const headerVal = req.headers['x-triage-secret'];
          const provided = Array.isArray(headerVal) ? (headerVal[0] ?? '') : (headerVal ?? '');
          if (!verifySecret(trimmedSecret, provided)) {
            res.statusCode = 401;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Invalid or missing X-Triage-Secret header' }));
            return;
          }
        }
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {
              status: GapStatus;
            };
            const gapId = decodeURIComponent(gapMatch[1]!);
            const updated = updateSiblingGapStatus(storePath, gapId, body.status);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(updated));
          } catch (error) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          }
        });
        return;
      }

      const reportsRoot =
        process.env.QA_TRIAGE_REPORTS_DIR?.trim() || path.join(path.dirname(storePath), 'reports');
      if (method === 'GET' && tryServeStaticReport(urlPath, reportsRoot, res)) {
        return;
      }

      res.statusCode = 404;
      res.end('Not found');
    });

    server.listen(port, host, () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolve({ server, url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${boundPort}` });
    });
  });
}
