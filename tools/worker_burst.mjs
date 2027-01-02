import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { runWorker } from '../apps/api/dist/services/pyWorker.js';

const PORT = Number(process.env.BURST_PORT || 18080);

function probeHealthz() {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const req = http.get(
      { host: '127.0.0.1', port: PORT, path: '/healthz', agent: false, timeout: 3000 },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0, ms: performance.now() - t0 }));
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, ms: performance.now() - t0, error: 'timeout' });
    });
    req.on('error', (err) => resolve({ status: 0, ms: performance.now() - t0, error: err.code || err.message }));
  });
}

function countZombies() {
  let zombies = 0;
  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
      const closeIdx = stat.lastIndexOf(')');
      if (closeIdx !== -1 && stat.slice(closeIdx + 2, closeIdx + 3) === 'Z') {
        zombies += 1;
      }
    } catch {
      // Process exited during /proc scan
    }
  }
  return zombies;
}

function pdfContainsSha(buf, shaHex) {
  if (buf.toString('latin1').includes(shaHex)) return 'ascii';
  const utf16be = Buffer.from(shaHex, 'utf16le').swap16();
  if (buf.includes(utf16be)) return 'utf16be_raw';
  if (buf.toString('latin1').toUpperCase().includes(utf16be.toString('hex').toUpperCase())) return 'utf16be_hex';
  return null;
}

async function main() {
  let stderrTail = '';
  const api = spawn(process.execPath, ['apps/api/dist/index.js'], {
    cwd: '/app',
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'production',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  api.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  const healthSamples = [];
  const healthFailures = [];
  let poller = null;
  let inFlight = false;

  try {
    let ready = false;
    for (let i = 0; i < 30; i += 1) {
      const h = await probeHealthz();
      if (h.status === 200) {
        ready = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) {
      throw new Error(`API failed to serve /healthz on 127.0.0.1:${PORT}. stderr=${stderrTail}`);
    }

    const xlsxRes = await runWorker('export-xlsx', {
      sheets: {
        Ledger: [
          ['date', 'description', 'account_code', 'currency', 'amount', 'reference'],
          ['2026-12-01', '=1+1', '1000', 'INR', '100.25', '1234567890123456789'],
          ['2026-12-01', '=HYPERLINK("http://evil","click")', '2000', 'INR', '-100.25', '9876543210987654321'],
        ],
      },
    }, 15000);
    assert.equal(xlsxRes.ok, true);
    assert.equal(typeof xlsxRes.contentBase64, 'string');

    poller = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const h = await probeHealthz();
        healthSamples.push(h.ms);
        if (h.status !== 200 || h.ms >= 100) {
          healthFailures.push(h);
        }
      } finally {
        inFlight = false;
      }
    }, 40);

    const rssSeries = [];
    const hwmSeries = [];
    const stamps = [];

    for (let cycle = 1; cycle <= 5; cycle += 1) {
      const intakeRes = await runWorker('parse-intake', {
        filename: `hostile_${cycle}.xlsx`,
        format: 'xlsx',
        contentBase64: xlsxRes.contentBase64,
      }, 15000);
      assert.equal(intakeRes.ok, true, `parse-intake failed on cycle ${cycle}`);

      const sha256 = crypto.createHash('sha256').update(`cycle-${cycle}-${Date.now()}`).digest('hex');
      const pdfRes = await runWorker('export-pdf', {
        sha256,
        total: `${cycle}2345.67`,
        timestamp: new Date().toISOString(),
        unicode_note: '₹ 1,23,456.78 監査 ✅',
      }, 15000);
      assert.equal(pdfRes.ok, true, `export-pdf failed on cycle ${cycle}`);

      const m = pdfRes.workerMetrics;
      assert.ok(m && String(m.pythonVersion).startsWith('3.13'), `Expected Python 3.13, got ${m?.pythonVersion}`);
      assert.equal(typeof m.vmRssKb, 'number', 'Missing vmRssKb from /proc/self/status');
      assert.equal(typeof m.vmHwmKb, 'number', 'Missing vmHwmKb from /proc/self/status');
      assert.ok(m.vmHwmKb <= 262144, `vmHwmKb exceeded 256MB: ${m.vmHwmKb}`);
      rssSeries.push(m.vmRssKb);
      hwmSeries.push(m.vmHwmKb);

      const pdfBuf = Buffer.from(pdfRes.contentBase64, 'base64');
      assert.ok(pdfBuf.length > 500, `PDF too small: ${pdfBuf.length}`);
      assert.equal(pdfBuf.subarray(0, 5).toString('ascii'), '%PDF-', 'Missing %PDF- header');
      const actualPdfSha = crypto.createHash('sha256').update(pdfBuf).digest('hex');
      assert.equal(pdfRes.pdfSha256, actualPdfSha, `pdfSha256 mismatch on cycle ${cycle}`);
      assert.equal(pdfRes.byteSize, pdfBuf.length, `byteSize mismatch on cycle ${cycle}`);
      const stampMatch = pdfContainsSha(pdfBuf, sha256);
      assert.ok(stampMatch, `PDF missing expected SHA-256 stamp on cycle ${cycle}`);
      stamps.push(stampMatch);
    }

    if (poller) {
      clearInterval(poller);
      poller = null;
    }
    await new Promise((r) => setTimeout(r, 150));

    const rssGrowthKb = rssSeries[rssSeries.length - 1] - rssSeries[0];
    assert.ok(rssGrowthKb <= 65536, `RSS grew excessively across 5 cycles: ${rssGrowthKb} KB`);
    assert.ok(healthSamples.length >= 5, `Insufficient /healthz samples during burst: ${healthSamples.length}`);
    assert.equal(
      healthFailures.length,
      0,
      `/healthz violated <100ms or non-200 during burst: ${JSON.stringify(healthFailures.slice(0, 5))}`,
    );

    const zombies = countZombies();
    assert.equal(zombies, 0, `Detected ${zombies} zombie processes after burst`);

    const maxHealthMs = Number(Math.max(...healthSamples).toFixed(2));
    console.log(JSON.stringify({
      status: 'PASS',
      cycles: 5,
      rssSeriesKb: rssSeries,
      hwmSeriesKb: hwmSeries,
      rssGrowthKb,
      healthSamples: healthSamples.length,
      maxHealthMs,
      zombies,
      stamps,
    }, null, 2));
  } finally {
    if (poller) clearInterval(poller);
    if (api.exitCode === null) {
      api.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          if (api.exitCode === null) api.kill('SIGKILL');
          resolve();
        }, 2000);
        api.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }
}

main().catch((err) => {
  console.error('WORKER_BURST_FAILED:', err);
  process.exit(1);
});