import fs from 'node:fs';
import path from 'node:path';

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/**
 * Khóa đồng bộ liên tiến trình dựa trên advisory lockfile (`O_EXCL` / `'wx'`)
 * để đảm bảo nhiều GitLab Runner và Web UI không ghi đè lẫn nhau khi cập nhật JSON store.
 */
export function withFileLockSync<T>(
  targetPath: string,
  fn: () => T,
  options: { timeoutMs?: number; staleMs?: number } = {},
): T {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const staleMs = options.staleMs ?? 15_000;
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  const deadline = Date.now() + timeoutMs;
  let fd: number | undefined;

  while (fd === undefined) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}:${Date.now()}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw error;
      }

      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lockfile vừa được tiến trình khác giải phóng; thử lại ngay.
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for file lock on ${targetPath}`);
      }
      sleepSync(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore unlink error
    }
  }
}
