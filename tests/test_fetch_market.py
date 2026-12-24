import json
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

import pandas as pd

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPTS_DIR = os.path.join(REPO_ROOT, "scripts")


def _install_yfinance_stub():
    if "yfinance" not in sys.modules:
        try:
            import yfinance  # noqa: F401
        except ModuleNotFoundError:
            yf_mod = types.ModuleType("yfinance")
            yf_mod.download = lambda *args, **kwargs: pd.DataFrame()
            yf_mod.Ticker = lambda *args, **kwargs: types.SimpleNamespace(info={})
            sys.modules["yfinance"] = yf_mod


_install_yfinance_stub()
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import fetch_market as fm  # noqa: E402


# 2026-12-21 / 12-22 / 12-23 真实雅虎收盘数据（来自线上提交 1bde114 / 0b2d758 / d959ae3）
REAL_3DAY = {
    "^NDX": [
        ("2026-12-21", 27897.92),
        ("2026-12-22", 27528.26),
        ("2026-12-23", 27865.04),
    ],
    "^GSPC": [
        ("2026-12-21", 7349.16),
        ("2026-12-22", 7318.07),
        ("2026-12-23", 7378.44),
    ],
    "^VIX": [
        ("2026-12-21", 17.00),
        ("2026-12-22", 17.35),
        ("2026-12-23", 15.68),
    ],
    "^VXN": [
        ("2026-12-21", 22.70),
        ("2026-12-22", 23.72),
        ("2026-12-23", 21.07),
    ],
    "^TNX": [
        ("2026-12-21", 5.011),
        ("2026-12-22", 5.012),
        ("2026-12-23", 5.029),
    ],
    "NVDA": [("2026-12-21", 141.44), ("2026-12-22", 134.93), ("2026-12-23", 140.81)],
    "AAPL": [("2026-12-21", 342.01), ("2026-12-22", 341.54), ("2026-12-23", 342.43)],
    "MSFT": [("2026-12-21", 458.76), ("2026-12-22", 458.91), ("2026-12-23", 460.21)],
    "AMZN": [("2026-12-21", 269.62), ("2026-12-22", 272.83), ("2026-12-23", 273.24)],
    "GOOGL": [("2026-12-21", 290.16), ("2026-12-22", 289.92), ("2026-12-23", 289.42)],
    "META": [("2026-12-21", 722.49), ("2026-12-22", 732.04), ("2026-12-23", 730.22)],
    "TSLA": [("2026-12-21", 391.54), ("2026-12-22", 392.16), ("2026-12-23", 394.02)],
}


def _make_series(points):
    idx = pd.to_datetime([d for d, _ in points])
    vals = [v for _, v in points]
    return pd.Series(vals, index=idx, dtype=float)


