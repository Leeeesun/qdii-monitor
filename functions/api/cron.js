const DEFAULT_QUOTA_TPL = "检测到 {count} 项额度变动：\n{details}";
const DEFAULT_PREMIUM_TPL = "发现 {count} 只场内 ETF 溢价偏高：\n{details}";
const DEFAULT_SITE_URL = "https://qdii.youranzi.de/";
const SNAPSHOT_TTL_MS = 7 * 24 * 3600 * 1000;
const SNAPSHOT_REFRESH_MS = 3 * 24 * 3600 * 1000;
const DEDUP_TTL_SECONDS = 600;
const DEFAULT_STALE_HOURS = 6;
const BARK_RETRY_DELAYS_MS = [1000, 2000];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const MD5_K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

function md5(str) {
  const bytes = new TextEncoder().encode(String(str));
  const len = bytes.length;
  const paddedLen = (((len + 8) >>> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, (len << 3) >>> 0, true);
  view.setUint32(paddedLen - 4, len >>> 29, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let offset = 0; offset < paddedLen; offset += 64) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let f, g;
      if (i < 16) {
        f = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        f = (D & B) | (~D & C);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = B ^ C ^ D;
        g = (3 * i + 5) & 15;
      } else {
        f = C ^ (B | ~D);
        g = (7 * i) & 15;
      }
      const x = (A + f + MD5_K[i] + view.getUint32(offset + (g << 2), true)) >>> 0;
      const s = MD5_S[i];
      A = D;
      D = C;
      C = B;
      B = (B + ((x << s) | (x >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 财联社美股收盘稿：调用官方 v1 电报 API（category=hk_us），最多翻 6 页找北京时间当天标题以「美股收盘」开头的稿件。
// 抓不到返回 null，不影响日报推送。零 token 纯抓取。
async function fetchClsClose() {
  try {
    const todayBj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const enc = new TextEncoder();
    let lastTime = "";
    let found = null;

    for (let page = 0; page < 6; page++) {
      const params = {
        app: "CailianpressWeb",
        category: "hk_us",
        last_time: lastTime,
        os: "web",
        refresh_type: "1",
        rn: "50",
        sv: "8.7.9",
      };
      const qs = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
      const sha1Buf = await crypto.subtle.digest("SHA-1", enc.encode(qs));
      const sha1Hex = Array.from(new Uint8Array(sha1Buf), (b) => b.toString(16).padStart(2, "0")).join("");
      const sign = md5(sha1Hex);
      const res = await fetch(`https://www.cls.cn/v1/roll/get_roll_list?${qs}&sign=${sign}`, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const list = data?.data?.roll_data;
      if (!Array.isArray(list) || !list.length) break;

      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        if (typeof item.title === "string" && item.title.startsWith("美股收盘") && item.id && item.ctime) {
          const d = new Date(item.ctime * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
          if (d === todayBj) {
            found = item;
            break;
          }
        }
      }
      if (found) break;

      const lastCtime = list[list.length - 1]?.ctime;
      if (!lastCtime) break;
      const lastDate = new Date(lastCtime * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
      if (lastDate < todayBj) break;
      lastTime = String(lastCtime);
    }

    if (!found) return null;
    let text = String(found.brief || found.content || "").replace(/<[^>]+>/g, "").trim();
    text = text.replace("【" + found.title + "】", "").replace(/^财联社\d+月\d+日电[，,]\s*/, "").trim();
    if (text.length > 300) {
      const cut = text.slice(0, 300);
      text = cut.includes("。") ? cut.slice(0, cut.lastIndexOf("。") + 1) : cut + "…";
    }
    return { title: found.title, excerpt: text, url: "https://m.cls.cn/detail/" + found.id };
  } catch {
    return null;
  }
}

function resolveBarkEndpoint(settings) {
  const rawBase = (String(settings?.barkUrl || "").trim() || "https://api.day.app").replace(/\/+$/, "");
  let u;
  try {
    u = new URL(rawBase);
  } catch {
    throw new Error("Bark 推送地址格式无效");
  }
  const parts = u.pathname.split("/").filter(Boolean);
  const pathKey = parts.length >= 1 && parts[0].toLowerCase() !== "push" ? parts[0] : "";
  const cfgKey = String(settings?.barkKey || "").trim();
  // 统一以 new URL(baseUrl).origin 作为推送主机，避免 barkUrl 含路径且 barkKey 非空时拼出 /NEWKEY/push；
  // 若 barkUrl 中显式带有设备 Key 路径段，则优先采用该路径 Key（兼容前端仅提供 barkUrl 输入框的场景）。
  const key = pathKey || cfgKey;
  if (!key) throw new Error("未配置 Bark 密钥");
  return {
    endpoint: `${u.origin}/push`,
    deviceKey: key
  };
}

async function sendBark(settings, title, body, opts = {}) {
  const { endpoint, deviceKey } = resolveBarkEndpoint(settings);
  const retryDelays = Array.isArray(opts.retryDelays) ? opts.retryDelays : BARK_RETRY_DELAYS_MS;
  const clickUrl = String(opts.url || settings?.siteUrl || DEFAULT_SITE_URL).trim() || DEFAULT_SITE_URL;
  const payload = JSON.stringify({
    device_key: deviceKey,
    title,
    body,
    group: "QDII监控",
    url: clickUrl
  });

  let lastErr = null;
  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: payload,
        signal: AbortSignal.timeout(10000)
      });
      if (res.ok) return;
      const txt = await res.text().catch(() => "");
      const err = new Error(`Bark 返回 ${res.status}: ${txt.slice(0, 120)}`);
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable) {
        err.nonRetryable = true;
        throw err;
      }
      if (attempt === retryDelays.length) {
        throw err;
      }
      lastErr = err;
    } catch (e) {
      lastErr = e;
      if (e?.nonRetryable || attempt === retryDelays.length) throw lastErr;
    }
    const delay = Number(retryDelays[attempt] ?? 1000);
    if (delay > 0) await sleep(delay);
  }
  throw lastErr || new Error("Bark 推送失败");
}

async function fetchStaticJson(env, origin, path) {
  const url = `${origin}${path}`;
  let res;
  // 优先直读 Cloudflare Pages 当前部署静态资产，完全绕过 3600s 边缘 Cache Rule
  if (env?.ASSETS && typeof env.ASSETS.fetch === "function") {
    res = await env.ASSETS.fetch(new Request(url, { method: "GET" }));
  } else {
    res = await fetch(url, { cache: "no-cache", signal: AbortSignal.timeout(10000) });
  }
  if (!res.ok) throw new Error(`读取 ${path.replace(/^\/data\//, "")} 失败 (${res.status})`);
  return res.json();
}

function checkFreshnessWarning(updatedAt, nowMs = Date.now(), maxStaleHours = DEFAULT_STALE_HOURS) {
  const raw = String(updatedAt || "").trim();
  if (!raw) return " [告警: funds.json 缺少 updated_at]";
  const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const iso = hasTz ? normalized : `${normalized}+08:00`;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return ` [告警: updated_at 格式异常(${raw})]`;
  const ageHours = (nowMs - ts) / 3600000;
  if (ageHours > maxStaleHours) {
    return ` [告警: funds.json 已滞后 ${ageHours.toFixed(1)} 小时 (updated_at=${raw})]`;
  }
  return "";
}

function normalizeQuotaKey(text, num) {
  const raw = String(text ?? "").trim();
  if (!raw || raw === "—" || raw === "-" || raw === "--") {
    if (num === null || num === undefined) return "NONE";
  }
  const stripped = raw
    .replace(/[（(](?:见公告|其他平台|据公告)[)）]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!stripped || stripped === "—" || stripped === "-" || stripped === "--") return "NONE";
  if (stripped.includes("暂停") || stripped === "0 元" || stripped === "0元") return "SUSPEND";
  if (stripped.includes("不限额") || num === 999999999) return "UNLIMITED";
  if (stripped === "限大额" || stripped === "未知") return "LIMITED_UNKNOWN";

  const m = stripped.match(/^([\d,]+(?:\.\d+)?)\s*元$/);
  if (m) {
    const parsed = Number(m[1].replace(/,/g, ""));
    if (Number.isFinite(parsed)) {
      if (parsed === 0) return "SUSPEND";
      return `AMT:${parsed}`;
    }
  }
  if (typeof num === "number" && Number.isFinite(num)) {
    if (num === 0) return "SUSPEND";
    if (num >= 999999999) return "UNLIMITED";
    if (num > 0) return `AMT:${num}`;
  }
  return stripped;
}

function mergeQuotaSnapshot(prevMap, currMap, nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const merged = {};
  if (prevMap && typeof prevMap === "object" && !Array.isArray(prevMap)) {
    for (const [code, val] of Object.entries(prevMap)) {
      if (code in currMap) continue;
      if (typeof val === "string") {
        const parts = val.split(" | ");
        merged[code] = {
          agency: parts[0] ?? "",
          direct: parts[1] ?? "",
          lastSeen: nowIso
        };
      } else if (val && typeof val === "object") {
        const seenMs = val.lastSeen ? Date.parse(val.lastSeen) : NaN;
        if (Number.isFinite(seenMs) && nowMs - seenMs > SNAPSHOT_TTL_MS) {
          continue;
        }
        merged[code] = Number.isFinite(seenMs) ? val : { ...val, lastSeen: nowIso };
      }
    }
  }
  for (const [code, val] of Object.entries(currMap)) {
    merged[code] = { ...val, lastSeen: val.lastSeen || nowIso };
  }
  return merged;
}

function renderQuotaTemplate(template, count, details) {
  const tpl = String(template || "").trim() || DEFAULT_QUOTA_TPL;
  return tpl
    .replaceAll("{count}", String(count))
    .replaceAll("{details}", details);
}

function renderPremiumTemplate(template, count, details) {
  const tpl = String(template || "").trim();
  if (!tpl) return details;
  return tpl
    .replaceAll("{count}", String(count))
    .replaceAll("{details}", details);
}

function renderMarketTemplate(template, vars) {
  const tpl = String(template || "").trim();
  if (!tpl) return "";
  let out = tpl;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{${k}}`, String(v ?? "—"));
  }
  return out;
}

function shouldPersistUnchangedSnapshot(prevMap, currMap, nextMap, nowMs = Date.now()) {
  if (!prevMap || typeof prevMap !== "object") return true;
  const prevKeys = Object.keys(prevMap);
  const nextKeys = Object.keys(nextMap);
  if (prevKeys.length !== nextKeys.length) return true;
  for (const code of nextKeys) {
    if (!(code in prevMap)) return true;
    const prev = prevMap[code];
    if (typeof prev === "string" || !prev || typeof prev !== "object") return true;
    if (code in currMap) {
      const curr = currMap[code];
      if (
        String(prev.agency ?? "") !== String(curr.agency ?? "") ||
        String(prev.direct ?? "") !== String(curr.direct ?? "") ||
        (prev.agencyNum ?? null) !== (curr.agencyNum ?? null) ||
        (prev.directNum ?? null) !== (curr.directNum ?? null)
      ) {
        return true;
      }
      const seenMs = prev.lastSeen ? Date.parse(prev.lastSeen) : NaN;
      if (!Number.isFinite(seenMs) || nowMs - seenMs > SNAPSHOT_REFRESH_MS) {
        return true;
      }
    }
  }
  return false;
}

async function sha256Hex(str) {
  const bytes = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function onRequestPost({ request, env }) {
  const secret = String(env.INTERNAL_SECRET || "").trim();
  const auth = request.headers.get("Authorization") || "";
  if (!secret || auth !== `Bearer ${secret}`) {
    return Response.json({ ok: false, msg: "Unauthorized" }, { status: 401 });
  }
  if (!env.AUTH_KV) {
    return Response.json({ ok: false, msg: "未绑定 AUTH_KV" }, { status: 500 });
  }

  const payload = await request.json().catch(() => ({}));
  const taskId = payload.taskId || "qdii-push-quota";
  const rawSettings = await env.AUTH_KV.get("push_settings");
  if (!rawSettings) {
    return Response.json({ ok: true, msg: "尚未在网页端保存推送配置，跳过" });
  }
  let settings;
  try {
    settings = JSON.parse(rawSettings);
  } catch {
    return Response.json({ ok: false, msg: "push_settings 配置格式损坏" }, { status: 500 });
  }
  if (!settings || typeof settings !== "object") {
    return Response.json({ ok: false, msg: "push_settings 配置无效" }, { status: 500 });
  }
  const origin = new URL(request.url).origin;

  try {
    // 1. 额度变化检查（读取 data.nasdaq + data.sp500 中的 agency_limit_text / direct_limit_text）
    if (taskId === "qdii-push-quota") {
      if (settings.quotaEnabled === false) {
        return Response.json({ ok: true, msg: "额度变化提醒已关闭，跳过" });
      }
      const data = await fetchStaticJson(env, origin, "/data/funds.json");
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const staleHours = Number(settings.staleThresholdHours ?? env.DATA_STALE_HOURS ?? DEFAULT_STALE_HOURS);
      const freshnessWarn = checkFreshnessWarning(
        data?.updated_at,
        nowMs,
        Number.isFinite(staleHours) && staleHours > 0 ? staleHours : DEFAULT_STALE_HOURS
      );
      const offFunds = Array.isArray(data)
        ? data
        : [
            ...(Array.isArray(data?.nasdaq) ? data.nasdaq.map(x => ({ ...x, _pool: "纳指" })) : []),
            ...(Array.isArray(data?.sp500) ? data.sp500.map(x => ({ ...x, _pool: "标普" })) : []),
            ...(Array.isArray(data?.funds) ? data.funds : []),
            ...(Array.isArray(data?.list) ? data.list : [])
          ];

      const prevRaw = await env.AUTH_KV.get("snapshot_quota");
      let prevMap = null;
      if (prevRaw) {
        try {
          const parsed = JSON.parse(prevRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) prevMap = parsed;
        } catch {}
      }
      const currMap = {};
      const changes = [];

      // 分渠道比对：先归一化等价文案，只报实质变动的渠道，并标明直销/代销
      for (const f of offFunds) {
        if (!f || typeof f !== "object") continue;
        const code = f.code || f.id || f.name;
        const agencyQ = String(f.agency_limit_text ?? f.quota ?? f.limit ?? f.status ?? "");
        const directQ = String(f.direct_limit_text ?? "");
        const agencyNum = typeof f.agency_limit_num === "number" ? f.agency_limit_num : null;
        const directNum = typeof f.direct_limit_num === "number" ? f.direct_limit_num : null;
        if (!code) continue;
        currMap[code] = {
          agency: agencyQ,
          direct: directQ,
          agencyNum,
          directNum,
          lastSeen: nowIso
        };
        if (!prevMap || !(code in prevMap)) continue;
        const prev = prevMap[code];
        // 兼容旧版快照（旧版是 "代销 | 直销" 字符串）
        let prevAgency = "";
        let prevDirect = "";
        let prevAgencyNum;
        let prevDirectNum;
        if (typeof prev === "string") {
          const parts = prev.split(" | ");
          prevAgency = parts[0] ?? "";
          prevDirect = parts[1] ?? "";
        } else if (prev && typeof prev === "object") {
          prevAgency = String(prev.agency ?? "");
          prevDirect = String(prev.direct ?? "");
          if (typeof prev.agencyNum === "number") prevAgencyNum = prev.agencyNum;
          if (typeof prev.directNum === "number") prevDirectNum = prev.directNum;
        }
        const name = f.name || code;
        const show = (v) => (v === "" ? "—" : v);
        if (normalizeQuotaKey(prevAgency, prevAgencyNum) !== normalizeQuotaKey(agencyQ, agencyNum)) {
          changes.push(`${name}(${code}) 代销：${show(prevAgency)} -> ${show(agencyQ)}`);
        }
        if (normalizeQuotaKey(prevDirect, prevDirectNum) !== normalizeQuotaKey(directQ, directNum)) {
          changes.push(`${name}(${code}) 直销：${show(prevDirect)} -> ${show(directQ)}`);
        }
      }

      if (!Object.keys(currMap).length) {
        return Response.json({ ok: true, msg: `funds.json 无有效基金数据，跳过${freshnessWarn}` });
      }

      const nextMap = mergeQuotaSnapshot(prevMap, currMap, nowMs);

      if (!prevMap) {
        await env.AUTH_KV.put("snapshot_quota", JSON.stringify(nextMap));
        return Response.json({ ok: true, msg: `首次初始化额度快照（共 ${Object.keys(currMap).length} 只基金），下次起监测变动${freshnessWarn}` });
      }
      if (!changes.length) {
        if (shouldPersistUnchangedSnapshot(prevMap, currMap, nextMap, nowMs)) {
          await env.AUTH_KV.put("snapshot_quota", JSON.stringify(nextMap));
        }
        return Response.json({ ok: true, msg: `本次检查无额度变化，未推送${freshnessWarn}` });
      }

      // 短期防重：基于 updated_at + 变动明细哈希写短期标记，防 KV 最终一致性窗口内重试双推
      const dedupHash = await sha256Hex(`${String(data?.updated_at || "")}\n${changes.join("\n")}`);
      const dedupKey = `dedup_quota:${dedupHash.slice(0, 24)}`;
      const dupMarker = await env.AUTH_KV.get(dedupKey);
      if (dupMarker) {
        return Response.json({ ok: true, msg: `短期内已推送相同变动，防重跳过${freshnessWarn}` });
      }

      const details = changes.slice(0, 12).join("\n") + (changes.length > 12 ? `\n...另有 ${changes.length - 12} 项变化，请打开监控台查看` : "");
      const content = renderQuotaTemplate(settings.quotaTemplate, changes.length, details);
      await sendBark(settings, `QDII 限额变化提醒（${changes.length}项）`, content);
      await env.AUTH_KV.put(dedupKey, JSON.stringify({ updatedAt: data?.updated_at || "", sentAt: nowIso }), {
        expirationTtl: DEDUP_TTL_SECONDS
      });
      await env.AUTH_KV.put("snapshot_quota", JSON.stringify(nextMap));
      return Response.json({ ok: true, msg: `已推送 Bark：${changes.length} 项额度变动${freshnessWarn}` });
    }

    // 2. 场内高溢价检查（优先以 dynamic_premium 为准，夜盘修正生效时展示动静态对比与数据源）
    if (taskId === "qdii-push-premium") {
      if (settings.premiumEnabled === false) {
        return Response.json({ ok: true, msg: "场内高溢价提醒已关闭，跳过" });
      }
      const threshold = Number(settings.premiumThreshold ?? 3);
      const data = await fetchStaticJson(env, origin, "/data/funds.json");
      const etfs = Array.isArray(data) ? data : (data?.etfs || data?.funds || data?.list || []);

      const srcLabelMap = { yahoo: "Yahoo", eastmoney: "东方财富", finnhub: "Finnhub" };
      const alerts = [];
      let hasOvernight = false;
      for (const f of etfs) {
        if (!f || typeof f !== "object") continue;
        const rawDyn = f.dynamic_premium ?? f.premium ?? f.premiumRate ?? f.discount_rt;
        if (rawDyn === null || rawDyn === undefined || rawDyn === "") continue;
        const dynP = Number(rawDyn);
        if (!Number.isFinite(dynP) || dynP < threshold) continue;
        const rawStatic = f.static_premium ?? f.premium ?? f.premiumRate ?? f.discount_rt;
        const staticP = rawStatic !== null && rawStatic !== undefined && rawStatic !== "" ? Number(rawStatic) : NaN;
        if (f.overnight_applied && Number.isFinite(staticP)) {
          hasOvernight = true;
          const srcName = srcLabelMap[f.data_source] || f.data_source || "夜盘";
          alerts.push(`${f.name || f.code} (${f.code || ""}): 动态溢价 ${dynP.toFixed(2)}% / 静态 ${staticP.toFixed(2)}% [${srcName}]`);
        } else {
          alerts.push(`${f.name || f.code} (${f.code || ""}): 溢价 ${dynP.toFixed(2)}%`);
        }
      }

      if (!alerts.length) {
        return Response.json({ ok: true, msg: `无溢价 ≥ ${threshold}% 的场内 ETF，未推送` });
      }

      const title = hasOvernight
        ? `QDII 场内高溢价提醒 (≥${threshold}% · 夜盘修正)`
        : `QDII 场内高溢价提醒 (≥${threshold}%)`;
      const details = alerts.slice(0, 12).join("\n");
      const content = renderPremiumTemplate(settings.premiumTemplate, alerts.length, details);
      await sendBark(settings, title, content);
      return Response.json({ ok: true, msg: `已推送 Bark：${alerts.length} 只高溢价 ETF` });
    }

    // 3. 美股收盘播报（从 market.json 的 summary / sentiment / commentary 拼装可读摘要）
    if (taskId === "qdii-push-market") {
      if (settings.marketEnabled === false) {
        return Response.json({ ok: true, msg: "美股收盘播报已关闭，跳过" });
      }
      const m = await fetchStaticJson(env, origin, "/data/market.json");
      if (!m || typeof m !== "object") throw new Error("market.json 数据格式无效");
      const ndx = m.summary?.ndx;
      const spx = m.summary?.spx;
      const vix = m.summary?.vix;
      const fg = m.summary?.fear_greed;
      const lightLabel = m.sentiment?.overall_label || "";
      const headline = m.commentary?.headline || "";

      const parts = [];
      if (m.trade_date) parts.push(`交易日: ${m.trade_date}`);
      if (ndx?.close != null) {
        const chg = ndx.chg_pct != null ? ` (${ndx.chg_pct > 0 ? "+" : ""}${Number(ndx.chg_pct).toFixed(2)}%)` : "";
        parts.push(`纳指100: ${ndx.close}${chg}`);
      }
      if (spx?.close != null) {
        const chg = spx.chg_pct != null ? ` (${spx.chg_pct > 0 ? "+" : ""}${Number(spx.chg_pct).toFixed(2)}%)` : "";
        parts.push(`标普500: ${spx.close}${chg}`);
      }
      if (vix?.close != null) parts.push(`VIX: ${vix.close}`);
      if (fg?.score != null) parts.push(`恐慌贪婪: ${fg.score}`);
      if (lightLabel) parts.push(`信号: ${lightLabel}`);
      if (headline) parts.push(`摘要: ${headline}`);

      const ndxChgStr = ndx?.chg_pct != null
        ? `${ndx.chg_pct > 0 ? "+" : ""}${Number(ndx.chg_pct).toFixed(2)}%`
        : "—";
      const spxChgStr = spx?.chg_pct != null
        ? `${spx.chg_pct > 0 ? "+" : ""}${Number(spx.chg_pct).toFixed(2)}%`
        : "—";
      const customMarketBody = renderMarketTemplate(settings.marketTemplate, {
        ndx: ndx?.close ?? "—",
        chg: ndxChgStr,
        spx: spx?.close ?? "—",
        spx_chg: spxChgStr,
        vix: vix?.close ?? "—",
        fg: fg?.score ?? "—",
        light: lightLabel || "—",
        date: m.trade_date || m.date || "今日",
        headline: headline || "—"
      });
      const summaryText = customMarketBody || (parts.length
        ? parts.join(" · ")
        : (typeof m.summary === "string" ? m.summary : (m.text || `标普/纳指数据已更新 (${m.trade_date || m.date || "今日"})`)));

      const cls = await fetchClsClose();
      const clsText = cls ? "\n\n财联社：" + cls.title + (cls.excerpt ? "\n" + cls.excerpt : "") + "\n" + cls.url : "";
      await sendBark(settings, "美股大盘与情绪日报", (String(summaryText).slice(0, 450) + clsText).slice(0, 1200));
      return Response.json({ ok: true, msg: "已推送 Bark：美股收盘日报" });
    }

    return Response.json({ ok: false, msg: `未知任务 ID: ${taskId}` }, { status: 400 });
  } catch (e) {
    return Response.json({ ok: false, msg: String(e?.message || e) }, { status: 500 });
  }
}
