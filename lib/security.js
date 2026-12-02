// 共享安全工具库（供 functions/api/* 复用，不位于 functions/ 下，不暴露为路由）

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const SESSION_COOKIE_NAME = "qdii_session";
export const SSO_ADMIN_USERNAME = "Lesun";
export const SESSION_MAX_AGE_SECONDS = 7 * 24 * 3600;
export const MIN_PASSWORD_LENGTH = 8;
export const PBKDF2_ITERATIONS = 100000;
export const PBKDF2_SALT_BYTES = 16;
export const PBKDF2_HASH_BITS = 256;

export const USERNAME_RE = /^[A-Za-z0-9_.-]{2,20}$/;
export const PASSKEY_LABEL_RE = /^[\p{L}\p{N} _()\-./:+]{1,40}$/u;
export const FAVORITE_CODE_RE = /^\d{6}$/;

const DEFAULT_ALLOWED_BARK_HOSTS = ["bark.youranzi.de", "api.day.app"];

export function apiJson(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  });
  if (extraHeaders instanceof Headers) {
    extraHeaders.forEach((v, k) => headers.append(k, v));
  } else if (extraHeaders && typeof extraHeaders === "object") {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (Array.isArray(v)) {
        for (const item of v) headers.append(k, item);
      } else if (v !== undefined && v !== null) {
        headers.set(k, String(v));
      }
    }
  }
  return new Response(JSON.stringify(data), { status, headers });
}

export function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToBase64Url(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToBytes(b64) {
  if (typeof b64 !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/.test(b64)) {
    throw new Error("Invalid base64url");
  }
  const clean = b64.replace(/=+$/, "");
  const pad = clean.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export function toBase64Url(str) {
  return bytesToBase64Url(encoder.encode(str));
}

export function fromBase64Url(b64) {
  return decoder.decode(base64UrlToBytes(b64));
}

export async function sha256(data) {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

export function bytesEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array)) return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function constantTimeStringEqual(a, b) {
  const ha = await sha256(String(a ?? ""));
  const hb = await sha256(String(b ?? ""));
  return bytesEqual(ha, hb);
}

export function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

export function isValidUsername(username) {
  return typeof username === "string" && USERNAME_RE.test(username);
}

export function isValidPasskeyLabel(label) {
  return typeof label === "string" && PASSKEY_LABEL_RE.test(label);
}

export function validateFavorites(favorites) {
  if (!Array.isArray(favorites)) return { ok: false, message: "收藏夹格式无效" };
  const dedup = [];
  const seen = new Set();
  for (const raw of favorites.slice(0, 200)) {
    const code = String(raw ?? "").trim();
    if (!FAVORITE_CODE_RE.test(code)) {
      return { ok: false, message: "收藏夹包含无效标的编码（仅允许 6 位数字）" };
    }
    if (!seen.has(code)) {
      seen.add(code);
      dedup.push(code);
    }
  }
  return { ok: true, favorites: dedup };
}

// H4: 彻底移除硬编码 lesun，完全由环境变量 ADMIN_USERS 控制；未配置时不默认任何人超管
export function isSuperAdmin(username, env) {
  const u = String(username || "").trim().toLowerCase();
  if (!u) return false;
  const raw = String(env?.ADMIN_USERS || "").trim();
  if (!raw) return false;
  const admins = raw
    .split(/[,，\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return admins.includes(u);
}

// M1: PBKDF2-SHA256（10 万次迭代、16 字节随机盐）+ 恒定时间比对 + 兼容存量单次 SHA-256 平滑升级
export async function hashPasswordPBKDF2(
  password,
  saltBytes = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES)),
  iterations = PBKDF2_ITERATIONS
) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(password)),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations
    },
    keyMaterial,
    PBKDF2_HASH_BITS
  );
  const saltHex = toHex(saltBytes);
  const derivedHex = toHex(derived);
  return {
    salt: saltHex,
    hash: `pbkdf2_sha256$${iterations}$${saltHex}$${derivedHex}`
  };
}

