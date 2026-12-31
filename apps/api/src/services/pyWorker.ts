import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type WorkerMode = 'ping' | 'parse-intake' | 'reconcile' | 'forensics' | 'verify-audit' | 'export-xlsx' | 'eval-rule' | 'export-pdf' | 'dsa_audit' | 'merkle_proof' | 'analytics_report';

export class WorkerBusyError extends Error {
  constructor() {
    super('worker_busy');
  }
}

export class WorkerExecutionError extends Error {
  readonly code: string;
  readonly detail: string;
  readonly isInputError: boolean;

  constructor(code: string, detail: string, isInputError: boolean) {
    super(code);
    this.code = code;
    this.detail = detail;
    this.isInputError = isInputError;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PY_WORKER_DIR = path.resolve(__dirname, '../../../../services/py-worker');
const MAX_CONCURRENT = 1;
const MAX_QUEUE = 4;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

let resolvedPythonBin: string | null = null;
let activeCount = 0;
const waitQueue: Array<() => void> = [];

function getCandidateBins(): string[] {
  if (resolvedPythonBin) return [resolvedPythonBin];
  if (process.env.PYTHON_BIN) return [process.env.PYTHON_BIN];
  return process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
}

function buildSanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYTHONPATH: [process.env.PYTHONPATH, PY_WORKER_DIR].filter(Boolean).join(path.delimiter),
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
  };
  for (const key of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'LANG', 'LC_ALL']) {
    const val = process.env[key];
    if (val) env[key] = val;
  }
  return env;
}

async function acquireSlot(): Promise<void> {
  if (activeCount < MAX_CONCURRENT) {
    activeCount += 1;
    return;
  }
  if (waitQueue.length >= MAX_QUEUE) {
    throw new WorkerBusyError();
  }
  await new Promise<void>((resolve) => {
    waitQueue.push(() => {
      activeCount += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeCount = Math.max(0, activeCount - 1);
  const next = waitQueue.shift();
  if (next) next();
}

function spawnOnce<T>(bin: string, mode: WorkerMode, inputJson: string | null, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];

    const child = spawn(bin, ['-m', 'ironledger_worker', '--mode', mode], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildSanitizedEnv(),
    });

    let killTimer: NodeJS.Timeout | null = null;
    const clearTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 2000);
      killTimer.unref();
      reject(new WorkerExecutionError('worker_timeout', 'Python worker timed out', false));
    }, timeoutMs);

    const finishError = (err: WorkerExecutionError) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(err);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > MAX_STDOUT_BYTES) {
        child.kill();
        finishError(new WorkerExecutionError('worker_output_too_large', 'Worker output exceeded limit', false));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      errBytes += chunk.length;
      if (errBytes <= MAX_STDERR_BYTES) errChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      const code = err.code === 'ENOENT' ? 'spawn_error_enoent' : 'spawn_error';
      finishError(new WorkerExecutionError(code, 'Failed to spawn Python worker', false));
    });

    child.on('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimers();

      const outText = Buffer.concat(outChunks).toString('utf8').trim();
      let parsed: unknown = null;
      if (outText) {
        try {
          parsed = JSON.parse(outText);
        } catch {
          reject(new WorkerExecutionError('bad_json', 'Worker emitted invalid JSON', false));
          return;
        }
      }

      if (exitCode === 0 && parsed && typeof parsed === 'object' && (parsed as { ok?: unknown }).ok === true) {
        resolvedPythonBin = bin;
        resolve(parsed as T);
        return;
      }

      if (exitCode === 1 && parsed && typeof parsed === 'object') {
        const errObj = parsed as { error?: unknown; detail?: unknown };
        const code = typeof errObj.error === 'string' ? errObj.error : 'worker_rejected';
        const detail = typeof errObj.detail === 'string' ? errObj.detail : code;
        reject(new WorkerExecutionError(code, detail, code !== 'worker_internal_error'));
        return;
      }

      reject(new WorkerExecutionError('bad_exit', `Worker exited with code ${exitCode ?? 'null'}`, false));
    });

    child.stdin.on('error', () => {
      // Child may exit before stdin finishes draining.
    });

    if (inputJson !== null) {
      child.stdin.end(inputJson, 'utf8');
    } else {
      child.stdin.end();
    }
  });
}

export async function runWorker<T>(mode: WorkerMode, payload?: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
  await acquireSlot();
  try {
    const inputJson = payload !== undefined ? JSON.stringify(payload) : null;
    const bins = getCandidateBins();
    let lastErr: WorkerExecutionError | null = null;
    for (const bin of bins) {
      try {
        return await spawnOnce<T>(bin, mode, inputJson, timeoutMs);
      } catch (err) {
        if (err instanceof WorkerExecutionError && err.code === 'spawn_error_enoent') {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw lastErr ?? new WorkerExecutionError('spawn_error', 'Python runtime not found', false);
  } finally {
    releaseSlot();
  }
}

export async function pingWorker(): Promise<{ ok: boolean; reason?: string }> {
  try {
    const res = await runWorker<{ ok: boolean }>('ping', undefined, 15000);
    return res.ok === true ? { ok: true } : { ok: false, reason: 'invalid_payload' };
  } catch (err) {
    if (err instanceof WorkerBusyError) return { ok: false, reason: 'worker_busy' };
    if (err instanceof WorkerExecutionError) return { ok: false, reason: err.code };
    return { ok: false, reason: 'spawn_error' };
  }
}