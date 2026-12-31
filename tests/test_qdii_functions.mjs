import test from "node:test";
import assert from "node:assert/strict";
import { onRequestPost as cronPost } from "../functions/api/cron.js";
import { onRequestGet as marketCloseGet } from "../functions/api/market-close.js";
import { onRequestPost as authPost } from "../functions/api/auth.js";
import { onRequestPost as settingsPost } from "../functions/api/settings.js";

function makeMemoryKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const puts = [];
  return {
    store,
    puts,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      puts.push(key);
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    }
  };
}

test("cron: zero-change quota check does NOT write KV when snapshot is fresh", async () => {
  const nowIso = new Date().toISOString();
  const kv = makeMemoryKV({
    push_settings: JSON.stringify({ quotaEnabled: true, barkUrl: "https://api.day.app/k" }),
    snapshot_quota: JSON.stringify({
      "019547": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: nowIso }
    })
  });
  const env = {
    INTERNAL_SECRET: "sec",
    AUTH_KV: kv,
    ASSETS: {
      async fetch() {
        return new Response(JSON.stringify({
          updated_at: "2026-12-24 09:30:00",
          nasdaq: [{ code: "019547", name: "测试", agency_limit_text: "暂停申购", direct_limit_text: "暂停申购", agency_limit_num: 0, direct_limit_num: 0 }]
        }), { status: 200 });
      }
    }
  };
  const req = new Request("https://qdii.youranzi.de/api/cron", {
    method: "POST",
    headers: { Authorization: "Bearer sec", "Content-Type": "application/json" },
    body: JSON.stringify({ taskId: "qdii-push-quota" })
  });
  const res = await cronPost({ request: req, env });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.ok, true);
  assert.equal(kv.puts.length, 0, "Zero-change check must not write KV");
});

