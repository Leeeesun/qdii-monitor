import {
  apiJson,
  getAuthedContext,
  maskBarkUrl,
  maskSecretSegment,
  safeJsonParse,
  validateBarkUrl,
  validateSiteOrigin
} from "../../lib/security.js";

const TASK_DEFS = {
  "qdii-push-quota": {
    name: "QDII 推送 - 额度变化",
    defaultHour: 9,
    defaultMinute: 30,
    defaultDays: [1, 2, 3, 4, 5],
    defaultHolidayMode: "cn_workday"
  },
  "qdii-push-premium": {
    name: "QDII 推送 - 场内高溢价",
    defaultHour: 10,
    defaultMinute: 0,
    defaultDays: [1, 2, 3, 4, 5],
    defaultHolidayMode: "cn_workday"
  },
  "qdii-push-market": {
    name: "QDII 推送 - 美股收盘",
    defaultHour: 6,
    defaultMinute: 45,
    defaultDays: [2, 3, 4, 5, 6],
    defaultHolidayMode: "none"
  }
};

// 推送配置涉及 Bark 密钥与调度中心任务，必须是已登录的超级管理员才能读写。
async function getAuthedAdmin(request, env) {
  const ctx = await getAuthedContext(request, env);
  if (!ctx || !ctx.user || ctx.user.role !== "admin") return null;
  return ctx.user;
}

function parseTimeStr(str, fallbackH, fallbackM) {
  const m = String(str || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hour: fallbackH, minute: fallbackM };
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const rawMin = Math.min(59, Math.max(0, Number(m[2])));
  const minute = [0, 15, 30, 45].includes(rawMin) ? rawMin : Math.floor(rawMin / 15) * 15;
  return { hour, minute };
}

function formatTimeStr(hour, minute) {
  return `${String(hour ?? 9).padStart(2, "0")}:${String(minute ?? 0).padStart(2, "0")}`;
}

