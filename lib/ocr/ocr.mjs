/**
 * ocr.mjs - Node ESM front-end for the local Windows OCR chain.
 *
 * Pipeline:  PDF page --(Windows.Data.Pdf)--> PNG --(Windows.Media.Ocr)--> text+boxes
 *
 * Everything heavy happens in ocr-page.ps1 / ocr-image.ps1 (WinRT via .NET
 * Framework). This module only: locates a PowerShell host, spawns it, enforces a
 * timeout, decodes UTF-8, and parses the single JSON line it prints.
 *
 * Host facts that shaped this code (measured on this machine):
 *   - `pwsh` (PowerShell 7) is NOT installed here; the only host is Windows
 *     PowerShell 5.1 at %SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe.
 *   - The machine execution policy blocks unsigned .ps1 files, so every spawn
 *     passes -ExecutionPolicy Bypass.
 *   - stdout must be treated as untrusted bytes: a stray warning line can precede
 *     the JSON, so parsing is tolerant (see parseLooseJson).
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, openSync, readFileSync, closeSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PAGE_SCRIPT = join(SCRIPT_DIR, 'ocr-page.ps1');
const IMAGE_SCRIPT = join(SCRIPT_DIR, 'ocr-image.ps1');

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_LANG = 'zh-Hans-CN';

/** Error carrying the failure stage ("render" | "ocr" | "lang" | "spawn" | "timeout" | "parse"). */
export class OcrError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'OcrError';
    this.stage = details.stage ?? null;
    this.code = details.code ?? null;
    this.exitCode = details.exitCode ?? null;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
  }
}

function firstExisting(paths) {
  for (const p of paths) {
    if (p && existsSync(p)) return p;
  }
  return null;
}

let cachedPowershell = null;

/**
 * Resolve the PowerShell host. Override with DSH_OCR_POWERSHELL if needed.
 * Prefers pwsh (PowerShell 7) when present, then Windows PowerShell 5.1.
 */
export function resolvePowershell() {
  if (cachedPowershell) return cachedPowershell;
  if (process.platform !== 'win32') {
    throw new OcrError('Windows OCR requires win32; current platform is ' + process.platform, { stage: 'spawn' });
  }
  const override = process.env.DSH_OCR_POWERSHELL;
  if (override) {
    if (!existsSync(override)) {
      throw new OcrError(`DSH_OCR_POWERSHELL does not exist: ${override}`, { stage: 'spawn' });
    }
    cachedPowershell = override;
    return cachedPowershell;
  }
  const windir = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const found = firstExisting([
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ]);
  if (!found) {
    throw new OcrError('no PowerShell host found (looked for pwsh.exe and powershell.exe)', { stage: 'spawn' });
  }
  cachedPowershell = found;
  return cachedPowershell;
}

/**
 * Extract the first well-formed JSON object from possibly noisy text.
 * Tries: whole text -> last non-empty line -> every line last-to-first -> brace scan.
 */
export function parseLooseJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const attempts = [];
  attempts.push(text.trim());
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  for (let i = lines.length - 1; i >= 0; i--) attempts.push(lines[i]);
  // Brace scan: shortest span starting at a '{' and ending at a '}' that parses.
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    attempts.push(text.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of attempts) {
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* keep trying */
    }
  }
  return null;
}

/**
 * Run PowerShell once.
 *
 * Two stdio strategies exist because of a real constraint on this host:
 *   - "pipe": the normal child_process pipe capture. Fastest and streaming.
 *   - "files": stdout/stderr redirected to temp files. Needed when the caller
 *     runs inside a confined/sandboxed desktop context where creating a named
 *     pipe for a child process is denied and spawn() throws EPERM synchronously.
 * runPowerShell() tries pipes first and transparently falls back to files.
 */
