import crypto from 'node:crypto';

/**
 * Các mẫu dữ liệu nhạy cảm bắt buộc phải che trước khi đẩy lên comment hoặc Bug trên Plane
 * nhằm tránh rò rỉ token, mật khẩu hoặc credential URI ra hệ thống quản lý task.
 */
const REDACTION_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1<redacted>',
  },
  {
    pattern: /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
    replacement: '$1<redacted>',
  },
  {
    pattern: /(\b(?:https?|wss?|mongodb(?:\+srv)?|postgres(?:ql)?|mysql):\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    replacement: '$1<redacted>:<redacted>@',
  },
  {
    pattern: /("(?:authorization|cookie|set-cookie|password|passwd|secret|token|access_token|refresh_token|api_?key|x-api-key)"\s*:\s*")[^"]*"/gi,
    replacement: '$1<redacted>"',
  },
  {
    pattern: /(\b(?:authorization|cookie|password|token|api_?key|secret)\s*[=:]\s*)(?!Bearer\b|Basic\b)[^\s,;'"}\]]+/gi,
    replacement: '$1<redacted>',
  },
];

/**
 * Che toàn bộ thông tin nhạy cảm khỏi log/trace trước khi xuất bản ra ngoài repo.
 */
export function redactSensitiveText(input: string, maxLength = 2500): string {
  if (!input) {
    return '';
  }
  let sanitized = input;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(pattern, replacement);
  }
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength)}\n... [truncated]`;
  }
  return sanitized;
}

/**
 * Tạo dấu vân tay SHA-256 ổn định cho một lỗi test để nhận diện bug trùng lặp giữa nhiều lần chạy CI.
 * Loại bỏ số ngẫu nhiên, UUID và timestamp trong thông điệp lỗi để tránh tạo ticket trùng chỉ vì dữ liệu động.
 */
export function computeFailureFingerprint(
  surfaceKey: string,
  testId: string,
  rawMessage: string,
): string {
  const normalizedMessage = rawMessage
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<timestamp>')
    .replace(/\b\d{6,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);

  return crypto
    .createHash('sha256')
    .update(`${surfaceKey}|${testId}|${normalizedMessage}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Chuẩn hóa thông điệp lỗi để gom cụm các failure có cùng nguyên nhân gốc
 * (ví dụ: nhiều test cùng fail vì HTTP 502 hoặc ECONNREFUSED khi môi trường staging lỗi).
 */
export function computeFailureClusterKey(rawMessage: string): string {
  const normalized = rawMessage
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<timestamp>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);

  return normalized || 'unknown-failure';
}

const WORK_ITEM_TAG_RE = /(?:^|[\s@[(/,;])([A-Z][A-Z0-9]{1,15}-\d{1,7})\b/g;

/**
 * Trích xuất danh sách mã Plane Work Item (ví dụ `@DAAG-1547` hoặc `DAAG-1547`) từ tên test hoặc tag
 * để truy vết chính xác từng failure khi chạy Nightly Regression hàng trăm test.
 */
export function extractWorkItemIds(...inputs: Array<string | undefined>): string[] {
  const found = new Set<string>();
  for (const input of inputs) {
    if (!input) continue;
    WORK_ITEM_TAG_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = WORK_ITEM_TAG_RE.exec(input)) !== null) {
      if (match[1]) {
        found.add(match[1].toUpperCase());
      }
    }
  }
  return Array.from(found);
}
