import json
import math
import os
import re
import sys
import urllib.parse
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo
import numpy as np
import pandas as pd
import requests
import yfinance as yf

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from us_overnight import get_us_overnight_quote, get_us_session_info

ET_TZ = ZoneInfo("America/New_York")
YAHOO_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}
OUTPUT_FILE = "data/market.json"
MAG7 = {
    "NVDA": "英伟达",
    "AAPL": "苹果",
    "MSFT": "微软",
    "AMZN": "亚马逊",
    "GOOGL": "谷歌",
    "META": "Meta",
    "TSLA": "特斯拉"
}


def normalize_close_series(series):
    """清洗收盘序列：过滤 NaN/非有限值、按美东交易日日期归一化、升序排序并按日期去重（保留最后一条）。"""
    if series is None or len(series) == 0:
        return pd.Series(dtype=float)
    s = pd.to_numeric(series, errors="coerce")
    vals = s.to_numpy(dtype=float, na_value=np.nan)
    mask = np.isfinite(vals)
    if not mask.any():
        return pd.Series(dtype=float)
    s = s.iloc[np.flatnonzero(mask)]
    idx = pd.to_datetime(s.index)
    if idx.tz is not None:
        idx = idx.tz_convert(ET_TZ).tz_localize(None)
    s = pd.Series(s.to_numpy(dtype=float), index=idx.normalize(), dtype=float)
    s = s.sort_index()
    s = s[~s.index.duplicated(keep="last")]
    return s


def calc_chg_pct(cur, prev):
    if cur is None or prev is None:
        return None
    try:
        cur_f = float(cur)
        prev_f = float(prev)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(cur_f) and math.isfinite(prev_f)) or prev_f == 0:
        return None
    return round((cur_f - prev_f) / prev_f * 100.0, 2)


def missing_weekdays_between(prev_ts, last_ts):
    """返回严格位于 prev_ts 与 last_ts 之间的工作日（周一至周五）日期列表。"""
    if prev_ts is None or last_ts is None:
        return []
    prev_d = pd.Timestamp(prev_ts).normalize()
    last_d = pd.Timestamp(last_ts).normalize()
    if last_d <= prev_d + pd.Timedelta(days=1):
        return []
    cur = prev_d + pd.Timedelta(days=1)
    days = []
    while cur < last_d:
        if cur.weekday() < 5:
            days.append(cur)
        cur += pd.Timedelta(days=1)
    return days


def load_previous_market_closes(path=OUTPUT_FILE):
    """读取现有 market.json 中最近一次交易日收盘价，仅用于修补 Yahoo 日线序列漏掉的中间交易日。"""
    result = {}
    if not path or not os.path.exists(path):
        return result
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        return result
    if not isinstance(data, dict):
        return result

    trade_date = str(data.get("trade_date") or "").strip()
    summary = data.get("summary") if isinstance(data.get("summary"), dict) else {}

    def _put(ticker, d_str, val):
        if not d_str or val is None:
            return
        try:
            ts = pd.Timestamp(str(d_str).strip()).normalize()
            num = float(val)
            if math.isfinite(num) and num > 0:
                result[ticker] = (ts, num)
        except Exception:
            pass

    for key, ticker in (("ndx", "^NDX"), ("spx", "^GSPC"), ("vix", "^VIX")):
        entry = summary.get(key)
        if isinstance(entry, dict):
            _put(ticker, entry.get("date") or trade_date, entry.get("close"))

    tnx_entry = summary.get("tnx")
    if isinstance(tnx_entry, dict):
        _put("^TNX", tnx_entry.get("date") or trade_date, tnx_entry.get("close"))

    sentiment = data.get("sentiment") if isinstance(data.get("sentiment"), dict) else {}
    for ind in sentiment.get("indicators") or []:
        if isinstance(ind, dict) and "VXN" in str(ind.get("name") or ""):
            _put("^VXN", trade_date, ind.get("value_text"))
            break

    for item in data.get("mag7") or []:
        if isinstance(item, dict) and item.get("symbol"):
            _put(str(item["symbol"]).strip().upper(), trade_date, item.get("close"))

    return result


