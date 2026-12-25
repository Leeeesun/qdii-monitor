import hashlib
import json
import math
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
import akshare as ak
import pandas as pd
import requests
from bs4 import BeautifulSoup

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from us_overnight import calc_dual_premium, get_us_overnight_quote, get_us_session_info

NASDAQ_KW = r"纳斯达克|纳指"
SP500_KW = r"标普"
EXCLUDE_KW = r"美元|美钞|美汇|现汇|现钞|港币|港股|香港|中国|石油|天然气|消费|生物|医药|信息|科技精选|油气|医疗|黄金|商品|原油|房地产|红利"

LIMIT_TITLE_KWS = [
    "大额申购", "暂停申购", "暂停大额", "恢复申购", "申购限额",
    "金额限制", "限制申购", "申购上限", "限额", "节假日"
]

# P0-1: 兼容动宾分离句式（如“关于暂停<基金全称>申购业务的公告”）
LIMIT_TITLE_RE = re.compile(
    r"(?:暂停|恢复|限制|调整)[^，。；]{0,60}?(?:申购|定投|定期定额)"
)

# 排除非额度类公告（终止/暂停/新增单个销售机构合作、系统维护、基金合同修订、费率优惠、申购起点等）
NON_QUOTA_TITLE_PATTERNS = (
    re.compile(r"(?:终止|解除|停止)[^，。；]{0,40}?(?:基金销售|销售机构|代销机构|销售业务|代销业务|合作)"),
    re.compile(r"取消[^，。；]{0,40}?(?:基金销售|销售业务|代销业务|合作|代销资格|销售资格)"),
    re.compile(
        r"(?:暂停|停止)[^，。；]{0,40}?(?:"
        r"(?:基金销售(?:有限)?公司|证券股份(?:有限)?公司|银行股份(?:有限)?公司)[^，。；]{0,20}?(?:办理|相关销售业务|销售业务|代销业务|合作)"
        r"|(?:部分基金销售机构|基金销售机构|销售机构)[^，。；]{0,20}?(?:相关销售业务|销售业务|代销业务|合作|办理[^，。；]{0,15}?(?:销售业务|代销业务))"
        r")"
    ),
    re.compile(r"(?:增加|新增)[^，。；]{0,40}?(?:销售机构|代销机构)"),
    re.compile(r"(?:系统维护|系统升级|服务器维护|网上交易系统(?:服务|维护|升级|暂停)|服务提示|客服电话|人工服务|投顾服务|交易系统维护)"),
    re.compile(r"(?:基金合同|托管协议|招募说明书|产品资料概要|季度报告|中期报告|年度报告|费率优惠|费率调整|调整费率|投资起点|申购起点|最低申购|单笔最低|估值调整)"),
)

TRACKED_ETFS = [
    {"code": "159509", "mkt": "sz", "name": "景顺长城纳斯达克科技ETF(QDII)", "index": "纳斯达克科技市值加权", "symbol": "QQQ"},
    {"code": "159501", "mkt": "sz", "name": "嘉实纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159696", "mkt": "sz", "name": "易方达纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513100", "mkt": "sh", "name": "国泰纳斯达克100ETF", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159659", "mkt": "sz", "name": "招商纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159941", "mkt": "sz", "name": "广发纳斯达克100ETF", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513870", "mkt": "sh", "name": "富国纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513300", "mkt": "sh", "name": "华夏纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513390", "mkt": "sh", "name": "博时纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159660", "mkt": "sz", "name": "汇添富纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159632", "mkt": "sz", "name": "华安纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513110", "mkt": "sh", "name": "华泰柏瑞纳斯达克100ETF", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "159513", "mkt": "sz", "name": "大成纳斯达克100ETF(QDII)", "index": "纳斯达克100", "symbol": "QQQ"},
    {"code": "513500", "mkt": "sh", "name": "博时标普500ETF", "index": "标普500", "symbol": "SPY"},
    {"code": "159612", "mkt": "sz", "name": "国泰标普500ETF(QDII)", "index": "标普500", "symbol": "SPY"},
    {"code": "513650", "mkt": "sh", "name": "南方标普500ETF(QDII)", "index": "标普500", "symbol": "SPY"},
]

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://fundf10.eastmoney.com/"
}

CACHE_FILE = "data/fees_cache.json"
OVERRIDE_FILE = "data/direct_overrides.json"
AGENCY_OVERRIDE_FILE = "data/agency_overrides.json"
OUTPUT_FILE = "data/funds.json"
ETF_HISTORY_FILE = "data/etf_history.json"
FUND_HISTORY_FILE = "data/fund_history.json"
ETF_INLINE_HISTORY_DAYS = 90
FUND_HISTORY_DAYS = 120
CACHE_TTL_DAYS = 7
FETCH_WORKERS = 6

_THREAD_LOCAL = threading.local()
_NOTICES_LOCK = threading.Lock()


