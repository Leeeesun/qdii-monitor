import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  onRequestGet as authGet,
  onRequestPost as authPost
} from "../functions/api/auth.js";
import { onRequestGet as oauthGet } from "../functions/api/auth/oauth.js";
import { onRequestGet as callbackGet } from "../functions/api/auth/callback.js";
import {
  onRequestGet as settingsGet,
  onRequestPost as settingsPost
} from "../functions/api/settings.js";
import { onRequestPost as cronPost } from "../functions/api/cron.js";
import {
  bytesToBase64Url,
  isSuperAdmin,
  isValidUsername,
  sha256,
  toBase64Url,
  toHex
} from "../lib/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeMemoryKV(initial = {}, { asyncDelay = false } = {}) {
  const store = new Map(Object.entries(initial));
  let putCount = 0;
  const tick = () => (asyncDelay ? new Promise((r) => setTimeout(r, 5)) : Promise.resolve());
  return {
    store,
    get putCount() {
      return putCount;
    },
    resetPutCount() {
      putCount = 0;
    },
    async get(key) {
      await tick();
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      await tick();
      putCount++;
      store.set(key, String(value));
    },
    async delete(key) {
      await tick();
      store.delete(key);
    }
  };
}

function extractSetCookies(res) {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get("Set-Cookie");
  return single ? [single] : [];
}

function getCookiePair(res, name) {
  for (const c of extractSetCookies(res)) {
    const m = c.match(new RegExp(`^${name}=([^;]*)`));
    if (m) return `${name}=${m[1]}`;
  }
  return "";
}

function encodeCborBytes(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.length < 24) return new Uint8Array([0x40 | arr.length, ...arr]);
  if (arr.length < 256) return new Uint8Array([0x58, arr.length, ...arr]);
  return new Uint8Array([0x59, (arr.length >> 8) & 0xff, arr.length & 0xff, ...arr]);
}

function encodeCborText(str) {
  const arr = new TextEncoder().encode(str);
  if (arr.length < 24) return new Uint8Array([0x60 | arr.length, ...arr]);
  return new Uint8Array([0x78, arr.length, ...arr]);
}

function concatBytes(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function p1363ToDer(raw64) {
  const encodeInt = (bytes) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let slice = bytes.slice(i);
    if (slice[0] & 0x80) slice = concatBytes(new Uint8Array([0x00]), slice);
    return concatBytes(new Uint8Array([0x02, slice.length]), slice);
  };
  const rDer = encodeInt(raw64.slice(0, 32));
  const sDer = encodeInt(raw64.slice(32, 64));
  return concatBytes(new Uint8Array([0x30, rDer.length + sDer.length]), rDer, sDer);
}

async function buildTestPasskeyMaterial(rpId, credIdBytes, signCount = 0) {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const spkiBuf = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  const b64uToU8 = (s) => {
    const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
    const bin = atob(pad);
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  };
  const x = b64uToU8(jwk.x);
  const y = b64uToU8(jwk.y);

  // COSE_Key map (5 pairs): { 1: 2, 3: -7, -1: 1, -2: x, -3: y }
  const coseKey = concatBytes(
    new Uint8Array([0xa5]),
    new Uint8Array([0x01, 0x02]),
    new Uint8Array([0x03, 0x26]), // -7
    new Uint8Array([0x20, 0x01]), // -1: 1
    new Uint8Array([0x21]), encodeCborBytes(x),
    new Uint8Array([0x22]), encodeCborBytes(y)
  );

  const rpHash = await sha256(rpId);
  const flags = new Uint8Array([0x41]); // UP (0x01) | AT (0x40)
  const cnt = new Uint8Array([
    (signCount >>> 24) & 0xff,
    (signCount >>> 16) & 0xff,
    (signCount >>> 8) & 0xff,
    signCount & 0xff
  ]);
  const aaguid = new Uint8Array(16);
  const credLen = new Uint8Array([(credIdBytes.length >> 8) & 0xff, credIdBytes.length & 0xff]);
  const authData = concatBytes(rpHash, flags, cnt, aaguid, credLen, credIdBytes, coseKey);

  // attestationObject CBOR map: { "fmt": "none", "attStmt": {}, "authData": authData }
  const attObj = concatBytes(
    new Uint8Array([0xa3]),
    encodeCborText("fmt"), encodeCborText("none"),
    encodeCborText("attStmt"), new Uint8Array([0xa0]),
    encodeCborText("authData"), encodeCborBytes(authData)
  );

  return {
    keyPair,
    credIdB64u: bytesToBase64Url(credIdBytes),
    spkiB64u: bytesToBase64Url(new Uint8Array(spkiBuf)),
    authDataB64u: bytesToBase64Url(authData),
    attObjB64u: bytesToBase64Url(attObj)
  };
}

