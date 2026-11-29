import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
  const now = new Date().toISOString();
  const store = loadTriageStore(storePath);

  const newFailures: TriageEntry[] = [];
  const alreadyLoggedFailures: TriageEntry[] = [];
  const ignoredFailures: TriageEntry[] = [];
  const fixedCandidates: TriageEntry[] = [];

  for (const run of runs) {
    const currentFingerprints = new Set(run.failures.map((f) => f.fingerprint));

    for (const failure of run.failures) {
      const existing = store.entries[failure.fingerprint];
      if (existing) {
        existing.seenCount += 1;
        existing.lastSeenAt = now;
        existing.message = failure.message;
        existing.details = failure.details;
        existing.lastBranch = meta.branch ?? existing.lastBranch;
        existing.lastCommitSha = meta.commitSha ?? existing.lastCommitSha;
        existing.lastPipelineUrl = meta.pipelineUrl ?? existing.lastPipelineUrl;
        existing.lastWorkItemId = meta.workItemId ?? existing.lastWorkItemId;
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
          status: 'new',
          seenCount: 1,
          firstSeenAt: now,
          lastSeenAt: now,
          lastBranch: meta.branch,
          lastCommitSha: meta.commitSha,
          lastPipelineUrl: meta.pipelineUrl,
          lastWorkItemId: meta.workItemId,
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
}

function updateSiblingGapStatus(
  storePath: string,
  gapId: string,
  status: GapStatus,
): AutomationGapEntry {
  const gapStorePath = path.join(path.dirname(storePath), 'automation-gaps.json');
  const gapMdPath = path.join(path.dirname(storePath), 'automation-gaps.md');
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
}

function loadSiblingGaps(storePath: string): AutomationGapEntry[] {
  const gapPath = path.join(path.dirname(storePath), 'automation-gaps.json');
  if (!fs.existsSync(gapPath)) return [];
  return Object.values(loadGapStore(gapPath).gaps);
}

/**
 * Sinh giao diện Web Bug Triage tập trung (HTML tự chứa, không cần build frontend):
 * - Tách riêng lỗi MỚI (cần QC duyệt) khỏi lỗi ĐÃ LOG [x] (không tốn công rà lại)
 * - Hiển thị luôn mục Automation Gaps & Manual Checklist trên cùng 1 trang
 * - Nút 1-click Copy Bug Template để paste nhanh lên Plane
 * - Khi chạy trên Mac Mini local server, hỗ trợ tick [x] lưu mã Bug Plane (bảo vệ bằng QA_TRIAGE_SECRET nếu có)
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
  const gapsHtml = openGaps
    .map(
      (g) => `<article class="card status-ignored" data-status="gap" data-fixed="0">
        <header>
          <div><span class="badge fixed">${escapeHtml(g.category)}</span> <span class="chip">${escapeHtml(g.workItemId)} · ${escapeHtml(g.acId)}</span> <span class="chip">${escapeHtml(g.surfaceKey)}</span></div>
          ${interactive ? `<button onclick="markGap('${escapeHtml(g.id)}','resolved')">✓ Mark [x] Manual Done</button>` : ''}
        </header>
        <h3>${escapeHtml(g.summary)}</h3>
        <p class="msg">${escapeHtml(g.reason)}</p>
        ${g.unblockRequest ? `<p class="meta"><strong>Unblock request:</strong> ${escapeHtml(g.unblockRequest)}</p>` : ''}
        ${g.manualSteps ? `<p class="meta"><strong>Manual steps:</strong> ${escapeHtml(g.manualSteps)}</p>` : ''}
      </article>`,
    )
    .join('\n');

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
          ? '<span class="badge new">NEW · NEED REVIEW</span>'
          : e.status === 'logged'
            ? `<span class="badge logged">[x] LOGGED${e.planeBugId ? ` · ${escapeHtml(e.planeBugId)}` : ''}</span>`
            : e.status === 'ignored'
              ? '<span class="badge ignored">IGNORED</span>'
              : '<span class="badge resolved">RESOLVED</span>';

      const fixedTag = e.fixedCandidate
        ? '<span class="badge fixed">PASSED RECENTLY · READY TO CLOSE?</span>'
        : '';

      const interactiveControls = interactive
        ? `<div class="actions">
            <input type="text" id="bug-${escapeHtml(e.fingerprint)}" value="${escapeHtml(e.planeBugId ?? '')}" placeholder="Plane Bug ID (e.g. AUTO-205)" />
            <button onclick="markEntry('${escapeHtml(e.fingerprint)}','logged')">✓ Mark [x] Logged</button>
            <button class="secondary" onclick="markEntry('${escapeHtml(e.fingerprint)}','ignored')">Ignore</button>
            <button class="secondary" onclick="markEntry('${escapeHtml(e.fingerprint)}','resolved')">Resolve</button>
            <button class="secondary" onclick="markEntry('${escapeHtml(e.fingerprint)}','new')">Reopen</button>
          </div>`
        : '';

      return `<article class="card status-${e.status}" data-status="${e.status}" data-fixed="${e.fixedCandidate ? '1' : '0'}">
        <header>
          <div>${badge} ${fixedTag} <span class="chip">${escapeHtml(e.surfaceKey)}</span> <span class="chip">seen ${e.seenCount}x</span></div>
          <button class="copy-btn" data-template="${escapeHtml(bugTemplate)}" onclick="copyTemplate(this)">Copy Bug for Plane</button>
        </header>
        <h3>${escapeHtml(e.title)}</h3>
        <p class="meta"><code>${escapeHtml(e.testId)}</code> · fp: <code>${escapeHtml(e.fingerprint)}</code> · last: ${escapeHtml(e.lastSeenAt)}${e.lastPipelineUrl ? ` · <a href="${escapeHtml(e.lastPipelineUrl)}" target="_blank" rel="noreferrer">Pipeline</a>` : ''}</p>
        <p class="msg">${escapeHtml(e.message)}</p>
        <details><summary>Redacted trace</summary><pre>${escapeHtml(e.details)}</pre></details>
        ${interactiveControls}
      </article>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>QA Bug Triage Hub</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px; }
    .wrap { max-width: 1080px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 24px; }
    .sub { color: #94a3b8; margin: 0 0 20px; font-size: 14px; }
    .stats { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
    .stat { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 10px 16px; font-size: 14px; }
    .filters { display: flex; gap: 8px; margin-bottom: 18px; flex-wrap: wrap; }
    .filters button, button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 7px 12px; cursor: pointer; font-size: 13px; }
    button.secondary { background: #334155; }
    .card { background: #1e293b; border: 1px solid #334155; border-left: 4px solid #ef4444; border-radius: 10px; padding: 16px; margin-bottom: 14px; }
    .card.status-logged { border-left-color: #22c55e; opacity: 0.85; }
    .card.status-ignored { border-left-color: #64748b; opacity: 0.7; }
    .card.status-resolved { border-left-color: #38bdf8; opacity: 0.65; }
    .card header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
    .card h3 { margin: 10px 0 6px; font-size: 16px; }
    .meta { color: #94a3b8; font-size: 12px; margin: 0 0 8px; }
    .meta a { color: #60a5fa; }
    .msg { color: #fca5a5; font-size: 13px; margin: 0 0 8px; }
    pre { background: #020617; padding: 12px; border-radius: 8px; overflow-x: auto; font-size: 12px; color: #cbd5e1; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
    .badge.new { background: #dc2626; color: #fff; }
    .badge.logged { background: #15803d; color: #fff; }
    .badge.ignored { background: #475569; color: #fff; }
    .badge.resolved { background: #0369a1; color: #fff; }
    .badge.fixed { background: #ca8a04; color: #fff; margin-left: 4px; }
    .chip { background: #0f172a; border: 1px solid #334155; border-radius: 6px; padding: 2px 7px; font-size: 11px; color: #cbd5e1; }
    .actions { display: flex; gap: 8px; margin-top: 12px; flex-wrap: wrap; align-items: center; }
    .actions input { background: #0f172a; color: #fff; border: 1px solid #475569; border-radius: 6px; padding: 6px 10px; font-size: 13px; min-width: 210px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>QA Bug Triage Hub</h1>
    <p class="sub">Updated: ${escapeHtml(store.updatedAt)} · Mode: ${interactive ? 'Live Mac Mini Server (interactive [x] checkboxes enabled)' : 'Static Artifact Snapshot'}</p>
    ${interactive && secretRequired ? '<div class="stats"><label class="stat" style="display:flex;align-items:center;gap:8px;">🔐 Triage Secret: <input type="password" id="triage-secret" placeholder="Enter QA_TRIAGE_SECRET" oninput="sessionStorage.setItem(\'qa_triage_secret\', this.value)" style="background:#0f172a;color:#fff;border:1px solid #475569;border-radius:6px;padding:5px 9px;font-size:13px;" /></label></div>' : ''}
    <div class="stats">
      <div class="stat">🆕 New to review: <strong>${newCount}</strong></div>
      <div class="stat">☑️ Already logged [x]: <strong>${loggedCount}</strong></div>
      <div class="stat">✨ Fixed candidates: <strong>${fixedCount}</strong></div>
      <div class="stat">📋 Open manual/gaps: <strong>${openGaps.length}</strong></div>
      <div class="stat">Total tracked: <strong>${entries.length}</strong></div>
    </div>
    <div class="filters">
      <button onclick="filterCards('new')">New (${newCount})</button>
      <button class="secondary" onclick="filterCards('logged')">Logged [x] (${loggedCount})</button>
      <button class="secondary" onclick="filterCards('fixed')">Fixed Candidates (${fixedCount})</button>
      <button class="secondary" onclick="filterCards('gap')">Manual / Gaps (${openGaps.length})</button>
      <button class="secondary" onclick="filterCards('all')">All (${entries.length + openGaps.length})</button>
    </div>
    <div id="list">${cards}${gapsHtml}${!cards && !gapsHtml ? '<p>No failures or gaps tracked yet.</p>' : ''}</div>
  </div>
  <script>
    function filterCards(mode) {
      document.querySelectorAll('.card').forEach(el => {
        const st = el.getAttribute('data-status');
        const fx = el.getAttribute('data-fixed') === '1';
        el.style.display = (mode === 'all' || (mode === 'fixed' ? fx : st === mode)) ? '' : 'none';
      });
    }
    async function copyTemplate(btn) {
      const text = btn.getAttribute('data-template');
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = old; }, 1200);
    }
    (function restoreSecret() {
      const el = document.getElementById('triage-secret');
      if (el) el.value = sessionStorage.getItem('qa_triage_secret') || '';
    })();
    async function markEntry(fp, status) {
      const input = document.getElementById('bug-' + fp);
      const planeBugId = input ? input.value : '';
      const secretEl = document.getElementById('triage-secret');
      const secret = secretEl ? secretEl.value : (sessionStorage.getItem('qa_triage_secret') || '');
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers['X-Triage-Secret'] = secret;
      const res = await fetch('/api/triage/' + encodeURIComponent(fp), {
        method: 'POST',
        headers,
        body: JSON.stringify({ status, planeBugId })
      });
      if (res.ok) location.reload();
      else if (res.status === 401) alert('Unauthorized: please enter the valid Triage Secret.');
      else alert('Failed to update status');
    }
    async function markGap(gapId, status) {
      const secretEl = document.getElementById('triage-secret');
      const secret = secretEl ? secretEl.value : (sessionStorage.getItem('qa_triage_secret') || '');
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers['X-Triage-Secret'] = secret;
      const res = await fetch('/api/gaps/' + encodeURIComponent(gapId), {
        method: 'POST',
        headers,
        body: JSON.stringify({ status })
      });
      if (res.ok) location.reload();
      else if (res.status === 401) alert('Unauthorized: please enter the valid Triage Secret.');
      else alert('Failed to update gap status');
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
