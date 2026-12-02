import test from "node:test";
import assert from "node:assert/strict";
import { onRequestPost } from "../functions/api/cron.js";

function makeMemoryKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    }
  };
}

function makeEnv(fundsPayload, snapshotQuota) {
  const kv = makeMemoryKV({
    push_settings: JSON.stringify({
      quotaEnabled: true,
      barkUrl: "https://api.day.app/testkey123",
      siteUrl: "https://qdii.youranzi.de/"
    }),
    snapshot_quota: JSON.stringify(snapshotQuota)
  });

  return {
    CRON_CALLBACK_SECRET: "test-secret",
    AUTH_KV: kv,
    ASSETS: {
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/data/funds.json") {
          return new Response(JSON.stringify(fundsPayload), {
            status: 200,
            headers: { "Content-Type": "application/json" }
          });
        }
        return new Response("Not Found", { status: 404 });
      }
    }
  };
}

function makeBaselineSnapshot1201() {
  return {
    "019547": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "019548": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "015299": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "015300": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "018064": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "018065": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "018966": { agency: "暂停申购", direct: "暂停申购", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" },
    "539001": { agency: "10 元", direct: "50 元", agencyNum: 10, directNum: 50, lastSeen: "2026-12-01T01:30:00.000Z" },
    "030171": { agency: "0 元", direct: "0 元", agencyNum: 0, directNum: 0, lastSeen: "2026-12-01T01:30:00.000Z" }
  };
}

function makeFixedFundsPayload() {
  return {
    updated_at: "2026-12-02 09:30:31",
    nasdaq: [
      {
        code: "019547",
        name: "招商纳斯达克100ETF发起式联接(QDII)A",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-10-14"
      },
      {
        code: "019548",
        name: "招商纳斯达克100ETF发起式联接(QDII)C",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-10-14"
      },
      {
        code: "015299",
        name: "华夏纳斯达克100ETF发起式联接(QDII)A",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-08-07"
      },
      {
        code: "015300",
        name: "华夏纳斯达克100ETF发起式联接(QDII)C",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-08-07"
      },
      {
        code: "018966",
        name: "汇添富纳斯达克100ETF发起式联接(QDII)人民币A",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-09-24"
      },
      {
        code: "539001",
        name: "建信纳斯达克100指数(QDII)A人民币",
        status: "限大额",
        agency_limit_text: "10 元",
        agency_limit_num: 10,
        direct_limit_text: "50 元",
        direct_limit_num: 50,
        direct_source: "notice_diff",
        notice_date: "2026-08-19"
      },
      {
        code: "030171",
        name: "博时纳斯达克100ETF发起式联接(QDII)T人民币",
        status: "",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: ""
      }
    ],
    sp500: [
      {
        code: "018064",
        name: "华夏标普500ETF发起式联接(QDII)A(人民币)",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-08-07"
      },
      {
        code: "018065",
        name: "华夏标普500ETF发起式联接(QDII)C",
        status: "暂停申购",
        agency_limit_text: "暂停申购",
        agency_limit_num: 0,
        direct_limit_text: "暂停申购",
        direct_limit_num: 0,
        direct_source: "same_as_agency",
        notice_date: "2026-08-07"
      }
    ]
  };
}

test("12-01 baseline vs fixed data produces zero changes for 019547/019548 and Huaxia", async () => {
  const barkCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    barkCalls.push({ url, body: JSON.parse(init.body) });
    return new Response("ok", { status: 200 });
  };

  try {
    const env = makeEnv(makeFixedFundsPayload(), makeBaselineSnapshot1201());
    const req = new Request("https://qdii.youranzi.de/api/cron", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ taskId: "qdii-push-quota" })
    });
    const res = await onRequestPost({ request: req, env });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.match(body.msg, /本次检查无额度变化，未推送/);
    assert.equal(barkCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("12-01 baseline vs buggy 10-yuan direct data reproduces the 2-item false push", async () => {
  const barkCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    barkCalls.push({ url, body: JSON.parse(init.body) });
    return new Response("ok", { status: 200 });
  };

  try {
    const payload = makeFixedFundsPayload();
    for (const f of payload.nasdaq) {
      if (f.code === "019547" || f.code === "019548") {
        f.direct_limit_text = "10 元";
        f.direct_limit_num = 10;
        f.direct_source = "notice_diff";
        f.notice_date = "2026-09-01";
      }
    }
    const env = makeEnv(payload, makeBaselineSnapshot1201());
    const req = new Request("https://qdii.youranzi.de/api/cron", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-secret",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ taskId: "qdii-push-quota" })
    });
    const res = await onRequestPost({ request: req, env });
    const body = await res.json();

    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.match(body.msg, /已推送 Bark：2 项额度变动/);
    assert.equal(barkCalls.length, 1);
    assert.equal(barkCalls[0].body.title, "QDII 限额变化提醒（2项）");
    assert.match(barkCalls[0].body.body, /019547.*直销：暂停申购 -> 10 元/);
    assert.match(barkCalls[0].body.body, /019548.*直销：暂停申购 -> 10 元/);
  } finally {
    globalThis.fetch = origFetch;
  }
});
