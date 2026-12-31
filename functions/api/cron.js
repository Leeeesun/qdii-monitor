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

const NEWS_UA = "Mozilla/5.0";

function trimCloseExcerpt(raw, maxLen = 300) {
  let text = String(raw || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > maxLen) {
    const cut = text.slice(0, maxLen);
    text = cut.includes("。") ? cut.slice(0, cut.lastIndexOf("。") + 1) : cut + "…";
  }
  return text;
}

// 主源：新浪财经·环球市场播报（美股滚动 API lid=2518），纯脚本零 token
async function fetchSinaClose(todayBj) {
  try {
    const res = await fetch(
      "https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2518&k=&num=50&page=1",
      { headers: { "User-Agent": NEWS_UA }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const list = data?.result?.data;
    if (!Array.isArray(list)) return null;

    const found = list.find((it) => {
      if (!it?.title || !it?.ctime || !it?.url) return false;
      const ctime = Number(it.ctime);
      if (!Number.isFinite(ctime)) return false;
      const d = new Date(ctime * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
      return d === todayBj && /^\d+月\d+日(美股)?收盘[：:]/.test(it.title);
    });
    if (!found) return null;

    let excerpt = found.intro || "";
    try {
      const artRes = await fetch(found.url, {
        headers: { "User-Agent": NEWS_UA },
        signal: AbortSignal.timeout(8000),
      });
      if (artRes.ok) {
        const html = await artRes.text();
        const m = html.match(/id=["']artibody["'][^>]*>([\s\S]*?)<div class=["'](?:article-editor|appendQr|hqimg)/i);
        if (m) {
          const paras = [...m[1].matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
            .map((x) => x[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim())
            .filter((x) => x && !/^(【相关阅读】|专题：|责任编辑|海量资讯)/.test(x));
          if (paras.length) excerpt = paras.join("");
        }
      }
    } catch {}

    return {
      source: "新浪美股",
      title: found.title,
      excerpt: trimCloseExcerpt(excerpt),
      url: found.wapurl || found.url,
    };
  } catch {
    return null;
  }
}

// 备源：东方财富·全球频道（column=351，覆盖「全球市场」与转载「美股收盘」）
async function fetchEastmoneyClose(todayBj) {
  try {
    const res = await fetch(
      "https://np-listapi.eastmoney.com/comm/web/getNewsByColumns?client=web&biz=web_news_col&column=351&order=1&needInteractData=0&page_index=1&page_size=50&req_trace=1",
      { headers: { "User-Agent": NEWS_UA }, signal: AbortSignal.timeout(8000) }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const list = data?.data?.list;
    if (!Array.isArray(list)) return null;

    const isToday = (it) => typeof it?.showTime === "string" && it.showTime.slice(0, 10) === todayBj;
    const found =
      list.find((it) => isToday(it) && /^全球市场[：:]/.test(it.title || "") && (it.title || "").includes("美股")) ||
      list.find((it) => isToday(it) && /^美股收盘[：:]/.test(it.title || ""));
    if (!found || !found.url) return null;

    let excerpt = String(found.summary || "").replace(/^【全球市场】\s*/, "");
    try {
      const artRes = await fetch(found.url, {
        headers: { "User-Agent": NEWS_UA },
        signal: AbortSignal.timeout(8000),
      });
      if (artRes.ok) {
        const html = await artRes.text();
        const idx = html.indexOf('id="ContentBody"');
        if (idx >= 0) {
          const slice = html.slice(idx, idx + 8000);
          const paras = [...slice.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
            .map((x) => x[1].replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim())
            .filter((x) => x && !/^(（文章来源|责任编辑|全新妙想|点击查看|【全球市场】|东财图解)/.test(x));
          if (paras.length) excerpt = paras.join("");
        }
      }
    } catch {}

    return {
      source: "东方财富",
      title: found.title,
      excerpt: trimCloseExcerpt(excerpt),
      url: found.url,
    };
  } catch {
    return null;
  }
}

// 美股收盘稿统一入口：新浪美股主源 + 东方财富备源，抓不到静默返回 null
async function fetchMarketClose() {
  const todayBj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  return (await fetchSinaClose(todayBj)) || (await fetchEastmoneyClose(todayBj));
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

      const closeNews = await fetchMarketClose();
      const newsText = closeNews
        ? `\n\n${closeNews.source}：${closeNews.title}${closeNews.excerpt ? "\n" + closeNews.excerpt : ""}\n${closeNews.url}`
        : "";
      await sendBark(settings, "美股大盘与情绪日报", (String(summaryText).slice(0, 450) + newsText).slice(0, 1200));
      return Response.json({ ok: true, msg: "已推送 Bark：美股收盘日报" });
    }

    return Response.json({ ok: false, msg: `未知任务 ID: ${taskId}` }, { status: 400 });
  } catch (e) {
    return Response.json({ ok: false, msg: String(e?.message || e) }, { status: 500 });
  }
}