def fetch_yahoo_chart_repair(ticker, timeout=8):
    """拉取 Yahoo v8 短窗（5d）日线与 1d 元数据，用于检测并修补 yf.download 漏掉的紧邻前交易日。"""
    sym = urllib.parse.quote(str(ticker or "").strip())
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{sym}"
    bars = {}
    meta_out = {}

    def _parse_trade_date(meta):
        ts = meta.get("regularMarketTime")
        if ts is None:
            return ""
        try:
            return datetime.fromtimestamp(float(ts), tz=timezone.utc).astimezone(ET_TZ).strftime("%Y-%m-%d")
        except Exception:
            return ""

    try:
        res5 = requests.get(url, params={"range": "5d", "interval": "1d"}, headers=YAHOO_HEADERS, timeout=timeout)
        if res5.status_code == 200:
            r0 = ((res5.json().get("chart") or {}).get("result") or [None])[0]
            if isinstance(r0, dict):
                meta5 = r0.get("meta") or {}
                timestamps = r0.get("timestamp") or []
                quotes = ((r0.get("indicators") or {}).get("quote") or [{}])[0]
                closes = quotes.get("close") if isinstance(quotes, dict) else []
                for ts, c in zip(timestamps, closes or []):
                    if ts is None or c is None:
                        continue
                    try:
                        c_val = float(c)
                        if not (math.isfinite(c_val) and c_val > 0):
                            continue
                        d_ts = pd.Timestamp(
                            datetime.fromtimestamp(float(ts), tz=timezone.utc).astimezone(ET_TZ).strftime("%Y-%m-%d")
                        ).normalize()
                        bars[d_ts] = c_val
                    except Exception:
                        continue
                meta_out = {
                    "price": meta5.get("regularMarketPrice"),
                    "chg_pct": meta5.get("regularMarketChangePercent"),
                    "trade_date": _parse_trade_date(meta5),
                    "prev_close": meta5.get("previousClose"),
                }
    except Exception:
        pass

    try:
        res1 = requests.get(url, params={"range": "1d", "interval": "1d"}, headers=YAHOO_HEADERS, timeout=timeout)
        if res1.status_code == 200:
            r0 = ((res1.json().get("chart") or {}).get("result") or [None])[0]
            if isinstance(r0, dict):
                meta1 = r0.get("meta") or {}
                prev_1d = meta1.get("previousClose")
                if prev_1d is None:
                    prev_1d = meta1.get("chartPreviousClose")
                meta_out = {
                    "price": meta1.get("regularMarketPrice") if meta1.get("regularMarketPrice") is not None else meta_out.get("price"),
                    "chg_pct": meta1.get("regularMarketChangePercent") if meta1.get("regularMarketChangePercent") is not None else meta_out.get("chg_pct"),
                    "trade_date": _parse_trade_date(meta1) or meta_out.get("trade_date", ""),
                    "prev_close": prev_1d if prev_1d is not None else meta_out.get("prev_close"),
                }
    except Exception:
        pass

    if not bars and not meta_out:
        return None
    return {"bars": bars, "meta": meta_out}


def _extract_verified_meta_prev(meta, last_date, cur_close):
    """严格校验 Yahoo v8 1d 元数据与当前收盘一致且内部自洽；拒绝错位的 chartPreviousClose。"""
    if not isinstance(meta, dict):
        return None
    try:
        meta_price = float(meta["price"])
        meta_prev = float(meta["prev_close"])
        meta_chg = float(meta["chg_pct"])
    except (KeyError, TypeError, ValueError):
        return None
    if not (
        math.isfinite(meta_price) and meta_price > 0
        and math.isfinite(meta_prev) and meta_prev > 0
        and math.isfinite(meta_chg)
        and math.isfinite(cur_close) and cur_close > 0
    ):
        return None

    meta_date_str = str(meta.get("trade_date") or "").strip()
    if not meta_date_str or meta_date_str != pd.Timestamp(last_date).strftime("%Y-%m-%d"):
        return None

    if abs(meta_price - cur_close) / cur_close > 0.002:
        return None

    calc_chg = (meta_price - meta_prev) / meta_prev * 100.0
    if abs(calc_chg - meta_chg) > 0.15:
        return None

    return meta_prev


def repair_daily_series(ticker, series, prev_closes=None, repair_fetcher=fetch_yahoo_chart_repair):
    """确保日线序列末端两点为紧邻交易日，并在 Yahoo 盘后漏掉 T-1 收盘行时自动修补。

    返回 (repaired_series, prev_close)：
    - 无工作日缺口时直接采用同一序列相邻两点，不依赖 chartPreviousClose 或本地存储值。
    - 存在工作日缺口时，依次用 Yahoo 短窗 5d 序列、本地前日快照（严格位于 prev_date 与 last_date 之间）、
      以及经交易日/现价/regularMarketChangePercent 三重自洽校验的 Yahoo 1d 元数据补齐被漏掉的 T-1。
    """
    s = normalize_close_series(series)
    if len(s) < 2:
        return s, None

    last_date = s.index[-1]
    prev_date = s.index[-2]
    cur_close = float(s.iloc[-1])
    series_prev = float(s.iloc[-2])

    gaps = missing_weekdays_between(prev_date, last_date)
    if not gaps:
        return s, series_prev

    repair_data = None
    if callable(repair_fetcher):
        try:
            repair_data = repair_fetcher(ticker)
        except Exception:
            repair_data = None

    bars = (repair_data or {}).get("bars") if isinstance(repair_data, dict) else None
    meta = (repair_data or {}).get("meta") if isinstance(repair_data, dict) else None
    meta_prev = _extract_verified_meta_prev(meta, last_date, cur_close)

    # 1) 优先用同一数据源（Yahoo v8 range=5d）中严格位于 (prev_date, last_date) 的真实日线收盘点补齐
    if isinstance(bars, dict) and bars:
        fill_points = {}
        for d_raw, val_raw in bars.items():
            try:
                d_ts = pd.Timestamp(d_raw).normalize()
                val = float(val_raw)
                if prev_date < d_ts < last_date and math.isfinite(val) and val > 0:
                    fill_points[d_ts] = val
            except Exception:
                continue
        if fill_points:
            s = pd.concat([s, pd.Series(fill_points, dtype=float)]).sort_index()
            s = s[~s.index.duplicated(keep="last")]
            return s, float(s.iloc[-2])

    # 2) 若前一日 market.json 已记录严格位于 (prev_date, last_date) 的交易日，证明该日为真实交易日被 Yahoo 漏掉
    snap_entry = (prev_closes or {}).get(ticker)
    if snap_entry is not None:
        try:
            snap_date = pd.Timestamp(snap_entry[0]).normalize()
            snap_close = float(snap_entry[1])
            if prev_date < snap_date < last_date and math.isfinite(snap_close) and snap_close > 0:
                fill_val = snap_close
                if meta_prev is not None and abs(meta_prev - snap_close) / snap_close <= 0.005:
                    fill_val = meta_prev
                s = pd.concat([s, pd.Series([fill_val], index=[snap_date], dtype=float)]).sort_index()
                s = s[~s.index.duplicated(keep="last")]
                return s, float(s.iloc[-2])
        except Exception:
            pass

    # 3) 无本地快照时，若经三重自洽校验的 meta_prev 与序列倒数第二点分歧，则确认漏掉 T-1
    if meta_prev is not None and series_prev != 0:
        series_chg = (cur_close - series_prev) / series_prev * 100.0
        meta_chg = (cur_close - meta_prev) / meta_prev * 100.0
        if abs(series_prev - meta_prev) / meta_prev > 0.002 and abs(series_chg - meta_chg) > 0.05:
            if len(gaps) == 1:
                s = pd.concat([s, pd.Series([meta_prev], index=[gaps[0]], dtype=float)]).sort_index()
                s = s[~s.index.duplicated(keep="last")]
                return s, float(s.iloc[-2])
            return s, meta_prev

    return s, series_prev


