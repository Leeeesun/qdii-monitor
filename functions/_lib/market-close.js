const NEWS_UA = "Mozilla/5.0";

export function getTodayBj(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

// 最近 N 天的北京时间日期（含今天，降序）；页面接口周末/假期回退最近交易日稿用
export function getRecentDatesBj(todayBj = getTodayBj(), days = 4) {
  const base = Date.parse(`${todayBj}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) =>
    new Date(base - i * 86400000).toISOString().slice(0, 10)
  );
}

export function trimCloseExcerpt(raw, maxLen = 300) {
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
export async function fetchSinaClose(todayBj, allowedDates = null) {
  const dates = new Set(allowedDates || [todayBj]);
  let foundDate = null;
  try {
    let found = null;
    for (let page = 1; page <= 3 && !found; page++) {
      const res = await fetch(
        `https://feed.mix.sina.com.cn/api/roll/get?pageid=153&lid=2518&k=&num=50&page=${page}`,
        { headers: { "User-Agent": NEWS_UA }, signal: AbortSignal.timeout(8000) }
      );
      if (!res.ok) break;
      const data = await res.json();
      const list = data?.result?.data;
      if (!Array.isArray(list) || !list.length) break;
      found = list.find((it) => {
        if (!it?.title || !it?.ctime || !it?.url) return false;
        const ctime = Number(it.ctime);
        if (!Number.isFinite(ctime)) return false;
        const d = new Date(ctime * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10);
        if (!dates.has(d) || !/^\d+月\d+日(美股)?收盘[：:]/.test(it.title)) return false;
        foundDate = d;
        return true;
      });
    }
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
      date: foundDate,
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
export async function fetchEastmoneyClose(todayBj, allowedDates = null) {
  const dates = new Set(allowedDates || [todayBj]);
  try {
    const inDates = (it) => typeof it?.showTime === "string" && dates.has(it.showTime.slice(0, 10));
    let found = null;
    for (let page = 1; page <= 3 && !found; page++) {
      const res = await fetch(
        `https://np-listapi.eastmoney.com/comm/web/getNewsByColumns?client=web&biz=web_news_col&column=351&order=1&needInteractData=0&page_index=${page}&page_size=50&req_trace=1`,
        { headers: { "User-Agent": NEWS_UA }, signal: AbortSignal.timeout(8000) }
      );
      if (!res.ok) break;
      const data = await res.json();
      const list = data?.data?.list;
      if (!Array.isArray(list) || !list.length) break;
      // 列表按时间降序：先取最新日期，再在该日期内优先「全球市场」
      const candidates = list.filter(
        (it) =>
          inDates(it) &&
          ((/^全球市场[：:]/.test(it.title || "") && (it.title || "").includes("美股")) ||
            /^美股收盘[：:]/.test(it.title || ""))
      );
      if (candidates.length) {
        const latest = candidates[0].showTime.slice(0, 10);
        found =
          candidates.find(
            (it) =>
              it.showTime.slice(0, 10) === latest &&
              /^全球市场[：:]/.test(it.title || "") &&
              (it.title || "").includes("美股")
          ) || candidates[0];
      }
    }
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
      date: found.showTime.slice(0, 10),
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
export async function fetchMarketClose(todayBj = getTodayBj()) {
  return (await fetchSinaClose(todayBj)) || (await fetchEastmoneyClose(todayBj));
}

// 页面接口专用：允许最近 4 天内最新一篇（周末/美股假期显示最近交易日稿）；
// Bark 日报仍走 fetchMarketClose 只认当天，不会重复推旧稿
export async function fetchMarketCloseRecent(todayBj = getTodayBj(), days = 4) {
  const dates = getRecentDatesBj(todayBj, days);
  return (
    (await fetchSinaClose(todayBj, dates)) ||
    (await fetchEastmoneyClose(todayBj, dates))
  );
}
