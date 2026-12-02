// Cloudflare Pages Function: /api/auth
// 支持：账号密码登录（PBKDF2-SHA256）、准原子一次性邀请码注册、通行密钥 (WebAuthn/Passkey ES256) 绑定与免密登录、
// HttpOnly Cookie 会话与 token_version 即时吊销、云端同步、超级管理员邀请码管理
// 依赖绑定：KV 命名空间 AUTH_KV；环境变量 ADMIN_USERS（超管列表，未配置时不默认任何人超管）、JWT_SECRET

import {
  MIN_PASSWORD_LENGTH,
  SESSION_MAX_AGE_SECONDS,
  SSO_ADMIN_USERNAME,
  apiJson,
  base64UrlToBytes,
  buildClearSessionCookie,
  buildSessionCookie,
  bytesEqual,
  bytesToBase64Url,
  createSignedPasskeyChallenge,
  fromBase64Url,
  getAuthedContext,
  getAuthedUser,
  hashPasswordPBKDF2,
  isSuperAdmin,
  isValidPasskeyLabel,
  isValidUsername,
  safeJsonParse,
  sha256,
  signToken,
  toBase64Url,
  toHex,
  validateFavorites,
  verifyPassword,
  verifySignedPasskeyChallenge
} from "../../lib/security.js";
import {
  derToP1363,
  parseAssertionAuthData,
  parseAttestationObject,
  parseRegistrationAuthData
} from "../../lib/webauthn.js";

const LOGIN_FAIL_TTL_SECONDS = 900;

function computeLockoutMs(failCount) {
  if (failCount < 5) return 0;
  if (failCount === 5) return 60 * 1000;
  if (failCount === 6) return 180 * 1000;
  if (failCount === 7) return 300 * 1000;
  return 900 * 1000;
}