def get_close_series(ticker, period="18mo", interval="1d"):
    try:
        df = yf.download(ticker, period=period, interval=interval, progress=False, auto_adjust=False)
        if df.empty:
            return pd.Series(dtype=float)
        close = df["Close"]
        if isinstance(close, pd.DataFrame):
            close = close.iloc[:, 0]
        return normalize_close_series(close)
    except Exception:
        return pd.Series(dtype=float)


def latest_stat(s, prev_close=None):
    if s is None or len(s) < 2:
        return {"close": None, "chg_pct": None, "date": "", "ret_1y": None, "ret_6m": None, "ret_1m": None, "ret_15d": None}
    cur = float(s.iloc[-1])
    prev = float(s.iloc[-2])
    if prev_close is not None:
        try:
            pc = float(prev_close)
            if math.isfinite(pc) and pc != 0:
                prev = pc
        except (TypeError, ValueError):
            pass
    chg_pct = calc_chg_pct(cur, prev)
    return {
        "close": round(cur, 2),
        "chg_pct": chg_pct if chg_pct is not None else 0.0,
        "date": s.index[-1].strftime("%Y-%m-%d"),
        "ret_1y": period_return(s, 252),
        "ret_6m": period_return(s, 126),
        "ret_1m": period_return(s, 21),
        "ret_15d": period_return(s, 15)
    }


def write_json_atomic(path, obj, compact=False):
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        else:
            json.dump(obj, f, ensure_ascii=False, indent=2, allow_nan=False)
    os.replace(tmp_path, path)


def calc_rsi(series, period=14):
    if series is None or len(series) < period + 1:
        return None
    delta = series.diff()
    gain = delta.clip(lower=0)
    loss = -delta.clip(upper=0)
    avg_gain = gain.ewm(alpha=1 / period, min_periods=period).mean()
    avg_loss = loss.ewm(alpha=1 / period, min_periods=period).mean()
    last_gain = float(avg_gain.iloc[-1])
    last_loss = float(avg_loss.iloc[-1])
    if not (math.isfinite(last_gain) and math.isfinite(last_loss)):
        return None
    if last_loss == 0:
        return 100.0 if last_gain > 0 else 50.0
    rs = last_gain / last_loss
    rsi_val = 100 - (100 / (1 + rs))
    return round(float(rsi_val), 2) if math.isfinite(rsi_val) else None


def fetch_cnn_fear_greed():
    url = "https://production.dataviz.cnn.io/index/fearandgreed/graphdata"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        "Accept": "application/json, text/plain, */*",
        "Referer": "https://edition.cnn.com/markets/fear-and-greed"
    }
    try:
        res = requests.get(url, headers=headers, timeout=12)
        if res.status_code == 200:
            fg = res.json().get("fear_and_greed", {})
            score = fg.get("score")
            prev = fg.get("previous_close")
            prev_1w = fg.get("previous_1_week")
            rating = fg.get("rating", "")
            if score is not None:
                return {
                    "score": round(float(score), 1),
                    "prev": round(float(prev), 1) if prev is not None else None,
                    "prev_1w": round(float(prev_1w), 1) if prev_1w is not None else None,
                    "rating": str(rating)
                }
    except Exception:
        pass
    return {"score": None, "prev": None, "prev_1w": None, "rating": ""}


def fetch_etf_pe(symbol, fallback):
    try:
        info = yf.Ticker(symbol).info or {}
        pe = info.get("trailingPE")
        if pe and 5 < float(pe) < 120:
            return round(float(pe), 1)
    except Exception:
        pass
    return fallback


def period_return(series, trading_days):
    if series is None or len(series) <= trading_days:
        return None
    cur = float(series.iloc[-1])
    prev = float(series.iloc[-1 - trading_days])
    if not (math.isfinite(cur) and math.isfinite(prev)) or prev == 0:
        return None
    return round((cur - prev) / prev * 100, 2)


def downsample_indices(n, max_points=320, keep_idx=None):
    if n <= max_points:
        return list(range(n))
    step = (n - 1) / (max_points - 1)
    idxs = sorted(set(int(round(i * step)) for i in range(max_points)))
    if idxs[-1] != n - 1:
        idxs.append(n - 1)
    if keep_idx is not None and 0 <= keep_idx < n and keep_idx not in idxs:
        idxs.append(keep_idx)
        idxs.sort()
    return idxs