class TestChgPctRealThreeDayData(unittest.TestCase):
    def test_intact_three_day_series_uses_adjacent_closes_without_repair_fetch(self):
        """完整三日序列应直接使用相邻两个收盘点，绝不触发外部 meta 请求或被旧存储值干扰。"""
        called = []

        def _forbid_fetch(ticker):
            called.append(ticker)
            return {"bars": {}, "meta": {"price": 27865.04, "prev_close": 27897.92, "chg_pct": -0.12, "trade_date": "2026-12-23"}}

        ndx_s, ndx_prev = fm.repair_daily_series("^NDX", _make_series(REAL_3DAY["^NDX"]), prev_closes={}, repair_fetcher=_forbid_fetch)
        spx_s, spx_prev = fm.repair_daily_series("^GSPC", _make_series(REAL_3DAY["^GSPC"]), prev_closes={}, repair_fetcher=_forbid_fetch)

        ndx_stat = fm.latest_stat(ndx_s, prev_close=ndx_prev)
        spx_stat = fm.latest_stat(spx_s, prev_close=spx_prev)

        self.assertEqual(called, [])
        self.assertEqual(ndx_stat["date"], "2026-12-23")
        self.assertAlmostEqual(ndx_stat["chg_pct"], 1.22, delta=0.01)
        self.assertAlmostEqual(spx_stat["chg_pct"], 0.82, delta=0.01)

    def test_dropped_1222_repaired_by_yahoo_5d_bars(self):
        """复现 2026-12-24 05:45 事故：长窗序列漏掉 12-22 时，通过 Yahoo 短窗 5d 序列补齐并算对涨跌幅。"""
        ndx_buggy = _make_series([REAL_3DAY["^NDX"][0], REAL_3DAY["^NDX"][2]])
        spx_buggy = _make_series([REAL_3DAY["^GSPC"][0], REAL_3DAY["^GSPC"][2]])

        def _mock_repair(ticker):
            bars = {pd.Timestamp(d): v for d, v in REAL_3DAY[ticker]}
            return {"bars": bars, "meta": {}}

        ndx_s, ndx_prev = fm.repair_daily_series("^NDX", ndx_buggy, prev_closes={}, repair_fetcher=_mock_repair)
        spx_s, spx_prev = fm.repair_daily_series("^GSPC", spx_buggy, prev_closes={}, repair_fetcher=_mock_repair)

        self.assertIn(pd.Timestamp("2026-12-22"), ndx_s.index)
        self.assertIn(pd.Timestamp("2026-12-22"), spx_s.index)
        self.assertAlmostEqual(fm.latest_stat(ndx_s, prev_close=ndx_prev)["chg_pct"], 1.22, delta=0.01)
        self.assertAlmostEqual(fm.latest_stat(spx_s, prev_close=spx_prev)["chg_pct"], 0.82, delta=0.01)

    def test_dropped_1222_repaired_by_verified_1d_meta_without_snapshot(self):
        """即使无本地快照且 5d 序列也漏掉 12-22，经三重自洽校验的 1d 元数据仍可补齐 T-1。"""
        ndx_buggy = _make_series([REAL_3DAY["^NDX"][0], REAL_3DAY["^NDX"][2]])
        spx_buggy = _make_series([REAL_3DAY["^GSPC"][0], REAL_3DAY["^GSPC"][2]])

        meta_map = {
            "^NDX": {
                "bars": {},
                "meta": {"price": 27865.043, "prev_close": 27528.256, "chg_pct": 1.223, "trade_date": "2026-12-23"},
            },
            "^GSPC": {
                "bars": {},
                "meta": {"price": 7378.44, "prev_close": 7318.07, "chg_pct": 0.825, "trade_date": "2026-12-23"},
            },
        }

        ndx_s, ndx_prev = fm.repair_daily_series("^NDX", ndx_buggy, prev_closes={}, repair_fetcher=lambda t: meta_map[t])
        spx_s, spx_prev = fm.repair_daily_series("^GSPC", spx_buggy, prev_closes={}, repair_fetcher=lambda t: meta_map[t])

        self.assertIn(pd.Timestamp("2026-12-22"), ndx_s.index)
        self.assertAlmostEqual(fm.latest_stat(ndx_s, prev_close=ndx_prev)["chg_pct"], 1.22, delta=0.01)
        self.assertAlmostEqual(fm.latest_stat(spx_s, prev_close=spx_prev)["chg_pct"], 0.82, delta=0.01)

    def test_dropped_1222_repaired_by_previous_market_json_snapshot_all_tickers(self):
        """复现 2026-12-24 05:45 全标的事故（离线无 meta）：利用 12-22 本地快照恢复 ndx/spx/vix/vxn/tnx/mag7。"""
        prev_snapshot = {
            "trade_date": "2026-12-22",
            "summary": {
                "ndx": {"close": 27528.26, "date": "2026-12-22"},
                "spx": {"close": 7318.07, "date": "2026-12-22"},
                "vix": {"close": 17.35, "date": "2026-12-22"},
                "tnx": {"close": 5.01},
            },
            "sentiment": {
                "indicators": [
                    {"name": "纳指波动率 (VXN)", "value_text": "23.72"},
                ]
            },
            "mag7": [
                {"symbol": sym, "close": REAL_3DAY[sym][1][1]}
                for sym in fm.MAG7
            ],
        }

        with tempfile.TemporaryDirectory() as tmpdir:
            snap_path = os.path.join(tmpdir, "market.json")
            with open(snap_path, "w", encoding="utf-8") as f:
                json.dump(prev_snapshot, f, ensure_ascii=False)
            prev_closes = fm.load_previous_market_closes(snap_path)

        expected_chg = {
            "^NDX": 1.22,
            "^GSPC": 0.82,
            "^VIX": -9.63,
            "^VXN": -11.17,
            "NVDA": 4.36,
            "AAPL": 0.26,
            "MSFT": 0.28,
            "AMZN": 0.15,
            "GOOGL": -0.17,
            "META": -0.25,
            "TSLA": 0.47,
        }

        for ticker, exp in expected_chg.items():
            buggy = _make_series([REAL_3DAY[ticker][0], REAL_3DAY[ticker][2]])
            repaired_s, prev_v = fm.repair_daily_series(
                ticker, buggy, prev_closes=prev_closes, repair_fetcher=lambda _t: None
            )
            self.assertIn(pd.Timestamp("2026-12-22"), repaired_s.index, f"{ticker} should restore 2026-12-22")
            actual = fm.calc_chg_pct(float(repaired_s.iloc[-1]), prev_v)
            self.assertAlmostEqual(actual, exp, delta=0.01, msg=f"{ticker} chg_pct mismatch")