test("cron: premiumTemplate and marketTemplate are rendered when configured", async () => {
  const barkCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes("sina.com.cn") || String(url).includes("eastmoney.com")) {
      return new Response("nope", { status: 404 });
    }
    barkCalls.push({ url, body: JSON.parse(init.body) });
    return new Response("ok", { status: 200 });
  };
  try {
    const kv = makeMemoryKV({
      push_settings: JSON.stringify({
        barkUrl: "https://api.day.app/testkey",
        premiumEnabled: true,
        premiumThreshold: 3,
        premiumTemplate: "自定义溢价[{count}]：\n{details}",
        marketEnabled: true,
        marketTemplate: "自定义大盘 NDX={ndx}({chg}) VIX={vix} FG={fg} LIGHT={light}"
      })
    });
    const env = {
      INTERNAL_SECRET: "sec",
      AUTH_KV: kv,
      ASSETS: {
        async fetch(req) {
          const p = new URL(req.url).pathname;
          if (p === "/data/funds.json") {
            return new Response(JSON.stringify({
              etfs: [{ code: "513100", name: "纳指ETF", dynamic_premium: 5.5, static_premium: 5.5 }]
            }), { status: 200 });
          }
          if (p === "/data/market.json") {
            return new Response(JSON.stringify({
              trade_date: "2026-12-23",
              summary: { ndx: { close: 21500, chg_pct: 1.25 }, vix: { close: 14.2 }, fear_greed: { score: 62 } },
              sentiment: { overall_label: "偏乐观" }
            }), { status: 200 });
          }
          return new Response("404", { status: 404 });
        }
      }
    };

    const r1 = await cronPost({
      request: new Request("https://qdii.youranzi.de/api/cron", {
        method: "POST",
        headers: { Authorization: "Bearer sec", "Content-Type": "application/json" },
        body: JSON.stringify({ taskId: "qdii-push-premium" })
      }),
      env
    });
    assert.equal(r1.status, 200);
    assert.match(barkCalls[0].body.body, /^自定义溢价\[1\]：\n纳指ETF/);

    const r2 = await cronPost({
      request: new Request("https://qdii.youranzi.de/api/cron", {
        method: "POST",
        headers: { Authorization: "Bearer sec", "Content-Type": "application/json" },
        body: JSON.stringify({ taskId: "qdii-push-market" })
      }),
      env
    });
    assert.equal(r2.status, 200);
    assert.equal(barkCalls[1].body.body, "自定义大盘 NDX=21500(+1.25%) VIX=14.2 FG=62 LIGHT=偏乐观");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("cron: market close uses Sina primary, falls back to Eastmoney, and omits silently on failure", async () => {
  const origFetch = globalThis.fetch;
  const todayBj = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const todayTs = Math.floor(Date.now() / 1000);
  const makeMarketEnv = () => ({
    INTERNAL_SECRET: "sec",
    AUTH_KV: makeMemoryKV({
      push_settings: JSON.stringify({
        barkUrl: "https://api.day.app/testkey",
        marketEnabled: true,
        marketTemplate: "大盘摘要"
      })
    }),
    ASSETS: {
      async fetch() {
        return new Response(JSON.stringify({
          trade_date: todayBj,
          summary: { ndx: { close: 21500, chg_pct: -0.5 } }
        }), { status: 200 });
      }
    }
  });
  const callMarket = (env) => cronPost({
    request: new Request("https://qdii.youranzi.de/api/cron", {
      method: "POST",
      headers: { Authorization: "Bearer sec", "Content-Type": "application/json" },
      body: JSON.stringify({ taskId: "qdii-push-market" })
    }),
    env
  });

  try {
    // 1. Sina primary hit
    let barkBodies = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("feed.mix.sina.com.cn")) {
        return new Response(JSON.stringify({
          result: {
            data: [{
              title: "12月31日美股收盘：美股三连跌",
              ctime: String(todayTs),
              url: "https://finance.sina.com.cn/stock/usstock/c/test.shtml",
              wapurl: "https://finance.sina.cn/usstock/mggd/test.d.html",
              intro: "fallback intro"
            }]
          }
        }), { status: 200 });
      }
      if (u.includes("finance.sina.com.cn/stock/usstock")) {
        return new Response(
          '<div id="artibody"><p>美股周二收跌，科技股领跌。</p><p>专题：聚焦美股</p><div class="article-editor"></div></div>',
          { status: 200 }
        );
      }
      if (u.includes("api.day.app")) {
        barkBodies.push(JSON.parse(init.body).body);
        return new Response("ok", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const r1 = await callMarket(makeMarketEnv());
    assert.equal(r1.status, 200);
    assert.equal(
      barkBodies[0],
      "大盘摘要\n\n新浪美股：12月31日美股收盘：美股三连跌\n美股周二收跌，科技股领跌。\nhttps://finance.sina.cn/usstock/mggd/test.d.html"
    );

    // 2. Sina fails -> Eastmoney fallback hit
    barkBodies = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("feed.mix.sina.com.cn")) return new Response("err", { status: 502 });
      if (u.includes("np-listapi.eastmoney.com")) {
        return new Response(JSON.stringify({
          data: {
            list: [{
              title: "全球市场：美股三大指数收跌 科技股走低",
              showTime: `${todayBj} 06:15:21`,
              url: "https://finance.eastmoney.com/a/test.html",
              summary: "【全球市场】摘要兜底"
            }]
          }
        }), { status: 200 });
      }
      if (u.includes("finance.eastmoney.com/a/test.html")) {
        return new Response(
          '<div id="ContentBody"><p>美股市场：三大指数全线收跌。</p><p>（文章来源：东方财富研究中心）</p></div>',
          { status: 200 }
        );
      }
      if (u.includes("api.day.app")) {
        barkBodies.push(JSON.parse(init.body).body);
        return new Response("ok", { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    };
    const r2 = await callMarket(makeMarketEnv());
    assert.equal(r2.status, 200);
    assert.equal(
      barkBodies[0],
      "大盘摘要\n\n东方财富：全球市场：美股三大指数收跌 科技股走低\n美股市场：三大指数全线收跌。\nhttps://finance.eastmoney.com/a/test.html"
    );

    // 3. Both fail -> silent omit
    barkBodies = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes("api.day.app")) {
        barkBodies.push(JSON.parse(init.body).body);
        return new Response("ok", { status: 200 });
      }
      throw new Error("network down");
    };
    const r3 = await callMarket(makeMarketEnv());
    assert.equal(r3.status, 200);
    assert.equal(barkBodies[0], "大盘摘要");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("auth: register writes PBKDF2 without outer salt, login works without outer salt, change_password writes PBKDF2", async () => {
  const kv = makeMemoryKV({
    invites_registry: JSON.stringify([{ code: "INV123", status: "unused" }])
  });
  const env = { JWT_SECRET: "jwt-sec-123", AUTH_KV: kv };

  // Register
  const regRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "register", username: "alice", password: "password123", code: "INV123" })
    }),
    env
  });
  const regBody = await regRes.json();
  assert.equal(regRes.status, 200);
  assert.equal(regBody.ok, true);
  const stored = JSON.parse(kv.store.get("user:alice"));
  assert.ok(stored.hash.startsWith("pbkdf2_sha256$100000$"), "register must store PBKDF2");
  assert.equal(stored.salt, undefined, "PBKDF2 record should not require outer salt");

  // Login with PBKDF2 record without outer salt
  const loginRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "login", username: "alice", password: "password123" })
    }),
    env
  });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.status, 200);
  assert.equal(loginBody.ok, true);

  // Change password without outer salt
  const chgRes = await authPost({
    request: new Request("https://qdii.youranzi.de/api/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${loginBody.token}` },
      body: JSON.stringify({ action: "change_password", old_password: "password123", new_password: "newpassword456" })
    }),
    env
  });
  const chgBody = await chgRes.json();
  assert.equal(chgRes.status, 200);
  assert.equal(chgBody.ok, true);
  const updated = JSON.parse(kv.store.get("user:alice"));
  assert.ok(updated.hash.startsWith("pbkdf2_sha256$100000$"));
  assert.equal(updated.salt, undefined);
});