export async function verifyPassword(password, record) {
  if (!record || typeof record.hash !== "string" || !record.hash) {
    return { ok: false, needsUpgrade: false };
  }
  const stored = record.hash;
  if (stored.startsWith("pbkdf2_sha256$")) {
    const parts = stored.split("$");
    if (parts.length !== 4) return { ok: false, needsUpgrade: false };
    const iterations = Number(parts[1]);
    const saltBytes = hexToBytes(parts[2]);
    const expectedBytes = hexToBytes(parts[3]);
    if (
      !Number.isInteger(iterations) ||
      iterations < PBKDF2_ITERATIONS ||
      !saltBytes ||
      saltBytes.length < 16 ||
      !expectedBytes ||
      expectedBytes.length !== 32
    ) {
      return { ok: false, needsUpgrade: false };
    }
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      encoder.encode(String(password)),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const derived = new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          hash: "SHA-256",
          salt: saltBytes,
          iterations
        },
        keyMaterial,
        PBKDF2_HASH_BITS
      )
    );
    return { ok: bytesEqual(derived, expectedBytes), needsUpgrade: false };
  }

  // 存量单次 SHA-256("${salt}:${password}") 校验（恒定时间比对），成功后标记 needsUpgrade
  if (!record.salt) return { ok: false, needsUpgrade: false };
  const expectedBytes = hexToBytes(stored);
  if (!expectedBytes || expectedBytes.length !== 32) {
    return { ok: false, needsUpgrade: false };
  }
  const actualBytes = await sha256(`${record.salt}:${password}`);
  const ok = bytesEqual(actualBytes, expectedBytes);
  return { ok, needsUpgrade: ok };
}

export async function signToken(payload, secret) {
  const body = toBase64Url(JSON.stringify(payload));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  return `${body}.${toHex(sig)}`;
}

export async function verifyToken(token, secret) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  const sigBytes = hexToBytes(sig);
  if (!sigBytes) return null;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const expected = await crypto.subtle.sign("HMAC", key, encoder.encode(body));
  if (!bytesEqual(sigBytes, new Uint8Array(expected))) return null;
  try {
    const payload = JSON.parse(fromBase64Url(body));
    if (!payload || typeof payload !== "object") return null;
    if (!payload.exp || typeof payload.exp !== "number" || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(request) {
  const map = new Map();
  const header = request?.headers?.get("Cookie") || "";
  if (!header) return map;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      map.set(k, decodeURIComponent(rawVal));
    } catch {
      map.set(k, rawVal);
    }
  }
  return map;
}

export function buildSessionCookie(token, maxAgeSec = SESSION_MAX_AGE_SECONDS) {
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
}

export function buildClearSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

// M4: 仅从 HttpOnly Cookie 读取会话，并核验用户 KV 记录中的 token_version 实现改密/登出即时吊销
export async function getAuthedContext(request, env) {
  const secret = String(env?.JWT_SECRET || "");
  if (!secret) return null;
  const cookies = parseCookies(request);
  const token = cookies.get(SESSION_COOKIE_NAME) || "";
  if (!token) return null;

  const user = await verifyToken(token, secret);
  if (!user || !user.username || typeof user.tv !== "number") return null;

  if (!env?.AUTH_KV) return null;

  let uRec = null;
  try {
    const uRaw = await env.AUTH_KV.get(`user:${String(user.username).toLowerCase()}`);
    uRec = safeJsonParse(uRaw, null);
  } catch {
    return null;
  }
  if (!uRec || typeof uRec !== "object" || Array.isArray(uRec)) return null;
  const currentTv = typeof uRec.token_version === "number" ? uRec.token_version : 0;
  if (user.tv !== currentTv) return null;
  user.email = uRec.email || "";
  user.auth_type = uRec.auth_type || user.auth_type || "local";

  user.role = isSuperAdmin(user.username, env) ? "admin" : "user";
  return { user, uRec };
}

export async function getAuthedUser(request, env) {
  const ctx = await getAuthedContext(request, env);
  return ctx ? ctx.user : null;
}