// ===== 1. H2 & H4: 用户名正则、超管环境变量与禁止注册管理员 =====
test("H2/H4: username regex and ADMIN_USERS superadmin checks", async () => {
  assert.equal(isValidUsername("alice_01.a-b"), true);
  assert.equal(isValidUsername("ab"), true);
  assert.equal(isValidUsername("a"), false);
  assert.equal(isValidUsername("a".repeat(21)), false);
  assert.equal(isValidUsername("<img src=x>"), false);
  assert.equal(isValidUsername("user name"), false);
  assert.equal(isValidUsername("中文用户"), false);

  // 未配置 ADMIN_USERS 时不默认任何人超管（包括 lesun）
  assert.equal(isSuperAdmin("lesun", {}), false);
  assert.equal(isSuperAdmin("Lesun", { ADMIN_USERS: "" }), false);
  assert.equal(isSuperAdmin("lesun", { ADMIN_USERS: "boss,lesun" }), true);
  assert.equal(isSuperAdmin("alice", { ADMIN_USERS: "boss,lesun" }), false);

  const kv = makeMemoryKV({
    invites_registry: JSON.stringify([{ code: "INV-001", status: "unused" }])
  });
  const env = { JWT_SECRET: "s3cr3t-key-value", ADMIN_USERS: "boss_admin", AUTH_KV: kv };

  // 禁止注册管理员用户名 -> 403
  const resAdmin = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "Boss_Admin", password: "Password123", code: "INV-001" })
    }),
    env
  });
  assert.equal(resAdmin.status, 403);

  // 非法字符用户名（XSS payload） -> 400
  const resXss = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "<img src=x>", password: "Password123", code: "INV-001" })
    }),
    env
  });
  assert.equal(resXss.status, 400);
});

// ===== 2. H2: 前端 escHtml 与 safeHttpUrl 验证 =====
test("H2: index.html defines escHtml and safeHttpUrl blocking XSS and javascript: URLs", () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, "index.html"), "utf8");
  const escMatch = html.match(/function escHtml\(s\)\s*\{[\s\S]*?\n    \}/);
  const urlMatch = html.match(/function safeHttpUrl\(u\)\s*\{[\s\S]*?\n    \}/);
  assert.ok(escMatch, "escHtml function should exist in index.html");
  assert.ok(urlMatch, "safeHttpUrl function should exist in index.html");

  const { escHtml, safeHttpUrl } = new Function(`${escMatch[0]}\n${urlMatch[0]}\nreturn { escHtml, safeHttpUrl };`)();

  assert.equal(
    escHtml(`<img src=x onerror="alert('xss')">&`),
    "&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;"
  );
  assert.equal(safeHttpUrl("https://fund.eastmoney.com/019547.html"), "https://fund.eastmoney.com/019547.html");
  assert.equal(safeHttpUrl("http://example.com/a"), "http://example.com/a");
  assert.equal(safeHttpUrl("javascript:alert(1)"), "#");
  assert.equal(safeHttpUrl("  JaVaScRiPt:alert(1)"), "#");
  assert.equal(safeHttpUrl("data:text/html,<script>alert(1)</script>"), "#");
  assert.equal(safeHttpUrl("vbscript:msgbox(1)"), "#");
  assert.equal(safeHttpUrl(""), "#");

  // M9: 确认无第三方 CDN 外链
  assert.equal(html.includes("cdn.jsdelivr.net"), false);
  assert.equal(html.includes("cdn.staticfile.net"), false);
  assert.equal(html.includes("./vendor/chart.umd.min.js"), true);
});

