import { fetchMarketCloseRecent, getTodayBj } from "../_lib/market-close.js";

const EDGE_CACHE_TTL_SECONDS = 1800;

function getEdgeCache() {
  try {
    if (typeof caches !== "undefined" && caches && caches.default) {
      return caches.default;
    }
  } catch {}
  return null;
}

export async function onRequestGet(context = {}) {
  const todayBj = getTodayBj();
  const cache = getEdgeCache();
  const cacheKey = new Request(`https://qdii-cache.internal/api/market-close?date=${todayBj}`, {
    method: "GET",
  });

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const body = await hit.text();
        return new Response(body, {
          status: 200,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "public, max-age=300, s-maxage=600",
          },
        });
      }
    } catch {}
  }

  const item = await fetchMarketCloseRecent(todayBj).catch(() => null);
  const payload = JSON.stringify({ ok: true, date: todayBj, item: item || null });

  // 有稿时允许短期缓存（EdgeOne/浏览器最多 10 分钟、CF 边缘 30 分钟）；无稿或失败严禁缓存，防止 EdgeOne 锁死空态
  if (item && cache) {
    const cacheRes = new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${EDGE_CACHE_TTL_SECONDS}`,
      },
    });
    const writePromise = cache.put(cacheKey, cacheRes).catch(() => {});
    if (typeof context.waitUntil === "function") {
      context.waitUntil(writePromise);
    } else {
      await writePromise;
    }
  }

  return new Response(payload, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": item
        ? "public, max-age=300, s-maxage=600"
        : "no-store, no-cache, must-revalidate",
    },
  });
}