// M2: Passkey 登录挑战采用 HMAC-SHA256 签名自包含短时效令牌（32字节签名 + JSON载荷），消除匿名 KV 写入
export async function createSignedPasskeyChallenge(payloadObj, secret) {
  const payloadBytes = encoder.encode(JSON.stringify(payloadObj));
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(`passkey_chal:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, payloadBytes));
  const packed = new Uint8Array(sig.length + payloadBytes.length);
  packed.set(sig, 0);
  packed.set(payloadBytes, sig.length);
  return bytesToBase64Url(packed);
}

export async function verifySignedPasskeyChallenge(challengeB64u, secret, expectedType, expectedRpId) {
  try {
    const packed = base64UrlToBytes(challengeB64u);
    if (packed.length <= 32 || packed.length > 1024) return null;
    const sig = packed.slice(0, 32);
    const payloadBytes = packed.slice(32);
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(`passkey_chal:${secret}`),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const expectedSig = new Uint8Array(await crypto.subtle.sign("HMAC", key, payloadBytes));
    if (!bytesEqual(sig, expectedSig)) return null;
    const obj = JSON.parse(decoder.decode(payloadBytes));
    if (!obj || typeof obj !== "object") return null;
    if (expectedType && obj.type !== expectedType) return null;
    if (expectedRpId && obj.rpId !== expectedRpId) return null;
    if (typeof obj.exp !== "number" || Date.now() > obj.exp) return null;
    if (typeof obj.nonce !== "string" || obj.nonce.length < 16) return null;
    return obj;
  } catch {
    return null;
  }
}

// M5: Bark URL 校验（仅允许 https 且主机在白名单内）与脱敏
export function getAllowedBarkHosts(env) {
  const custom = String(env?.ALLOWED_BARK_HOSTS || "").trim();
  if (!custom) return DEFAULT_ALLOWED_BARK_HOSTS;
  const parsed = custom
    .split(/[,，\s]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length ? parsed : DEFAULT_ALLOWED_BARK_HOSTS;
}

export function validateBarkUrl(rawUrl, env) {
  const trimmed = String(rawUrl ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: true, url: "" };
  if (trimmed.length > 256) return { ok: false, message: "Bark 推送地址过长" };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, message: "Bark 推送地址格式无效" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, message: "Bark 推送地址仅允许使用 https:// 协议" };
  }
  if (u.username || u.password) {
    return { ok: false, message: "Bark 推送地址不得包含认证信息" };
  }
  if (u.port && u.port !== "443") {
    return { ok: false, message: "Bark 推送地址不允许非标准端口" };
  }
  const allowedHosts = getAllowedBarkHosts(env);
  if (!allowedHosts.includes(u.hostname.toLowerCase())) {
    return {
      ok: false,
      message: `Bark 主机不在白名单内（允许：${allowedHosts.join(", ")}）`
    };
  }
  return { ok: true, url: trimmed };
}

export function maskSecretSegment(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "****";
  return `${s.slice(0, 3)}****${s.slice(-3)}`;
}

export function maskBarkUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    const parts = u.pathname.split("/").filter(Boolean);
    if (!parts.length) return u.origin;
    const maskedParts = parts.map((seg, idx) => (idx === 0 && seg.toLowerCase() !== "push" ? maskSecretSegment(seg) : seg));
    return `${u.origin}/${maskedParts.join("/")}`;
  } catch {
    return "****";
  }
}

export function validateSiteOrigin(rawOrigin) {
  const trimmed = String(rawOrigin || "").trim().replace(/\/+$/, "");
  if (!trimmed) return { ok: false, message: "未配置 SITE_ORIGIN 环境变量" };
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, message: "SITE_ORIGIN 格式无效" };
  }
  if (u.protocol !== "https:") {
    return { ok: false, message: "SITE_ORIGIN 必须使用 https:// 协议" };
  }
  if (u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    return { ok: false, message: "SITE_ORIGIN 仅应包含协议与主机（如 https://qdii.youranzi.de）" };
  }
  return { ok: true, origin: u.origin };
}