test("settings: aborts sync with 502 if fetchHubTasks fails instead of overwriting schedules", async () => {
  const origFetch = globalThis.fetch;
  const calledMethods = [];
  globalThis.fetch = async (url, init) => {
    calledMethods.push(init?.method || "GET");
    return new Response("upstream down", { status: 503 });
  };
  try {
    // Mint a valid admin token via authPost register
    const kv = makeMemoryKV({
      invites_registry: JSON.stringify([{ code: "ADM1", status: "unused" }])
    });
    const env = { JWT_SECRET: "jwt-sec", INTERNAL_SECRET: "int-sec", AUTH_KV: kv, ADMIN_USERS: "lesun" };
    const reg = await authPost({
      request: new Request("https://qdii.youranzi.de/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "register", username: "lesun", password: "password123", code: "ADM1" })
      }),
      env
    });
    const { token } = await reg.json();

    const res = await settingsPost({
      request: new Request("https://qdii.youranzi.de/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ quotaEnabled: true, quotaTime: "09:30" })
      }),
      env
    });
    const body = await res.json();
    assert.equal(res.status, 502);
    assert.equal(body.ok, false);
    assert.deepEqual(calledMethods, ["GET"], "Must NOT call PUT upsertHubTask when hub fetch fails");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("market-close: serves Sina/Eastmoney close news with edge cache, and returns no-store null on failure", async () => {
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const cacheStore = new Map();
  globalThis.caches = {
    default: {
      async match(req) {
        const hit = cacheStore.get(typeof req === "string" ? req : req.url);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) {
        cacheStore.set(typeof req === "string" ? req : req.url, res.clone());
      }
    }
  };

  try {
    const todayTs = Math.floor(Date.now() / 1000);
    let upstreamCalls = 0;

    // 1. Both upstream fail -> 200 { ok: true, item: null }, no-store, does NOT populate cache
    globalThis.fetch = async () => {
      upstreamCalls += 1;
      return new Response("err", { status: 503 });
    };
    const rFail = await marketCloseGet({});
    assert.equal(rFail.status, 200);
    assert.match(rFail.headers.get("Cache-Control") || "", /no-store/);
    const bFail = await rFail.json();
    assert.equal(bFail.ok, true);
    assert.equal(bFail.item, null);
    assert.equal(cacheStore.size, 0, "Empty result must not be cached");

    // 2. Sina hit -> 200 with item + cacheable header; second request hits edge cache with 0 upstream fetches
    upstreamCalls = 0;
    globalThis.fetch = async (url) => {
      upstreamCalls += 1;
      const u = String(url);
      if (u.includes("feed.mix.sina.com.cn")) {
        return new Response(JSON.stringify({
          result: {
            data: [{
              title: "12月31日美股收盘：三大股指集体收跌",
              ctime: String(todayTs),
              url: "https://finance.sina.com.cn/stock/usstock/c/close.shtml",
              wapurl: "https://finance.sina.cn/usstock/mggd/close.d.html",
              intro: "美股周三收跌。"
            }]
          }
        }), { status: 200 });
      }
      return new Response('<div id="artibody"><p>美股周三小幅收跌，芯片股走弱。</p><div class="article-editor"></div></div>', { status: 200 });
    };
    const rHit = await marketCloseGet({});
    assert.equal(rHit.status, 200);
    assert.match(rHit.headers.get("Cache-Control") || "", /s-maxage=600/);
    const bHit = await rHit.json();
    assert.equal(bHit.ok, true);
    assert.equal(bHit.item.source, "新浪美股");
    assert.equal(bHit.item.title, "12月31日美股收盘：三大股指集体收跌");
    assert.equal(bHit.item.excerpt, "美股周三小幅收跌，芯片股走弱。");
    assert.equal(bHit.item.url, "https://finance.sina.cn/usstock/mggd/close.d.html");
    const callsAfterHit = upstreamCalls;
    assert.ok(callsAfterHit >= 1);

    const rCached = await marketCloseGet({});
    assert.equal(rCached.status, 200);
    const bCached = await rCached.json();
    assert.equal(bCached.item.title, bHit.item.title);
    assert.equal(upstreamCalls, callsAfterHit, "Cached response must not hit upstream again");
  } finally {
    globalThis.fetch = origFetch;
    globalThis.caches = origCaches;
  }
});
