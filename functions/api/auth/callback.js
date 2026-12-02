import {
  SESSION_MAX_AGE_SECONDS,
  SSO_ADMIN_USERNAME,
  buildSessionCookie,
  constantTimeStringEqual,
  isSuperAdmin,
  parseCookies,
  safeJsonParse,
  signToken
} from "../../../lib/security.js";

const OAUTH_TOKEN_URL = "https://auth.youranzi.de/oauth/token";
const OAUTH_USER_URL = "https://auth.youranzi.de/api/user";
const OAUTH_CLIENT_ID = "qdii";

function redirectErr(origin, code) {
  const headers = new Headers({
    Location: `${origin}/#oauth_error=${encodeURIComponent(code)}`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  });
  headers.append("Set-Cookie", "qdii_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  headers.append("Set-Cookie", "qdii_oauth_verifier=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  return new Response(null, { status: 302, headers });
}

export async function onRequestGet(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (!env.OAUTH_CLIENT_SECRET) return redirectErr(url.origin, "missing_secret");
  const errParam = url.searchParams.get("error");
  if (errParam) return redirectErr(url.origin, errParam);

  const code = url.searchParams.get("code") || "";
  const state = url.searchParams.get("state") || "";
  const cookies = parseCookies(request);
  const savedState = cookies.get("qdii_oauth_state") || "";
  const savedVerifier = cookies.get("qdii_oauth_verifier") || "";

  if (!code || !state || !savedState || !savedVerifier || !(await constantTimeStringEqual(state, savedState))) {
    return redirectErr(url.origin, "invalid_state");
  }

  const redirectUri = `${url.origin}/api/auth/callback`;
  let accessToken = "";
  try {
    const tokenRes = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: OAUTH_CLIENT_ID,
        client_secret: env.OAUTH_CLIENT_SECRET,
        code,
        redirect_uri: redirectUri,
        code_verifier: savedVerifier
      }),
      signal: AbortSignal.timeout(10000)
    });
    if (!tokenRes.ok) return redirectErr(url.origin, "token_failed");
    const tokenJson = await tokenRes.json();
    accessToken = tokenJson.access_token || "";
  } catch {
    return redirectErr(url.origin, "token_error");
  }

  if (!accessToken) return redirectErr(url.origin, "empty_token");

  let oauthUser = null;
  try {
    const userRes = await fetch(OAUTH_USER_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10000)
    });
    if (!userRes.ok) return redirectErr(url.origin, "user_failed");
    oauthUser = await userRes.json();
  } catch {
    return redirectErr(url.origin, "user_error");
  }

  if (!oauthUser || String(oauthUser.id) !== "1") {
    return redirectErr(url.origin, "unauthorized_user");
  }

  // 未配置 JWT_SECRET 时拒绝签发 token（fail closed）
  const secret = String(env.JWT_SECRET || "");
  if (!secret) return redirectErr(url.origin, "missing_jwt_secret");

  // H4 & M4: 由环境变量 ADMIN_USERS 判定超管角色，并在 AUTH_KV 建立/维护最小 SSO 账号记录以支持 token_version 吊销与隔离
  const role = isSuperAdmin(SSO_ADMIN_USERNAME, env) ? "admin" : "user";
  let tokenVersion = 1;
  if (env.AUTH_KV) {
    const uKey = `user:${SSO_ADMIN_USERNAME.toLowerCase()}`;
    const rawExisting = safeJsonParse(await env.AUTH_KV.get(uKey), null);
    const existing =
      rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting) ? rawExisting : null;
    const nowIso = new Date().toISOString();
    const isLegacyLocal = Boolean(existing && (existing.auth_type === "local" || existing.hash));
    const baseTv =
      existing && typeof existing.token_version === "number" && Number.isInteger(existing.token_version)
        ? existing.token_version
        : 1;
    // 若历史存在同名本地账密记录，切换为 SSO 时递增 token_version 并清空本地绑定凭据，避免旧会话/密钥残留
    tokenVersion = isLegacyLocal ? baseTv + 1 : baseTv;
    const nextRec = {
      ...(existing || {}),
      username: SSO_ADMIN_USERNAME,
      role,
      auth_type: "sso",
      token_version: tokenVersion,
      passkeys: isLegacyLocal ? [] : (Array.isArray(existing?.passkeys) ? existing.passkeys : []),
      created_at: existing?.created_at || nowIso
    };
    // SSO 账号不保留本地密码哈希，彻底隔离本地账密登录
    delete nextRec.salt;
    delete nextRec.hash;
    await env.AUTH_KV.put(uKey, JSON.stringify(nextRec));
  }

  const exp = Date.now() + SESSION_MAX_AGE_SECONDS * 1000;
  const token = await signToken(
    { username: SSO_ADMIN_USERNAME, role, tv: tokenVersion, auth_type: "sso", exp },
    secret
  );

  // M4: 直接通过 HttpOnly Secure SameSite=Lax Cookie 下发会话，不再经 URL Fragment 传 Token
  const headers = new Headers({
    Location: `${url.origin}/#home`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin"
  });
  headers.append("Set-Cookie", "qdii_oauth_state=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  headers.append("Set-Cookie", "qdii_oauth_verifier=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0");
  headers.append("Set-Cookie", buildSessionCookie(token, SESSION_MAX_AGE_SECONDS));

  return new Response(null, { status: 302, headers });
}