function normalizeTimeInput(raw, fallback) {
  const m = String(raw || "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Math.min(23, Math.max(0, Number(m[1])));
  const min = Math.min(59, Math.max(0, Number(m[2])));
  return formatTimeStr(h, min);
}

function sanitizeTemplate(raw, maxLen = 1000) {
  if (raw === undefined || raw === null) return "";
  return String(raw).slice(0, maxLen);
}

async function fetchHubTasks(env) {
  const hubSecret = String(env.CRON_HUB_API_SECRET || "").trim();
  if (!hubSecret) {
    throw new Error("未配置 CRON_HUB_API_SECRET");
  }
  const base = (env.CRON_HUB_BASE || "https://cron.youranzi.de").replace(/\/+$/, "");
  const res = await fetch(`${base}/api/internal/tasks?prefix=qdii-push-`, {
    headers: { Authorization: `Bearer ${hubSecret}` },
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) return {};
  const data = await res.json();
  const map = {};
  for (const t of data.tasks || []) map[t.id] = t;
  return map;
}

async function upsertHubTask(env, taskId, payload) {
  const hubSecret = String(env.CRON_HUB_API_SECRET || "").trim();
  if (!hubSecret) {
    throw new Error("未配置 CRON_HUB_API_SECRET");
  }
  const base = (env.CRON_HUB_BASE || "https://cron.youranzi.de").replace(/\/+$/, "");
  const res = await fetch(`${base}/api/internal/tasks/${encodeURIComponent(taskId)}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${hubSecret}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) {
    throw new Error(`同步 ${taskId} 失败 (${res.status})`);
  }
  return res.json();
}

export async function onRequestGet({ request, env }) {
  const admin = await getAuthedAdmin(request, env);
  if (!admin) {
    return apiJson({ ok: false, message: "未登录或无管理员权限" }, 401);
  }
  if (!env.AUTH_KV) {
    return apiJson({ ok: false, message: "未绑定 AUTH_KV" }, 500);
  }

  const raw = await env.AUTH_KV.get("push_settings");
  const defaultLocal = {
    barkUrl: "",
    barkKey: "",
    premiumThreshold: 3,
    quotaEnabled: false,
    quotaTime: "09:30",
    quotaTemplate: "",
    premiumEnabled: false,
    premiumTime: "10:00",
    premiumTemplate: "",
    marketEnabled: false,
    marketTime: "06:45",
    marketTemplate: ""
  };
  let local = { ...defaultLocal };
  if (raw) {
    const parsed = safeJsonParse(raw, null);
    if (parsed && typeof parsed === "object") local = { ...defaultLocal, ...parsed };
  }

  // 从调度中心拉取最新时间与开关（以调度中心为唯一数据源）
  let warning = "";
  try {
    const hubMap = await fetchHubTasks(env);
    if (hubMap["qdii-push-quota"]) {
      const t = hubMap["qdii-push-quota"];
      local.quotaEnabled = Boolean(t.enabled);
      local.quotaTime = formatTimeStr(t.hour, t.minute);
    }
    if (hubMap["qdii-push-premium"]) {
      const t = hubMap["qdii-push-premium"];
      local.premiumEnabled = Boolean(t.enabled);
      local.premiumTime = formatTimeStr(t.hour, t.minute);
    }
    if (hubMap["qdii-push-market"]) {
      const t = hubMap["qdii-push-market"];
      local.marketEnabled = Boolean(t.enabled);
      local.marketTime = formatTimeStr(t.hour, t.minute);
    }
  } catch {
    warning = "读取调度中心失败，已显示本地缓存";
  }

  // M5: 对已保存的 barkUrl 与 barkKey 脱敏返回，绝不明文回显密钥
  const maskedSettings = {
    barkUrl: maskBarkUrl(local.barkUrl),
    barkKey: maskSecretSegment(local.barkKey),
    hasBarkUrl: Boolean(String(local.barkUrl || "").trim()),
    hasBarkKey: Boolean(String(local.barkKey || "").trim()),
    premiumThreshold: local.premiumThreshold ?? 3,
    quotaEnabled: Boolean(local.quotaEnabled),
    quotaTime: local.quotaTime || "09:30",
    quotaTemplate: local.quotaTemplate || "",
    premiumEnabled: Boolean(local.premiumEnabled),
    premiumTime: local.premiumTime || "10:00",
    premiumTemplate: local.premiumTemplate || "",
    marketEnabled: Boolean(local.marketEnabled),
    marketTime: local.marketTime || "06:45",
    marketTemplate: local.marketTemplate || ""
  };

  return apiJson(warning ? { ok: true, settings: maskedSettings, warning } : { ok: true, settings: maskedSettings });
}

export async function onRequestPost({ request, env }) {
  const admin = await getAuthedAdmin(request, env);
  if (!admin) {
    return apiJson({ ok: false, message: "未登录或无管理员权限" }, 401);
  }
  if (!env.AUTH_KV) {
    return apiJson({ ok: false, message: "未绑定 AUTH_KV" }, 500);
  }

  // M6: 拆分密钥且缺失时 fail-closed
  const hubSecret = String(env.CRON_HUB_API_SECRET || "").trim();
  const callbackSecret = String(env.CRON_CALLBACK_SECRET || "").trim();
  if (!hubSecret) {
    return apiJson({ ok: false, message: "未配置 CRON_HUB_API_SECRET" }, 500);
  }
  if (!callbackSecret) {
    return apiJson({ ok: false, message: "未配置 CRON_CALLBACK_SECRET" }, 500);
  }

  // M5: cronUrl 固定由环境变量 SITE_ORIGIN 生成，绝不信任请求 origin
  const siteCheck = validateSiteOrigin(env.SITE_ORIGIN);
  if (!siteCheck.ok) {
    return apiJson({ ok: false, message: siteCheck.message }, 500);
  }
  const cronUrl = `${siteCheck.origin}/api/cron`;

  let body;
  try {
    body = await request.json();
  } catch {
    return apiJson({ ok: false, message: "请求格式错误" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return apiJson({ ok: false, message: "请求体不能为空" }, 400);
  }

  // 读取已有配置，以支持前端留空/掩码时保留原有 Bark 凭证
  const existing = safeJsonParse(await env.AUTH_KV.get("push_settings"), {}) || {};

  // M5: 严格校验 barkUrl（仅允许 https 且主机在白名单内）
  const rawBarkUrl = typeof body.barkUrl === "string" ? body.barkUrl.trim() : "";
  let finalBarkUrl = String(existing.barkUrl || "").trim();
  if (body.clearBarkUrl === true) {
    finalBarkUrl = "";
  } else if (rawBarkUrl && !rawBarkUrl.includes("****")) {
    const check = validateBarkUrl(rawBarkUrl, env);
    if (!check.ok) {
      return apiJson({ ok: false, message: check.message }, 400);
    }
    finalBarkUrl = check.url;
  }

  const rawBarkKey = typeof body.barkKey === "string" ? body.barkKey.trim() : "";
  let finalBarkKey = String(existing.barkKey || "").trim();
  if (body.clearBarkKey === true) {
    finalBarkKey = "";
  } else if (rawBarkKey && !rawBarkKey.includes("****")) {
    if (rawBarkKey.length > 128 || /\s/.test(rawBarkKey)) {
      return apiJson({ ok: false, message: "Bark Key 格式无效" }, 400);
    }
    finalBarkKey = rawBarkKey;
  }

  const rawThreshold = body.premiumThreshold !== undefined ? Number(body.premiumThreshold) : Number(existing.premiumThreshold ?? 3);
  if (!Number.isFinite(rawThreshold) || rawThreshold < 0 || rawThreshold > 100) {
    return apiJson({ ok: false, message: "溢价阈值需在 0 到 100 之间" }, 400);
  }

  // 严格白名单字段落库，杜绝任意字段注入
  const nextSettings = {
    barkUrl: finalBarkUrl,
    barkKey: finalBarkKey,
    siteUrl: `${siteCheck.origin}/`,
    premiumThreshold: rawThreshold,
    quotaEnabled: Boolean(body.quotaEnabled),
    quotaTime: normalizeTimeInput(body.quotaTime, existing.quotaTime || "09:30"),
    quotaTemplate: sanitizeTemplate(body.quotaTemplate ?? existing.quotaTemplate ?? ""),
    premiumEnabled: Boolean(body.premiumEnabled),
    premiumTime: normalizeTimeInput(body.premiumTime, existing.premiumTime || "10:00"),
    premiumTemplate: sanitizeTemplate(body.premiumTemplate ?? existing.premiumTemplate ?? ""),
    marketEnabled: Boolean(body.marketEnabled),
    marketTime: normalizeTimeInput(body.marketTime, existing.marketTime || "06:45"),
    marketTemplate: sanitizeTemplate(body.marketTemplate ?? existing.marketTemplate ?? "")
  };

  if (body.staleThresholdHours !== undefined) {
    const sh = Number(body.staleThresholdHours);
    if (!Number.isFinite(sh) || sh <= 0 || sh > 168) {
      return apiJson({ ok: false, message: "staleThresholdHours 无效" }, 400);
    }
    nextSettings.staleThresholdHours = sh;
  } else if (existing.staleThresholdHours !== undefined) {
    nextSettings.staleThresholdHours = existing.staleThresholdHours;
  }

  const authHeaderJson = JSON.stringify({ Authorization: `Bearer ${callbackSecret}` });

  // 1. 业务配置写入 AUTH_KV
  await env.AUTH_KV.put("push_settings", JSON.stringify(nextSettings));

  // 2. 定时规则与开关同步到 cron.youranzi.de
  const syncList = [
    { id: "qdii-push-quota", enabled: nextSettings.quotaEnabled, time: nextSettings.quotaTime },
    { id: "qdii-push-premium", enabled: nextSettings.premiumEnabled, time: nextSettings.premiumTime },
    { id: "qdii-push-market", enabled: nextSettings.marketEnabled, time: nextSettings.marketTime }
  ];

  const hubMap = await fetchHubTasks(env).catch(() => ({}));

  try {
    await Promise.all(
      syncList.map((item) => {
        const def = TASK_DEFS[item.id];
        const existingTask = hubMap[item.id];
        const { hour, minute } = parseTimeStr(item.time, def.defaultHour, def.defaultMinute);

        return upsertHubTask(env, item.id, {
          name: existingTask?.name || def.name,
          taskType: "http",
          httpMethod: "POST",
          httpUrl: cronUrl,
          httpHeaders: authHeaderJson,
          httpBody: JSON.stringify({ taskId: item.id }),
          timezone: existingTask?.timezone || "Asia/Shanghai",
          hour,
          minute,
          scheduleType: existingTask?.scheduleType || "weekly",
          days: existingTask?.days || def.defaultDays,
          interval: existingTask?.interval || 1,
          holidayMode: existingTask?.holidayMode || def.defaultHolidayMode,
          holidayCountries: existingTask?.holidayCountries || [],
          enabled: item.enabled
        });
      })
    );
  } catch (e) {
    return apiJson(
      { ok: false, message: `配置已保存，但同步调度中心失败：${String(e?.message || e)}` },
      502
    );
  }

  return apiJson({
    ok: true,
    message: "配置已保存并同步至调度中心",
    settings: {
      barkUrl: maskBarkUrl(nextSettings.barkUrl),
      barkKey: maskSecretSegment(nextSettings.barkKey),
      hasBarkUrl: Boolean(nextSettings.barkUrl),
      hasBarkKey: Boolean(nextSettings.barkKey)
    }
  });
}