def build_drawdown_series(close_series, days=252, max_points=320):
    sub = close_series.tail(days) if days is not None else close_series
    sub = sub.dropna()
    if sub.empty:
        return {"dates": [], "drawdowns": [], "current_dd": 0.0, "max_dd": 0.0, "max_dd_date": "", "peak_price": 0.0}
    rolling_max = sub.cummax().replace(0, np.nan)
    dd = ((sub - rolling_max) / rolling_max * 100).fillna(0.0).round(2)
    dates = [idx.strftime("%Y-%m-%d") for idx in sub.index]
    dd_vals = [float(v) if math.isfinite(float(v)) else 0.0 for v in dd.values]
    max_dd = min(dd_vals)
    max_idx = dd_vals.index(max_dd)
    max_dd_date = dates[max_idx]
    peak_raw = float(rolling_max.iloc[-1]) if pd.notna(rolling_max.iloc[-1]) else 0.0
    peak_price = round(peak_raw, 2) if math.isfinite(peak_raw) else 0.0
    current_dd = dd_vals[-1]

    keep = downsample_indices(len(dates), max_points=max_points, keep_idx=max_idx)
    return {
        "dates": [dates[i] for i in keep],
        "drawdowns": [dd_vals[i] for i in keep],
        "current_dd": current_dd,
        "max_dd": max_dd,
        "max_dd_date": max_dd_date,
        "peak_price": peak_price
    }


def build_drawdown_views(close_series):
    return {
        "252d": build_drawdown_series(close_series, days=252, max_points=260),
        "3y": build_drawdown_series(close_series, days=252 * 3, max_points=300),
        "5y": build_drawdown_series(close_series, days=252 * 5, max_points=320),
        "10y": build_drawdown_series(close_series, days=252 * 10, max_points=340),
        "all": build_drawdown_series(close_series, days=None, max_points=360)
    }


def build_monthly_returns(ndx_s, spx_s):
    ndx_m = ndx_s.resample("ME").last()
    spx_m = spx_s.resample("ME").last()
    ndx_ret = ndx_m.pct_change().dropna() * 100
    spx_ret = spx_m.pct_change().dropna() * 100
    common = ndx_ret.index.intersection(spx_ret.index)
    if len(common) < 2:
        return {"labels": [], "ndx": [], "spx": [], "mtd_ndx": None, "mtd_spx": None}

    mtd_ndx = round(float(ndx_ret.loc[common[-1]]), 2)
    mtd_spx = round(float(spx_ret.loc[common[-1]]), 2)
    full_idx = common[:-1][-12:]
    return {
        "labels": [d.strftime("%Y-%m") for d in full_idx],
        "ndx": [round(float(ndx_ret.loc[d]), 2) for d in full_idx],
        "spx": [round(float(spx_ret.loc[d]), 2) for d in full_idx],
        "mtd_ndx": mtd_ndx,
        "mtd_spx": mtd_spx
    }


def build_compare_window(ndx_s, spx_s, days=15, max_points=260):
    common = ndx_s.index.intersection(spx_s.index)
    if days is not None:
        common = common[-days:]
    if len(common) < 2:
        return {"dates": [], "ndx": [], "spx": []}
    keep = downsample_indices(len(common), max_points=max_points)
    sub_idx = [common[i] for i in keep]
    n0, s0 = float(ndx_s.loc[sub_idx[0]]), float(spx_s.loc[sub_idx[0]])
    if n0 == 0 or s0 == 0:
        return {"dates": [], "ndx": [], "spx": []}
    fmt = "%m/%d" if (days is not None and days <= 90) else "%Y-%m-%d"
    return {
        "dates": [d.strftime(fmt) for d in sub_idx],
        "ndx": [round((float(ndx_s.loc[d]) / n0 - 1) * 100, 2) for d in sub_idx],
        "spx": [round((float(spx_s.loc[d]) / s0 - 1) * 100, 2) for d in sub_idx]
    }


def build_compare_views(ndx_s, spx_s):
    return {
        "15d": build_compare_window(ndx_s, spx_s, days=15, max_points=30),
        "30d": build_compare_window(ndx_s, spx_s, days=30, max_points=60),
        "90d": build_compare_window(ndx_s, spx_s, days=90, max_points=120),
        "365d": build_compare_window(ndx_s, spx_s, days=252, max_points=260),
        "all": build_compare_window(ndx_s, spx_s, days=None, max_points=320)
    }


def build_fx_impact():
    """2015年起月度数据：剥离 USD/CNY 汇率对纳指100与标普500人民币收益的影响"""
    ndx_m = get_close_series("^NDX", period="max", interval="1mo")
    spx_m = get_close_series("^GSPC", period="max", interval="1mo")
    fx_m = get_close_series("CNY=X", period="max", interval="1mo")

    if ndx_m.empty or spx_m.empty or fx_m.empty:
        return None

    df = pd.DataFrame({"ndx": ndx_m, "spx": spx_m, "fx": fx_m}).resample("ME").last().dropna()
    df = df[df.index >= "2015-01-01"]
    if len(df) < 12:
        return None

    def calc_one(col):
        base_usd = float(df[col].iloc[0])
        cny_raw = df[col] * df["fx"]
        base_cny = float(cny_raw.iloc[0])
        if base_usd == 0 or base_cny == 0:
            return {"usd": [], "cny": [], "usd_gain": 0.0, "cny_gain": 0.0, "fx_contrib": 0.0}
        usd_idx = (df[col] / base_usd * 100).round(1)
        cny_idx = (cny_raw / base_cny * 100).round(1)
        usd_gain = round(float(usd_idx.iloc[-1] - 100), 1)
        cny_gain = round(float(cny_idx.iloc[-1] - 100), 1)
        return {
            "usd": [float(v) for v in usd_idx.values],
            "cny": [float(v) for v in cny_idx.values],
            "usd_gain": usd_gain,
            "cny_gain": cny_gain,
            "fx_contrib": round(cny_gain - usd_gain, 1)
        }

    return {
        "dates": [d.strftime("%Y-%m") for d in df.index],
        "fx": [round(float(v), 4) for v in df["fx"].values],
        "current_fx": round(float(df["fx"].iloc[-1]), 4),
        "ndx": calc_one("ndx"),
        "spx": calc_one("spx")
    }