def get_http_session():
    sess = getattr(_THREAD_LOCAL, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update(HEADERS)
        _THREAD_LOCAL.session = sess
    return sess


def http_get_with_retry(url, params=None, timeout=8, retries=2, backoff=(0.8, 1.6)):
    sess = get_http_session()
    last_err = None
    for attempt in range(retries + 1):
        try:
            res = sess.get(url, params=params, headers=HEADERS, timeout=timeout)
            status_code = getattr(res, "status_code", 200)
            if status_code in (429, 500, 502, 503, 504):
                raise RuntimeError(f"HTTP {status_code}")
            return res
        except Exception as e:
            last_err = e
            if attempt < retries:
                delay = backoff[attempt] if attempt < len(backoff) else (backoff[-1] if backoff else 0)
                if delay > 0:
                    time.sleep(delay)
    raise last_err


def get_cache_ttl_days(code):
    digest = hashlib.md5(str(code).encode("utf-8")).hexdigest()
    return CACHE_TTL_DAYS + (int(digest[:8], 16) % 4)


def _is_redemption_only_title(title):
    t = str(title or "")
    return (
        "赎回" in t
        and not any(k in t for k in ("申购", "限额", "大额", "定投", "定期定额"))
    )


def _is_non_quota_title(title):
    t = str(title or "")
    if not t or _is_redemption_only_title(t):
        return True
    return any(p.search(t) for p in NON_QUOTA_TITLE_PATTERNS)


def is_limit_notice_title(title):
    t = str(title or "")
    if not t or _is_non_quota_title(t):
        return False
    return any(k in t for k in LIMIT_TITLE_KWS) or bool(LIMIT_TITLE_RE.search(t))


def _date_diff_days(d1_str, d2_str):
    try:
        d1 = datetime.strptime(str(d1_str)[:10], "%Y-%m-%d").date()
        d2 = datetime.strptime(str(d2_str)[:10], "%Y-%m-%d").date()
        return (d1 - d2).days
    except Exception:
        return None


def write_json_atomic(path, obj, compact=False):
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        if compact:
            json.dump(obj, f, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        else:
            json.dump(obj, f, ensure_ascii=False, indent=2, allow_nan=False)
    os.replace(tmp_path, path)


def fetch_with_retry(func, retries=3, delay=3, **kwargs):
    for i in range(retries):
        try:
            return func(**kwargs)
        except Exception as e:
            if i == retries - 1:
                raise e
            time.sleep(delay)


def load_json(path, default):
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except Exception:
            return default
    return default


def parse_percent(val):
    if val is None or pd.isna(val):
        return 0.0
    m = re.search(r"([+-]?\d+(?:\.\d+)?)", str(val))
    if not m:
        return 0.0
    num = float(m.group(1))
    return round(num, 4) if math.isfinite(num) else 0.0


def safe_float(val, digits=2):
    if val is None or pd.isna(val) or str(val).strip() in ("", "--", "-"):
        return None
    try:
        num = float(str(val).replace("%", "").replace(",", ""))
        return round(num, digits) if math.isfinite(num) else None
    except Exception:
        return None


def detect_share_class(name):
    upper = str(name or "").upper()
    m = re.search(r"(?:人民币|\)|\s)([ACDEFIT])(?:人民币|\s|\(|$)", upper)
    if m:
        return m.group(1)
    if upper.endswith(("A", "C", "D", "E", "F", "I", "T")):
        return upper[-1]
    return "其他"


def format_limit(val, status):
    st = "" if (status is None or pd.isna(status)) else str(status).strip()
    if "暂停" in st:
        return "暂停申购", 0
    try:
        num = float(val)
        if pd.isna(num):
            return "限大额(见公告)", -1
        if num >= 1e9:
            return "不限额", 999999999
        if num <= 0:
            if "限大额" in st:
                return "限大额(其他平台)", -1
            return "暂停申购", 0
        return f"{int(num):,} 元", int(num)
    except (ValueError, TypeError):
        return "未知", -1


def parse_cn_amount(num_str, unit):
    try:
        val = float(num_str.replace(",", ""))
        if unit == "万":
            val *= 10000
        elif unit == "千":
            val *= 1000
        return int(round(val))
    except Exception:
        return None


def _norm_cn_date(y, m, d):
    try:
        return f"{int(y):04d}-{int(m):02d}-{int(d):02d}"
    except Exception:
        return ""


def extract_schedule_from_text(text, title="", pub_date=""):
    """从公告正文/标题中精准解析生效日期(effective_date)与自动恢复日期(resume_date)"""
    combined = re.sub(r"\s+", "", f"{title}。{text or ''}")
    effective_date = ""
    resume_date = ""
    no_further_notice = bool(re.search(r"不再(?:另行|单独)公告", combined))
    is_holiday_suspend = bool(
        not _is_redemption_only_title(title)
        and re.search(r"(?:节假日|休市|非港股通|境外主要投资市场)", combined)
        and re.search(r"暂停(?:申购|办理|相关|上述|本基金)", combined)
    )

    # 1. 解析生效/暂停开始日期（兼容“因/于/自”、表格“起始日”、以及无前缀“2、2026年11月30日起”等写法）
    eff_pats = [
        r"(?:因|于|自)(\d{4})年(\d{1,2})月(\d{1,2})日(?:起|为境外|为非|暂停|将暂停|起暂停|起调整|起限制)",
        r"(\d{4})年(\d{1,2})月(\d{1,2})日[^。；]{0,20}?(?:暂停申购|暂停办理|将暂停)",
        r"(?:调整大额申购起始日|暂停大额申购起始日|暂停申购起始日|恢复申购起始日)[^\d]{0,6}(\d{4})年(\d{1,2})月(\d{1,2})日",
        r"(?:^|[。；：:、，,\d])(\d{4})年(\d{1,2})月(\d{1,2})日起"
    ]
    for pat in eff_pats:
        m = re.search(pat, combined)
        if m:
            effective_date = _norm_cn_date(m.group(1), m.group(2), m.group(3))
            break

    # 2. 解析恢复办理日期
    res_pats = [
        r"(?:并于|自|于)(\d{4})年(\d{1,2})月(\d{1,2})日(?:起)?恢复(?:办理)?(?:上述|申购|正常)",
        r"恢复(?:办理)?[^。；]{0,18}?(\d{4})年(\d{1,2})月(\d{1,2})日"
    ]
    for pat in res_pats:
        m = re.search(pat, combined)
        if m:
            resume_date = _norm_cn_date(m.group(1), m.group(2), m.group(3))
            break

    return {
        "effective_date": effective_date,
        "resume_date": resume_date,
        "no_further_notice": no_further_notice,
        "is_holiday_suspend": is_holiday_suspend
    }


def extract_limit_from_text(text, share_class=""):
    if not text:
        return None
    clean = re.sub(r"\s+", "", text)
    if re.search(r"(?:取消|恢复)[^。；]{0,20}(?:大额申购|金额限制|申购限额)", clean) and not re.search(
        r"(?:不超过|不得超过|超过|上限为|调整为|调整至|限制为|限定为|限额为|设定为)(?:人民币)?[\d,]+(?:\.\d+)?(?:万|千)?元", clean
    ):
        return 999999999

    patterns = []
    if share_class in ("A", "C", "D", "E", "F", "I", "T"):
        patterns.append(
            rf"{share_class}类[^。；]{{0,80}}?(?:不超过|不得超过|超过|上限为|调整为|调整至|限制为|限定为|限额为|设定为|金额限制为|金额为)(?:人民币)?([\d,]+(?:\.\d+)?)(万|千)?元"
        )
    patterns.extend([
        r"(?:单日单个基金账户|单个基金账户|每个基金账户|累计申购|大额申购|申购金额|申购限额|限制申购金额|金额限制)[^。；]{0,60}?(?:不超过|不得超过|超过|上限为|调整为|调整至|限制为|限定为|限额为|设定为|为)(?:人民币)?([\d,]+(?:\.\d+)?)(万|千)?元",
        r"(?:不超过|不得超过|超过|上限为|调整为|调整至|限额为|设定为)(?:人民币)?([\d,]+(?:\.\d+)?)(万|千)?元"
    ])
    for pat in patterns:
        m = re.search(pat, clean)
        if m:
            amt = parse_cn_amount(m.group(1), m.group(2))
            if amt and 1 <= amt <= 100000000:
                return amt
    return None


def _amount_in_segment(seg):
    """取分句里的第一个人民币限额（优先带“不超过/调整为/仍为/高于”等动词的那个）。"""
    m = re.search(
        r"(?:不超过|不得超过|上限为|调整为|调整至|限制为|限定为|限额为|设定为|仍为|高于)"
        r"(?:人民币)?([\d,]+(?:\.\d+)?)(万|千)?元", seg)
    if m:
        return parse_cn_amount(m.group(1), m.group(2))
    m = re.search(r"([\d,]+(?:\.\d+)?)(万|千)?元", seg)
    if m:
        return parse_cn_amount(m.group(1), m.group(2))
    return None


def extract_channel_limits(text, share_class=""):
    """从限额公告正文里按渠道分段解析限额。

    返回 {"direct": 直销限额|None, "agency": 代销限额|None,
           "default": 不分渠道的通用限额|None,
           "direct_any": 正文里出现的任一直销限额|None}。
    只有正文明确写了“直销渠道/代销机构”区分时 direct/agency 才有值；
    不分渠道的公告只会得到 default，调用方此时应沿用“同代销”的老口径，
    而不是把 default 当成直销数去覆盖代销数。
    分句若明确只写了别的份额（如“A类或C类”），不对本份额生效。
    """
    out = {"direct": None, "agency": None, "default": None, "direct_any": None}
    if not text:
        return out
    clean = re.sub(r"\s+", "", text)
    for clause in re.split(r"[。；]", clean):
        if not clause:
            continue
        has_direct = "直销" in clause
        has_agency = ("代销" in clause) or ("非直销" in clause)
        amt = _amount_in_segment(clause)
        if has_direct and amt is not None and out["direct_any"] is None:
            out["direct_any"] = amt
        classes = set(re.findall(r"([ACDEFIT])类", clause))
        if share_class and classes and share_class not in classes:
            continue
        if has_direct and has_agency:
            # 同一句里两种渠道都出现：按关键词位置切开，各取各的数
            idx_d = clause.find("直销")
            idx_a = max(clause.find("代销"), clause.find("非直销"))
            if idx_d < idx_a:
                d_amt = _amount_in_segment(clause[idx_d:idx_a])
                a_amt = _amount_in_segment(clause[idx_a:])
            else:
                a_amt = _amount_in_segment(clause[idx_a:idx_d])
                d_amt = _amount_in_segment(clause[idx_d:])
            if d_amt is not None and out["direct"] is None:
                out["direct"] = d_amt
            if a_amt is not None and out["agency"] is None:
                out["agency"] = a_amt
        elif has_direct:
            if amt is not None and out["direct"] is None:
                out["direct"] = amt
        elif has_agency:
            if amt is not None and out["agency"] is None:
                out["agency"] = amt
        elif amt is not None and out["default"] is None:
            if re.search(r"(?:不超过|不得超过|限制|限额|调整|高于)", clause):
                out["default"] = amt
    return out


def analyze_notice_suspend_semantics(text, title="", channel_limits=None, is_holiday_suspend=False):
    """分析非节假日公告的暂停与渠道开放语义。

    - is_full_suspend: 正文/标题含全渠道暂停申购语义、无金额限制、且无渠道限定时置 True。
    - direct_open_on_agency_suspend: 仅当公告显式写出“代销/非直销暂停而直销保留额度”
      或显式宣布“恢复直销申购”时置 True，供代销暂停时作为唯一允许走 notice_diff 的门控。
    """
    if is_holiday_suspend:
        return {"is_full_suspend": False, "direct_open_on_agency_suspend": False}

    clean_title = re.sub(r"\s+", "", str(title or ""))
    clean_body = re.sub(r"\s+", "", str(text or ""))
    ch = channel_limits or {}

    # 剔除公告标准表格里的固定表头文案（如“暂停（大额）申购的原因说明”、“是否暂停/恢复（大额）申购”）
    body_no_boiler = re.sub(r"暂停(?:/恢复)?[（(]大额[)）](?:申购|定投|定期定额)", "", clean_body)
    body_no_boiler = re.sub(r"是否暂停/恢复[^。；\n]{0,30}", "", body_no_boiler)

    title_has_suspend = bool(re.search(r"暂停(?!大额)[^，。；]{0,60}?(?:申购|定投|定期定额)", clean_title))
    body_has_suspend = bool(
        re.search(r"暂停申购起始日|暂停(?!大额)[^，。；]{0,50}?(?:的)?(?:申购|定期定额)", body_no_boiler)
    )
    title_is_limit_or_resume = bool(
        re.search(
            r"(?:大额申购|暂停大额|调整大额|申购限额|金额限制|限制申购|申购上限|限额|恢复[^，。；]{0,60}?(?:申购|定投|定期定额))",
            clean_title,
        )
    )
    has_channel_qualifier_in_title = any(k in clean_title for k in ("直销", "代销", "非直销", "电子交易平台"))
    has_channel_restrict_in_body = bool(
        re.search(
            r"(?:仅(?:在|限|对|涉及在?)?(?:本公司)?(?:直销|代销|非直销)|在(?:本公司)?(?:直销|代销|非直销)[^。；]{0,20}?暂停(?!大额))",
            body_no_boiler,
        )
    )
    has_any_limit_amt = any(ch.get(k) is not None for k in ("direct", "agency", "default"))

    is_full_suspend = bool(
        (title_has_suspend or body_has_suspend)
        and not title_is_limit_or_resume
        and not has_any_limit_amt
        and not has_channel_qualifier_in_title
        and not has_channel_restrict_in_body
    )

    clauses = [c for c in re.split(r"[。；]", body_no_boiler) if c]
    non_future_clauses = [c for c in clauses if not re.search(r"另行公告|另行通知|另行公布|具体时间将", c)]

    agency_paused_explicit = any(
        re.search(
            r"(?:(?:代销|非直销|其他销售机构)[^。；]{0,35}?暂停(?!大额)[^。；]{0,25}?(?:申购|定投|定期定额|相关业务|上述业务)"
            r"|暂停(?!大额)[^。；]{0,35}?(?:代销|非直销|其他销售机构)[^。；]{0,25}?(?:申购|定投|定期定额|相关业务|上述业务)"
            r"|仅(?:在|限|对)?(?:代销|非直销)[^。；]{0,25}?暂停(?!大额))",
            c,
        )
        for c in non_future_clauses
    )
    direct_retained_explicit = bool(ch.get("direct")) and any(
        re.search(r"(?<!非)直销", c)
        and not re.search(
            r"(?:(?<!非)直销[^，。；]{0,25}?暂停(?!大额)|暂停(?!大额)[^，。；]{0,25}?(?<!非)直销)",
            c,
        )
        for c in non_future_clauses
    )

    title_resume_direct = bool(
        re.search(r"(?:恢复[^，。；]{0,40}?(?<!非)直销|(?<!非)直销[^，。；]{0,40}?恢复)[^，。；]{0,60}?(?:申购|定投|定期定额)", clean_title)
        and not re.search(r"(?:暂停(?!大额)[^，。；]{0,40}?(?<!非)直销|(?<!非)直销[^，。；]{0,40}?暂停(?!大额))", clean_title)
    )
    body_resume_direct = any(
        re.search(
            r"(?:恢复[^。；]{0,35}?(?<!非)直销|(?<!非)直销[^。；]{0,35}?恢复)[^。；]{0,60}?(?:办理)?(?:申购|定投|定期定额)",
            c,
        )
        and not re.search(r"暂停(?!大额)", c)
        for c in non_future_clauses
    )

    direct_open_on_agency_suspend = bool(
        not is_full_suspend
        and (
            (agency_paused_explicit and direct_retained_explicit)
            or title_resume_direct
            or body_resume_direct
        )
    )

    return {
        "is_full_suspend": is_full_suspend,
        "direct_open_on_agency_suspend": direct_open_on_agency_suspend,
    }


def _empty_notice():
    return {
        "title": "", "date": "", "has_channel_diff": False, "parsed_limit": None,
        "channel_limits": {"direct": None, "agency": None, "default": None, "direct_any": None},
        "effective_date": "", "resume_date": "", "no_further_notice": False, "is_holiday_suspend": False,
        "is_full_suspend": False, "direct_open_on_agency_suspend": False,
        "quota_title": "", "quota_date": "", "quota_effective_date": "",
        "holiday_title": "", "holiday_date": "", "holiday_effective_date": "",
        "holiday_resume_date": "", "holiday_no_further_notice": False
    }


def fetch_notice_content(art_code, notices_cache):
    if not art_code:
        return ""
    with _NOTICES_LOCK:
        cached = notices_cache.get(art_code)
    if cached is not None:
        return cached
    url = "https://np-cnotice-stock.eastmoney.com/api/content/ann"
    try:
        res = http_get_with_retry(
            url,
            params={"art_code": art_code, "client_source": "web", "page_index": 1},
            timeout=8,
            retries=2,
        )
        data = (res.json() or {}).get("data") or {}
        content = (data.get("notice_content") or data.get("attach_content") or "")[:3500]
        if content:
            with _NOTICES_LOCK:
                notices_cache[art_code] = content
        return content
    except Exception:
        return ""


def fetch_latest_limit_notice(code, share_class, notices_cache, need_body=False, prev_notice_meta=None):
    url = "https://api.fund.eastmoney.com/f10/JJGG"
    got_response = False
    had_network_error = False
    quota_item = None
    holiday_item = None
    latest_item = None
    seen_art_codes = set()

    for notice_type in (5, 0):
        params = {"fundcode": code, "pageIndex": 1, "pageSize": 20, "type": notice_type}
        try:
            res = http_get_with_retry(url, params=params, timeout=6, retries=2)
            items = (res.json() or {}).get("Data") or []
            got_response = True
            checked_matches = 0
            for item in items:
                title = item.get("TITLE", "")
                if not is_limit_notice_title(title):
                    continue
                art_code = item.get("ID", "")
                if art_code and art_code in seen_art_codes:
                    continue
                if art_code:
                    seen_art_codes.add(art_code)
                pub_date = str(item.get("PUBLISHDATE", ""))[:10]
                # 限额公告的正文必拉：渠道区分（直销 vs 代销）只写在正文里，
                # 标题里几乎从不出现，只看标题会把直销默认成代销。
                body = fetch_notice_content(art_code, notices_cache)
                parsed_limit = extract_limit_from_text(body, share_class)
                channel_limits = extract_channel_limits(body, share_class)
                sched = extract_schedule_from_text(body, title, pub_date)
                sem = analyze_notice_suspend_semantics(
                    body,
                    title=title,
                    channel_limits=channel_limits,
                    is_holiday_suspend=sched["is_holiday_suspend"],
                )
                has_diff = (
                    "直销" in title or "代销" in title or "非直销" in title
                    or channel_limits["direct"] is not None
                    or channel_limits["agency"] is not None
                )
                entry = {
                    "title": title,
                    "date": pub_date,
                    "has_channel_diff": has_diff,
                    "parsed_limit": parsed_limit,
                    "channel_limits": channel_limits,
                    "effective_date": sched["effective_date"],
                    "resume_date": sched["resume_date"],
                    "no_further_notice": sched["no_further_notice"],
                    "is_holiday_suspend": sched["is_holiday_suspend"],
                    "is_full_suspend": sem["is_full_suspend"],
                    "direct_open_on_agency_suspend": sem["direct_open_on_agency_suspend"],
                }
                if latest_item is None or (entry["date"] and entry["date"] > latest_item["date"]):
                    latest_item = entry
                if sched["is_holiday_suspend"]:
                    if holiday_item is None or (entry["date"] and entry["date"] > holiday_item["date"]):
                        holiday_item = entry
                else:
                    if quota_item is None or (entry["date"] and entry["date"] > quota_item["date"]):
                        quota_item = entry
                checked_matches += 1
                # 节假日公告与大额限额公告分开提取：命中节假日公告后继续向后找最近一条限额公告
                if quota_item is not None and (holiday_item is not None or checked_matches >= 3):
                    break
            if quota_item is not None:
                break
        except Exception:
            had_network_error = True

    if not got_response and had_network_error:
        if isinstance(prev_notice_meta, dict) and prev_notice_meta:
            reused = _empty_notice()
            reused.update(prev_notice_meta)
            reused["channel_limits"] = dict(prev_notice_meta.get("channel_limits") or reused["channel_limits"])
            return reused
        return _empty_notice()

    if quota_item is None and holiday_item is None:
        return _empty_notice()

    out = _empty_notice()
    primary = latest_item or quota_item or holiday_item
    out["title"] = primary["title"]
    out["date"] = primary["date"]
    out["effective_date"] = primary["effective_date"]
    out["resume_date"] = primary["resume_date"]
    out["no_further_notice"] = primary["no_further_notice"]

    if quota_item is not None:
        out["has_channel_diff"] = quota_item["has_channel_diff"]
        out["parsed_limit"] = quota_item["parsed_limit"]
        out["channel_limits"] = quota_item["channel_limits"]
        out["is_full_suspend"] = quota_item["is_full_suspend"]
        out["direct_open_on_agency_suspend"] = quota_item["direct_open_on_agency_suspend"]
        out["quota_title"] = quota_item["title"]
        out["quota_date"] = quota_item["date"]
        out["quota_effective_date"] = quota_item["effective_date"]

    if holiday_item is not None:
        out["is_holiday_suspend"] = True
        out["holiday_title"] = holiday_item["title"]
        out["holiday_date"] = holiday_item["date"]
        out["holiday_effective_date"] = holiday_item["effective_date"]
        out["holiday_resume_date"] = holiday_item["resume_date"]
        out["holiday_no_further_notice"] = holiday_item["no_further_notice"]

    return out


def parse_pingzhong_payload(txt, full_nav=False, max_nav_days=FUND_HISTORY_DAYS):
    ret_1y, scale_yi, nav_map, scale_points = None, None, {}, []
    if not txt:
        return ret_1y, scale_yi, nav_map, scale_points
    m_1y = re.search(r'var\s+syl_1n\s*=\s*"([^"]+)"', txt)
    if m_1y and m_1y.group(1).strip() != "":
        try:
            v = float(m_1y.group(1))
            if math.isfinite(v):
                ret_1y = round(v, 2)
        except Exception:
            pass
    m_sc = re.search(r"var\s+Data_fluctuationScale\s*=\s*(\{.*?\});", txt)
    if m_sc:
        try:
            sc_obj = json.loads(m_sc.group(1))
            cats = sc_obj.get("categories") or []
            series = sc_obj.get("series") or []
            if series and series[-1].get("y") is not None:
                v = float(series[-1]["y"])
                if math.isfinite(v):
                    scale_yi = round(v, 2)
            for idx, item in enumerate(series):
                if not isinstance(item, dict) or item.get("y") is None:
                    continue
                d_str = str(cats[idx])[:10] if idx < len(cats) else ""
                if not re.match(r"^\d{4}-\d{2}-\d{2}$", d_str):
                    continue
                try:
                    yv = float(item["y"])
                    if math.isfinite(yv):
                        scale_points.append([d_str, round(yv, 2)])
                except Exception:
                    continue
            if len(scale_points) > 16:
                scale_points = scale_points[-16:]
        except Exception:
            pass
    m_nav = re.search(r"var\s+Data_netWorthTrend\s*=\s*(\[.*?\]);", txt)
    if m_nav:
        try:
            arr = json.loads(m_nav.group(1))
            if not full_nav and max_nav_days:
                arr = arr[-max_nav_days:]
            tz_bj = timezone(timedelta(hours=8))
            for item in arr:
                if not isinstance(item, dict) or item.get("x") is None or item.get("y") is None:
                    continue
                try:
                    y_val = float(item["y"])
                    if not math.isfinite(y_val):
                        continue
                    d_str = datetime.fromtimestamp(float(item["x"]) / 1000, tz_bj).strftime("%Y-%m-%d")
                    nav_map[d_str] = round(y_val, 4)
                except Exception:
                    continue
        except Exception:
            pass
    return ret_1y, scale_yi, nav_map, scale_points


def fetch_pingzhong_history(code, full_nav=False, max_nav_days=FUND_HISTORY_DAYS):
    url = f"https://fund.eastmoney.com/pingzhongdata/{code}.js"
    try:
        res = http_get_with_retry(url, timeout=8, retries=1)
        return parse_pingzhong_payload(res.text, full_nav=full_nav, max_nav_days=max_nav_days)
    except Exception:
        return None, None, {}, []


def fetch_pingzhong_extra(code, full_nav=False):
    ret_1y, scale_yi, nav_map, _ = fetch_pingzhong_history(code, full_nav=full_nav)
    return ret_1y, scale_yi, nav_map


def update_fund_history_entry(
    prev_entry,
    nav_map,
    scale_points,
    today_str,
    max_quota,
    status,
    latest_nav_date="",
    latest_nav=None,
    max_days=FUND_HISTORY_DAYS,
):
    prev = prev_entry if isinstance(prev_entry, dict) else {}
    merged_nav = {}
    prev_dates = prev.get("dates") or []
    prev_navs = prev.get("navs") or []
    for d, v in zip(prev_dates, prev_navs):
        if isinstance(d, str) and d and v is not None:
            try:
                fv = float(v)
                if math.isfinite(fv):
                    merged_nav[d[:10]] = round(fv, 4)
            except Exception:
                continue
    for d, v in (nav_map or {}).items():
        if isinstance(d, str) and d and v is not None:
            try:
                fv = float(v)
                if math.isfinite(fv):
                    merged_nav[d[:10]] = round(fv, 4)
            except Exception:
                continue
    if latest_nav_date and re.match(r"^\d{4}-\d{2}-\d{2}$", str(latest_nav_date)[:10]) and latest_nav is not None:
        try:
            fv = float(latest_nav)
            if math.isfinite(fv) and fv > 0:
                merged_nav[str(latest_nav_date)[:10]] = round(fv, 4)
        except Exception:
            pass

    sorted_dates = sorted(merged_nav.keys())
    if max_days and len(sorted_dates) > max_days:
        sorted_dates = sorted_dates[-max_days:]

    merged_scales = {}
    for pair in (prev.get("scales") or []):
        if isinstance(pair, (list, tuple)) and len(pair) >= 2 and pair[0] and pair[1] is not None:
            try:
                sv = float(pair[1])
                if math.isfinite(sv):
                    merged_scales[str(pair[0])[:10]] = round(sv, 2)
            except Exception:
                continue
    for pair in (scale_points or []):
        if isinstance(pair, (list, tuple)) and len(pair) >= 2 and pair[0] and pair[1] is not None:
            try:
                sv = float(pair[1])
                if math.isfinite(sv):
                    merged_scales[str(pair[0])[:10]] = round(sv, 2)
            except Exception:
                continue
    scale_list = [[d, merged_scales[d]] for d in sorted(merged_scales.keys())][-16:]

    merged_quotas = {}
    for row in (prev.get("quotas") or []):
        if isinstance(row, (list, tuple)) and len(row) >= 3 and row[0]:
            try:
                merged_quotas[str(row[0])[:10]] = [str(row[0])[:10], int(row[1]), str(row[2])]
            except Exception:
                continue
    if today_str and re.match(r"^\d{4}-\d{2}-\d{2}$", str(today_str)[:10]):
        d_key = str(today_str)[:10]
        merged_quotas[d_key] = [d_key, int(max_quota), str(status)]
    quota_list = [merged_quotas[d] for d in sorted(merged_quotas.keys())]
    if max_days and len(quota_list) > max_days:
        quota_list = quota_list[-max_days:]

    return {
        "dates": sorted_dates,
        "navs": [merged_nav[d] for d in sorted_dates],
        "scales": scale_list,
        "quotas": quota_list,
    }


def is_fee_cache_valid(fee_info, code, today_utc, require_scale=False):
    if not isinstance(fee_info, dict) or "cached_at" not in fee_info:
        return False
    if fee_info.get("mgmt_custody_fee") is None:
        return False
    try:
        cached_dt = datetime.strptime(fee_info["cached_at"], "%Y-%m-%d").replace(tzinfo=timezone.utc)
        if (today_utc - cached_dt).days < get_cache_ttl_days(code):
            if require_scale:
                return fee_info.get("scale") is not None
            return "scale" in fee_info
    except Exception:
        pass
    return False


def fetch_fund_fees(code, scale_yi=None):
    url = f"https://fundf10.eastmoney.com/jjfl_{code}.html"
    res = http_get_with_retry(url, timeout=10, retries=1)
    if getattr(res, "status_code", 200) >= 400:
        raise RuntimeError(f"HTTP {res.status_code}")
    res.encoding = "utf-8"
    soup = BeautifulSoup(res.text, "html.parser")
    text = soup.get_text(" ", strip=True)
    if "管理费率" not in text and "托管费率" not in text and "费率" not in text:
        raise RuntimeError("fee page missing fee keywords")

    mgmt_m = re.search(r"管理费率[^\d]{0,12}([\d.]+)%", text)
    cust_m = re.search(r"托管费率[^\d]{0,12}([\d.]+)%", text)
    serv_m = re.search(r"销售服务费率[^\d]{0,12}([\d.]+)%", text)

    mgmt = float(mgmt_m.group(1)) if mgmt_m else 0.0
    cust = float(cust_m.group(1)) if cust_m else 0.0
    serv = float(serv_m.group(1)) if serv_m else 0.0

    purchase_orig, purchase_disc = 0.0, 0.0
    for table in soup.find_all("table"):
        headers = [th.get_text(strip=True) for th in table.find_all("th")]
        if any("申购" in h for h in headers) and any("费率" in h for h in headers):
            rows = table.find_all("tr")
            if len(rows) > 1:
                cols = [td.get_text(" ", strip=True) for td in rows[1].find_all("td")]
                if cols:
                    rates = re.findall(r"(\d+(?:\.\d+)?)%", cols[-1])
                    if len(rates) >= 2:
                        purchase_orig, purchase_disc = float(rates[0]), float(rates[-1])
                    elif len(rates) == 1:
                        purchase_orig = purchase_disc = float(rates[0])
            break

    return {
        "mgmt_fee": round(mgmt, 4),
        "custody_fee": round(cust, 4),
        "mgmt_custody_fee": round(mgmt + cust, 4),
        "service_fee": round(serv, 4),
        "purchase_fee_orig": round(purchase_orig, 4),
        "purchase_fee": round(purchase_disc, 4),
        "scale": scale_yi,
        "cached_at": datetime.now(timezone.utc).strftime("%Y-%m-%d")
    }


def fetch_etf_quotes_fast():
    syms = ",".join(f"{e['mkt']}{e['code']}" for e in TRACKED_ETFS)
    quotes = {}
    try:
        res = http_get_with_retry(f"https://qt.gtimg.cn/q={syms}", timeout=8, retries=1)
        for line in res.text.strip().splitlines():
            m = re.search(r'v_(?:sh|sz)(\d{6})="([^"]+)"', line)
            if not m:
                continue
            code = m.group(1)
            parts = m.group(2).split("~")
            if len(parts) > 38:
                price = safe_float(parts[3], 3)
                chg_pct = safe_float(parts[32], 2)
                amt_wan = safe_float(parts[37], 2)
                turnover_yi = round(amt_wan / 10000, 2) if amt_wan is not None else None
                quotes[code] = {"price": price, "chg_pct": chg_pct, "turnover": turnover_yi}
    except Exception:
        pass
    return quotes


def fetch_etf_kline_fast(mkt, code):
    # 拉取近 1500 个交易日（约 6 年）以支持 15天/30天/90天/365天/全部 溢价率走势
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={mkt}{code},day,,,1500,"
    kline = []
    try:
        res = http_get_with_retry(url, timeout=8, retries=1)
        data = ((res.json() or {}).get("data") or {}).get(f"{mkt}{code}") or {}
        rows = data.get("day") or data.get("qfqday") or []
        for r in rows:
            if len(r) >= 3:
                try:
                    c_val = float(r[2])
                    if math.isfinite(c_val):
                        kline.append((str(r[0]), c_val))
                except Exception:
                    continue
    except Exception:
        pass
    return kline


def fetch_etf_list(fees_cache, today_utc, now_dt=None, overnight_quotes=None):
    quotes = fetch_etf_quotes_fast()
    session_info = get_us_session_info(now_dt)
    if overnight_quotes is None:
        unique_symbols = sorted({e.get("symbol", "QQQ") for e in TRACKED_ETFS})
        overnight_quotes = {
            sym: get_us_overnight_quote(sym, now_dt=now_dt)
            for sym in unique_symbols
        }

    def _fetch_one_etf(meta):
        code, mkt = meta["code"], meta["mkt"]
        cached_fee = fees_cache.get(code)
        need_refresh = not is_fee_cache_valid(cached_fee, code, today_utc, require_scale=True)
        ret_1y, scale_fb, nav_map = fetch_pingzhong_extra(code, full_nav=True)
        kline = fetch_etf_kline_fast(mkt, code)
        refreshed_fee = None
        if need_refresh:
            try:
                refreshed_fee = fetch_fund_fees(code, scale_yi=scale_fb)
            except Exception:
                refreshed_fee = None
        return meta, cached_fee, refreshed_fee, ret_1y, scale_fb, nav_map, kline

    with ThreadPoolExecutor(max_workers=FETCH_WORKERS) as pool:
        fetched_etfs = list(pool.map(_fetch_one_etf, TRACKED_ETFS))

    etf_results = []
    etf_history = {}

    for meta, cached_fee, refreshed_fee, ret_1y, scale_fb, nav_map, kline in fetched_etfs:
        code = meta["code"]
        track_sym = meta.get("symbol", "QQQ")
        q = quotes.get(code, {})
        price, chg_pct, turnover = q.get("price"), q.get("chg_pct"), q.get("turnover")

        if refreshed_fee is not None:
            fee_info = refreshed_fee
            fees_cache[code] = fee_info
        else:
            fee_info = cached_fee or {"mgmt_custody_fee": 0.6, "scale": None}

        scale_val = fee_info.get("scale") if fee_info.get("scale") is not None else scale_fb

        prem_dates, prem_vals = [], []
        for d_str, close_p in kline:
            if d_str in nav_map and nav_map[d_str] > 0:
                prem_dates.append(d_str)
                prem_vals.append(round((close_p - nav_map[d_str]) / nav_map[d_str] * 100, 2))

        latest_nav_date = max(nav_map.keys()) if nav_map else ""
        latest_nav = nav_map.get(latest_nav_date)
        if price is None and kline:
            price = round(kline[-1][1], 3)

        oq = overnight_quotes.get(track_sym)
        dual = calc_dual_premium(
            price=price,
            latest_nav=latest_nav,
            fallback_hist_premium=(prem_vals[-1] if prem_vals else None),
            overnight_quote=oq,
        )
        premium = dual["dynamic_premium"]

        prem_stats = {"min": None, "max": None, "percentile": None}
        tail90 = prem_vals[-90:]
        if tail90 and premium is not None:
            prem_stats["min"] = min(tail90)
            prem_stats["max"] = max(tail90)
            prem_stats["percentile"] = int(round(sum(1 for v in tail90 if v <= premium) / len(tail90) * 100))

        etf_history[code] = {"dates": prem_dates, "values": prem_vals}
        inline_dates = prem_dates[-ETF_INLINE_HISTORY_DAYS:]
        inline_vals = prem_vals[-ETF_INLINE_HISTORY_DAYS:]
        etf_results.append({
            "code": code, "name": meta["name"], "index": meta["index"],
            "tracking_symbol": track_sym,
            "price": price, "nav": latest_nav, "estimated_nav": dual["estimated_nav"],
            "nav_date": latest_nav_date,
            "chg_pct": chg_pct, "premium": premium,
            "static_premium": dual["static_premium"],
            "dynamic_premium": dual["dynamic_premium"],
            "overnight_applied": dual["overnight_applied"],
            "overnight_chg_pct": dual["overnight_chg_pct"],
            "data_source": dual["data_source"],
            "fallback_reason": dual["fallback_reason"],
            "scale": scale_val,
            "return_1y": ret_1y, "mgmt_custody_fee": fee_info.get("mgmt_custody_fee", 0.0),
            "turnover": turnover, "detail_url": f"https://fund.eastmoney.com/{code}.html",
            "premium_history": {
                "dates": inline_dates,
                "values": inline_vals,
                "stats": prem_stats,
                "has_full_history": len(prem_dates) > ETF_INLINE_HISTORY_DAYS
            }
        })

    etf_results.sort(key=lambda x: (x["dynamic_premium"] if x["dynamic_premium"] is not None else -999), reverse=True)
    us_overnight_meta = {
        "is_overnight": session_info["is_overnight"],
        "session": session_info["session"],
        "et_time": session_info["et_time"],
        "quotes": {
            sym: {
                "symbol": sym,
                "overnight_applied": bool((q or {}).get("overnight_applied")),
                "data_source": (q or {}).get("data_source", "static"),
                "fallback_reason": (q or {}).get("fallback_reason"),
                "regular_close": (q or {}).get("regular_close"),
                "overnight_price": (q or {}).get("overnight_price"),
                "overnight_chg_pct": (q or {}).get("overnight_chg_pct"),
                "executed_checks": (q or {}).get("executed_checks", []),
                "skipped_checks": (q or {}).get("skipped_checks", []),
            }
            for sym, q in overnight_quotes.items()
        }
    }
    return etf_results, etf_history, us_overnight_meta


def build_active_top5(purchase_df, rank_df):
    try:
        qdii_rank = fetch_with_retry(ak.fund_open_fund_rank_em, symbol="QDII")
        qdii_rank["基金代码"] = qdii_rank["基金代码"].astype(str).str.zfill(6)
        m = pd.merge(
            qdii_rank[["基金代码", "基金简称", "近1年", "日期"]],
            purchase_df[["基金代码", "申购状态", "日累计限定金额"]],
            on="基金代码", how="left"
        )
        exclude_passive = r"指数|ETF|联接|债|美元|美钞|美汇|现汇|现钞|港币|原油|黄金|商品|REIT|C$|D$|E$|I$"
        m = m[~m["基金简称"].str.contains(exclude_passive, regex=True, na=False)].copy()
        m["y1_num"] = pd.to_numeric(m["近1年"], errors="coerce")
        m = m.dropna(subset=["y1_num"]).sort_values("y1_num", ascending=False).head(5)

        top5 = []
        for idx, (_, r) in enumerate(m.iterrows(), 1):
            code = r["基金代码"]
            limit_text, _ = format_limit(r["日累计限定金额"], r["申购状态"])
            _, scale_yi, _ = fetch_pingzhong_extra(code)
            top5.append({
                "rank": idx, "code": code, "name": str(r["基金简称"]),
                "return_1y": round(float(r["y1_num"]), 2), "nav_date": str(r["日期"]),
                "scale": scale_yi, "limit_text": limit_text,
                "url": f"https://fundf10.eastmoney.com/jjgg_{code}_5.html"
            })
        return top5
    except Exception:
        return []


def resolve_fund_quota(
    code,
    share_class,
    raw_limit_val,
    raw_status,
    notice,
    normal_limits,
    agency_overrides,
    direct_overrides,
    today_bj_str,
):
    """综合天天基金主源、公告解析、节假日排期与手动覆盖，计算代销与直销最终额度。"""
    status_str = "" if (raw_status is None or pd.isna(raw_status)) else str(raw_status).strip()
    raw_status_empty = (status_str == "")
    agency_text, agency_num = format_limit(raw_limit_val, status_str)

    notice = notice or _empty_notice()
    ch = notice.get("channel_limits") or {}
    has_separate_quota = bool(notice.get("quota_title") or notice.get("quota_date") or notice.get("quota_effective_date"))
    quota_title = notice.get("quota_title") or ("" if (notice.get("is_holiday_suspend") and not has_separate_quota) else (notice.get("title") or ""))
    quota_date = notice.get("quota_date") or ("" if (notice.get("is_holiday_suspend") and not has_separate_quota) else (notice.get("date") or ""))
    quota_eff_date = notice.get("quota_effective_date") or ("" if (notice.get("is_holiday_suspend") and not has_separate_quota) else (notice.get("effective_date") or ""))
    quota_effective = not (quota_eff_date and today_bj_str < quota_eff_date)

    need_notice_body = (agency_num == -1 and "限大额" in status_str)
    quota_is_limit_only = bool(quota_title) and any(
        k in quota_title for k in ("大额申购", "暂停大额", "申购限额", "金额限制", "限制申购", "申购上限", "限额", "恢复申购")
    )
    need_empty_status_supplement = (
        raw_status_empty
        and agency_num == 0
        and quota_effective
        and quota_is_limit_only
        and not notice.get("is_full_suspend")
    )

    if need_notice_body:
        # 天天未代销时才用公告补代销数；公告里那个单个数可能是直销数
        # （如大成纳指表格里的 50 元就是直销），绝不能直接拿来当作代销。
        if quota_effective and ch.get("agency"):
            agency_num = ch["agency"]
            agency_text, status_str = f"{agency_num:,} 元", "其他平台可买(据公告)"
        elif quota_effective and notice.get("parsed_limit") == 999999999:
            agency_num, agency_text, status_str = 999999999, "不限额", "其他平台可买(据公告)"
        elif quota_effective and notice.get("parsed_limit") and not ch.get("direct"):
            # 公告不分渠道，单个数就是通用限额，才能当作代销
            agency_num = notice["parsed_limit"]
            agency_text, status_str = f"{agency_num:,} 元", "其他平台可买(据公告)"
        else:
            agency_text, status_str = "限大额(见公告)", "天天未代销·其他平台可买"
    elif need_empty_status_supplement:
        # T 类等天天状态为空且限额为 0 的份额，若最新有效公告明确为大额限额（如广发 T 类 10,000 元），从公告补数
        if ch.get("agency"):
            agency_num = ch["agency"]
            agency_text, status_str = f"{agency_num:,} 元", "其他平台可买(据公告)"
        elif notice.get("parsed_limit") == 999999999:
            agency_num, agency_text, status_str = 999999999, "不限额", "其他平台可买(据公告)"
        elif notice.get("parsed_limit") and not ch.get("direct"):
            agency_num = notice["parsed_limit"]
            agency_text, status_str = f"{agency_num:,} 元", "其他平台可买(据公告)"

    # ===== 精准生效时间与节假日到期自动恢复逻辑 =====
    hol_eff = notice.get("holiday_effective_date") or (notice.get("effective_date") if notice.get("is_holiday_suspend") else "") or ""
    hol_res = notice.get("holiday_resume_date") or (notice.get("resume_date") if notice.get("is_holiday_suspend") else "") or ""
    hol_no_further = bool(
        notice.get("holiday_no_further_notice")
        or (notice.get("no_further_notice") if notice.get("is_holiday_suspend") else False)
    )
    hol_span = _date_diff_days(hol_res, hol_eff) if (hol_eff and hol_res) else None
    is_holiday_sched = bool(
        notice.get("is_holiday_suspend")
        and hol_eff and hol_res
        and hol_span is not None and 0 < hol_span <= 30
    )

    saved_normal = normal_limits.get(code)
    if not isinstance(saved_normal, dict):
        saved_normal = None

    is_currently_open = (agency_num > 0) or (
        agency_num == -1 and ("限大额" in status_str or "限大额" in agency_text)
    )
    in_holiday_pause = False
    notice_schedule = ""
    eff_date_out = quota_eff_date
    res_date_out = ""
    notice_title_out = quota_title or notice.get("title") or ""
    notice_date_out = quota_date or notice.get("date") or ""

    if is_holiday_sched:
        if today_bj_str < hol_eff:
            # 节假日预告期：仅当当前确为开放状态时展示预告并记录暂停前额度
            if is_currently_open:
                notice_schedule = f"预告：{hol_eff[5:]} 暂停，{hol_res[5:]} 恢复"
                eff_date_out, res_date_out = hol_eff, hol_res
                notice_title_out = notice.get("holiday_title") or notice.get("title") or notice_title_out
                notice_date_out = notice.get("holiday_date") or notice.get("date") or notice_date_out
                normal_limits[code] = {
                    "agency_num": agency_num,
                    "agency_text": agency_text,
                    "status": status_str,
                    "paused_by_holiday": False,
                    "pre_holiday_eff": hol_eff,
                    "updated_at": today_bj_str,
                }
            else:
                # 节假日前已处于长期暂停，失效旧的 normal_limits，避免节后假恢复
                normal_limits.pop(code, None)
        elif hol_eff <= today_bj_str < hol_res:
            # 节假日生效暂停期
            in_holiday_pause = True
            prev_age = _date_diff_days(hol_eff, saved_normal.get("updated_at", "")) if saved_normal else None
            was_open_before_holiday = is_currently_open or bool(
                saved_normal
                and saved_normal.get("agency_num", 0) != 0
                and (
                    (
                        saved_normal.get("paused_by_holiday") is True
                        and (not saved_normal.get("holiday_eff") or saved_normal.get("holiday_eff") == hol_eff)
                    )
                    or saved_normal.get("pre_holiday_eff") == hol_eff
                    or (prev_age is not None and 0 <= prev_age <= 7)
                )
            )
            if was_open_before_holiday:
                base_num = agency_num if is_currently_open else saved_normal["agency_num"]
                base_text = agency_text if is_currently_open else saved_normal["agency_text"]
                base_status = status_str if is_currently_open else saved_normal.get("status", "开放申购")
                normal_limits[code] = {
                    "agency_num": base_num,
                    "agency_text": base_text,
                    "status": base_status,
                    "paused_by_holiday": True,
                    "holiday_eff": hol_eff,
                    "holiday_res": hol_res,
                    "updated_at": today_bj_str,
                }
                agency_num, agency_text, status_str = 0, "暂停申购", "节假日/临时暂停"
                notice_schedule = f"暂停中：{hol_res[5:]} 自动恢复原额度"
                eff_date_out, res_date_out = hol_eff, hol_res
                notice_title_out = notice.get("holiday_title") or notice.get("title") or notice_title_out
                notice_date_out = notice.get("holiday_date") or notice.get("date") or notice_date_out
            else:
                # 节假日前已长期暂停：不标记 paused_by_holiday，清理陈旧 normal_limits
                normal_limits.pop(code, None)
        else:
            # today_bj_str >= hol_res：已到/已过恢复日
            days_since_res = _date_diff_days(today_bj_str, hol_res)
            if agency_num == 0:
                can_auto_resume = bool(
                    saved_normal
                    and saved_normal.get("agency_num", 0) != 0
                    and days_since_res is not None
                    and 0 <= days_since_res <= 3
                    and (
                        (
                            saved_normal.get("paused_by_holiday") is True
                            and (not saved_normal.get("holiday_res") or saved_normal.get("holiday_res") == hol_res)
                        )
                        or saved_normal.get("pre_holiday_eff") == hol_eff
                    )
                )
                if can_auto_resume:
                    agency_num = saved_normal["agency_num"]
                    agency_text = saved_normal["agency_text"]
                    status_str = saved_normal.get("status", "开放申购")
                    notice_schedule = f"{hol_res[5:]} 已自动恢复原额度"
                    eff_date_out, res_date_out = hol_eff, hol_res
                    # 天天基金仍未切回开放期间保持节假日恢复上下文，防止同日后续抓取反复横跳
                    normal_limits[code] = {
                        "agency_num": agency_num,
                        "agency_text": agency_text,
                        "status": status_str,
                        "paused_by_holiday": True,
                        "holiday_eff": hol_eff,
                        "holiday_res": hol_res,
                        "updated_at": today_bj_str,
                    }
                else:
                    # 仍为暂停且非确认的节假日暂停：严禁标“已恢复申购”，并清理陈旧 normal_limits
                    normal_limits.pop(code, None)
            else:
                if quota_effective and hol_no_further and days_since_res is not None and 0 <= days_since_res <= 7:
                    notice_schedule = f"{hol_res[5:]} 已恢复申购"
                    if not quota_title:
                        eff_date_out, res_date_out = hol_eff, hol_res
                if is_currently_open:
                    normal_limits[code] = {
                        "agency_num": agency_num,
                        "agency_text": agency_text,
                        "status": status_str,
                        "paused_by_holiday": False,
                        "updated_at": today_bj_str,
                    }
    else:
        if is_currently_open:
            normal_limits[code] = {
                "agency_num": agency_num,
                "agency_text": agency_text,
                "status": status_str,
                "paused_by_holiday": False,
                "updated_at": today_bj_str,
            }
        elif agency_num == 0:
            # 长期暂停申购：立即失效历史 normal_limits
            normal_limits.pop(code, None)

    if not notice_schedule and quota_eff_date and today_bj_str < quota_eff_date:
        notice_schedule = f"预告：{quota_eff_date[5:]} 起生效"
        eff_date_out = quota_eff_date

    # 代销渠道覆盖：某些份额根本没有代销渠道（如 021000 南方纳指 I 类，
    # 实测仅直销），天天基金给的数其实是直销限额，不能当作代销额度。
    # limit_num 为 null 表示该渠道不存在，代销显示为“—”。
    # 覆盖在排期/暂停逻辑之后应用，所以暂停判断仍按天天基金的原始值走，
    # 且 normal_limits 里存的仍是原始值，下次恢复不受影响。
    agency_overridden = code in agency_overrides
    agency_num_raw, agency_text_raw = agency_num, agency_text
    agency_note = None
    if agency_overridden:
        ov_a = agency_overrides[code]
        agency_num = ov_a.get("limit_num")  # None = 无此渠道
        agency_text = ov_a.get("limit_text") or "—"
        agency_note = ov_a.get("note")

    # 直销优先级：明确无直销渠道(manual None) > 节假日暂停/代销暂停 > 生效中的公告分渠道解析 > 手动覆盖 > 默认同代销。
    # P1-2: 若新限额公告尚未生效 (today_bj_str < quota_eff_date)，暂不提前应用新公告的 ch_direct。
    ch_direct = ch.get("direct") if quota_effective else None
    ch_default = ch.get("default") if quota_effective else None
    ch_direct_any = ch.get("direct_any") if quota_effective else None
    direct_notice_title = quota_title or notice.get("title") or ""
    is_full_suspend = bool(notice.get("is_full_suspend")) if quota_effective else False
    direct_explicit_num = ch_direct or (
        999999999 if (quota_effective and notice.get("parsed_limit") == 999999999) else None
    )
    allow_direct_on_agency_suspend = bool(
        quota_effective
        and not is_full_suspend
        and notice.get("direct_open_on_agency_suspend")
        and direct_explicit_num
    )

    ov_direct = direct_overrides.get(code)
    if ov_direct is not None and ov_direct.get("limit_num") is None:
        # P0-1 #4: 明确无直销渠道（如天弘 D 类），优先保持 None / "—"，不被代销暂停覆写
        direct_num = None
        direct_text = ov_direct.get("limit_text") or "—"
        direct_source = "manual"
        direct_note = ov_direct.get("note", "该份额无直销渠道")
    elif in_holiday_pause:
        direct_num, direct_text = 0, "暂停申购"
        direct_source, direct_note = "same_as_agency", "节假日/临时暂停，直销同为暂停"
    elif agency_num == 0 or agency_num_raw == 0:
        if allow_direct_on_agency_suspend:
            direct_num = direct_explicit_num
            direct_text = "不限额(见公告)" if direct_num == 999999999 else f"{direct_num:,} 元"
            direct_source, direct_note = "notice_diff", direct_notice_title
        else:
            # P0-2: 代销暂停时直销默认同为暂停，仅当最新公告显式写明代销暂停且直销保留/恢复直销申购时才允许 notice_diff
            direct_num, direct_text = 0, "暂停申购"
            direct_source, direct_note = "same_as_agency", "代销暂停，直销同为暂停"
    elif ch_direct:
        direct_num = ch_direct
        direct_text = "不限额(见公告)" if direct_num == 999999999 else f"{direct_num:,} 元"
        direct_source, direct_note = "notice_diff", direct_notice_title
    elif ov_direct is not None:
        direct_num, direct_text = ov_direct["limit_num"], ov_direct["limit_text"]
        direct_source, direct_note = "manual", ov_direct.get("note", "已手动校准")
    elif ch_direct is None and ch_default is not None and ch_direct_any is not None:
        # 公告分了渠道，但直销条款只列了别的份额（如建信直销 50 元只写 A/C，
        # D 类不在其中）：本份额直销用公告里的通用限额（如建信 D 类 10 元）
        direct_num, direct_text = ch_default, f"{ch_default:,} 元"
        direct_source, direct_note = "notice_diff", direct_notice_title
    else:
        if agency_num is None:
            # 代销渠道不存在：天天基金的单个数其实是直销限额，
            # 直销直接用原始值，不写“同代销”
            direct_num, direct_text = agency_num_raw, agency_text_raw
            direct_source, direct_note = "manual", agency_note or "该份额无代销渠道，限额为直销限额"
        else:
            direct_num, direct_text = agency_num, agency_text
            direct_source, direct_note = "same_as_agency", "未见渠道区分公告，默认同代销"

    return {
        "status": status_str,
        "agency_limit_text": agency_text,
        "agency_limit_num": agency_num,
        "agency_note": agency_note,
        "direct_limit_text": direct_text,
        "direct_limit_num": direct_num,
        "direct_source": direct_source,
        "direct_note": direct_note,
        "notice_title": notice_title_out,
        "notice_date": notice_date_out,
        "effective_date": eff_date_out,
        "resume_date": res_date_out,
        "notice_schedule": notice_schedule,
    }


def compute_fund_history_quota(quota):
    """计算 fund_history.json 当日额度与状态（暂停/封闭状态的基金不记 open）。"""
    status_str = str((quota or {}).get("status") or "")
    agency_num = (quota or {}).get("agency_limit_num")
    direct_num = (quota or {}).get("direct_limit_num")
    norm_a = (
        agency_num
        if isinstance(agency_num, (int, float))
        and not isinstance(agency_num, bool)
        and math.isfinite(agency_num)
        and agency_num > 0
        else 0
    )
    norm_d = (
        direct_num
        if isinstance(direct_num, (int, float))
        and not isinstance(direct_num, bool)
        and math.isfinite(direct_num)
        and direct_num > 0
        else 0
    )
    if "暂停" in status_str or "封闭" in status_str:
        return 0, "stop"
    max_quota_val = int(max(norm_a, norm_d))
    quota_status = "open" if max_quota_val > 0 else "stop"
    return max_quota_val, quota_status


def main():
    os.makedirs("data", exist_ok=True)
    fees_cache = load_json(CACHE_FILE, {})
    notices_cache = fees_cache.get("__notices__", {})
    if not isinstance(notices_cache, dict):
        notices_cache = {}
    notice_meta_cache = fees_cache.get("__notice_meta__", {})
    if not isinstance(notice_meta_cache, dict):
        notice_meta_cache = {}
    normal_limits = fees_cache.get("__normal_limits__", {})
    if not isinstance(normal_limits, dict):
        normal_limits = {}
    direct_overrides = load_json(OVERRIDE_FILE, {})
    agency_overrides = load_json(AGENCY_OVERRIDE_FILE, {})
    prev_fund_history = load_json(FUND_HISTORY_FILE, {})
    if not isinstance(prev_fund_history, dict):
        prev_fund_history = {}
    prev_output = load_json(OUTPUT_FILE, {})
    if not isinstance(prev_output, dict):
        prev_output = {}
    prev_funds_by_code = {}
    for bucket in ("nasdaq", "sp500"):
        for item in prev_output.get(bucket) or []:
            if isinstance(item, dict) and item.get("code"):
                prev_funds_by_code[str(item["code"]).zfill(6)] = item

    purchase_df = fetch_with_retry(ak.fund_purchase_em)
    if purchase_df is None or purchase_df.empty:
        print(f"警告：fund_purchase_em 返回空数据，保留现有 {OUTPUT_FILE} 不覆盖")
        return False

    required_p_cols = ["基金代码", "基金简称", "申购状态", "日累计限定金额", "手续费"]
    if any(c not in purchase_df.columns for c in required_p_cols):
        print(f"警告：fund_purchase_em 缺少必要字段，保留现有 {OUTPUT_FILE} 不覆盖")
        return False

    rank_fetch_failed = False
    try:
        rank_df = fetch_with_retry(ak.fund_open_fund_rank_em, symbol="全部")
    except Exception as exc:
        print(f"警告：fund_open_fund_rank_em 抓取失败 ({type(exc).__name__}: {exc})，将对缺失净值/收益字段保留上一版有效值")
        rank_df = pd.DataFrame(columns=["基金代码", "近1年", "日期", "单位净值", "日增长率"])
        rank_fetch_failed = True
    if rank_df is None or rank_df.empty or "基金代码" not in rank_df.columns:
        if not rank_fetch_failed:
            print("警告：fund_open_fund_rank_em 返回空表，将对缺失净值/收益字段保留上一版有效值")
        rank_df = pd.DataFrame(columns=["基金代码", "近1年", "日期", "单位净值", "日增长率"])
        rank_fetch_failed = True
    if rank_fetch_failed and not prev_funds_by_code:
        print(f"警告：rank_df 缺失且无历史 {OUTPUT_FILE} 可回填，放弃覆盖写入")
        return False

    purchase_df["基金代码"] = purchase_df["基金代码"].astype(str).str.zfill(6)
    rank_df["基金代码"] = rank_df["基金代码"].astype(str).str.zfill(6)

    for col in ("近1年", "日期", "单位净值"):
        if col not in rank_df.columns:
            rank_df[col] = None
    rank_cols = ["基金代码", "近1年", "日期", "单位净值"]
    if "日增长率" in rank_df.columns:
        rank_cols.append("日增长率")

    df = pd.merge(
        purchase_df[required_p_cols],
        rank_df[rank_cols].drop_duplicates(subset=["基金代码"]),
        on="基金代码", how="left"
    )

    is_nasdaq = df["基金简称"].str.contains(NASDAQ_KW, regex=True, na=False)
    is_sp500 = df["基金简称"].str.contains(SP500_KW, regex=True, na=False)
    not_excluded = ~df["基金简称"].str.contains(EXCLUDE_KW, regex=True, na=False)
    is_pure_etf = (
        df["基金简称"].str.contains("ETF", case=False, na=False)
        & ~df["基金简称"].str.contains("联接", na=False)
    ) | df["申购状态"].astype(str).str.contains("场内", na=False)

    filtered = df[(is_nasdaq | is_sp500) & not_excluded & ~is_pure_etf].copy()
    today_utc = datetime.now(timezone.utc)
    tz_bj = timezone(timedelta(hours=8))
    now_bj = datetime.now(tz_bj)
    today_bj_str = now_bj.strftime("%Y-%m-%d")

    rows = [row for _, row in filtered.iterrows()]

    def _fetch_one_fund(row):
        code = row["基金代码"]
        name = str(row["基金简称"])
        share_class = detect_share_class(name)
        status_str = "" if (row["申购状态"] is None or pd.isna(row["申购状态"])) else str(row["申购状态"]).strip()
        _, agency_num = format_limit(row["日累计限定金额"], status_str)
        need_notice_body = (agency_num == -1 and "限大额" in status_str)

        notice = fetch_latest_limit_notice(
            code,
            share_class,
            notices_cache,
            need_body=need_notice_body,
            prev_notice_meta=notice_meta_cache.get(code),
        )
        pz_1y, pz_scale, pz_nav_map, pz_scale_pts = fetch_pingzhong_history(code, max_nav_days=FUND_HISTORY_DAYS)

        cached_fee = fees_cache.get(code)
        need_refresh = not is_fee_cache_valid(cached_fee, code, today_utc, require_scale=False)
        refreshed_fee = None
        if need_refresh:
            try:
                refreshed_fee = fetch_fund_fees(code, scale_yi=pz_scale)
            except Exception:
                refreshed_fee = None
        return row, share_class, notice, (pz_1y, pz_scale, pz_nav_map, pz_scale_pts), cached_fee, refreshed_fee

    with ThreadPoolExecutor(max_workers=FETCH_WORKERS) as pool:
        fetched_funds = list(pool.map(_fetch_one_fund, rows))

    nasdaq_list, sp500_list = [], []
    fund_history = {}

    for row, share_class, notice, pz_tuple, cached_fee, refreshed_fee in fetched_funds:
        code = row["基金代码"]
        name = str(row["基金简称"])
        category = "nasdaq" if re.search(NASDAQ_KW, name) else "sp500"
        pz_1y, pz_scale, pz_nav_map, pz_scale_pts = pz_tuple

        if notice and (notice.get("title") or notice.get("quota_title") or notice.get("holiday_title")):
            notice_meta_cache[code] = notice

        if refreshed_fee is not None:
            fee_info = refreshed_fee
            fees_cache[code] = fee_info
        else:
            fee_info = cached_fee or {
                "mgmt_fee": 0.0, "custody_fee": 0.0, "mgmt_custody_fee": 0.0,
                "service_fee": 0.0, "purchase_fee_orig": 0.0,
                "purchase_fee": parse_percent(row["手续费"]), "scale": pz_scale
            }

        quota = resolve_fund_quota(
            code=code,
            share_class=share_class,
            raw_limit_val=row["日累计限定金额"],
            raw_status=row["申购状态"],
            notice=notice,
            normal_limits=normal_limits,
            agency_overrides=agency_overrides,
            direct_overrides=direct_overrides,
            today_bj_str=today_bj_str,
        )

        purchase_fee = fee_info.get("purchase_fee", 0.0)
        if purchase_fee == 0.0 and share_class == "A":
            fallback_fee = parse_percent(row["手续费"])
            if fallback_fee > 0:
                purchase_fee = fallback_fee
                if fee_info.get("purchase_fee_orig", 0) == 0:
                    fee_info["purchase_fee_orig"] = round(fallback_fee * 10, 2)

        prev_item = prev_funds_by_code.get(code) or {}
        y1_val = safe_float(row.get("近1年"), 2)
        daily_chg = safe_float(row.get("日增长率"), 2) if "日增长率" in row else None
        scale_val = fee_info.get("scale")
        if y1_val is None:
            y1_val = pz_1y if pz_1y is not None else prev_item.get("return_1y")
        if daily_chg is None and rank_fetch_failed:
            daily_chg = prev_item.get("daily_chg")
        if scale_val is None:
            scale_val = pz_scale if pz_scale is not None else prev_item.get("scale")

        agency_num = quota["agency_limit_num"]
        direct_num = quota["direct_limit_num"]
        max_quota_val, quota_status = compute_fund_history_quota(quota)
        latest_nav_val = safe_float(row.get("单位净值"), 4)
        nav_date_str = str(row["日期"]) if pd.notna(row["日期"]) else ""
        if not nav_date_str and rank_fetch_failed:
            nav_date_str = str(prev_item.get("nav_date") or "")
        fund_history[code] = update_fund_history_entry(
            prev_fund_history.get(code),
            pz_nav_map,
            pz_scale_pts,
            today_bj_str,
            max_quota_val,
            quota_status,
            latest_nav_date=nav_date_str,
            latest_nav=latest_nav_val,
            max_days=FUND_HISTORY_DAYS,
        )

        mgmt_fee = fee_info.get("mgmt_fee", 0.0)
        custody_fee = fee_info.get("custody_fee", 0.0)
        mgmt_custody_fee = fee_info.get("mgmt_custody_fee", round(mgmt_fee + custody_fee, 4))
        purchase_fee_orig = fee_info.get("purchase_fee_orig", 0.0)
        service_fee = fee_info.get("service_fee", 0.0)
        first_year_cost = round(purchase_fee + mgmt_custody_fee + service_fee, 4)

        record = {
            "code": code, "name": name, "share_class": share_class, "status": quota["status"],
            "agency_limit_text": quota["agency_limit_text"], "agency_limit_num": agency_num,
            "agency_note": quota["agency_note"],
            "direct_limit_text": quota["direct_limit_text"], "direct_limit_num": direct_num,
            "direct_source": quota["direct_source"], "direct_note": quota["direct_note"],
            "return_1y": y1_val, "daily_chg": daily_chg, "scale": scale_val,
            "mgmt_fee": mgmt_fee, "custody_fee": custody_fee,
            "mgmt_custody_fee": mgmt_custody_fee, "purchase_fee": purchase_fee,
            "purchase_fee_orig": purchase_fee_orig, "service_fee": service_fee,
            "first_year_cost": first_year_cost,
            "nav_date": nav_date_str,
            "notice_title": quota["notice_title"], "notice_date": quota["notice_date"],
            "effective_date": quota["effective_date"], "resume_date": quota["resume_date"],
            "notice_schedule": quota["notice_schedule"],
            "notice_url": f"https://fundf10.eastmoney.com/jjgg_{code}_5.html"
        }
        (nasdaq_list if category == "nasdaq" else sp500_list).append(record)

    if not nasdaq_list and not sp500_list:
        print(f"警告：未匹配到任何纳指/标普基金，保留现有 {OUTPUT_FILE} 不覆盖")
        return False

    sort_fn = lambda x: (-(0.5 if x["agency_limit_num"] in (-1, None) else x["agency_limit_num"]), x.get("first_year_cost") or 0.0)
    nasdaq_list.sort(key=sort_fn)
    sp500_list.sort(key=sort_fn)

    etf_list, etf_history, us_overnight_meta = fetch_etf_list(fees_cache, today_utc, now_dt=today_utc)
    active_top5 = build_active_top5(purchase_df, rank_df)
    if not active_top5 and isinstance(prev_output.get("active_top5"), list) and prev_output["active_top5"]:
        print("警告：active_top5 抓取为空，保留上一版 active_top5")
        active_top5 = prev_output["active_top5"]

    # 原子落盘数据与缓存（推送已统一交由 Cloudflare Pages Functions /api/cron 负责）
    fees_cache.pop("__last_limits__", None)
    fees_cache["__notices__"] = notices_cache
    fees_cache["__notice_meta__"] = notice_meta_cache
    fees_cache["__normal_limits__"] = normal_limits
    write_json_atomic(CACHE_FILE, fees_cache, compact=False)

    write_json_atomic(ETF_HISTORY_FILE, etf_history, compact=True)
    write_json_atomic(FUND_HISTORY_FILE, fund_history, compact=True)

    output = {
        "updated_at": now_bj.strftime("%Y-%m-%d %H:%M:%S"),
        "us_overnight": us_overnight_meta,
        "nasdaq": nasdaq_list,
        "sp500": sp500_list,
        "etfs": etf_list,
        "active_top5": active_top5
    }
    write_json_atomic(OUTPUT_FILE, output, compact=True)
    return True


if __name__ == "__main__":
    main()