async function loadInviteRegistry(env) {
  const raw = await env.AUTH_KV.get("invites_registry");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function saveInviteRegistry(env, list) {
  await env.AUTH_KV.put("invites_registry", JSON.stringify(list));
}

function genRandomCode(prefix = "QDII") {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const rnd = crypto.getRandomValues(new Uint8Array(6));
  let body = "";
  for (let i = 0; i < rnd.length; i++) body += chars[rnd[i] % chars.length];
  const cleanPrefix = String(prefix || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, 8);
  return cleanPrefix ? `${cleanPrefix}-${body}` : body;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.AUTH_KV) {
    return apiJson({ ok: false, message: "尚未在 Cloudflare 后台绑定 AUTH_KV 数据库" }, 500);
  }
  const authCtx = await getAuthedContext(request, env);
  if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
  const { user, uRec } = authCtx;
  return apiJson({
    ok: true,
    user: {
      username: user.username,
      role: user.role,
      email: (uRec && uRec.email) || user.email || "",
      auth_type: user.auth_type || (uRec && uRec.auth_type) || "local",
      exp: user.exp
    },
    sync: {
      role: user.role,
      email: (uRec && uRec.email) || user.email || "",
      prefs: (uRec && uRec.prefs) || null,
      favorites: uRec && Array.isArray(uRec.favorites) ? uRec.favorites : null
    }
  });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  // 未配置 JWT_SECRET 时直接 500，拒绝签发任何 token（fail closed）
  const secret = String(env.JWT_SECRET || "");
  if (!secret) {
    return apiJson({ ok: false, message: "未配置 JWT_SECRET，拒绝签发 token" }, 500);
  }

  if (!env.AUTH_KV) {
    return apiJson({ ok: false, message: "尚未在 Cloudflare 后台绑定 AUTH_KV 数据库" }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return apiJson({ ok: false, message: "请求格式错误" }, 400);
  }
  if (!body || typeof body !== "object") {
    return apiJson({ ok: false, message: "请求格式错误" }, 400);
  }

  const action = body.action;
  const url = new URL(request.url);
  const rpId = url.hostname;
  const expectedOrigin = url.origin;
  const exp = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;

  // 0. 退出登录（递增 token_version 实现服务端即时吊销，并清除 HttpOnly 会话 Cookie）
  if (action === "logout") {
    const authCtx = await getAuthedContext(request, env);
    if (authCtx && authCtx.user) {
      const uKey = `user:${authCtx.user.username.toLowerCase()}`;
      const uRec = authCtx.uRec;
      if (uRec && typeof uRec === "object") {
        uRec.token_version = (Number(uRec.token_version) || 0) + 1;
        await env.AUTH_KV.put(uKey, JSON.stringify(uRec));
      }
    }
    return apiJson(
      { ok: true, message: "已退出登录" },
      200,
      { "Set-Cookie": buildClearSessionCookie() }
    );
  }

  // 1. 新用户注册（一次性邀请码准原子核销 + 用户名白名单 + 禁注管理员 + PBKDF2-SHA256）
  if (action === "register") {
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    const inviteCode = String(body.code || "").trim().toUpperCase();

    if (!isValidUsername(username)) {
      return apiJson(
        { ok: false, message: "用户名仅支持 2-20 位字母、数字、下划线、点或短横线" },
        400
      );
    }
    // H4: 禁止注册保留管理员用户名及 SSO 专属保留账号
    if (isSuperAdmin(username, env) || username.toLowerCase() === SSO_ADMIN_USERNAME.toLowerCase()) {
      return apiJson({ ok: false, message: "禁止注册保留管理员用户名" }, 403);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      return apiJson({ ok: false, message: `密码长度至少需要 ${MIN_PASSWORD_LENGTH} 位` }, 400);
    }
    if (!inviteCode) {
      return apiJson({ ok: false, message: "注册失败：请输入邀请码" }, 403);
    }

    const userKey = `user:${username.toLowerCase()}`;
    if (await env.AUTH_KV.get(userKey)) {
      return apiJson({ ok: false, message: "该用户名已被注册，请直接登录" }, 409);
    }

    const registry = await loadInviteRegistry(env);
    const invItem = registry.find((x) => x.code === inviteCode);
    const inviteUsedKey = `used_invite:${inviteCode}`;
    const alreadyUsed = await env.AUTH_KV.get(inviteUsedKey);

    if (!invItem || invItem.status === "revoked") {
      return apiJson({ ok: false, message: "注册失败：邀请码无效或已作废" }, 403);
    }
    if (invItem.status === "used" || alreadyUsed) {
      return apiJson({ ok: false, message: "注册失败：该邀请码已被使用" }, 403);
    }

    // M3: 单键占位声明 + 回读校验准原子核销（临时占位设短 TTL 避免异常中断永久锁死邀请码；注：KV 跨边缘节点仍为最终一致，高并发强一致需迁 D1）
    const nowIso = new Date().toISOString();
    const claimId = crypto.randomUUID();
    await env.AUTH_KV.put(
      inviteUsedKey,
      JSON.stringify({ status: "claiming", claim_id: claimId, used_by: username, claimed_at: nowIso }),
      { expirationTtl: 120 }
    );
    const verifyObj = safeJsonParse(await env.AUTH_KV.get(inviteUsedKey), null);
    if (!verifyObj || verifyObj.claim_id !== claimId || verifyObj.used_by !== username) {
      return apiJson({ ok: false, message: "注册失败：该邀请码已被使用" }, 409);
    }

    // 再次确认用户名未被并发抢注
    if (await env.AUTH_KV.get(userKey)) {
      const curClaim = safeJsonParse(await env.AUTH_KV.get(inviteUsedKey), null);
      if (curClaim && curClaim.claim_id === claimId) {
        await env.AUTH_KV.delete(inviteUsedKey);
      }
      return apiJson({ ok: false, message: "该用户名已被注册，请直接登录" }, 409);
    }

    const role = "user";
    const tokenVersion = 1;
    try {
      const { salt, hash } = await hashPasswordPBKDF2(password);
      await env.AUTH_KV.put(
        userKey,
        JSON.stringify({
          username,
          role,
          auth_type: "local",
          token_version: tokenVersion,
          salt,
          hash,
          invite_code: inviteCode,
          passkeys: [],
          created_at: nowIso
        })
      );
    } catch (err) {
      const curClaim = safeJsonParse(await env.AUTH_KV.get(inviteUsedKey), null);
      if (curClaim && curClaim.claim_id === claimId) {
        await env.AUTH_KV.delete(inviteUsedKey);
      }
      throw err;
    }

    // 核销落定：先固化 used_invite，再重新读取最新 invites_registry 更新并写回（仅成功后更新）
    await env.AUTH_KV.put(
      inviteUsedKey,
      JSON.stringify({ status: "used", claim_id: claimId, used_by: username, used_at: nowIso })
    );
    const freshRegistry = await loadInviteRegistry(env);
    const freshItem = freshRegistry.find((x) => x.code === inviteCode);
    if (freshItem) {
      freshItem.status = "used";
      freshItem.used_by = username;
      freshItem.used_at = nowIso;
      await saveInviteRegistry(env, freshRegistry);
    }

    const tokenPayload = { username, role, tv: tokenVersion, auth_type: "local", exp };
    const token = await signToken(tokenPayload, secret);
    return apiJson(
      { ok: true, user: { username, role, auth_type: "local", exp } },
      200,
      { "Set-Cookie": buildSessionCookie(token) }
    );
  }

  // 2. 账号密码登录（支持失败退避锁定 + 存量 SHA-256 平滑升级至 PBKDF2 + 禁止覆盖 SSO 专属账号）
  if (action === "login") {
    const username = String(body.username || "").trim();
    const password = String(body.password || "");
    if (!username || !password) {
      return apiJson({ ok: false, message: "请输入用户名和密码" }, 400);
    }

    const usernameLower = username.toLowerCase();
    const failKey = `login_fail:${usernameLower}`;
    const failRec = safeJsonParse(await env.AUTH_KV.get(failKey), null);
    if (failRec && typeof failRec.locked_until === "number" && Date.now() < failRec.locked_until) {
      const waitSec = Math.max(1, Math.ceil((failRec.locked_until - Date.now()) / 1000));
      return apiJson(
        { ok: false, message: `登录失败次数过多，请 ${waitSec} 秒后再试` },
        429,
        { "Retry-After": String(waitSec) }
      );
    }

    const key = `user:${usernameLower}`;
    const recordRaw = await env.AUTH_KV.get(key);
    if (!recordRaw) {
      return apiJson({ ok: false, message: "账号不存在或密码错误" }, 401);
    }
    const record = safeJsonParse(recordRaw, null);
    if (!record || typeof record !== "object") {
      return apiJson({ ok: false, message: "账号不存在或密码错误" }, 401);
    }

    // H4: SSO 专属账号禁止使用本地密码登录或被本地账密覆盖
    if (record.auth_type === "sso") {
      return apiJson({ ok: false, message: "该账号为统一认证（SSO）专属账号，请使用统一认证登录" }, 403);
    }
    if (!record.hash) {
      return apiJson({ ok: false, message: "账号不存在或密码错误" }, 401);
    }

    const { ok: pwdOk, needsUpgrade } = await verifyPassword(password, record);
    if (!pwdOk) {
      const nextCount = (Number(failRec?.count) || 0) + 1;
      const lockMs = computeLockoutMs(nextCount);
      const lockedUntil = lockMs > 0 ? Date.now() + lockMs : 0;
      await env.AUTH_KV.put(
        failKey,
        JSON.stringify({ count: nextCount, locked_until: lockedUntil, updated_at: new Date().toISOString() }),
        { expirationTtl: LOGIN_FAIL_TTL_SECONDS }
      );
      if (lockMs > 0) {
        const waitSec = Math.ceil(lockMs / 1000);
        return apiJson(
          { ok: false, message: `密码连续错误过多，账号已临时锁定 ${waitSec} 秒` },
          429,
          { "Retry-After": String(waitSec) }
        );
      }
      return apiJson({ ok: false, message: "账号不存在或密码错误" }, 401);
    }

    // 登录成功：清理失败计数
    if (failRec) {
      await env.AUTH_KV.delete(failKey);
    }

    let dirty = false;
    if (needsUpgrade) {
      const upgraded = await hashPasswordPBKDF2(password);
      record.salt = upgraded.salt;
      record.hash = upgraded.hash;
      dirty = true;
    }
    if (!record.auth_type) {
      record.auth_type = "local";
      dirty = true;
    }
    if (typeof record.token_version !== "number" || !Number.isInteger(record.token_version)) {
      record.token_version = 1;
      dirty = true;
    }
    const role = isSuperAdmin(record.username, env) ? "admin" : "user";
    if (record.role !== role) {
      record.role = role;
      dirty = true;
    }
    if (dirty) {
      await env.AUTH_KV.put(key, JSON.stringify(record));
    }

    const tokenPayload = {
      username: record.username,
      role,
      tv: record.token_version,
      auth_type: record.auth_type,
      exp
    };
    const token = await signToken(tokenPayload, secret);
    return apiJson(
      { ok: true, user: { username: record.username, role, auth_type: record.auth_type, exp } },
      200,
      { "Set-Cookie": buildSessionCookie(token) }
    );
  }

  // 3. 通行密钥列表
  if (action === "passkey_list") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
    const uRec = authCtx.uRec || {};
    const ids = Array.isArray(uRec.passkeys) ? uRec.passkeys : [];
    const raws = await Promise.all(ids.map((id) => env.AUTH_KV.get(`passkey:${id}`)));
    const list = [];
    for (const pkRaw of raws) {
      const pk = safeJsonParse(pkRaw, null);
      if (pk && pk.id) {
        list.push({
          id: pk.id,
          label: pk.label || "设备通行密钥",
          created_at: pk.created_at || "",
          last_used_at: pk.last_used_at || ""
        });
      }
    }
    return apiJson({ ok: true, passkeys: list });
  }

  // 4. 删除指定通行密钥
  if (action === "passkey_delete") {
    const curUser = await getAuthedUser(request, env);
    if (!curUser) return apiJson({ ok: false, message: "登录已失效" }, 401);

    const targetId = String(body.id || "").trim();
    if (!targetId) return apiJson({ ok: false, message: "缺少通行密钥 ID" }, 400);

    const pkRaw = await env.AUTH_KV.get(`passkey:${targetId}`);
    if (pkRaw) {
      const pk = safeJsonParse(pkRaw, null);
      if (pk && String(pk.username || "").toLowerCase() !== curUser.username.toLowerCase()) {
        return apiJson({ ok: false, message: "无权删除他人的通行密钥" }, 403);
      }
      await env.AUTH_KV.delete(`passkey:${targetId}`);
    }

    const uKey = `user:${curUser.username.toLowerCase()}`;
    const uRaw = await env.AUTH_KV.get(uKey);
    if (uRaw) {
      const uRec = safeJsonParse(uRaw, null);
      if (uRec) {
        uRec.passkeys = (uRec.passkeys || []).filter((x) => x !== targetId);
        await env.AUTH_KV.put(uKey, JSON.stringify(uRec));
      }
    }
    return apiJson({ ok: true, message: "已删除通行密钥" });
  }

  // 5. 通行密钥：获取绑定参数（登录态调用）
  if (action === "passkey_reg_options") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "请先登录后再绑定通行密钥" }, 401);
    const curUser = authCtx.user;

    const rawLabel = String(body.label || "").trim();
    if (rawLabel && !isValidPasskeyLabel(rawLabel)) {
      return apiJson(
        { ok: false, message: "通行密钥备注仅支持 1-40 位常规文字、数字与常见符号" },
        400
      );
    }

    const challenge = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    await env.AUTH_KV.put(
      `chal:${challenge}`,
      JSON.stringify({ type: "reg", username: curUser.username, label: rawLabel }),
      { expirationTtl: 300 }
    );

    const userRec = authCtx.uRec || { passkeys: [] };
    return apiJson({
      ok: true,
      options: {
        challenge,
        rp: { name: "QDII 监控台", id: rpId },
        user: {
          id: toBase64Url(curUser.username.toLowerCase()),
          name: curUser.username,
          displayName: curUser.username
        },
        excludeCredentials: (userRec.passkeys || []).map((id) => ({ id, type: "public-key" }))
      }
    });
  }

  // 6. 通行密钥：验证并保存绑定（H3: 解析 attestedCredentialData 核实凭据 ID 与公钥绑定 + 409 防覆盖）
  if (action === "passkey_reg_verify") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录状态已失效" }, 401);
    const curUser = authCtx.user;

    try {
      const { id, clientDataJSON, authenticatorData, attestationObject, publicKeySpki, label } = body;
      if (!clientDataJSON || (!authenticatorData && !attestationObject)) {
        return apiJson({ ok: false, message: "通行密钥参数不完整" }, 400);
      }

      const rawLabel = String(label || "").trim();
      if (rawLabel && !isValidPasskeyLabel(rawLabel)) {
        return apiJson(
          { ok: false, message: "通行密钥备注仅支持 1-40 位常规文字、数字与常见符号" },
          400
        );
      }

      const clientData = JSON.parse(fromBase64Url(clientDataJSON));
      if (
        !clientData ||
        typeof clientData !== "object" ||
        clientData.type !== "webauthn.create" ||
        clientData.origin !== expectedOrigin ||
        typeof clientData.challenge !== "string" ||
        !clientData.challenge
      ) {
        return apiJson({ ok: false, message: "域名或验证类型不匹配" }, 400);
      }

      const chalKey = `chal:${clientData.challenge}`;
      const chalRaw = await env.AUTH_KV.get(chalKey);
      if (!chalRaw) return apiJson({ ok: false, message: "验证已超时，请重试" }, 400);
      await env.AUTH_KV.delete(chalKey);
      const chalObj = safeJsonParse(chalRaw, null);
      if (
        !chalObj ||
        chalObj.type !== "reg" ||
        String(chalObj.username || "").toLowerCase() !== curUser.username.toLowerCase()
      ) {
        return apiJson({ ok: false, message: "验证身份不匹配" }, 403);
      }

      let authDataBytes;
      if (attestationObject) {
        const parsedAtt = parseAttestationObject(base64UrlToBytes(attestationObject));
        authDataBytes = parsedAtt.authData;
        if (authenticatorData) {
          const clientAuthBytes = base64UrlToBytes(authenticatorData);
          if (!bytesEqual(authDataBytes, clientAuthBytes)) {
            return apiJson({ ok: false, message: "认证器数据与 attestationObject 不一致" }, 400);
          }
        }
      } else {
        authDataBytes = base64UrlToBytes(authenticatorData);
      }

      // 解析 attestedCredentialData，严格从认证器绑定数据提取凭据 ID 与 COSE P-256 公钥
      const regData = parseRegistrationAuthData(authDataBytes);
      const rpHash = await sha256(rpId);
      if (!bytesEqual(regData.rpIdHash, rpHash) || !regData.up) {
        return apiJson({ ok: false, message: "设备验证数据校验失败" }, 400);
      }

      // 不信任前端单独提交的 id 与 publicKeySpki：若提供则必须与 attestedCredentialData 解析值严格一致
      if (id !== undefined && id !== null && String(id) !== regData.credentialIdB64u) {
        return apiJson({ ok: false, message: "凭据 ID 与认证器绑定数据不匹配" }, 400);
      }
      if (
        publicKeySpki !== undefined &&
        publicKeySpki !== null &&
        String(publicKeySpki) !== regData.publicKeySpkiB64u
      ) {
        return apiJson({ ok: false, message: "公钥与认证器绑定数据不匹配" }, 400);
      }

      // 经 WebCrypto 导入校验，确保公钥点合法位于 P-256 曲线上
      await crypto.subtle.importKey(
        "spki",
        regData.publicKeySpkiBytes,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );

      const credId = regData.credentialIdB64u;
      const pkKey = `passkey:${credId}`;
      // H3: 已存在的 passkey:${id} 直接返回 409，绝不覆盖
      if (await env.AUTH_KV.get(pkKey)) {
        return apiJson({ ok: false, message: "该通行密钥已存在，禁止重复绑定或覆盖" }, 409);
      }

      const candidateLabel = rawLabel || String(chalObj.label || "").trim();
      const finalLabel = candidateLabel && isValidPasskeyLabel(candidateLabel) ? candidateLabel : "本机通行密钥";

      await env.AUTH_KV.put(
        pkKey,
        JSON.stringify({
          id: credId,
          username: curUser.username,
          label: finalLabel,
          publicKeySpki: regData.publicKeySpkiB64u,
          signCount: regData.signCount,
          created_at: new Date().toISOString()
        })
      );

      const uKey = `user:${curUser.username.toLowerCase()}`;
      const uRaw = await env.AUTH_KV.get(uKey);
      const uRec = safeJsonParse(uRaw, null) || {
        username: curUser.username,
        role: curUser.role,
        auth_type: curUser.auth_type || "local",
        token_version: 1,
        passkeys: [],
        created_at: new Date().toISOString()
      };
      uRec.passkeys = Array.from(new Set([...(uRec.passkeys || []), credId]));
      await env.AUTH_KV.put(uKey, JSON.stringify(uRec));

      return apiJson({ ok: true, id: credId, message: "通行密钥已添加，下次可直接免密登录" });
    } catch {
      return apiJson({ ok: false, message: "通行密钥添加失败：认证数据校验未通过" }, 400);
    }
  }

  // 7. 通行密钥：获取登录挑战（M2: HMAC 签名自包含短时效令牌，不匿名写 KV）
  if (action === "passkey_auth_options") {
    const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const challenge = await createSignedPasskeyChallenge(
      { type: "auth", rpId, nonce, exp: Date.now() + 300 * 1000 },
      secret
    );
    return apiJson({ ok: true, options: { challenge, rpId } });
  }

  // 8. 通行密钥：验证签名并签发登录凭证（H3: 校验 auth challenge 类型、signCount 单调递增、凭据归属）
  if (action === "passkey_auth_verify") {
    try {
      const { id, clientDataJSON, authenticatorData, signature } = body;
      const credId = typeof id === "string" ? id.trim() : "";
      if (!credId || !clientDataJSON || !authenticatorData || !signature) {
        return apiJson({ ok: false, message: "登录凭证参数不完整" }, 400);
      }

      const clientDataBytes = base64UrlToBytes(clientDataJSON);
      const clientData = JSON.parse(new TextDecoder().decode(clientDataBytes));
      if (clientData.type !== "webauthn.get" || clientData.origin !== expectedOrigin) {
        return apiJson({ ok: false, message: "域名或验证类型不匹配" }, 400);
      }

      // 校验自包含 HMAC challenge 且类型必须为 "auth"
      const chalObj = await verifySignedPasskeyChallenge(clientData.challenge, secret, "auth", rpId);
      if (!chalObj) {
        return apiJson({ ok: false, message: "登录验证挑战无效或已过期，请重试" }, 400);
      }

      const replayKey = `used_chal:${chalObj.nonce}`;
      if (await env.AUTH_KV.get(replayKey)) {
        return apiJson({ ok: false, message: "登录验证挑战已被使用，请重试" }, 400);
      }

      const pkRaw = await env.AUTH_KV.get(`passkey:${credId}`);
      if (!pkRaw) return apiJson({ ok: false, message: "该通行密钥已被移除或未绑定" }, 401);
      const pkRec = safeJsonParse(pkRaw, null);
      if (!pkRec || !pkRec.username || !pkRec.publicKeySpki) {
        return apiJson({ ok: false, message: "通行密钥记录损坏" }, 401);
      }

      // H3: 校验凭据仍存在于用户的 passkeys 列表中
      const uKey = `user:${String(pkRec.username).toLowerCase()}`;
      const uRec = safeJsonParse(await env.AUTH_KV.get(uKey), null);
      if (!uRec || !Array.isArray(uRec.passkeys) || !uRec.passkeys.includes(credId)) {
        return apiJson({ ok: false, message: "该通行密钥已从账号解绑" }, 401);
      }

      const authDataBytes = base64UrlToBytes(authenticatorData);
      const assertion = parseAssertionAuthData(authDataBytes);
      const rpHash = await sha256(rpId);
      if (!bytesEqual(assertion.rpIdHash, rpHash) || !assertion.up) {
        return apiJson({ ok: false, message: "设备验证数据无效" }, 401);
      }

      const clientDataHash = await sha256(clientDataBytes);
      const signedData = new Uint8Array(authDataBytes.length + clientDataHash.length);
      signedData.set(authDataBytes, 0);
      signedData.set(clientDataHash, authDataBytes.length);

      const pubKey = await crypto.subtle.importKey(
        "spki",
        base64UrlToBytes(pkRec.publicKeySpki),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      );
      const rawSig = derToP1363(base64UrlToBytes(signature));
      const valid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        pubKey,
        rawSig,
        signedData
      );
      if (!valid) return apiJson({ ok: false, message: "通行密钥签名校验失败" }, 401);

      // H3: 记录并校验 signCount 单调递增（遵循 WebAuthn §7.2：任一非零时要求新值严格大于旧值）
      const prevSignCount = typeof pkRec.signCount === "number" ? pkRec.signCount : 0;
      if ((assertion.signCount > 0 || prevSignCount > 0) && assertion.signCount <= prevSignCount) {
        return apiJson({ ok: false, message: "通行密钥计数器异常，拒绝登录" }, 401);
      }

      // 签名通过后再记录短时防重放标记，确保匿名请求无法触发 KV 写入
      await env.AUTH_KV.put(replayKey, "1", { expirationTtl: 300 });

      pkRec.signCount = assertion.signCount;
      pkRec.last_used_at = new Date().toISOString();
      await env.AUTH_KV.put(`passkey:${credId}`, JSON.stringify(pkRec));

      if (typeof uRec.token_version !== "number" || !Number.isInteger(uRec.token_version)) {
        uRec.token_version = 1;
        await env.AUTH_KV.put(uKey, JSON.stringify(uRec));
      }

      const role = isSuperAdmin(pkRec.username, env) ? "admin" : "user";
      const authType = uRec.auth_type || "local";
      const tokenPayload = {
        username: pkRec.username,
        role,
        tv: uRec.token_version,
        auth_type: authType,
        exp
      };
      const token = await signToken(tokenPayload, secret);
      return apiJson(
        { ok: true, user: { username: pkRec.username, role, auth_type: authType, exp } },
        200,
        { "Set-Cookie": buildSessionCookie(token) }
      );
    } catch {
      return apiJson({ ok: false, message: "通行密钥登录失败" }, 401);
    }
  }

  // 9. 云端同步：读取当前用户的推送设置与收藏夹
  if (action === "sync_get") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
    const { user: curUser, uRec: existingRec } = authCtx;
    const uRec = existingRec || {};
    return apiJson({
      ok: true,
      role: curUser.role,
      email: uRec.email || "",
      prefs: uRec.prefs || null,
      favorites: Array.isArray(uRec.favorites) ? uRec.favorites : null
    });
  }

  // 10. 云端同步：保存当前用户的推送设置与/或收藏夹（H2: 限制 favorites 字符集）
  if (action === "sync_set") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
    const curUser = authCtx.user;
    const uKey = `user:${curUser.username.toLowerCase()}`;
    const uRec = authCtx.uRec || {
      username: curUser.username,
      role: curUser.role,
      auth_type: curUser.auth_type || "local",
      token_version: 1,
      passkeys: [],
      created_at: new Date().toISOString()
    };

    if (body.prefs !== undefined) {
      if (!body.prefs || typeof body.prefs !== "object" || Array.isArray(body.prefs)) {
        return apiJson({ ok: false, message: "偏好设置格式无效" }, 400);
      }
      if (JSON.stringify(body.prefs).length > 16384) {
        return apiJson({ ok: false, message: "偏好设置体积超限" }, 400);
      }
      uRec.prefs = body.prefs;
    }
    if (body.favorites !== undefined) {
      const favCheck = validateFavorites(body.favorites);
      if (!favCheck.ok) {
        return apiJson({ ok: false, message: favCheck.message }, 400);
      }
      uRec.favorites = favCheck.favorites;
    }

    await env.AUTH_KV.put(uKey, JSON.stringify(uRec));
    return apiJson({ ok: true, message: "已同步至云端" });
  }

  // ===== 11. 超级管理员：邀请码列表与使用记录 =====
  if (action === "invite_list") {
    const curUser = await getAuthedUser(request, env);
    if (!curUser || curUser.role !== "admin") {
      return apiJson({ ok: false, message: "仅超级管理员可访问邀请码管理" }, 403);
    }
    const list = await loadInviteRegistry(env);
    return apiJson({ ok: true, invites: list });
  }

  // ===== 12. 超级管理员：手动添加 / 批量导入邀请码 =====
  if (action === "invite_add") {
    const curUser = await getAuthedUser(request, env);
    if (!curUser || curUser.role !== "admin") {
      return apiJson({ ok: false, message: "仅超级管理员可添加邀请码" }, 403);
    }
    const rawList = Array.isArray(body.codes)
      ? body.codes
      : String(body.codes || "").split(/[\r\n,，;\s]+/);
    const cleaned = Array.from(
      new Set(rawList.map((c) => String(c || "").trim().toUpperCase()).filter((c) => /^[A-Z0-9_-]{3,32}$/.test(c)))
    );
    if (!cleaned.length) {
      return apiJson({ ok: false, message: "请输入有效邀请码（3-32位字母/数字/短横线）" }, 400);
    }

    const registry = await loadInviteRegistry(env);
    const existing = new Set(registry.map((x) => x.code));
    const nowIso = new Date().toISOString();
    let added = 0;
    for (const code of cleaned) {
      if (!existing.has(code)) {
        registry.unshift({
          code,
          source: body.source === "import" ? "import" : "manual",
          status: "unused",
          created_at: nowIso,
          created_by: curUser.username,
          used_by: "",
          used_at: ""
        });
        existing.add(code);
        added++;
      }
    }
    await saveInviteRegistry(env, registry);
    return apiJson({ ok: true, added, skipped: cleaned.length - added, invites: registry });
  }

  // ===== 13. 超级管理员：随机生成一批邀请码 =====
  if (action === "invite_generate") {
    const curUser = await getAuthedUser(request, env);
    if (!curUser || curUser.role !== "admin") {
      return apiJson({ ok: false, message: "仅超级管理员可生成邀请码" }, 403);
    }
    const count = Math.min(50, Math.max(1, parseInt(body.count, 10) || 5));
    const prefix = String(body.prefix || "QDII").trim();
    const registry = await loadInviteRegistry(env);
    const existing = new Set(registry.map((x) => x.code));
    const nowIso = new Date().toISOString();
    const created = [];

    let guard = 0;
    while (created.length < count && guard < count * 10) {
      guard++;
      const code = genRandomCode(prefix);
      if (!existing.has(code)) {
        existing.add(code);
        const item = {
          code,
          source: "generated",
          status: "unused",
          created_at: nowIso,
          created_by: curUser.username,
          used_by: "",
          used_at: ""
        };
        registry.unshift(item);
        created.push(code);
      }
    }
    await saveInviteRegistry(env, registry);
    return apiJson({ ok: true, created, invites: registry });
  }

  // ===== 14. 超级管理员：删除/作废邀请码 =====
  if (action === "invite_delete") {
    const curUser = await getAuthedUser(request, env);
    if (!curUser || curUser.role !== "admin") {
      return apiJson({ ok: false, message: "仅超级管理员可删除邀请码" }, 403);
    }
    const code = String(body.code || "").trim().toUpperCase();
    if (!code) return apiJson({ ok: false, message: "缺少邀请码" }, 400);

    const registry = await loadInviteRegistry(env);
    const next = registry.filter((x) => x.code !== code);
    await env.AUTH_KV.delete(`used_invite:${code}`);
    await saveInviteRegistry(env, next);
    return apiJson({ ok: true, message: `已删除邀请码 ${code}`, invites: next });
  }

  // ===== 15. 登录与安全：修改密码（M1 PBKDF2 + 最低 8 位 + M4 token_version 递增吊销旧会话） =====
  if (action === "change_password") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
    const curUser = authCtx.user;
    const oldPass = String(body.old_password || "");
    const newPass = String(body.new_password || "");
    if (newPass.length < MIN_PASSWORD_LENGTH) {
      return apiJson({ ok: false, message: `新密码长度至少需要 ${MIN_PASSWORD_LENGTH} 位` }, 400);
    }
    const uKey = `user:${curUser.username.toLowerCase()}`;
    const uRaw = await env.AUTH_KV.get(uKey);
    const uRec = safeJsonParse(uRaw, null);
    if (!uRec) return apiJson({ ok: false, message: "用户记录不存在" }, 404);
    if (uRec.auth_type === "sso") {
      return apiJson({ ok: false, message: "SSO 账号请前往统一认证中心修改密码" }, 403);
    }
    if (!uRec.hash) return apiJson({ ok: false, message: "用户记录不存在" }, 404);

    const { ok: oldOk } = await verifyPassword(oldPass, uRec);
    if (!oldOk) {
      return apiJson({ ok: false, message: "当前密码不正确" }, 401);
    }

    const { salt: newSalt, hash: newHash } = await hashPasswordPBKDF2(newPass);
    uRec.salt = newSalt;
    uRec.hash = newHash;
    uRec.token_version = (Number(uRec.token_version) || 0) + 1;
    await env.AUTH_KV.put(uKey, JSON.stringify(uRec));

    // 为当前设备签发新版本 Cookie，同时所有旧版本 Token 立即失效
    const role = isSuperAdmin(uRec.username, env) ? "admin" : "user";
    const newToken = await signToken(
      { username: uRec.username, role, tv: uRec.token_version, auth_type: uRec.auth_type || "local", exp },
      secret
    );
    return apiJson(
      { ok: true, message: "密码修改成功，其他设备旧会话已立即失效" },
      200,
      { "Set-Cookie": buildSessionCookie(newToken) }
    );
  }

  // ===== 16. 登录与安全：修改绑定邮箱 =====
  if (action === "update_email") {
    const authCtx = await getAuthedContext(request, env);
    if (!authCtx) return apiJson({ ok: false, message: "登录已失效" }, 401);
    const curUser = authCtx.user;
    const email = String(body.email || "").trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return apiJson({ ok: false, message: "请输入有效的邮箱地址" }, 400);
    }
    const uKey = `user:${curUser.username.toLowerCase()}`;
    const uRec = authCtx.uRec || {
      username: curUser.username,
      role: curUser.role,
      auth_type: curUser.auth_type || "local",
      token_version: 1,
      passkeys: [],
      created_at: new Date().toISOString()
    };
    uRec.email = email;
    await env.AUTH_KV.put(uKey, JSON.stringify(uRec));
    return apiJson({ ok: true, email, message: email ? "绑定邮箱已更新" : "已解绑邮箱" });
  }

  return apiJson({ ok: false, message: "未知操作" }, 400);
}