def eval_light(value, green_cond, red_cond):
    if value is None:
        return "yellow", "数据暂缺"
    if green_cond(value):
        return "green", "机会区间"
    if red_cond(value):
        return "red", "偏热谨慎"
    return "yellow", "中性观察"


def make_indicator(name, value_text, rule, detail, value, green_cond, red_cond, tip=""):
    light, status_text = eval_light(value, green_cond, red_cond)
    return {
        "name": name, "value_text": value_text, "rule": rule,
        "detail": detail, "tip": tip, "light": light, "status_text": status_text
    }


def generate_rule_commentary(summary, mag7_list, overall_light, ndx_dd, ma200_bias, tnx_chg_bp, vol_chg=None):
    ndx = summary.get("ndx") or {}
    spx = summary.get("spx") or {}
    ndx_chg = ndx.get("chg_pct") if ndx.get("chg_pct") is not None else 0.0
    spx_chg = spx.get("chg_pct") if spx.get("chg_pct") is not None else 0.0
    ndx_close = ndx.get("close") if ndx.get("close") is not None else 0.0
    tnx_close = (summary.get("tnx") or {}).get("close")
    tnx_close = tnx_close if tnx_close is not None else 0.0
    tnx_bp = tnx_chg_bp if tnx_chg_bp is not None else 0.0
    ndx_dd_val = ndx_dd if ndx_dd is not None else 0.0
    dir_word = "收涨" if ndx_chg >= 0 else "收跌"

    mag_desc = ""
    if mag7_list:
        mag_sorted = sorted(mag7_list, key=lambda x: x["chg_pct"], reverse=True)
        leader, laggard = mag_sorted[0], mag_sorted[-1]
        mag_desc = f"权重科技股方面，{leader['name']}({leader['symbol']}) 领涨 {leader['chg_pct']:+.2f}%，{laggard['name']}({laggard['symbol']}) 表现相对偏弱（{laggard['chg_pct']:+.2f}%）。"

    rate_desc = (
        f"10年期美债收益率回落 {abs(tnx_bp):.1f} bp 至 {tnx_close:.2f}%，对科技股估值形成支撑"
        if tnx_bp <= 0
        else f"10年期美债收益率上行 {abs(tnx_bp):.1f} bp 至 {tnx_close:.2f}%，对高估值成长股构成一定压制"
    )

    vol_desc = ""
    if vol_chg is not None:
        vol_desc = (
            f"纳指波动率（VXN）上行 {abs(vol_chg):.1f}%，避险情绪有所升温。"
            if vol_chg > 0
            else f"纳指波动率（VXN）回落 {abs(vol_chg):.1f}%，避险情绪有所缓和。"
        )

    if ndx_dd_val <= -10:
        pos_desc = f"当前纳指100较近一年高点回撤 {ndx_dd_val:.2f}%，已进入中深度回调区域，左侧分批布局赔率较高。"
    elif ndx_dd_val <= -3:
        pos_desc = f"当前纳指100较近一年高点回撤 {ndx_dd_val:.2f}%，处于常规震荡消化区间，适合保持既有定投节奏。"
    else:
        pos_desc = f"当前纳指100距离近一年高点仅差 {abs(ndx_dd_val):.2f}%，趋势强劲但短期安全边际偏薄，追高需控制单笔仓位。"

    bias_desc = f"指数现价较200日均线乖离率为 {ma200_bias:+.2f}%。" if ma200_bias is not None else "指数200日均线数据暂缺。"

    light_map = {
        "green": "综合情绪绿灯，适合适度加投。",
        "yellow": "综合情绪黄灯，按计划定投即可。",
        "red": "综合情绪红灯，控制追高节奏。"
    }

    p1 = f"核心驱动：隔夜纳斯达克100指数{dir_word} {abs(ndx_chg):.2f}%（标普500变动 {spx_chg:+.2f}%）。{mag_desc}宏观层面，{rate_desc}。"
    if vol_desc:
        p1 += vol_desc
    p2 = f"位置与观察点：{bias_desc}{pos_desc}{light_map.get(overall_light, light_map['yellow'])}"

    return {
        "source": "rule",
        "headline": f"纳指100{dir_word} {abs(ndx_chg):.2f}%，报 {ndx_close:,.2f} 点",
        "paragraphs": [p1, p2]
    }