function runOnce(exe, args, timeoutMs, useFiles) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let child;
    let tmpDir = null;
    let outPath = null;
    let errPath = null;
    let fdOut = null;
    let fdErr = null;
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    let timedOut = false;

    const closeFiles = () => {
      if (fdOut !== null) { try { closeSync(fdOut); } catch { /* ignore */ } fdOut = null; }
      if (fdErr !== null) { try { closeSync(fdErr); } catch { /* ignore */ } fdErr = null; }
    };
    const removeFiles = () => {
      if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    };
    const readText = (p) => {
      try { return existsSync(p) ? readFileSync(p, 'utf8') : ''; } catch { return ''; }
    };

    let stdio;
    if (useFiles) {
      try {
        tmpDir = mkdtempSync(join(tmpdir(), 'hkocr-'));
        outPath = join(tmpDir, 'stdout.txt');
        errPath = join(tmpDir, 'stderr.txt');
        fdOut = openSync(outPath, 'w');
        fdErr = openSync(errPath, 'w');
      } catch (err) {
        closeFiles();
        removeFiles();
        reject(new OcrError(`cannot create capture files: ${err.message}`, { stage: 'spawn', code: 'ETMP' }));
        return;
      }
      stdio = ['ignore', fdOut, fdErr];
    } else {
      stdio = ['ignore', 'pipe', 'pipe'];
    }

    try {
      child = spawn(exe, args, { windowsHide: true, stdio });
    } catch (err) {
      closeFiles();
      removeFiles();
      reject(new OcrError(`failed to spawn PowerShell: ${err.message}`, {
        stage: 'spawn',
        code: useFiles ? 'ESPAWN' : 'ESPAWN_PIPE',
      }));
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeFiles();
      if (useFiles) {
        result.stdout = readText(outPath);
        result.stderr = readText(errPath);
      } else {
        result.stdout = Buffer.concat(outChunks).toString('utf8');
        result.stderr = Buffer.concat(errChunks).toString('utf8');
      }
      removeFiles();
      result.ms = Date.now() - started;
      result.stdioMode = useFiles ? 'files' : 'pipe';
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      // PowerShell can stay wedged inside a WinRT call; make the kill tree-wide.
      try {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch { /* ignore */ }
    }, Math.max(1, timeoutMs));

    if (!useFiles) {
      child.stdout.on('data', (d) => outChunks.push(d));
      child.stderr.on('data', (d) => errChunks.push(d));
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeFiles();
      removeFiles();
      reject(new OcrError(`PowerShell process error: ${err.message}`, { stage: 'spawn', code: err.code ?? null }));
    });

    child.on('close', (code, signal) => {
      finish({ code, signal, timedOut });
    });
  });
}

async function runPowerShell(scriptPath, scriptArgs, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const exe = resolvePowershell();
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...scriptArgs];

  // Preferred path: real pipes.
  try {
    return await runOnce(exe, args, timeoutMs, false);
  } catch (err) {
    if (err instanceof OcrError && err.code === 'ESPAWN_PIPE') {
      // Confined host: no named pipes for children. Fall back to file capture.
      const result = await runOnce(exe, args, timeoutMs, true);
      result.fallbackReason = err.message;
      return result;
    }
    throw err;
  }
}

function assertScriptExists(scriptPath) {
  if (!existsSync(scriptPath)) {
    throw new OcrError(`missing script: ${scriptPath}`, { stage: 'spawn', code: 'ENOENT' });
  }
}

