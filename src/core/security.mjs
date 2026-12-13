/**
 * 安全基础设施：XSS 净化、Windows DPAPI 凭据加密与签名密钥常量
 * 不依赖任何上层业务模块
 */
import { spawnSync } from 'child_process';

export const AES_KEY = Buffer.from('PrWHFY6wDrmtr5TM');
export const DPAPI_PREFIX = 'dpapi:v1:';

let dpapiBroken = false;

/**
 * 去掉学校接口文本中的 HTML 标签（防止二阶 XSS）
 */
export const stripTags = (s) => String(s ?? '').replace(/<\/?[a-zA-Z][^>]*>/g, '').slice(0, 5000);

/**
 * 通知富文本白名单净化：只保留段落/加粗等无属性标签，剥离 script/style/iframe/img/a 及所有事件属性
 */
export const sanitizeNoticeHtml = (s) => String(s ?? '')
  .replace(/<script[\s\S]*?<\/script>/gi, '')
  .replace(/<style[\s\S]*?<\/style>/gi, '')
  .replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
  .replace(/<(?!\/?(p|br|strong|b|em|i|u|span|div)\b)[a-zA-Z][^>]*(?:\/?>|$)/gi, '')
  .replace(/<([a-zA-Z]+)\s[^>]*>/g, '<$1>')
  .slice(0, 60000);

/**
 * 通过 PowerShell 调用 Windows CurrentUser DPAPI 加解密（密码经 stdin 传入，不进命令行）
 */
export function dpapiCall(mode, text) {
  const ps = 'Add-Type -AssemblyName System.Security;' +
    "$in=[Console]::In.ReadToEnd().TrimEnd();" +
    "$e=[Text.Encoding]::UTF8.GetBytes('yxy-yuanxiaoyuan-v1');" +
    (mode === 'protect'
      ? "$out=[Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($in),$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser));"
      : "$out=[Text.Encoding]::UTF8.GetString([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($in),$e,[System.Security.Cryptography.DataProtectionScope]::CurrentUser));") +
    '[Console]::Out.Write($out)';
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    input: text,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  if (r.status !== 0) {
    throw new Error('DPAPI ' + mode + ' 失败: ' + String(r.stderr || '').slice(0, 120));
  }
  return String(r.stdout || '').trim();
}

/**
 * 使用 Windows DPAPI 加密敏感字符串（空值或已加密值原样返回）
 */
export function encryptSecret(v, logFn = () => {}) {
  if (v == null || v === '' || String(v).startsWith(DPAPI_PREFIX)) return v;
  if (process.platform !== 'win32') return v;
  try {
    return DPAPI_PREFIX + dpapiCall('protect', String(v));
  } catch (e) {
    if (!dpapiBroken) {
      dpapiBroken = true;
      logFn('⚠️ DPAPI 不可用, 密码暂以明文保存: ' + e.message);
    }
    return v;
  }
}

/**
 * 解密 DPAPI 密文（非密文原样返回；解密失败返回空串）
 */
export function decryptSecret(v, logFn = () => {}) {
  if (typeof v !== 'string' || !v.startsWith(DPAPI_PREFIX)) return v;
  try {
    return dpapiCall('unprotect', v.slice(DPAPI_PREFIX.length));
  } catch {
    logFn('⚠️ DPAPI 解密失败(换机/换用户?), 该密码按无效处理, 请重新填写');
    return '';
  }
}