class TestSafetyAndEdgeCases(unittest.TestCase):
    def test_misaligned_chart_previous_close_rejected(self):
        """若 Yahoo meta 的 chartPreviousClose 错位且与 regularMarketChangePercent 矛盾，必须拒绝。"""
        bad_meta = {
            "price": 27865.04,
            "prev_close": 27897.92,  # 错位到 12-21
            "chg_pct": 1.223,        # 对应 12-22，与 prev_close 矛盾
            "trade_date": "2026-12-23",
        }
        self.assertIsNone(fm._extract_verified_meta_prev(bad_meta, pd.Timestamp("2026-12-23"), 27865.04))

    def test_stale_meta_trade_date_rejected(self):
        """meta 交易日与序列末日不一致时必须拒绝。"""
        stale_meta = {
            "price": 27865.04,
            "prev_close": 27528.26,
            "chg_pct": 1.22,
            "trade_date": "2026-12-22",
        }
        self.assertIsNone(fm._extract_verified_meta_prev(stale_meta, pd.Timestamp("2026-12-23"), 27865.04))

    def test_real_us_holiday_is_not_fabricated(self):
        """真实美股休市日（如感恩节 2026-11-26）不应被误判为缺口并伪造数据。"""
        s_holiday = _make_series([("2026-11-25", 26046.90), ("2026-11-27", 26726.39)])
        prev_closes = {"^NDX": (pd.Timestamp("2026-11-25"), 26046.90)}
        meta_holiday = {
            "bars": {pd.Timestamp("2026-11-25"): 26046.90, pd.Timestamp("2026-11-27"): 26726.39},
            "meta": {"price": 26726.39, "prev_close": 26046.90, "chg_pct": 2.61, "trade_date": "2026-11-27"},
        }
        repaired_s, prev_v = fm.repair_daily_series(
            "^NDX", s_holiday, prev_closes=prev_closes, repair_fetcher=lambda _t: meta_holiday
        )
        self.assertEqual(list(repaired_s.index), [pd.Timestamp("2026-11-25"), pd.Timestamp("2026-11-27")])
        self.assertAlmostEqual(fm.calc_chg_pct(float(repaired_s.iloc[-1]), prev_v), 2.61, delta=0.01)

    def test_duplicate_same_date_rows_deduplicated(self):
        """同日重复行（常见 yfinance 盘后毛刺）应按日期去重，避免算出 0.00%。"""
        dup = _make_series([
            ("2026-12-21", 27897.92),
            ("2026-12-22", 27528.26),
            ("2026-12-23", 27860.00),
            ("2026-12-23", 27865.04),
        ])
        repaired_s, prev_v = fm.repair_daily_series("^NDX", dup, prev_closes={}, repair_fetcher=lambda _t: None)
        self.assertEqual(len(repaired_s), 3)
        self.assertAlmostEqual(fm.latest_stat(repaired_s, prev_close=prev_v)["chg_pct"], 1.22, delta=0.01)

    def test_end_to_end_main_with_dropped_1222_produces_correct_market_json(self):
        """端到端运行 main()：模拟 12-24 05:45 yf.download 全线漏掉 12-22，验证生成的 market.json 全部字段正确。"""
        with tempfile.TemporaryDirectory() as tmpdir:
            out_path = os.path.join(tmpdir, "market.json")
            # 写入 12-22 旧快照（同 0b2d758）
            with open(out_path, "w", encoding="utf-8") as f:
                json.dump(
                    {
                        "trade_date": "2026-12-22",
                        "summary": {
                            "ndx": {"close": 27528.26, "date": "2026-12-22"},
                            "spx": {"close": 7318.07, "date": "2026-12-22"},
                            "vix": {"close": 17.35, "date": "2026-12-22"},
                            "tnx": {"close": 5.01},
                        },
                        "sentiment": {"indicators": [{"name": "纳指波动率 (VXN)", "value_text": "23.72"}]},
                        "mag7": [{"symbol": sym, "close": REAL_3DAY[sym][1][1]} for sym in fm.MAG7],
                    },
                    f,
                    ensure_ascii=False,
                )

            def _mock_get_close(ticker, period="18mo", interval="1d"):
                pts = REAL_3DAY[ticker]
                # 模拟 05:45 事故：漏掉 2026-12-22
                return fm.normalize_close_series(_make_series([pts[0], pts[2]]))

            with (
                mock.patch.object(fm, "OUTPUT_FILE", out_path),
                mock.patch.object(fm, "get_close_series", side_effect=_mock_get_close),
                mock.patch.object(fm, "fetch_yahoo_chart_repair", return_value=None),
                mock.patch.object(fm, "fetch_etf_pe", side_effect=lambda sym, fb: fb),
                mock.patch.object(fm, "fetch_cnn_fear_greed", return_value={"score": 48.7, "prev": 44.1, "prev_1w": 28.2, "rating": "neutral"}),
                mock.patch.object(fm, "generate_ai_commentary", return_value=None),
                mock.patch.object(fm, "build_fx_impact", return_value=None),
                mock.patch.object(
                    fm,
                    "get_us_session_info",
                    return_value={"is_overnight": False, "session": "post_market", "et_time": "2026-12-23 16:45:30 EST"},
                ),
                mock.patch.object(
                    fm,
                    "get_us_overnight_quote",
                    return_value={
                        "overnight_applied": False,
                        "data_source": "static",
                        "fallback_reason": "non_overnight_session",
                        "regular_close": None,
                        "overnight_price": None,
                        "overnight_chg_pct": None,
                        "executed_checks": [],
                        "skipped_checks": [],
                    },
                ),
            ):
                ok = fm.main()

            self.assertTrue(ok)
            with open(out_path, "r", encoding="utf-8") as f:
                result = json.load(f)

            self.assertEqual(result["trade_date"], "2026-12-23")
            self.assertAlmostEqual(result["summary"]["ndx"]["chg_pct"], 1.22, delta=0.01)
            self.assertAlmostEqual(result["summary"]["spx"]["chg_pct"], 0.82, delta=0.01)
            self.assertAlmostEqual(result["summary"]["vix"]["chg_pct"], -9.63, delta=0.01)
            self.assertIn("2026-12-22", result["drawdown"]["ndx"]["dates"])
            self.assertIn("2026-12-22", result["drawdown"]["spx"]["dates"])
            mag7_map = {m["symbol"]: m["chg_pct"] for m in result["mag7"]}
            self.assertAlmostEqual(mag7_map["NVDA"], 4.36, delta=0.01)
            self.assertAlmostEqual(mag7_map["META"], -0.25, delta=0.01)


if __name__ == "__main__":
    unittest.main()