function toArg(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Interpret one PowerShell run: timeout first, then JSON, then exit code.
 * Throws OcrError on every non-success path.
 */
function interpretRun(run, { what }) {
  const { timedOut, code, signal, stdout, stderr, ms } = run;
  if (timedOut) {
    throw new OcrError(`OCR timed out after ${ms} ms (${what})`, {
      stage: 'timeout',
      code: 'OCR_TIMEOUT',
      exitCode: code,
      stdout,
      stderr,
    });
  }

  const parsed = parseLooseJson(stdout);

  if (parsed && parsed.ok === false) {
    throw new OcrError(parsed.error || 'OCR reported failure', {
      stage: parsed.stage ?? 'unknown',
      code: 'OCR_FAILED',
      exitCode: code,
      stdout,
      stderr,
    });
  }
  if (code !== 0) {
    const detail = stderr.trim() || stdout.trim() || `exit code ${code}${signal ? ` signal ${signal}` : ''}`;
    throw new OcrError(`PowerShell exited with code ${code}: ${detail}`, {
      stage: 'spawn',
      code: 'NONZERO_EXIT',
      exitCode: code,
      stdout,
      stderr,
    });
  }
  if (!parsed) {
    const detail = stdout.trim() || stderr.trim() || '(no output)';
    throw new OcrError(`could not parse JSON from PowerShell output: ${detail.slice(0, 800)}`, {
      stage: 'parse',
      code: 'BAD_JSON',
      exitCode: code,
      stdout,
      stderr,
    });
  }
  if (parsed.ok !== true) {
    throw new OcrError('OCR output did not include ok:true', {
      stage: 'parse',
      code: 'BAD_JSON',
      exitCode: code,
      stdout,
      stderr,
    });
  }
  return parsed;
}

function normalizeResult(parsed) {
  return {
    ok: true,
    page: parsed.page ?? null,
    dpi: parsed.dpi ?? null,
    lang: parsed.lang ?? null,
    image: {
      width: parsed.image?.width ?? null,
      height: parsed.image?.height ?? null,
      path: parsed.image?.path ?? null,
      ...(parsed.image?.sourceWidth ? { sourceWidth: parsed.image.sourceWidth, sourceHeight: parsed.image.sourceHeight } : {}),
    },
    lines: Array.isArray(parsed.lines) ? parsed.lines : [],
    ms: parsed.ms ?? { render: null, ocr: null, total: null },
    pageCount: parsed.pageCount ?? null,
  };
}

/**
 * OCR a single PDF page.
 *
 * @param {object} opts
 * @param {string} opts.pdfPath   absolute path to the PDF (Chinese paths are fine)
 * @param {number} opts.page      1-based page number
 * @param {number} [opts.dpi=200] render resolution
 * @param {string} [opts.lang='zh-Hans-CN']
 * @param {number} [opts.maxSide=4000] clamp for the longest rendered side
 * @param {number} [opts.timeoutMs=180000]
 * @param {string} [opts.imageOut] persist the rendered PNG at this path
 * @param {boolean} [opts.skipOcr] render only (vision branch transcription)
 * @returns {Promise<{ok:true,page:number,dpi:number,lang:string,image:{width:number,height:number,path:string|null},lines:Array,ms:{render:number,ocr:number,total:number}}>}
 */
export async function ocrPdfPage(opts = {}) {
  const {
    pdfPath,
    page,
    dpi = 200,
    lang = DEFAULT_LANG,
    maxSide = 4000,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    imageOut,
    skipOcr = false,
  } = opts;

  if (!pdfPath || typeof pdfPath !== 'string') {
    throw new OcrError('ocrPdfPage: pdfPath is required', { stage: 'input', code: 'EINVAL' });
  }
  const pageNum = Number(page);
  if (!Number.isInteger(pageNum) || pageNum < 1) {
    throw new OcrError('ocrPdfPage: page must be an integer >= 1 (1-based)', { stage: 'input', code: 'EINVAL' });
  }
  const dpiNum = Number(dpi);
  if (!Number.isFinite(dpiNum) || dpiNum < 36 || dpiNum > 1200) {
    throw new OcrError('ocrPdfPage: dpi must be between 36 and 1200', { stage: 'input', code: 'EINVAL' });
  }
  assertScriptExists(PAGE_SCRIPT);

  const args = ['-PdfPath', pdfPath, '-Page', toArg(pageNum), '-Dpi', toArg(Math.round(dpiNum)), '-Lang', lang, '-MaxSide', toArg(maxSide)]
  if (typeof imageOut === 'string' && imageOut !== '') args.push('-ImageOut', imageOut)
  if (skipOcr === true) args.push('-SkipOcr')
  const run = await runPowerShell(PAGE_SCRIPT, args, { timeoutMs })
  return normalizeResult(interpretRun(run, { what: `page ${pageNum} of ${pdfPath}` }))
}

/**
 * OCR a single image file (PNG/JPEG/...). Same result shape as ocrPdfPage,
 * except page/dpi are null and image.path points at the input.
 */
export async function ocrImage(opts = {}) {
  const { imagePath, lang = DEFAULT_LANG, maxSide = 4000, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  if (!imagePath || typeof imagePath !== 'string') {
    throw new OcrError('ocrImage: imagePath is required', { stage: 'input', code: 'EINVAL' });
  }
  assertScriptExists(IMAGE_SCRIPT);

  const run = await runPowerShell(IMAGE_SCRIPT, ['-ImagePath', imagePath, '-Lang', lang, '-MaxSide', toArg(maxSide)], {
    timeoutMs,
  });
  return normalizeResult(interpretRun(run, { what: `image ${imagePath}` }));
}

/**
 * Report which Windows OCR recognizer languages are installed.
 *
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=60000]
 * @returns {Promise<{available:boolean,languages:string[],engineVersion:string|null,maxImageDimension:number|null,host:{powershell:string|null,edition:string|null},details:Array}>}
 */
export async function detectOcrCapabilities(opts = {}) {
  const { timeoutMs = 60_000 } = opts;
  let powershell = null;
  try {
    powershell = resolvePowershell();
  } catch (err) {
    return {
      available: false,
      languages: [],
      engineVersion: null,
      maxImageDimension: null,
      host: { powershell: null, edition: null },
      details: [],
      error: err.message,
    };
  }
  assertScriptExists(PAGE_SCRIPT);

  let run;
  try {
    run = await runPowerShell(PAGE_SCRIPT, ['-Capabilities'], { timeoutMs });
  } catch (err) {
    return {
      available: false,
      languages: [],
      engineVersion: null,
      maxImageDimension: null,
      host: { powershell, edition: null },
      details: [],
      error: err.message,
    };
  }

  const parsed = parseLooseJson(run.stdout);
  if (!parsed) {
    return {
      available: false,
      languages: [],
      engineVersion: null,
      maxImageDimension: null,
      host: { powershell, edition: null },
      details: [],
      error: `could not parse capabilities output: ${(run.stderr || run.stdout || '').trim().slice(0, 400)}`,
    };
  }
  const details = Array.isArray(parsed.languages) ? parsed.languages : [];
  return {
    available: parsed.available === true,
    languages: details.map((d) => (typeof d === 'string' ? d : d.tag)).filter(Boolean),
    engineVersion: parsed.engineVersion ?? null,
    maxImageDimension: parsed.maxImageDimension ?? null,
    host: { powershell, edition: parsed.edition ?? null, version: parsed.powershell ?? null },
    details,
    ...(parsed.error ? { error: parsed.error } : {}),
  };
}

/** Convenience: join the per-line text into a single string (lines separated by \n). */
export function resultToText(result) {
  return (result?.lines ?? []).map((l) => l.text).join('\n');
}