def generate_spx_rule_commentary(summary, mag7_list, overall_light, spx_dd, spx_ma200_bias, tnx_chg_bp, vol_chg=None):
    spx = summary.get("spx") or {}
    ndx = summary.get("ndx") or {}
    spx_chg = spx.get("chg_pct") if spx.get("chg_pct") is not None else 0.0
    ndx_chg = ndx.get("chg_pct") if ndx.get("chg_pct") is not None else 0.0
    spx_close = spx.get("close") if spx.get("close") is not None else 0.0
    tnx_close = (summary.get("tnx") or {}).get("close")
    tnx_close = tnx_close if tnx_close is not None else 0.0
    tnx_bp = tnx_chg_bp if tnx_chg_bp is not None else 0.0
    spx_dd_val = spx_dd if spx_dd is not None else 0.0
    dir_word = "收涨" if spx_chg >= 0 else "收跌"

    mag_desc = ""
    if mag7_list:
        mag_sorted = sorted(mag7_list, key=lambda x: x["chg_pct"], reverse=True)
        leader, laggard = mag_sorted[0], mag_sorted[-1]
        mag_desc = f"权重龙头方面，{leader['name']}({leader['symbol']}) 领涨 {leader['chg_pct']:+.2f}%，{laggard['name']}({laggard['symbol']}) 表现相对偏弱（{laggard['chg_pct']:+.2f}%）。"

    rate_desc = (
        f"10年期美债收益率回落 {abs(tnx_bp):.1f} bp 至 {tnx_close:.2f}%，对美股大盘估值形成支撑"
        if tnx_bp <= 0
        else f"10年期美债收益率上行 {abs(tnx_bp):.1f} bp 至 {tnx_close:.2f}%，对大盘整体估值构成一定压制"
    )

    vol_desc = ""
    if vol_chg is not None:
        vol_desc = (
            f"VIX 上行 {abs(vol_chg):.1f}%，避险情绪有所升温。"
            if vol_chg > 0
            else f"VIX 回落 {abs(vol_chg):.1f}%，避险情绪有所缓和。"
        )

    if spx_dd_val <= -10:
        pos_desc = f"当前标普500较近一年高点回撤 {spx_dd_val:.2f}%，已进入中深度回调区域，左侧分批布局赔率较高。"
    elif spx_dd_val <= -3:
        pos_desc = f"当前标普500较近一年高点回撤 {spx_dd_val:.2f}%，处于常规震荡消化区间，适合保持既有定投节奏。"
    else:
        pos_desc = f"当前标普500距离近一年高点仅差 {abs(spx_dd_val):.2f}%，趋势强劲但短期安全边际偏薄，追高需控制单笔仓位。"

    bias_desc = f"指数现价较200日均线乖离率为 {spx_ma200_bias:+.2f}%。" if spx_ma200_bias is not None else "指数200日均线数据暂缺。"

    light_map = {
        "green": "综合情绪绿灯，适合适度加投。",
        "yellow": "综合情绪黄灯，按计划定投即可。",
        "red": "综合情绪红灯，控制追高节奏。"
    }

    p1 = f"核心驱动：隔夜标普500指数{dir_word} {abs(spx_chg):.2f}%（纳指100变动 {ndx_chg:+.2f}%）。{mag_desc}宏观层面，{rate_desc}。"
    if vol_desc:
        p1 += vol_desc
    p2 = f"位置与观察点：{bias_desc}{pos_desc}{light_map.get(overall_light, light_map['yellow'])}"

    return {
        "source": "rule",
        "headline": f"标普500{dir_word} {abs(spx_chg):.2f}%，报 {spx_close:,.2f} 点",
        "paragraphs": [p1, p2]
    }


def generate_ai_commentary(payload, target="ndx"):
    api_key = os.getenv("LLM_API_KEY", "").strip()
    if not api_key:
        return None
    base_url = os.getenv("LLM_BASE_URL", "https://api.deepseek.com/v1").rstrip("/")
    model = os.getenv("LLM_MODEL", "deepseek-chat")
    target_name = "标普500" if target == "spx" else "纳斯达克100"
    target_focus = (
        "分析侧重：重点分析宏观利率/美债收益率、大盘权重与板块轮动对标普500的驱动。"
        if target == "spx"
        else "分析侧重：重点分析科技/AI 权重股分化、成长估值与波动率变化对纳指100的驱动。"
    )

    prompt = (
        f"你是理性克制的指数基金投研助手。请根据以下最新美股收盘 JSON 数据，撰写今日{target_name}收盘解读。"
        "要求：输出严格 JSON，包含 headline（22字内标题，优先概括主导驱动与方向）和 paragraphs（2段字符串数组，每段1～2句话：第一段讲核心涨跌原因，第二段讲当前所处位置与后续观察/定投重点）。"
        "严禁使用 Emoji，严禁使用“综上所述、总而言之、值得注意的是、投资者需要注意”等套话。"
        "禁止逐条复述面板中已有的指标数值（如 VIX、恐慌贪婪分值、MA200 点位、回撤百分比），仅在解释涨跌原因或位置阶段时引用关键事实。"
        f"{target_focus}"
        "语言简洁客观，不夸张、不荐股。\n\n"
        f"数据：{json.dumps(payload, ensure_ascii=False)}"
    )
    try:
        res = requests.post(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.4,
                "response_format": {"type": "json_object"}
            },
            timeout=25
        )
        if res.status_code != 200:
            return None
        content = res.json()["choices"][0]["message"]["content"].strip()
        content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content)
        parsed = json.loads(content)
        if parsed.get("headline") and isinstance(parsed.get("paragraphs"), list):
            parsed["source"] = "ai"
            return parsed
    except Exception:
        pass
    return None


