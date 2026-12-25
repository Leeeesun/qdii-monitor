import json
import math
import os
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

try:
    import requests
except ImportError:
    requests = None

ET_TZ = ZoneInfo("America/New_York")

NYSE_AMEX_SYMBOLS = frozenset({
    "SPY", "IVV", "VOO", "DIA", "XBI", "USO", "GLD",
    "SLV", "IWM", "SPLG", "VTI", "VT", "XLK", "XLF", "XLE", "XLV", "ARKK"
})

NICHE_ETF_SYMBOLS = frozenset({
    "XBI", "USO", "GLD", "SLV", "ARKK", "XLE", "XLF", "XLV"
})

DEFAULT_MIN_VOLUME_5M = 500
NICHE_MIN_VOLUME_5M = 1500
DEFAULT_MAX_DEVIATION_PCT = 3.5
NICHE_MAX_DEVIATION_PCT = 2.0
DEFAULT_MAX_SPREAD_PCT = 0.8

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept": "application/json, text/plain, */*",
}


def _to_float(val):
    if val is None:
        return None
    if isinstance(val, bool):
        return None
    if isinstance(val, str):
        s = val.strip()
        if not s or s in ("-", "--", "N/A", "null", "None"):
            return None
        val = s
    try:
        num = float(val)
        return num if math.isfinite(num) else None
    except (TypeError, ValueError):
        return None


def _to_pos_float(val):
    num = _to_float(val)
    return num if (num is not None and num > 0) else None


def _to_nonneg_float(val):
    num = _to_float(val)
    return num if (num is not None and num >= 0) else None


def _default_http_get(url, params=None, headers=None, timeout=8):
    req_headers = {**DEFAULT_HEADERS, **(headers or {})}
    if requests is not None:
        res = requests.get(url, params=params, headers=req_headers, timeout=timeout)
        status = res.status_code
        data = res.json() if status == 200 else None
        return status, data

    full_url = url
    if params:
        query = urllib.parse.urlencode(params)
        sep = "&" if "?" in url else "?"
        full_url = f"{url}{sep}{query}"
    req = urllib.request.Request(full_url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        status = getattr(resp, "status", 200)
        body = resp.read().decode("utf-8")
        data = json.loads(body) if status == 200 else None
        return status, data


def _easter_sunday(year):
    """Meeus/Jones/Butcher Gregorian Easter algorithm."""
    a = year % 19
    b = year // 100
    c = year % 100
    d = b // 4
    e = b % 4
    f = (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i = c // 4
    k = c % 4
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month = (h + l - 7 * m + 114) // 31
    day = ((h + l - 7 * m + 114) % 31) + 1
    return date(year, month, day)


def _observed_date(d):
    if d.weekday() == 5:  # Saturday -> Friday
        return d - timedelta(days=1)
    if d.weekday() == 6:  # Sunday -> Monday
        return d + timedelta(days=1)
    return d


def _nth_weekday(year, month, weekday, n):
    first = date(year, month, 1)
    offset = (weekday - first.weekday()) % 7
    return first + timedelta(days=offset + (n - 1) * 7)


def _last_weekday(year, month, weekday):
    nxt = date(year + (1 if month == 12 else 0), 1 if month == 12 else month + 1, 1)
    last = nxt - timedelta(days=1)
    offset = (last.weekday() - weekday) % 7
    return last - timedelta(days=offset)


def get_us_market_holidays(year):
    """NYSE/NASDAQ 法定全天休市日集合。"""
    holidays = {
        _observed_date(date(year, 1, 1)),                # New Year's Day
        _nth_weekday(year, 1, 0, 3),                     # MLK Jr. Day (3rd Mon Jan)
        _nth_weekday(year, 2, 0, 3),                     # Presidents' Day (3rd Mon Feb)
        _easter_sunday(year) - timedelta(days=2),        # Good Friday
        _last_weekday(year, 5, 0),                       # Memorial Day (last Mon May)
        _observed_date(date(year, 6, 19)),               # Juneteenth
        _observed_date(date(year, 7, 4)),                # Independence Day
        _nth_weekday(year, 9, 0, 1),                     # Labor Day (1st Mon Sep)
        _nth_weekday(year, 11, 3, 4),                    # Thanksgiving (4th Thu Nov)
        _observed_date(date(year, 12, 25)),              # Christmas Day
    }
    # If Jan 1 of next year is Saturday, observed on Dec 31 of current year
    next_ny = _observed_date(date(year + 1, 1, 1))
    if next_ny.year == year:
        holidays.add(next_ny)
    return holidays


def is_us_market_holiday(et_date):
    return et_date in get_us_market_holidays(et_date.year)


def get_us_session_info(now_dt=None):
    """识别当前美东时间及是否处于美股 24x5 夜盘窗口（自动兼容夏令时/冬令时与美股休市日）。

    Blue Ocean ATS 夜盘窗口：美东时间周日至周四 20:00 至次日 04:00（覆盖冬令时北京 09:00-10:00）；
    排除周末休市（美东周五 20:00 至周日 20:00）及美股法定全天休市日。
    """
    if now_dt is None:
        et_dt = datetime.now(ET_TZ)
    elif now_dt.tzinfo is None:
        et_dt = now_dt.replace(tzinfo=timezone.utc).astimezone(ET_TZ)
    else:
        et_dt = now_dt.astimezone(ET_TZ)

    wd = et_dt.weekday()  # Mon=0 .. Sun=6
    hour = et_dt.hour
    minute = et_dt.minute
    tz_abbr = et_dt.tzname() or "ET"
    et_str = et_dt.strftime("%Y-%m-%d %H:%M:%S")

    # 周末休市：周五 20:00 起至周日 20:00 前
    is_weekend_closed = (
        (wd == 4 and hour >= 20)
        or (wd == 5)
        or (wd == 6 and hour < 20)
    )
    if is_weekend_closed:
        return {
            "is_overnight": False,
            "session": "weekend_closed",
            "et_time": f"{et_str} {tz_abbr}",
            "et_tz": tz_abbr,
            "reason": "weekend_closed",
        }

    # 美股法定休市日判断：20:00 起夜盘归属次日交易日；其余时段归属当日
    trade_date = (et_dt.date() + timedelta(days=1)) if hour >= 20 else et_dt.date()
    if is_us_market_holiday(trade_date):
        return {
            "is_overnight": False,
            "session": "holiday_closed",
            "et_time": f"{et_str} {tz_abbr}",
            "et_tz": tz_abbr,
            "reason": "us_market_holiday",
        }

    # 夜盘窗口：20:00 <= t < 24:00 或 00:00 <= t < 04:00（兼容冬令时北京 09:00-10:00）
    if hour >= 20 or hour < 4:
        return {
            "is_overnight": True,
            "session": "overnight",
            "et_time": f"{et_str} {tz_abbr}",
            "et_tz": tz_abbr,
            "reason": None,
        }

    if (4 <= hour < 9) or (hour == 9 and minute < 30):
        session = "pre_market"
    elif (hour == 9 and minute >= 30) or (10 <= hour < 16):
        session = "regular"
    else:
        session = "post_market"

    return {
        "is_overnight": False,
        "session": session,
        "et_time": f"{et_str} {tz_abbr}",
        "et_tz": tz_abbr,
        "reason": "non_overnight_session",
    }


def is_us_overnight_session(now_dt=None):
    return bool(get_us_session_info(now_dt)["is_overnight"])


def get_eastmoney_secid(symbol):
    """自动区分纳斯达克（105.{symbol}）与纽交所/AMEX（106.{symbol}）。"""
    sym = str(symbol or "").strip().upper()
    market = "106" if sym in NYSE_AMEX_SYMBOLS else "105"
    return f"{market}.{sym}"


def fetch_yahoo_v8_quote(symbol, timeout=8, http_get=None):
    """第一优先级（主源）：Yahoo Finance v8 Chart 接口。"""
    sym = str(symbol or "").strip().upper()
    getter = http_get or _default_http_get
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{urllib.parse.quote(sym)}"
    params = {"interval": "1m", "range": "1d", "includePrePost": "true"}

    try:
        status, payload = getter(url, params=params, headers=None, timeout=timeout)
        if status != 200 or not isinstance(payload, dict):
            return None, f"yahoo:http_{status}"
        chart = payload.get("chart") or {}
        if chart.get("error"):
            return None, "yahoo:api_error"
        results = chart.get("result") or []
        if not results or not isinstance(results[0], dict):
            return None, "yahoo:empty_result"

        r0 = results[0]
        meta = r0.get("meta") or {}
        regular_close = _to_pos_float(meta.get("regularMarketPrice"))
        prev_close = (
            _to_pos_float(meta.get("chartPreviousClose"))
            or _to_pos_float(meta.get("previousClose"))
        )

        indicators = r0.get("indicators") or {}
        quote_list = indicators.get("quote") or []
        q0 = quote_list[0] if (quote_list and isinstance(quote_list[0], dict)) else {}
        closes = q0.get("close") if isinstance(q0.get("close"), list) else []
        volumes = q0.get("volume") if isinstance(q0.get("volume"), list) else []

        latest_price = None
        last_close_idx = -1
        for idx in range(len(closes) - 1, -1, -1):
            c_val = _to_pos_float(closes[idx])
            if c_val is not None:
                latest_price = c_val
                last_close_idx = idx
                break

        if latest_price is None:
            for meta_key in ("overnightMarketPrice", "postMarketPrice", "preMarketPrice"):
                cand = _to_pos_float(meta.get(meta_key))
                if cand is not None:
                    latest_price = cand
                    break

        has_regular_close = regular_close is not None
        if regular_close is None:
            regular_close = prev_close

        if latest_price is None or (regular_close is None and prev_close is None):
            return None, "yahoo:missing_price"

        reported_chg_pct = None
        for pct_key in ("overnightMarketChangePercent", "postMarketChangePercent", "preMarketChangePercent"):
            cand_pct = _to_float(meta.get(pct_key))
            if cand_pct is not None:
                reported_chg_pct = round(cand_pct, 2)
                break
        if reported_chg_pct is None and not has_regular_close:
            cand_reg_pct = _to_float(meta.get("regularMarketChangePercent"))
            if cand_reg_pct is not None:
                reported_chg_pct = round(cand_reg_pct, 2)

        volume_5m = None
        if volumes:
            if last_close_idx >= 0 and len(closes) == len(volumes):
                end_idx = last_close_idx + 1
                start_idx = max(0, end_idx - 5)
                vol_slice = volumes[start_idx:end_idx]
            else:
                vol_slice = volumes[-5:]
            valid_vols = [v for v in (_to_nonneg_float(x) for x in vol_slice) if v is not None]
            if valid_vols:
                volume_5m = round(sum(valid_vols), 2)

        bid = _to_pos_float(meta.get("bid"))
        ask = _to_pos_float(meta.get("ask"))
        if bid is None or ask is None or ask < bid:
            bid, ask = None, None

        return {
            "symbol": sym,
            "data_source": "yahoo",
            "latest_price": round(latest_price, 4),
            "regular_close": round(regular_close, 4) if has_regular_close else None,
            "prev_close": round(prev_close, 4) if prev_close is not None else round(regular_close, 4),
            "reported_chg_pct": reported_chg_pct,
            "chg_basis": "regular_close" if has_regular_close else "prev_close",
            "volume_5m": volume_5m,
            "bid": round(bid, 4) if bid is not None else None,
            "ask": round(ask, 4) if ask is not None else None,
        }, None
    except Exception as exc:
        return None, f"yahoo:{type(exc).__name__}"


def fetch_eastmoney_quote(symbol, timeout=8, http_get=None, known_regular_close=None):
    """第二优先级（国内直连备选）：东方财富美股实时行情接口。"""
    sym = str(symbol or "").strip().upper()
    getter = http_get or _default_http_get
    secid = get_eastmoney_secid(sym)
    url = "https://push2.eastmoney.com/api/qt/stock/get"
    params = {
        "secid": secid,
        "fields": "f43,f47,f58,f59,f60,f19,f39,f170",
    }
    headers = {"Referer": "https://quote.eastmoney.com/"}

    try:
        status, payload = getter(url, params=params, headers=headers, timeout=timeout)
        if status != 200 or not isinstance(payload, dict):
            return None, f"eastmoney:http_{status}"
        data = payload.get("data")
        if not isinstance(data, dict) or not data:
            return None, "eastmoney:empty_data"

        # 价格比例缩放校验（默认 / 1000.0，如返回有效 f59 精度则按 10**f59 校验）
        f59_raw = _to_float(data.get("f59"))
        if f59_raw is not None and f59_raw in (0.0, 1.0, 2.0, 3.0, 4.0):
            divisor = 10.0 ** int(f59_raw)
        else:
            divisor = 1000.0

        raw_latest = _to_pos_float(data.get("f43"))
        raw_prev = _to_pos_float(data.get("f60"))
        if raw_latest is None or raw_prev is None:
            return None, "eastmoney:missing_price"

        latest_price = raw_latest / divisor
        prev_close = raw_prev / divisor

        # 合理性校验：防未缩放/错误缩放或异常哨兵值
        if not (0.01 <= latest_price <= 1_000_000.0 and 0.01 <= prev_close <= 1_000_000.0):
            return None, "eastmoney:invalid_scale"
        ratio = latest_price / prev_close
        if not (0.5 <= ratio <= 1.5):
            return None, "eastmoney:price_ratio_abnormal"

        volume = _to_nonneg_float(data.get("f47"))

        raw_bid = _to_pos_float(data.get("f19"))
        raw_ask = _to_pos_float(data.get("f39"))
        bid = (raw_bid / divisor) if raw_bid is not None else None
        ask = (raw_ask / divisor) if raw_ask is not None else None
        if (
            bid is None
            or ask is None
            or ask < bid
            or not (0.5 * latest_price <= bid <= 1.5 * latest_price)
            or not (0.5 * latest_price <= ask <= 1.5 * latest_price)
        ):
            bid, ask = None, None

        raw_f170 = _to_float(data.get("f170"))
        reported_chg_pct = round(raw_f170 / 100.0, 2) if raw_f170 is not None else None
        reg_close = _to_pos_float(known_regular_close)

        return {
            "symbol": sym,
            "secid": secid,
            "data_source": "eastmoney",
            "latest_price": round(latest_price, 4),
            "regular_close": round(reg_close, 4) if reg_close is not None else None,
            "prev_close": round(prev_close, 4),
            "reported_chg_pct": reported_chg_pct,
            "chg_basis": "regular_close" if reg_close is not None else "prev_close",
            "volume_5m": round(volume, 2) if volume is not None else None,
            "bid": round(bid, 4) if bid is not None else None,
            "ask": round(ask, 4) if ask is not None else None,
        }, None
    except Exception as exc:
        return None, f"eastmoney:{type(exc).__name__}"


def fetch_finnhub_quote(symbol, api_key=None, timeout=8, http_get=None, known_regular_close=None):
    """第三优先级（最终兜底）：Finnhub Quote 接口。未配置 FINNHUB_API_KEY 时优雅跳过。"""
    sym = str(symbol or "").strip().upper()
    token = (api_key if api_key is not None else os.getenv("FINNHUB_API_KEY", "")).strip()
    if not token:
        return None, "finnhub:skipped_no_api_key"

    getter = http_get or _default_http_get
    url = "https://finnhub.io/api/v1/quote"
    params = {"symbol": sym, "token": token}

    try:
        status, payload = getter(url, params=params, headers=None, timeout=timeout)
        if status != 200 or not isinstance(payload, dict):
            return None, f"finnhub:http_{status}"

        latest_price = _to_pos_float(payload.get("c"))
        prev_close = _to_pos_float(payload.get("pc"))
        if latest_price is None or prev_close is None:
            return None, "finnhub:missing_price"

        raw_dp = _to_float(payload.get("dp"))
        reported_chg_pct = round(raw_dp, 2) if raw_dp is not None else None
        reg_close = _to_pos_float(known_regular_close)

        return {
            "symbol": sym,
            "data_source": "finnhub",
            "latest_price": round(latest_price, 4),
            "regular_close": round(reg_close, 4) if reg_close is not None else None,
            "prev_close": round(prev_close, 4),
            "reported_chg_pct": reported_chg_pct,
            "chg_basis": "regular_close" if reg_close is not None else "prev_close",
            "volume_5m": None,
            "bid": None,
            "ask": None,
        }, None
    except Exception as exc:
        return None, f"finnhub:{type(exc).__name__}"


def fetch_us_quote_with_fallback(symbol, finnhub_api_key=None, timeout=8, http_get=None, known_regular_close=None):
    """三数据源自动降级链：Yahoo Finance v8 -> 东方财富 -> Finnhub。"""
    sym = str(symbol or "").strip().upper()
    errors = []

    q, err = fetch_yahoo_v8_quote(sym, timeout=timeout, http_get=http_get)
    if q is not None:
        return {"ok": True, **q, "source_errors": errors}
    errors.append(err)

    q, err = fetch_eastmoney_quote(
        sym, timeout=timeout, http_get=http_get, known_regular_close=known_regular_close
    )
    if q is not None:
        return {"ok": True, **q, "source_errors": errors}
    errors.append(err)

    q, err = fetch_finnhub_quote(
        sym, api_key=finnhub_api_key, timeout=timeout, http_get=http_get, known_regular_close=known_regular_close
    )
    if q is not None:
        return {"ok": True, **q, "source_errors": errors}
    errors.append(err)

    return {
        "ok": False,
        "symbol": sym,
        "data_source": "none",
        "latest_price": None,
        "regular_close": None,
        "prev_close": None,
        "reported_chg_pct": None,
        "chg_basis": None,
        "volume_5m": None,
        "bid": None,
        "ask": None,
        "source_errors": errors,
    }


def validate_overnight_quote(
    quote,
    symbol=None,
    min_volume_5m=None,
    max_deviation_pct=None,
    max_spread_pct=DEFAULT_MAX_SPREAD_PCT,
):
    """夜盘低流动性毛刺过滤（三道防线）。

    - 防线 A（成交量阈值）：默认 500 股，冷门/行业 ETF（如 XBI/USO/GLD）为 1500 股。
    - 防线 B（单边振幅熔断）：默认 3.5%，冷门品种 2.0%。
    - 防线 C（买卖价差过滤）：有效 bid/ask 下 (ask - bid) / bid > 0.8% 回退。
    - 缺失字段原则：无法执行的防线直接跳过（记入 skipped_checks），其余防线照常执行，
      不得将缺失字段误判为校验失败。
    """
    sym = str(symbol or (quote or {}).get("symbol") or "").strip().upper()
    is_niche = sym in NICHE_ETF_SYMBOLS
    vol_limit = min_volume_5m if min_volume_5m is not None else (
        NICHE_MIN_VOLUME_5M if is_niche else DEFAULT_MIN_VOLUME_5M
    )
    dev_limit = max_deviation_pct if max_deviation_pct is not None else (
        NICHE_MAX_DEVIATION_PCT if is_niche else DEFAULT_MAX_DEVIATION_PCT
    )
    spread_limit = max_spread_pct if max_spread_pct is not None else DEFAULT_MAX_SPREAD_PCT

    executed = []
    skipped = []
    failures = []

    if not isinstance(quote, dict):
        return {
            "passed": False,
            "fallback_reason": "invalid_quote",
            "executed_checks": executed,
            "skipped_checks": ["volume_5m", "price_deviation", "bid_ask_spread"],
            "overnight_chg_pct": None,
            "deviation_pct": None,
            "spread_pct": None,
        }

    latest_price = _to_pos_float(quote.get("latest_price"))
    regular_close = _to_pos_float(quote.get("regular_close"))
    prev_close = _to_pos_float(quote.get("prev_close"))
    reported_chg_pct = _to_float(quote.get("reported_chg_pct"))
    chg_basis = quote.get("chg_basis") or ("regular_close" if regular_close is not None else "prev_close")
    volume_5m = _to_nonneg_float(quote.get("volume_5m"))
    bid = _to_pos_float(quote.get("bid"))
    ask = _to_pos_float(quote.get("ask"))

    # 防线 A：成交量阈值
    if volume_5m is None:
        skipped.append("volume_5m")
    else:
        executed.append("volume_5m")
        if volume_5m < vol_limit:
            failures.append(f"low_volume({int(round(volume_5m))}<{vol_limit})")

    # 防线 B：单边振幅熔断（严格区分 regular_close 与 prev_close，优先使用数据源官方涨跌幅字段）
    overnight_chg_pct = None
    deviation_pct = None
    if latest_price is None:
        failures.append("missing_price")
    elif regular_close is not None:
        executed.append("price_deviation")
        if chg_basis == "regular_close" and quote.get("data_source") == "yahoo" and reported_chg_pct is not None:
            raw_chg = reported_chg_pct
        else:
            raw_chg = (latest_price - regular_close) / regular_close * 100.0
        overnight_chg_pct = round(raw_chg, 2)
        deviation_pct = round(abs(raw_chg), 2)
        if abs(raw_chg) > dev_limit:
            failures.append(f"price_deviation({deviation_pct:.2f}%>{dev_limit:.1f}%)")
    else:
        # 缺少常规收盘价（如东财/Finnhub 降级且未传入 known_regular_close）：
        # 优先读取数据源现成的 f170/dp 供观测，但不得拿 prev_close 冒充 regular_close 叠进动态溢价。
        if reported_chg_pct is not None:
            overnight_chg_pct = round(reported_chg_pct, 2)
            deviation_pct = round(abs(reported_chg_pct), 2)
        elif prev_close is not None:
            raw_chg = (latest_price - prev_close) / prev_close * 100.0
            overnight_chg_pct = round(raw_chg, 2)
            deviation_pct = round(abs(raw_chg), 2)
        failures.append("missing_regular_close")

    # 防线 C：买卖价差过滤
    spread_pct = None
    if bid is None or ask is None or ask < bid:
        skipped.append("bid_ask_spread")
    else:
        executed.append("bid_ask_spread")
        raw_spread = (ask - bid) / bid * 100.0
        spread_pct = round(raw_spread, 3)
        if raw_spread > spread_limit:
            failures.append(f"wide_spread({raw_spread:.2f}%>{spread_limit:.1f}%)")

    passed = len(failures) == 0
    return {
        "passed": passed,
        "fallback_reason": "; ".join(failures) if failures else None,
        "executed_checks": executed,
        "skipped_checks": skipped,
        "overnight_chg_pct": overnight_chg_pct,
        "deviation_pct": deviation_pct,
        "spread_pct": spread_pct,
    }


def get_us_overnight_quote(
    symbol,
    now_dt=None,
    finnhub_api_key=None,
    timeout=8,
    http_get=None,
    known_regular_close=None,
):
    """统一入口：判断美股夜盘时段 -> 三源降级拉取 -> 三道防线过滤。"""
    sym = str(symbol or "").strip().upper()
    session_info = get_us_session_info(now_dt)

    if not session_info["is_overnight"]:
        return {
            "symbol": sym,
            "is_overnight": False,
            "session": session_info["session"],
            "et_time": session_info["et_time"],
            "overnight_applied": False,
            "data_source": "static",
            "fallback_reason": session_info["reason"],
            "regular_close": _to_pos_float(known_regular_close),
            "overnight_price": None,
            "effective_price": _to_pos_float(known_regular_close),
            "overnight_chg_pct": None,
            "executed_checks": [],
            "skipped_checks": [],
            "source_errors": [],
        }

    fetched = fetch_us_quote_with_fallback(
        sym,
        finnhub_api_key=finnhub_api_key,
        timeout=timeout,
        http_get=http_get,
        known_regular_close=known_regular_close,
    )
    if not fetched["ok"]:
        reg = _to_pos_float(known_regular_close)
        return {
            "symbol": sym,
            "is_overnight": True,
            "session": session_info["session"],
            "et_time": session_info["et_time"],
            "overnight_applied": False,
            "data_source": "none",
            "fallback_reason": "all_sources_failed",
            "regular_close": reg,
            "overnight_price": None,
            "effective_price": reg,
            "overnight_chg_pct": None,
            "executed_checks": [],
            "skipped_checks": [],
            "source_errors": fetched["source_errors"],
        }

    validation = validate_overnight_quote(fetched, symbol=sym)
    reg_close = fetched["regular_close"]
    ov_price = fetched["latest_price"]
    applied = bool(validation["passed"])

    return {
        "symbol": sym,
        "is_overnight": True,
        "session": session_info["session"],
        "et_time": session_info["et_time"],
        "overnight_applied": applied,
        "data_source": fetched["data_source"],
        "fallback_reason": validation["fallback_reason"],
        "regular_close": reg_close,
        "overnight_price": ov_price,
        "effective_price": ov_price if applied else reg_close,
        "overnight_chg_pct": validation["overnight_chg_pct"],
        "deviation_pct": validation["deviation_pct"],
        "spread_pct": validation["spread_pct"],
        "volume_5m": fetched["volume_5m"],
        "executed_checks": validation["executed_checks"],
        "skipped_checks": validation["skipped_checks"],
        "source_errors": fetched["source_errors"],
    }


def calc_dual_premium(price, latest_nav, fallback_hist_premium=None, overnight_quote=None):
    """计算双轨溢价率（static_premium 与 dynamic_premium）。

    - 静态溢价率（static_premium）：严格沿用改前口径，仅按最新公布常规收盘净值计算。
    - 动态溢价率（dynamic_premium）：仅当美股夜盘时段且三道防线校验通过时，
      基于夜盘相对常规收盘涨跌幅修正估算净值；未通过或非夜盘时段等于 static_premium。
    """
    static_premium = None
    if price and latest_nav and latest_nav > 0:
        static_premium = round((price - latest_nav) / latest_nav * 100.0, 2)
    elif fallback_hist_premium is not None:
        static_premium = fallback_hist_premium

    oq = overnight_quote if isinstance(overnight_quote, dict) else {}
    data_source = oq.get("data_source") or "static"
    fallback_reason = oq.get("fallback_reason")
    overnight_chg_pct = oq.get("overnight_chg_pct")

    if (
        oq.get("overnight_applied")
        and price
        and latest_nav
        and latest_nav > 0
        and _to_pos_float(oq.get("regular_close")) is not None
        and _to_pos_float(oq.get("overnight_price")) is not None
    ):
        reg_close = float(oq["regular_close"])
        ov_price = float(oq["overnight_price"])
        dyn_nav = latest_nav * (ov_price / reg_close)
        dynamic_premium = round((price - dyn_nav) / dyn_nav * 100.0, 2)
        return {
            "static_premium": static_premium,
            "dynamic_premium": dynamic_premium,
            "premium": dynamic_premium,
            "estimated_nav": round(dyn_nav, 4),
            "overnight_applied": True,
            "overnight_chg_pct": overnight_chg_pct,
            "data_source": data_source,
            "fallback_reason": None,
        }

    return {
        "static_premium": static_premium,
        "dynamic_premium": static_premium,
        "premium": static_premium,
        "estimated_nav": latest_nav,
        "overnight_applied": False,
        "overnight_chg_pct": overnight_chg_pct,
        "data_source": data_source,
        "fallback_reason": fallback_reason,
    }