// ===== 3. M1 & M2 & M4: PBKDF2 注册、存量 SHA-256 平滑升级、登录退避锁定、Cookie 与 token_version 吊销 =====
test("M1/M2/M4: PBKDF2 hashing, legacy SHA-256 upgrade, login lockout, and token_version revocation", async () => {
  const legacySalt = "0102030405060708";
  const legacyHash = toHex(await sha256(`${legacySalt}:oldpwd`));
  const kv = makeMemoryKV({
    invites_registry: JSON.stringify([{ code: "INV-PBK", status: "unused" }]),
    "user:legacyuser": JSON.stringify({
      username: "legacyuser",
      role: "user",
      salt: legacySalt,
      hash: legacyHash,
      passkeys: []
    }),
    "user:ssoadmin": JSON.stringify({
      username: "ssoadmin",
      role: "admin",
      auth_type: "sso",
      token_version: 1,
      passkeys: []
    })
  });
  const env = { JWT_SECRET: "test-jwt-secret-value", ADMIN_USERS: "ssoadmin", AUTH_KV: kv };

  // H4: SSO 账号禁止本地密码登录
  const ssoRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "login", username: "ssoadmin", password: "anypassword" })
    }),
    env
  });
  assert.equal(ssoRes.status, 403);

  // M1: 新注册密码 < 8 位拒绝
  const shortRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "newuser", password: "1234567", code: "INV-PBK" })
    }),
    env
  });
  assert.equal(shortRes.status, 400);

  // M1 + M4: 正常注册落库 PBKDF2-SHA256 且下发 HttpOnly Cookie（不返回 body.token）
  const regRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "newuser", password: "StrongPass1!", code: "INV-PBK" })
    }),
    env
  });
  assert.equal(regRes.status, 200);
  assert.equal(regRes.headers.get("Cache-Control"), "no-store");
  assert.equal(regRes.headers.get("X-Content-Type-Options"), "nosniff");
  const regBody = await regRes.json();
  assert.equal(regBody.ok, true);
  assert.equal(regBody.token, undefined);
  const regCookie = getCookiePair(regRes, "qdii_session");
  assert.ok(regCookie.startsWith("qdii_session="));
  const rawSetCookie = extractSetCookies(regRes).find((c) => c.startsWith("qdii_session="));
  assert.match(rawSetCookie, /HttpOnly/i);
  assert.match(rawSetCookie, /Secure/i);
  assert.match(rawSetCookie, /SameSite=Lax/i);

  const newUserRec = JSON.parse(kv.store.get("user:newuser"));
  assert.match(newUserRec.hash, /^pbkdf2_sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal(newUserRec.token_version, 1);

  // M1: 存量单次 SHA-256 用户登录成功并平滑升级为 PBKDF2-SHA256
  const legLogin = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "login", username: "legacyuser", password: "oldpwd" })
    }),
    env
  });
  assert.equal(legLogin.status, 200);
  const upgradedRec = JSON.parse(kv.store.get("user:legacyuser"));
  assert.match(upgradedRec.hash, /^pbkdf2_sha256\$100000\$[0-9a-f]{32}\$[0-9a-f]{64}$/);

  // M4: 改密码递增 token_version -> 旧 Cookie 立即失效
  const chgRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: regCookie },
      body: JSON.stringify({ action: "change_password", old_password: "StrongPass1!", new_password: "NewStrongPass2!" })
    }),
    env
  });
  assert.equal(chgRes.status, 200);
  const newCookie = getCookiePair(chgRes, "qdii_session");
  assert.notEqual(newCookie, regCookie);

  const oldCheck = await authGet({
    request: new Request("https://qdii.youranzi.de/api/auth", { headers: { Cookie: regCookie } }),
    env
  });
  assert.equal(oldCheck.status, 401);

  const newCheck = await authGet({
    request: new Request("https://qdii.youranzi.de/api/auth", { headers: { Cookie: newCookie } }),
    env
  });
  assert.equal(newCheck.status, 200);

  // M4: 登出递增 token_version -> 新 Cookie 也立即失效
  const outRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: newCookie },
      body: JSON.stringify({ action: "logout" })
    }),
    env
  });
  assert.equal(outRes.status, 200);
  const afterLogout = await authGet({
    request: new Request("https://qdii.youranzi.de/api/auth", { headers: { Cookie: newCookie } }),
    env
  });
  assert.equal(afterLogout.status, 401);

  // M2: 连续 5 次密码错误触发 429 锁定
  for (let i = 1; i <= 4; i++) {
    const r = await authPost({
      request: new Request("https://qdii.youranzi.de/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "login", username: "newuser", password: "wrongpassword" })
      }),
      env
    });
    assert.equal(r.status, 401);
  }
  const locked = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "login", username: "newuser", password: "wrongpassword" })
    }),
    env
  });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get("Retry-After")) >= 1);
});

