import os
import sys
import unittest
from datetime import datetime, timezone

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import us_overnight as uo


class TestUsOvernightSession(unittest.TestCase):
    def test_winter_beijing_0900_is_overnight_not_maintenance(self):
        # 2026-12-24 09:00:31 Beijing = 2026-12-24 01:00:31 UTC = 2026-12-23 20:00:31 EST (Wed)
        dt = datetime(2026, 12, 24, 1, 0, 31, tzinfo=timezone.utc)
        info = uo.get_us_session_info(dt)
        self.assertTrue(info["is_overnight"])
        self.assertEqual(info["session"], "overnight")
        self.assertIsNone(info["reason"])

    def test_us_holiday_is_holiday_closed(self):
        # Thanksgiving 2026-11-26 22:00 EST -> 2026-11-27 03:00 UTC? Wait:
        # 2026-11-26 02:00 EST (Thu morning) = 2026-11-26 07:00 UTC -> Thanksgiving day
        dt_thanksgiving = datetime(2026, 11, 26, 7, 0, 0, tzinfo=timezone.utc)
        info = uo.get_us_session_info(dt_thanksgiving)
        self.assertFalse(info["is_overnight"])
        self.assertEqual(info["session"], "holiday_closed")
        self.assertEqual(info["reason"], "us_market_holiday")

        # Christmas 2026-12-25 01:00 EST = 2026-12-25 06:00 UTC
        dt_xmas = datetime(2026, 12, 25, 6, 0, 0, tzinfo=timezone.utc)
        info2 = uo.get_us_session_info(dt_xmas)
        self.assertFalse(info2["is_overnight"])
        self.assertEqual(info2["session"], "holiday_closed")

        # Evening before Christmas: 2026-12-24 20:30 EST = 2026-12-25 01:30 UTC
        dt_xmas_eve = datetime(2026, 12, 25, 1, 30, 0, tzinfo=timezone.utc)
        info3 = uo.get_us_session_info(dt_xmas_eve)
        self.assertFalse(info3["is_overnight"])
        self.assertEqual(info3["session"], "holiday_closed")


class TestThreeSourceAlignment(unittest.TestCase):
    def test_eastmoney_reads_f170_and_does_not_masquerade_prev_close(self):
        def mock_get(url, params=None, headers=None, timeout=8):
            return 200, {
                "data": {
                    "f43": 50500,  # 505.00
                    "f60": 50000,  # 500.00 (prev_close)
                    "f59": 2,
                    "f47": 1200,
                    "f170": 100,   # +1.00%
                }
            }

        q, err = uo.fetch_eastmoney_quote("QQQ", http_get=mock_get)
        self.assertIsNone(err)
        self.assertEqual(q["reported_chg_pct"], 1.0)
        self.assertEqual(q["prev_close"], 500.0)
        self.assertIsNone(q["regular_close"])
        self.assertEqual(q["chg_basis"], "prev_close")

        # Without known_regular_close, validation must fail instead of double-counting regular session
        v = uo.validate_overnight_quote(q, symbol="QQQ")
        self.assertFalse(v["passed"])
        self.assertIn("missing_regular_close", v["fallback_reason"])
        self.assertEqual(v["overnight_chg_pct"], 1.0)

        # With known_regular_close, regular_close is used cleanly
        q2, err2 = uo.fetch_eastmoney_quote("QQQ", http_get=mock_get, known_regular_close=504.0)
        self.assertIsNone(err2)
        self.assertEqual(q2["regular_close"], 504.0)
        v2 = uo.validate_overnight_quote(q2, symbol="QQQ")
        self.assertTrue(v2["passed"])
        self.assertAlmostEqual(v2["overnight_chg_pct"], 0.2, places=2)

    def test_finnhub_reads_dp_and_does_not_masquerade_prev_close(self):
        def mock_get(url, params=None, headers=None, timeout=8):
            return 200, {"c": 510.0, "pc": 500.0, "dp": 2.0}

        q, err = uo.fetch_finnhub_quote("QQQ", api_key="k", http_get=mock_get)
        self.assertIsNone(err)
        self.assertEqual(q["reported_chg_pct"], 2.0)
        self.assertEqual(q["prev_close"], 500.0)
        self.assertIsNone(q["regular_close"])
        v = uo.validate_overnight_quote(q, symbol="QQQ")
        self.assertFalse(v["passed"])
        self.assertIn("missing_regular_close", v["fallback_reason"])
        self.assertEqual(v["overnight_chg_pct"], 2.0)

    def test_yahoo_uses_regular_close_and_overnight_meta(self):
        def mock_get(url, params=None, headers=None, timeout=8):
            return 200, {
                "chart": {
                    "result": [{
                        "meta": {
                            "regularMarketPrice": 500.0,
                            "chartPreviousClose": 495.0,
                            "overnightMarketChangePercent": 0.4,
                        },
                        "indicators": {
                            "quote": [{
                                "close": [501.0, 502.0],
                                "volume": [300, 400],
                            }]
                        }
                    }]
                }
            }

        q, err = uo.fetch_yahoo_v8_quote("QQQ", http_get=mock_get)
        self.assertIsNone(err)
        self.assertEqual(q["regular_close"], 500.0)
        self.assertEqual(q["prev_close"], 495.0)
        self.assertEqual(q["reported_chg_pct"], 0.4)
        self.assertEqual(q["chg_basis"], "regular_close")
        v = uo.validate_overnight_quote(q, symbol="QQQ")
        self.assertTrue(v["passed"])
        self.assertEqual(v["overnight_chg_pct"], 0.4)


if __name__ == "__main__":
    unittest.main()