def main():
    os.makedirs("data", exist_ok=True)

    prev_closes = load_previous_market_closes(OUTPUT_FILE)

    # 拉取全历史日线以支持 15天/30天/90天/365天/全部 以及 近252日/3年/5年/10年/成立以来 回撤图谱
    ndx_s, ndx_prev = repair_daily_series("^NDX", get_close_series("^NDX", "max"), prev_closes=prev_closes)
    spx_s, spx_prev = repair_daily_series("^GSPC", get_close_series("^GSPC", "max"), prev_closes=prev_closes)
    if len(ndx_s) < 2 or len(spx_s) < 2:
        print(f"警告：核心指数数据不足（NDX={len(ndx_s)}, SPX={len(spx_s)}），保留现有 {OUTPUT_FILE} 不覆盖")
        return False

    vix_s, vix_prev = repair_daily_series("^VIX", get_close_series("^VIX", "3mo"), prev_closes=prev_closes)
    vxn_s, vxn_prev = repair_daily_series("^VXN", get_close_series("^VXN", "3mo"), prev_closes=prev_closes)
    tnx_s, tnx_prev = repair_daily_series("^TNX", get_close_series("^TNX", "1mo"), prev_closes=prev_closes)

    ndx_stat = latest_stat(ndx_s, prev_close=ndx_prev)
    spx_stat = latest_stat(spx_s, prev_close=spx_prev)
    vix_val = round(float(vix_s.iloc[-1]), 2) if not vix_s.empty else None
    vix_chg = calc_chg_pct(float(vix_s.iloc[-1]), vix_prev) if len(vix_s) >= 2 else None
    vxn_val = round(float(vxn_s.iloc[-1]), 2) if not vxn_s.empty else None
    vxn_chg = calc_chg_pct(float(vxn_s.iloc[-1]), vxn_prev) if len(vxn_s) >= 2 else None
    tnx_cur = round(float(tnx_s.iloc[-1]), 2) if not tnx_s.empty else 0.0
    tnx_chg_bp = round((float(tnx_s.iloc[-1]) - float(tnx_prev)) * 100, 1) if (len(tnx_s) >= 2 and tnx_prev is not None) else 0.0

    spx_pe = fetch_etf_pe("SPY", 23.6)
    ndx_pe = fetch_etf_pe("QQQ", 27.0)
    spx_pe_pct = int(min(98, max(5, round((spx_pe - 10) / 18 * 100))))

    mag7_list = []
    for sym, cn_name in MAG7.items():
        s, prev_p = repair_daily_series(sym, get_close_series(sym, "10d"), prev_closes=prev_closes)
        if len(s) >= 2 and prev_p:
            pct = calc_chg_pct(float(s.iloc[-1]), prev_p)
            if pct is not None:
                mag7_list.append({"symbol": sym, "name": cn_name, "close": round(float(s.iloc[-1]), 2), "chg_pct": pct})

    ma200_raw = float(ndx_s.rolling(200, min_periods=1).mean().iloc[-1]) if not ndx_s.empty else None
    ma60_raw = float(ndx_s.rolling(60, min_periods=1).mean().iloc[-1]) if not ndx_s.empty else None
    ma200 = round(ma200_raw, 2) if ma200_raw is not None and math.isfinite(ma200_raw) and ma200_raw > 0 else None
    ma60 = round(ma60_raw, 2) if ma60_raw is not None and math.isfinite(ma60_raw) and ma60_raw > 0 else None
    ma200_bias = round((ndx_stat["close"] - ma200) / ma200 * 100, 2) if (ma200 and ndx_stat["close"] is not None) else None
    spx_ma200_raw = float(spx_s.rolling(200, min_periods=1).mean().iloc[-1]) if not spx_s.empty else None
    spx_ma60_raw = float(spx_s.rolling(60, min_periods=1).mean().iloc[-1]) if not spx_s.empty else None
    spx_ma200 = round(spx_ma200_raw, 2) if spx_ma200_raw is not None and math.isfinite(spx_ma200_raw) and spx_ma200_raw > 0 else None
    spx_ma60 = round(spx_ma60_raw, 2) if spx_ma60_raw is not None and math.isfinite(spx_ma60_raw) and spx_ma60_raw > 0 else None
    spx_ma200_bias = round((spx_stat["close"] - spx_ma200) / spx_ma200 * 100, 2) if (spx_ma200 and spx_stat["close"] is not None) else None
    rsi14 = calc_rsi(ndx_s, 14)

    ndx_dd_views = build_drawdown_views(ndx_s)
    spx_dd_views = build_drawdown_views(spx_s)
    ndx_dd_data = ndx_dd_views["252d"]
    spx_dd_data = spx_dd_views["252d"]
    compare_views = build_compare_views(ndx_s, spx_s)

    fg = fetch_cnn_fear_greed()
    fg_score = fg["score"]

    ma_detail = (
        f"200日均线 {ma200:,.0f} / 60日均线 {ma60:,.0f}"
        if (ma200 is not None and ma60 is not None)
        else "均线数据暂缺"
    )
    indicators = [
        make_indicator("CNN 恐慌与贪婪指数", f"{fg_score}" if fg_score is not None else "暂缺",
                       "绿灯: <35 | 黄灯: 35-65 | 红灯: >65", f"当前情绪评级：{fg['rating'] or '未获取'}",
                       fg_score, lambda v: v < 35, lambda v: v > 65,
                       tip="衡量美股投资者整体情绪（0 为极度恐慌、100 为极度贪婪）。低于 35 往往对应情绪悲观、分批布局性价比较高；高于 65 则提示市场偏热，追高需谨慎。"),
        make_indicator("纳指波动率 (VXN)", f"{vxn_val}" if vxn_val is not None else "暂缺",
                       "绿灯: >25 | 黄灯: 16-25 | 红灯: <16", "反映市场对纳指100未来30天波动的恐慌定价",
                       vxn_val, lambda v: v > 25, lambda v: v < 16,
                       tip="反映市场对纳斯达克 100 未来 30 天波动幅度的预期，俗称纳指恐慌指数。数值高于 25 说明短期避险情绪升温、易出现错杀机会；低于 16 表示市场偏平静。"),
        make_indicator("纳指100 年线乖离率", f"{ma200_bias:+.2f}%" if ma200_bias is not None else "暂缺",
                       "绿灯: <0% | 黄灯: 0%-12% | 红灯: >12%", ma_detail,
                       ma200_bias, lambda v: v < 0, lambda v: v > 12,
                       tip="衡量纳指 100 当前点位偏离 200 日均线（年线）的幅度。低于 0% 说明指数跌破年线、处于偏弱低位区；高于 12% 说明短期涨幅偏大，需注意均值回归风险。"),
        make_indicator("纳指100 强弱指标 (RSI14)", f"{rsi14}" if rsi14 is not None else "暂缺",
                       "绿灯: <35 | 黄灯: 35-70 | 红灯: >70", "衡量短期超买与超卖动能",
                       rsi14, lambda v: v < 35, lambda v: v > 70,
                       tip="通过近 14 个交易日涨跌幅对比衡量短期买卖动能（0 至 100）。低于 35 偏超卖、短线承压但易酝酿反弹；高于 70 偏超买，不宜盲目追涨。"),
        make_indicator("年度动态回撤深度", f"{ndx_dd_data['current_dd']:.2f}%",
                       "绿灯: <=-10% | 黄灯: -10%至-3% | 红灯: >-3%",
                       f"近一年峰值 {ndx_dd_data['peak_price']:,.2f}，最大回撤 {ndx_dd_data['max_dd']:.2f}%",
                       ndx_dd_data["current_dd"], lambda v: v <= -10, lambda v: v > -3,
                       tip="表示纳指 100 当前点位较近一年最高点已回落的幅度。回撤达到 -10% 及以上时左侧分批定投赔率更高；接近 0% 说明临近阶段新高，安全边际偏薄。")
    ]

    score_map = {"green": 1, "yellow": 0, "red": -1}
    total_score = sum(score_map[i["light"]] for i in indicators)
    if total_score >= 2:
        overall_light, overall_label = "green", "绿灯 · 左侧机会 / 适合积极定投"
    elif total_score <= -2:
        overall_light, overall_label = "red", "红灯 · 情绪偏热 / 严控追高节奏"
    else:
        overall_light, overall_label = "yellow", "黄灯 · 情绪中性 / 保持常规定投"

    summary = {
        "ndx": ndx_stat,
        "spx": spx_stat,
        "tnx": {"close": tnx_cur, "chg_bp": tnx_chg_bp},
        "vix": {"close": vix_val, "chg_pct": vix_chg, "date": vix_s.index[-1].strftime("%Y-%m-%d") if not vix_s.empty else ""},
        "fear_greed": fg,
        "pe": {"spx": spx_pe, "spx_pct": spx_pe_pct, "ndx": ndx_pe},
        "ma200": ma200,
        "ma60": ma60,
        "spx_ma200": spx_ma200,
        "spx_ma60": spx_ma60
    }

    ai_payload = {
        "summary": summary,
        "mag7": mag7_list,
        "ndx_drawdown": ndx_dd_data["current_dd"],
        "overall_sentiment": overall_label
    }
    commentary = generate_ai_commentary(ai_payload, target="ndx") or generate_rule_commentary(
        summary, mag7_list, overall_light, ndx_dd_data["current_dd"], ma200_bias, tnx_chg_bp, vol_chg=vxn_chg
    )
    ai_payload_spx = {
        "summary": summary,
        "mag7": mag7_list,
        "spx_drawdown": spx_dd_data["current_dd"],
        "spx_ma200_bias": spx_ma200_bias,
        "overall_sentiment": overall_label
    }
    commentary_spx = generate_ai_commentary(ai_payload_spx, target="spx") or generate_spx_rule_commentary(
        summary, mag7_list, overall_light, spx_dd_data["current_dd"], spx_ma200_bias, tnx_chg_bp, vol_chg=vix_chg
    )

    now_utc = datetime.now(timezone.utc)
    session_info = get_us_session_info(now_utc)
    overnight_benchmarks = {
        sym: get_us_overnight_quote(sym, now_dt=now_utc)
        for sym in ("QQQ", "SPY")
    }

    tz_bj = timezone(timedelta(hours=8))
    output = {
        "updated_at": datetime.now(tz_bj).strftime("%Y-%m-%d %H:%M:%S"),
        "trade_date": ndx_stat["date"],
        "overnight": {
            "is_overnight": session_info["is_overnight"],
            "session": session_info["session"],
            "et_time": session_info["et_time"],
            "benchmarks": {
                sym: {
                    "symbol": sym,
                    "overnight_applied": bool(q.get("overnight_applied")),
                    "data_source": q.get("data_source", "static"),
                    "fallback_reason": q.get("fallback_reason"),
                    "regular_close": q.get("regular_close"),
                    "overnight_price": q.get("overnight_price"),
                    "overnight_chg_pct": q.get("overnight_chg_pct"),
                    "executed_checks": q.get("executed_checks", []),
                    "skipped_checks": q.get("skipped_checks", []),
                }
                for sym, q in overnight_benchmarks.items()
            }
        },
        "summary": summary,
        "mag7": mag7_list,
        "sentiment": {
            "overall_light": overall_light,
            "overall_label": overall_label,
            "indicators": indicators
        },
        "commentary": commentary,
        "commentary_spx": commentary_spx,
        "drawdown": {"ndx": ndx_dd_data, "spx": spx_dd_data},
        "drawdown_views": {"ndx": ndx_dd_views, "spx": spx_dd_views},
        "monthly_returns": build_monthly_returns(ndx_s, spx_s),
        "compare_15d": compare_views["15d"],
        "compare_views": compare_views,
        "fx_impact": build_fx_impact()
    }

    write_json_atomic(OUTPUT_FILE, output, compact=True)
    return True


if __name__ == "__main__":
    main()