// ===== 4. H3 & M2: Passkey attestedCredentialData 校验、冲突 409、无状态挑战、signCount 单调递增 =====
test("H3/M2: Passkey attestation binding, 409 conflict, stateless auth challenge, and signCount check", async () => {
  const kv = makeMemoryKV({
    invites_registry: JSON.stringify([
      { code: "INV-PK1", status: "unused" },
      { code: "INV-PK2", status: "unused" }
    ])
  });
  const env = { JWT_SECRET: "pk-jwt-secret", ADMIN_USERS: "", AUTH_KV: kv };

  const regU1 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "alice", password: "Password123", code: "INV-PK1" })
    }),
    env
  });
  const cookieU1 = getCookiePair(regU1, "qdii_session");

  const regU2 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "bob", password: "Password123", code: "INV-PK2" })
    }),
    env
  });
  const cookieU2 = getCookiePair(regU2, "qdii_session");

  // H2: 非法 passkey label 拒绝 400
  const badLabel = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({ action: "passkey_reg_options", label: "<script>alert(1)</script>" })
    }),
    env
  });
  assert.equal(badLabel.status, 400);

  // H2: 非法 favorites 拒绝 400
  const badFav = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({ action: "sync_set", favorites: ["<img src=x>"] })
    }),
    env
  });
  assert.equal(badFav.status, 400);

  // 正常获取绑定挑战
  const opt1 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({ action: "passkey_reg_options", label: "MacBook Pro" })
    }),
    env
  });
  const { options: regOpts1 } = await opt1.json();

  const credIdBytes = crypto.getRandomValues(new Uint8Array(16));
  const mat = await buildTestPasskeyMaterial("qdii.youranzi.de", credIdBytes, 0);
  const clientDataCreate = toBase64Url(
    JSON.stringify({ type: "webauthn.create", challenge: regOpts1.challenge, origin: "https://qdii.youranzi.de" })
  );

  // 篡改客户端单独提交的 id -> 400（不信任客户端提交的 id）
  const spoofId = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({
        action: "passkey_reg_verify",
        id: "spoofed-credential-id",
        clientDataJSON: clientDataCreate,
        attestationObject: mat.attObjB64u
      })
    }),
    env
  });
  assert.equal(spoofId.status, 400);

  // 重新申请挑战并正常绑定（完全从 attestationObject 提取 id 与公钥）
  const opt1b = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({ action: "passkey_reg_options", label: "MacBook Pro" })
    }),
    env
  });
  const { options: regOpts1b } = await opt1b.json();
  const clientDataCreate1b = toBase64Url(
    JSON.stringify({ type: "webauthn.create", challenge: regOpts1b.challenge, origin: "https://qdii.youranzi.de" })
  );

  const ver1 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU1 },
      body: JSON.stringify({
        action: "passkey_reg_verify",
        clientDataJSON: clientDataCreate1b,
        attestationObject: mat.attObjB64u
      })
    }),
    env
  });
  assert.equal(ver1.status, 200);
  assert.ok(kv.store.has(`passkey:${mat.credIdB64u}`));

  // H3: 另一用户试图绑定同一凭据 ID -> 必须返回 409，不得覆盖 alice 的 passkey
  const opt2 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU2 },
      body: JSON.stringify({ action: "passkey_reg_options", label: "Attacker Key" })
    }),
    env
  });
  const { options: regOpts2 } = await opt2.json();
  const clientDataCreate2 = toBase64Url(
    JSON.stringify({ type: "webauthn.create", challenge: regOpts2.challenge, origin: "https://qdii.youranzi.de" })
  );
  const conflict = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieU2 },
      body: JSON.stringify({
        action: "passkey_reg_verify",
        clientDataJSON: clientDataCreate2,
        attestationObject: mat.attObjB64u
      })
    }),
    env
  });
  assert.equal(conflict.status, 409);
  assert.equal(JSON.parse(kv.store.get(`passkey:${mat.credIdB64u}`)).username, "alice");

  // M2: passkey_auth_options 零 KV 写入
  kv.resetPutCount();
  const authOptRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_options" })
    }),
    env
  });
  assert.equal(authOptRes.status, 200);
  assert.equal(kv.putCount, 0, "passkey_auth_options must NOT write to KV");
  const { options: authOpts } = await authOptRes.json();

  // 构造有效登录断言（signCount = 1）
  const signAssertion = async (challenge, signCount) => {
    const cData = toBase64Url(
      JSON.stringify({ type: "webauthn.get", challenge, origin: "https://qdii.youranzi.de" })
    );
    const cDataBytes = new TextEncoder().encode(
      JSON.stringify({ type: "webauthn.get", challenge, origin: "https://qdii.youranzi.de" })
    );
    const rpHash = await sha256("qdii.youranzi.de");
    const aData = concatBytes(
      rpHash,
      new Uint8Array([0x01]),
      new Uint8Array([
        (signCount >>> 24) & 0xff,
        (signCount >>> 16) & 0xff,
        (signCount >>> 8) & 0xff,
        signCount & 0xff
      ])
    );
    const signed = concatBytes(aData, await sha256(cDataBytes));
    const rawSig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, mat.keyPair.privateKey, signed)
    );
    const derSig = p1363ToDer(rawSig);
    return {
      clientDataJSON: bytesToBase64Url(cDataBytes),
      authenticatorData: bytesToBase64Url(aData),
      signature: bytesToBase64Url(derSig)
    };
  };

  const goodAssert = await signAssertion(authOpts.challenge, 1);
  const authVer1 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_verify", id: mat.credIdB64u, ...goodAssert })
    }),
    env
  });
  assert.equal(authVer1.status, 200);
  assert.ok(getCookiePair(authVer1, "qdii_session").startsWith("qdii_session="));

  // H3: 再次用相同的 signCount=1 登录 -> 拒绝 401（非单调递增）
  const authOpt2 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_options" })
    }),
    env
  });
  const { options: ao2 } = await authOpt2.json();
  const cloneAssert = await signAssertion(ao2.challenge, 1);
  const cloneRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_verify", id: mat.credIdB64u, ...cloneAssert })
    }),
    env
  });
  assert.equal(cloneRes.status, 401);

  // H3: 从 user.passkeys 移除后即使 passkey 键仍在也必须拒绝 401
  const aliceRec = JSON.parse(kv.store.get("user:alice"));
  aliceRec.passkeys = [];
  kv.store.set("user:alice", JSON.stringify(aliceRec));
  const authOpt3 = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_options" })
    }),
    env
  });
  const { options: ao3 } = await authOpt3.json();
  const unboundAssert = await signAssertion(ao3.challenge, 2);
  const unboundRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "passkey_auth_verify", id: mat.credIdB64u, ...unboundAssert })
    }),
    env
  });
  assert.equal(unboundRes.status, 401);
});

