import type { CanonicalTestRun, TriageIngestSummary } from './types.js';

export interface TelegramNotifyOptions {
  project: string;
  platform?: string;
  branch?: string;
  commitSha?: string;
  commitTitle?: string;
  author?: string;
  pipelineUrl?: string;
  triageUrl?: string;
  workItemId?: string;
  openManualGapsCount?: number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Định dạng thông báo Telegram theo chuẩn quốc tế đồng nhất với hệ thống CI/CD hiện tại,
 * tách rõ số lỗi MỚI cần QC rà so với số lỗi ĐÃ LOG [x] để tiết kiệm thời gian kiểm tra.
 */
export function buildTelegramMessageHtml(
  runs: readonly CanonicalTestRun[],
  triage: TriageIngestSummary | undefined,
  options: TelegramNotifyOptions,
): string {
  const totalFailed = runs.reduce((acc, r) => acc + r.failed, 0);
  const icon = totalFailed === 0 ? '✅' : '❌';
  const label = totalFailed === 0 ? 'QA PASSED' : 'QA FAILED';
  const platform = options.platform ?? 'Mac Mini Runner';

  const commitSha = (options.commitSha ?? 'unknown').slice(0, 7);
  const commitLine = options.commitTitle
    ? `<code>${escapeHtml(commitSha)}</code> — ${escapeHtml(options.commitTitle.slice(0, 72))}`
    : `<code>${escapeHtml(commitSha)}</code>`;

  const surfaceSummary = runs
    .map((r) => `${r.failed === 0 ? '✅' : '❌'} ${escapeHtml(r.surfaceKey)}: ${r.passed}/${r.total}`)
    .join(' · ');

  const links: string[] = [];
  if (options.pipelineUrl) {
    links.push(`<a href="${escapeHtml(options.pipelineUrl)}">View pipeline</a>`);
  }
  if (options.triageUrl) {
    links.push(`<a href="${escapeHtml(options.triageUrl)}">Bug Triage Hub</a>`);
  }

  const lines = [
    `${icon} <b>${label}</b> · <code>${escapeHtml(options.project)}</code> (${escapeHtml(platform)})`,
    options.workItemId ? `<b>Task:</b> <code>${escapeHtml(options.workItemId)}</code>` : '',
    `<b>Branch:</b> <code>${escapeHtml(options.branch ?? 'unknown')}</code>`,
    `<b>Commit:</b> ${commitLine}`,
    options.author ? `<b>Author:</b> <code>${escapeHtml(options.author)}</code>` : '',
    `<b>Results:</b> ${surfaceSummary}`,
    triage
      ? `<b>Triage:</b> 🆕 New: <b>${triage.newFailures.length}</b> · ☑️ Already logged [x]: <b>${triage.alreadyLoggedFailures.length}</b>${triage.fixedCandidates.length > 0 ? ` · ✨ Fixed: <b>${triage.fixedCandidates.length}</b>` : ''}`
      : '',
    options.openManualGapsCount && options.openManualGapsCount > 0
      ? `<b>Manual checklist:</b> 📋 <b>${options.openManualGapsCount}</b> open case(s) need manual check`
      : '',
    links.length > 0 ? `<b>Link:</b> ${links.join(' · ')}` : '',
  ].filter(Boolean);

  return lines.join('\n');
}

/**
 * Gửi thông báo Telegram sau khi chạy xong CI trên Mac Mini; tự bỏ qua an toàn nếu chưa cấu hình token.
 */
export async function sendTelegramNotification(
  runs: readonly CanonicalTestRun[],
  triage: TriageIngestSummary | undefined,
  options: TelegramNotifyOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ sent: boolean; message: string }> {
  const message = buildTelegramMessageHtml(runs, triage, options);
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  const chatId = env.TELEGRAM_CHAT_ID?.trim() ?? '';
  const threadId = env.TELEGRAM_THREAD_ID?.trim() ?? '';

  if (!token || !chatId) {
    return { sent: false, message };
  }

  const body: Record<string, unknown> = {
    chat_id: chatId,
    text: message,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (threadId) {
    body.message_thread_id = threadId;
  }

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`Telegram API returned HTTP ${response.status}`);
  }
  const json = (await response.json()) as { ok?: boolean };
  if (!json.ok) {
    throw new Error('Telegram API rejected the notification');
  }
  return { sent: true, message };
}
