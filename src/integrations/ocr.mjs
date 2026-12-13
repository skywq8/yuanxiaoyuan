/**
 * 本地 OCR 侧车客户端（127.0.0.1:8898/ocr）
 * 降级边界：未安装 OCR 或侧车不可用时不阻塞主服务
 */
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';

export const OCR_PORT = 8898;
export const OCR_URL = `http://127.0.0.1:${OCR_PORT}`;

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FALLBACK_PY = 'C:/Users/WQ/.workbuddy/binaries/python/envs/default/Scripts/python.exe';

/**
 * 创建 OCR 客户端上下文
 */
export function createOcrClient({
  appDir = process.cwd(),
  logFn = () => {},
  fetchImpl = globalThis.fetch,
  sleepFn = defaultSleep,
} = {}) {
  let ocrCache = { ts: 0, ok: null, pending: null };

  function resolvePython() {
    return fs.existsSync(FALLBACK_PY) ? FALLBACK_PY : 'python';
  }

  function ensureOcrSidecar(reason = 'auto') {
    const serverScript = path.join(appDir, 'ocr-server.py');
    if (!fs.existsSync(serverScript)) return false;
    try {
      const exe = resolvePython();
      const child = spawn(exe, [serverScript], {
        cwd: appDir,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      if (typeof child.unref === 'function') child.unref();
      logFn(`🔍 已尝试拉起 OCR sidecar (${reason})`);
      return true;
    } catch (e) {
      logFn('⚠️ 拉起 OCR sidecar 失败:', e.message);
      return false;
    }
  }

  async function ocr(buf) {
    // ① 优先常驻 OCR sidecar
    try {
      const r = await fetchImpl(`${OCR_URL}/ocr`, {
        method: 'POST',
        body: buf,
        signal: AbortSignal.timeout(10_000),
      });
      const t = (await r.text()).trim();
      if (t) return t;
    } catch {
      if (ensureOcrSidecar('识别时发现掉线')) {
        await sleepFn(3000);
        try {
          const r2 = await fetchImpl(`${OCR_URL}/ocr`, {
            method: 'POST',
            body: buf,
            signal: AbortSignal.timeout(15_000),
          });
          const t2 = (await r2.text()).trim();
          if (t2) return t2;
        } catch { /* 回退命令行 ocr.py */ }
      }
    }

    // ② 回退单次 ocr.py
    const ocrScript = path.join(appDir, 'ocr.py');
    if (!fs.existsSync(ocrScript)) {
      throw new Error('OCR 侧车未就绪且缺少 ocr.py');
    }
    const exe = resolvePython();
    let lastErr = '';
    for (let i = 0; i < 3; i++) {
      const r = spawnSync(exe, [ocrScript], {
        input: buf,
        timeout: 30_000,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (r.status === 0 && (r.stdout || '').trim()) return r.stdout.trim();
      lastErr = `status=${r.status} stderr=${String(r.stderr || '').slice(0, 100)}`;
      await sleepFn(1200);
    }
    throw new Error('OCR 失败(重试3次): ' + lastErr);
  }

  function probeOcrBg() {
    const env = { ...process.env, CUDA_VISIBLE_DEVICES: '-1' };
    const r = spawnSync(resolvePython(), ['-c', 'import ddddocr'], {
      timeout: 30_000,
      windowsHide: true,
      env,
    });
    const ok = r.status === 0;
    if (!ok) {
      logFn('⚠️ OCR 深度探测失败: status=' + r.status + ' stderr=' + String(r.stderr || '').slice(0, 120));
    }
    ocrCache = { ts: Date.now(), ok, pending: null };
    return ok;
  }

  async function hasOcr() {
    const ttl = ocrCache.ok ? 60_000 : 10_000;
    if (ocrCache.ok !== null && Date.now() - ocrCache.ts < ttl) return ocrCache.ok;
    if (!ocrCache.pending) {
      ocrCache.pending = (async () => {
        try {
          const r = await fetchImpl(`${OCR_URL}/ocr-ready`, { signal: AbortSignal.timeout(3000) });
          if (r.ok) {
            ocrCache = { ts: Date.now(), ok: true, pending: null };
            return true;
          }
        } catch { /* sidecar 未就绪 */ }
        setTimeout(() => {
          try { probeOcrBg(); } catch { ocrCache = { ts: Date.now(), ok: false, pending: null }; }
        }, 0);
        ocrCache = { ts: Date.now(), ok: false, pending: null };
        return false;
      })();
    }
    return ocrCache.pending;
  }

  return {
    ocr,
    probeOcrBg,
    hasOcr,
    ensureOcrSidecar,
  };
}