// ===== 5. M3: 邀请码并发核销准原子占位回读校验 =====
test("M3: concurrent invite code redemption allows at most one registration", async () => {
  const kv = makeMemoryKV(
    {
      invites_registry: JSON.stringify([
        { code: "RACE-CODE", status: "unused", created_by: "admin", used_by: "", used_at: "" }
      ])
    },
    { asyncDelay: true }
  );
  const env = { JWT_SECRET: "race-secret", ADMIN_USERS: "", AUTH_KV: kv };

  const [r1, r2] = await Promise.all([
    authPost({
      request: new Request("https://qdii.youranzi.de/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register", username: "racer_one", password: "Password123", code: "RACE-CODE" })
      }),
      env
    }),
    authPost({
      request: new Request("https://qdii.youranzi.de/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register", username: "racer_two", password: "Password123", code: "RACE-CODE" })
      }),
      env
    })
  ]);

  const statuses = [r1.status, r2.status].sort();
  assert.equal(statuses.filter((s) => s === 200).length, 1, `Expected exactly 1 success, got statuses ${statuses}`);
  const createdUsers = ["user:racer_one", "user:racer_two"].filter((k) => kv.store.has(k));
  assert.equal(createdUsers.length, 1, "Only one user should be created for the invite code");
});

// ===== 6. M4: OAuth PKCE 与回调 Set-Cookie（无 #oauth_token） =====
test("M4: OAuth uses PKCE S256 and callback sets HttpOnly session cookie without URL fragment token", async () => {
  const kv = makeMemoryKV();
  const env = {
    OAUTH_CLIENT_SECRET: "oauth-secret",
    JWT_SECRET: "jwt-secret",
    ADMIN_USERS: "lesun",
    AUTH_KV: kv
  };

  const initRes = await oauthGet({
    request: new Request("https://qdii.youranzi.de/api/auth/oauth"),
    env
  });
  assert.equal(initRes.status, 302);
  const loc = new URL(initRes.headers.get("Location"));
  assert.equal(loc.searchParams.get("code_challenge_method"), "S256");
  assert.ok(loc.searchParams.get("code_challenge"));
  const state = loc.searchParams.get("state");
  const stateCookie = getCookiePair(initRes, "qdii_oauth_state");
  const verifierCookie = getCookiePair(initRes, "qdii_oauth_verifier");
  assert.ok(stateCookie && verifierCookie);

  const origFetch = globalThis.fetch;
  let tokenReqBody = null;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("/oauth/token")) {
      tokenReqBody = JSON.parse(init.body);
      return new Response(JSON.stringify({ access_token: "acc-123" }), { status: 200 });
    }
    if (String(url).includes("/api/user")) {
      return new Response(JSON.stringify({ id: "1", name: "Lesun" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const cbRes = await callbackGet({
      request: new Request(`https://qdii.youranzi.de/api/auth/callback?code=code123&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: `${stateCookie}; ${verifierCookie}` }
      }),
      env
    });
    assert.equal(cbRes.status, 302);
    assert.equal(cbRes.headers.get("Location"), "https://qdii.youranzi.de/#home");
    assert.ok(!cbRes.headers.get("Location").includes("oauth_token"));
    assert.ok(tokenReqBody.code_verifier, "PKCE code_verifier must be sent to token endpoint");
    assert.equal(tokenReqBody.redirect_uri, "https://qdii.youranzi.de/api/auth/callback");

    const sessCookie = getCookiePair(cbRes, "qdii_session");
    assert.ok(sessCookie.startsWith("qdii_session="));

    // 验证已在 KV 创建最小 SSO 记录并可通过 /api/auth 校验
    const lesunRec = JSON.parse(kv.store.get("user:lesun"));
    assert.equal(lesunRec.auth_type, "sso");
    assert.equal(lesunRec.token_version, 1);

    const meRes = await authGet({
      request: new Request("https://qdii.youranzi.de/api/auth", { headers: { Cookie: sessCookie } }),
      env
    });
    assert.equal(meRes.status, 200);
    const meBody = await meRes.json();
    assert.equal(meBody.user.role, "admin");
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ===== 7. M5 & M6 & M7: settings 输入校验、脱敏回显、SITE_ORIGIN 固定、拆分密钥 =====
test("M5/M6/M7: settings validates barkUrl, masks secrets, pins SITE_ORIGIN, and splits cron secrets", async () => {
  const kv = makeMemoryKV({
    "user:admin1": JSON.stringify({
      username: "admin1",
      role: "admin",
      auth_type: "sso",
      token_version: 1,
      passkeys: []
    }),
    push_settings: JSON.stringify({
      barkUrl: "https://bark.youranzi.de/abcdef1234567890wxyz",
      barkKey: "mysecretkey9999",
      quotaEnabled: true,
      quotaTime: "09:30"
    })
  });
  const env = {
    JWT_SECRET: "settings-jwt-secret",
    ADMIN_USERS: "admin1",
    SITE_ORIGIN: "https://qdii.youranzi.de",
    CRON_HUB_API_SECRET: "hub-secret-A",
    CRON_CALLBACK_SECRET: "callback-secret-B",
    AUTH_KV: kv
  };

  // 通过 callback 方式或直接用 signToken 构造管理员 Cookie
  const { signToken } = await import("../lib/security.js");
  const adminTok = await signToken(
    { username: "admin1", role: "admin", tv: 1, auth_type: "sso", exp: Date.now() + 60000 },
    env.JWT_SECRET
  );
  const adminCookie = `qdii_session=${encodeURIComponent(adminTok)}`;

  const origFetch = globalThis.fetch;
  const hubCalls = [];
  globalThis.fetch = async (url, init) => {
    hubCalls.push({ url: String(url), method: init?.method || "GET", headers: init?.headers, body: init?.body });
    return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
  };

  try {
    // GET 脱敏 + Cache-Control: no-store + nosniff
    const getRes = await settingsGet({
      request: new Request("https://qdii.youranzi.de/api/settings", { headers: { Cookie: adminCookie } }),
      env
    });
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("Cache-Control"), "no-store");
    assert.equal(getRes.headers.get("X-Content-Type-Options"), "nosniff");
    const getBody = await getRes.json();
    assert.equal(getBody.settings.barkUrl, "https://bark.youranzi.de/abc****xyz");
    assert.equal(getBody.settings.barkKey, "mys****999");
    assert.equal(hubCalls[0].headers.Authorization, "Bearer hub-secret-A");

    // POST 拒绝 http:// 与非白名单主机
    const badProto = await settingsPost({
      request: new Request("https://preview.pages.dev/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ barkUrl: "http://bark.youranzi.de/testkey" })
      }),
      env
    });
    assert.equal(badProto.status, 400);

    const badHost = await settingsPost({
      request: new Request("https://preview.pages.dev/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ barkUrl: "https://evil.attacker.com/testkey" })
      }),
      env
    });
    assert.equal(badHost.status, 400);

    // POST 从预览域发起时，cronUrl 仍固定使用 SITE_ORIGIN，且调度头用 CRON_CALLBACK_SECRET、调 hub 用 CRON_HUB_API_SECRET
    hubCalls.length = 0;
    const okPost = await settingsPost({
      request: new Request("https://preview-123.pages.dev/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({
          barkUrl: "", // 留空保持原已保存的 barkUrl
          quotaEnabled: true,
          quotaTime: "09:30"
        })
      }),
      env
    });
    assert.equal(okPost.status, 200);
    const saved = JSON.parse(kv.store.get("push_settings"));
    assert.equal(saved.barkUrl, "https://bark.youranzi.de/abcdef1234567890wxyz");
    const putCalls = hubCalls.filter((c) => c.method === "PUT");
    assert.equal(putCalls.length, 3);
    for (const c of putCalls) {
      assert.equal(c.headers.Authorization, "Bearer hub-secret-A");
      const body = JSON.parse(c.body);
      assert.equal(body.httpUrl, "https://qdii.youranzi.de/api/cron");
      assert.equal(JSON.parse(body.httpHeaders).Authorization, "Bearer callback-secret-B");
    }

    // M6: 缺失 CRON_CALLBACK_SECRET 时 fail-closed 500
    const missingSecretRes = await settingsPost({
      request: new Request("https://qdii.youranzi.de/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: adminCookie },
        body: JSON.stringify({ quotaEnabled: true })
      }),
      env: { ...env, CRON_CALLBACK_SECRET: "" }
    });
    assert.equal(missingSecretRes.status, 500);

    // M6: /api/cron 仅认 CRON_CALLBACK_SECRET（拒绝旧 INTERNAL_SECRET / hub secret）
    const badCron = await cronPost({
      request: new Request("https://qdii.youranzi.de/api/cron", {
        method: "POST",
        headers: { Authorization: "Bearer hub-secret-A", "Content-Type": "application/json" },
        body: JSON.stringify({ taskId: "qdii-push-quota" })
      }),
      env
    });
    assert.equal(badCron.status, 401);
    assert.equal(badCron.headers.get("Cache-Control"), "no-store");
    assert.equal(badCron.headers.get("X-Content-Type-Options"), "nosniff");
  } finally {
    globalThis.fetch = origFetch;
  }
});
